import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import type { APIGatewayProxyEvent } from "aws-lambda";
import { describe, expect, it } from "vitest";
import { MemoryEmailSender } from "../adapters/email.js";
import { MockPaymentProvider } from "../adapters/payments.js";
import { simulatedSystems } from "../adapters/systems.js";
import { CollectionsService } from "../app/collections-service.js";
import { PostCallService } from "../app/post-call.js";
import { signElevenLabsWebhook } from "../http/webhook-signature.js";
import { MemoryStore } from "../store/memory-store.js";
import { createApiHandler } from "./api-app.js";

const TOKEN = "t".repeat(48);
const META = { conversation_id: "conv_mcp_1", account_id: "VR-1001", channel: "web" };

function setup(): (event: APIGatewayProxyEvent) => ReturnType<ReturnType<typeof createApiHandler>> {
  const store = new MemoryStore();
  const service = new CollectionsService({
    systems: simulatedSystems(),
    store,
    payments: new MockPaymentProvider(store, "http://127.0.0.1:4173"),
    playbooks: { search: async () => [] },
    email: new MemoryEmailSender(),
    now: () => new Date("2026-11-11T15:00:00Z"),
  });
  return createApiHandler({ service, apiToken: TOKEN });
}

const WEBHOOK_SECRET = "wsec_" + "w".repeat(40);
const AGENT_ID = "agent_sofia_test";
const NOW = new Date("2026-11-11T15:00:00Z");

function setupWithWebhook(
  secrets: { cached?: string; fresh?: string } = { cached: WEBHOOK_SECRET },
): { handle: ReturnType<typeof createApiHandler>; store: MemoryStore } {
  const store = new MemoryStore();
  const systems = simulatedSystems(store);
  const service = new CollectionsService({
    systems,
    store,
    payments: new MockPaymentProvider(store, "http://127.0.0.1:4173"),
    playbooks: { search: async () => [] },
    email: new MemoryEmailSender(),
    now: () => NOW,
  });
  const postCall = new PostCallService({ store, core: systems.core, agentId: AGENT_ID, now: () => NOW });
  const handle = createApiHandler({
    service,
    apiToken: TOKEN,
    postCall,
    ...(secrets.cached ? { webhookSecret: secrets.cached } : {}),
    ...(secrets.fresh ? { refreshWebhookSecret: async () => secrets.fresh } : {}),
    now: () => NOW,
  });
  return { handle, store };
}

function postCallBody(conversationId: string): string {
  return JSON.stringify({
    type: "post_call_transcription",
    event_timestamp: Math.floor(NOW.getTime() / 1000),
    data: {
      agent_id: AGENT_ID,
      conversation_id: conversationId,
      status: "done",
      user_id: "VR-1001",
      metadata: { start_time_unix_secs: Math.floor(NOW.getTime() / 1000) - 300, call_duration_secs: 136, cost: 2462 },
      analysis: {
        call_successful: "success",
        transcript_summary: "Daniel agreed to a discounted plan and paid $40.",
        data_collection_results: {
          strategy_chosen: { data_collection_id: "strategy_chosen", value: "rebuild_commitment", rationale: "..." },
          call_outcome: { data_collection_id: "call_outcome", value: "arrangement_paid", rationale: "..." },
          hardship_mentioned: { data_collection_id: "hardship_mentioned", value: false, rationale: "..." },
        },
      },
      conversation_initiation_client_data: { dynamic_variables: { account_id: "VR-1001", system__conversation_id: conversationId } },
    },
  });
}

function webhook(body: string, secret: string = WEBHOOK_SECRET): APIGatewayProxyEvent {
  const signature = signElevenLabsWebhook(body, secret, Math.floor(NOW.getTime() / 1000));
  return event({
    resource: "/webhooks/elevenlabs",
    path: "/webhooks/elevenlabs",
    headers: { "Content-Type": "application/json", "ElevenLabs-Signature": signature },
    body,
  });
}

function event(overrides: Partial<APIGatewayProxyEvent>): APIGatewayProxyEvent {
  return {
    httpMethod: "POST",
    path: "/mcp",
    resource: "/mcp",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "mcp-protocol-version": LATEST_PROTOCOL_VERSION,
    },
    multiValueHeaders: {},
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    pathParameters: null,
    stageVariables: null,
    body: null,
    isBase64Encoded: false,
    requestContext: { requestId: "req-1", domainName: "api.test" } as APIGatewayProxyEvent["requestContext"],
    ...overrides,
  };
}

function rpc(id: number, method: string, params: Record<string, unknown>): Partial<APIGatewayProxyEvent> {
  return { body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) };
}

