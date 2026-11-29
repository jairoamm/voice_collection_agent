/**
 * Calls the deployed MCP server and payment-status route the way ElevenLabs would, and prints each
 * request and response. It uses API Gateway's test-invoke (IAM-authenticated), so it works from any
 * machine without adding IPs to the API's allowlist. The API token is read from Secrets Manager and
 * never printed.
 *
 *   npm run api:try              # golden path for Daniel plus guardrail checks
 *   npm run api:try -- warm      # one tools/list call to warm the Lambda before recording
 */
import { randomUUID } from "node:crypto";
import { APIGatewayClient, GetResourcesCommand, TestInvokeMethodCommand } from "@aws-sdk/client-api-gateway";
import { DynamoDBClient, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { loadDotEnv, readStackOutputs, type StackOutputs } from "./lib/env.js";
import { readSecretJson } from "./lib/secret.js";

type Json = Record<string, unknown>;

const apigw = new APIGatewayClient({});
const dynamo = new DynamoDBClient({});

interface Target {
  apiId: string;
  mcpResourceId: string;
  paymentsResourceId: string;
  token: string;
  outputs: StackOutputs;
}

async function target(): Promise<Target> {
  const outputs = readStackOutputs();
  const apiId = new URL(outputs.McpUrl).hostname.split(".")[0]!;
  const resources = await apigw.send(new GetResourcesCommand({ restApiId: apiId, limit: 50 }));
  const idFor = (path: string): string => {
    const id = resources.items?.find((r) => r.path === path)?.id;
    if (!id) throw new Error(`Resource ${path} not found in API ${apiId}`);
    return id;
  };
  const { apiToken } = await readSecretJson(outputs.SecretArn);
  if (!apiToken) throw new Error("apiToken missing from the integration secret");
  return {
    apiId,
    mcpResourceId: idFor("/mcp"),
    paymentsResourceId: idFor("/payments/checkout/sessions/{sessionId}"),
    token: apiToken,
    outputs,
  };
}

let rpcId = 0;

function heading(text: string): void {
  console.log(`\n${"=".repeat(8)} ${text} ${"=".repeat(Math.max(0, 70 - text.length))}`);
}

function show(label: string, value: unknown): void {
  console.log(`${label}\n${JSON.stringify(value, null, 2)}`);
}

async function mcp(t: Target, method: string, params: Json): Promise<{ status: number; latencyMs: number; body: Json }> {
  rpcId += 1;
  const result = await apigw.send(
    new TestInvokeMethodCommand({
      restApiId: t.apiId,
      resourceId: t.mcpResourceId,
      httpMethod: "POST",
      headers: {
        Authorization: `Bearer ${t.token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
    }),
  );
  return { status: result.status ?? 0, latencyMs: result.latency ?? 0, body: JSON.parse(result.body ?? "{}") as Json };
}

/** Calls an MCP tool with the call context ElevenLabs sends in `_meta` and prints the agent-facing result. */
async function tool(t: Target, name: string, args: Json, meta: Json): Promise<Json> {
  console.log(`\n→ tools/call ${name} ${JSON.stringify(args)}`);
  const { status, latencyMs, body } = await mcp(t, "tools/call", { name, arguments: args, _meta: meta });
  const result = (body["result"] ?? {}) as { isError?: boolean; structuredContent?: Json; content?: Array<{ text?: string }> };
  // The text is what the LLM reads; structuredContent holds machine-only state (routing flags, payment session id).
  const payload: Json = { ...(JSON.parse(result.content?.[0]?.text ?? "{}") as Json), ...(result.structuredContent ? { _state: result.structuredContent } : {}) };
  show(`← HTTP ${status} · ${latencyMs} ms${result.isError ? " · tool error (the agent reads it and recovers)" : ""}`, payload);
  return payload;
}

async function paymentStatus(t: Target, sessionId: string): Promise<void> {
  console.log(`\n→ GET /payments/checkout/sessions/${sessionId}  (check_payment_status webhook tool)`);
  const result = await apigw.send(
    new TestInvokeMethodCommand({
      restApiId: t.apiId,
      resourceId: t.paymentsResourceId,
      httpMethod: "GET",
      pathWithQueryString: `/payments/checkout/sessions/${sessionId}`,
      headers: { Authorization: `Bearer ${t.token}` },
    }),
  );
  show(`← HTTP ${result.status} · ${result.latency} ms`, JSON.parse(result.body ?? "{}"));
}

/** What the local demo page does when the customer clicks "Pay" on the simulated checkout. */
async function simulatePayment(t: Target, sessionId: string): Promise<void> {
  await dynamo.send(
    new UpdateItemCommand({
      TableName: t.outputs.TableName,
      Key: { pk: { S: `PAYMENT#${sessionId}` }, sk: { S: "STATE" } },
      UpdateExpression: "SET #s = :paid, paidAt = :now",
      ConditionExpression: "attribute_exists(pk)",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":paid": { S: "paid" }, ":now": { S: new Date().toISOString() } },
    }),
  );
  console.log(`\n✔ Simulated checkout paid (what the demo page does when the customer pays)`);
}

async function warm(t: Target): Promise<void> {
  const { status, latencyMs } = await mcp(t, "tools/list", {});
  console.log(`tools/list → HTTP ${status} in ${latencyMs} ms (Lambda is warm)`);
}

async function goldenPath(t: Target): Promise<void> {
  const conversation = `playground_${randomUUID().slice(0, 8)}`;
  const daniel = { conversation_id: conversation, account_id: "VR-1001", channel: "web" };

  heading("1. MCP handshake and tool discovery");
  const init = await mcp(t, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "playground", version: "1.0.0" } });
  const server = (init.body["result"] as { serverInfo?: Json } | undefined)?.serverInfo;
  console.log(`initialize → HTTP ${init.status} · ${init.latencyMs} ms · server ${JSON.stringify(server)}`);
  const list = await mcp(t, "tools/list", {});
  const tools = ((list.body["result"] as { tools?: Array<{ name: string; annotations?: Json }> } | undefined)?.tools ?? []).map((x) => ({
    name: x.name,
    readOnly: x.annotations?.["readOnlyHint"] ?? false,
  }));
  show(`tools/list → HTTP ${list.status} · ${list.latencyMs} ms`, tools);

  heading("2. Daniel gives a wrong date of birth: nothing is disclosed");
  await tool(t, "verify_identity", { date_of_birth: "1988-04-21", zip_code: "33130" }, daniel);

  heading("3. Correct identity: profile facts and the offers the mandate allows");
  await tool(t, "verify_identity", { date_of_birth: "1988-04-12", zip_code: "33130" }, daniel);

  heading("4. Agent tries $30 today: below the mandate minimum, the backend refuses");
  await tool(t, "create_payment_arrangement", { plan_type: "payment_plan", first_payment_usd: 30 }, daniel);

  heading("5. Agent tries 25% off a plan: above the creditor's limit, the backend refuses");
  await tool(t, "create_payment_arrangement", { plan_type: "discounted_plan", first_payment_usd: 40, installment_usd: 50, discount_pct: 25 }, daniel);

  heading("6. Customer agrees: 20% off if every payment is on time, $40 today and $50 every other Friday (emailed)");
  const plan = await tool(
    t,
    "create_payment_arrangement",
    { plan_type: "discounted_plan", first_payment_usd: 40, installment_usd: 50, discount_pct: 20 },
    daniel,
  );
  const sessionId = (plan["_state"] as { payment_session_id?: string } | undefined)?.payment_session_id;
  if (!sessionId) throw new Error("No payment session was created");

  heading("7. Agent checks the payment before and after the customer pays");
  await paymentStatus(t, sessionId);
  await simulatePayment(t, sessionId);
  await paymentStatus(t, sessionId);

  heading("8. Customer asks to talk to Northbank: internal playbook (Bedrock)");
  await tool(t, "search_client_playbook", { question: "The customer wants to talk to Northbank directly" }, daniel);

  heading("9. Guardrails on another call: a dispute pauses collection");
  const other = { ...daniel, conversation_id: `${conversation}_b` };
  await tool(t, "verify_identity", { date_of_birth: "1988-04-12", zip_code: "33130" }, other);
  await tool(t, "escalate_to_specialist", { reason: "dispute", summary: "Customer says the balance is not his." }, other);
  await tool(t, "create_payment_arrangement", { plan_type: "payment_plan", first_payment_usd: 40 }, other);

  heading("10. Other profiles: different facts for the agent to choose a strategy from");
  for (const [accountId, dob, zip] of [
    ["VR-1002", "1984-09-23", "30309"],
    ["VR-1003", "1979-01-30", "60614"],
  ] as const) {
    const meta = { conversation_id: `${conversation}_${accountId}`, account_id: accountId, channel: "web" };
    const result = await toolQuiet(t, "verify_identity", { date_of_birth: dob, zip_code: zip }, meta);
    show(`${accountId}`, { profile: result["profile"], allowed_offers: result["allowed_offers"] });
  }
}

async function toolQuiet(t: Target, name: string, args: Json, meta: Json): Promise<Json> {
  const { body } = await mcp(t, "tools/call", { name, arguments: args, _meta: meta });
  const result = (body["result"] ?? {}) as { content?: Array<{ text?: string }> };
  return JSON.parse(result.content?.[0]?.text ?? "{}") as Json;
}

async function main(): Promise<void> {
  loadDotEnv();
  const t = await target();
  if (process.argv[2] === "warm") await warm(t);
  else await goldenPath(t);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