describe("API handler", () => {
  it("should reject requests without the shared token", async () => {
    const handle = setup();
    const result = await handle(event({ headers: { "Content-Type": "application/json" }, ...rpc(1, "tools/list", {}) }));
    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body)).toMatchObject({ error: { code: "unauthorized", requestId: "req-1" } });
  });

  it("should answer the MCP initialize handshake", async () => {
    const handle = setup();
    const result = await handle(
      event(rpc(1, "initialize", { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } })),
    );
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).result.serverInfo.name).toBe("vela-collections");
  });

  it("should list the collections tools", async () => {
    const handle = setup();
    const result = await handle(event(rpc(2, "tools/list", {})));
    const names = JSON.parse(result.body).result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(["verify_identity", "create_payment_arrangement", "escalate_to_specialist", "search_client_playbook"]);
  });

  it("should run a tool with the call context taken from _meta", async () => {
    const handle = setup();
    const result = await handle(
      event(rpc(3, "tools/call", { name: "verify_identity", arguments: { date_of_birth: "1988-04-12", zip_code: "33130" }, _meta: META })),
    );
    const body = JSON.parse(result.body);
    expect(body.result.isError).toBeUndefined();
    // The LLM reads the text view; workflow state goes only in structuredContent.
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({ verified: true, profile: { broken_promises_last_30_days: 2 } });
    expect(body.result.structuredContent).toEqual({ verified: true, collection_on_hold: false });
  });

  it("should return a tool error the agent can read when the call context is missing", async () => {
    const handle = setup();
    const result = await handle(
      event(rpc(4, "tools/call", { name: "verify_identity", arguments: { date_of_birth: "1988-04-12", zip_code: "33130" } })),
    );
    const body = JSON.parse(result.body);
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("missing_context");
  });

  it("should refuse non-POST MCP requests because the server is stateless", async () => {
    const handle = setup();
    const result = await handle(event({ httpMethod: "GET" }));
    expect(result.statusCode).toBe(405);
  });

  it("should write a signed post-call webhook back to the CRM once, and show the plan on the next call", async () => {
    const { handle, store } = setupWithWebhook();
    const conversation = "conv_demo000000042";
    const meta = { ...META, conversation_id: conversation };
    await handle(event(rpc(10, "tools/call", { name: "verify_identity", arguments: { date_of_birth: "1988-04-12", zip_code: "33130" }, _meta: meta })));
    await handle(
      event(
        rpc(11, "tools/call", {
          name: "create_payment_arrangement",
          arguments: { plan_type: "discounted_plan", first_payment_usd: 40, installment_usd: 50, discount_pct: 20 },
          _meta: meta,
        }),
      ),
    );

    // The customer pays on the checkout page, which updates the payment record (not the call session).
    const session = (await store.getSession(conversation))!;
    const payment = (await store.getMockPayment(session.payment!.sessionId))!;
    await store.saveMockPayment({ ...payment, status: "paid", paidAt: NOW.toISOString() });

    const first = await handle(webhook(postCallBody(conversation)));
    const retry = await handle(webhook(postCallBody(conversation)));

    expect(first.statusCode).toBe(200);
    expect(JSON.parse(first.body)).toMatchObject({ status: "recorded", accountId: "VR-1001", outcome: "arrangement" });
    expect(JSON.parse(retry.body)).toMatchObject({ status: "duplicate" });
    const records = await store.listCallRecords("VR-1001");
    expect(records).toHaveLength(1);
    expect(records[0]!.payment).toEqual({ amountCents: 4_000, status: "paid" });

    const nextCall = { ...META, conversation_id: "conv_demo000000043" };
    const verified = await handle(
      event(rpc(12, "tools/call", { name: "verify_identity", arguments: { date_of_birth: "1988-04-12", zip_code: "33130" }, _meta: nextCall })),
    );
    expect(JSON.parse(JSON.parse(verified.body).result.content[0].text).profile.active_arrangement).toMatch(/^PA-\d{6}, a discounted plan agreed today/);
    const second = await handle(
      event(rpc(13, "tools/call", { name: "create_payment_arrangement", arguments: { plan_type: "payment_plan", first_payment_usd: 40 }, _meta: nextCall })),
    );
    expect(JSON.parse(second.body).result.content[0].text).toContain("arrangement_exists");
  });

  it("should reject post-call webhooks without a valid signature and never ask for the bearer token", async () => {
    const { handle } = setupWithWebhook();
    const body = postCallBody("conv_demo000000044");

    const unsigned = await handle(event({ resource: "/webhooks/elevenlabs", path: "/webhooks/elevenlabs", headers: { "Content-Type": "application/json" }, body }));
    const forged = await handle(webhook(body, "some-other-secret-of-enough-length"));

    expect(unsigned.statusCode).toBe(401);
    expect(forged.statusCode).toBe(401);
    expect(JSON.parse(forged.body)).toMatchObject({ error: { code: "invalid_signature" } });
  });

  it("should re-read the secret once when the cached copy is missing or was rotated", async () => {
    const rotated = setupWithWebhook({ cached: "an-old-secret-of-enough-length", fresh: WEBHOOK_SECRET });
    const created = setupWithWebhook({ fresh: WEBHOOK_SECRET });
    const missing = setupWithWebhook({});

    expect((await rotated.handle(webhook(postCallBody("conv_demo000000047")))).statusCode).toBe(200);
    expect((await created.handle(webhook(postCallBody("conv_demo000000048")))).statusCode).toBe(200);
    expect((await missing.handle(webhook(postCallBody("conv_demo000000049")))).statusCode).toBe(503);
  });

  it("should ignore webhooks for other agents and answer 503 while the webhook secret is missing", async () => {
    const { handle } = setupWithWebhook();
    const other = JSON.parse(postCallBody("conv_demo000000045")) as { data: { agent_id: string } };
    other.data.agent_id = "agent_someone_else";

    const ignored = await handle(webhook(JSON.stringify(other)));
    const unconfigured = await setup()(webhook(postCallBody("conv_demo000000046")));

    expect(JSON.parse(ignored.body)).toMatchObject({ status: "ignored", reason: "other agent" });
    expect(unconfigured.statusCode).toBe(503);
  });

  it("should validate the payment session id on the status route", async () => {
    const handle = setup();
    const result = await handle(
      event({ httpMethod: "GET", resource: "/payments/checkout/sessions/{sessionId}", path: "/payments/checkout/sessions/x", pathParameters: { sessionId: "../etc" } }),
    );
    expect(result.statusCode).toBe(400);
  });
});
