/**
 * Post-deploy checks. First verifies denial (no token must be rejected), then the happy path.
 * From an IP outside the allowlist every request must get the resource policy's 403: that is the expected
 * result, and it proves the network gate is in place. Deploy with -c operatorCidrs=<your-ip>/32 to also
 * exercise the MCP server from this machine.
 */
import { loadDotEnv, readStackOutputs } from "./lib/env.js";
import { readSecretJson } from "./lib/secret.js";

const HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

async function post(url: string, body: unknown, token?: string): Promise<{ status: number; text: string }> {
  const response = await fetch(url, {
    method: "POST",
    headers: token ? { ...HEADERS, authorization: `Bearer ${token}` } : HEADERS,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: response.status, text: await response.text() };
}

async function main(): Promise<void> {
  loadDotEnv();
  const { McpUrl, SecretArn } = readStackOutputs();
  if (!McpUrl.startsWith("https://")) throw new Error(`MCP URL is not HTTPS: ${McpUrl}`);
  const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

  const anonymous = await post(McpUrl, listTools);
  if (anonymous.status === 403 && anonymous.text.includes("not authorized to perform: execute-api:Invoke")) {
    console.log("PASS network gate: this IP is outside the allowlist and the API Gateway resource policy denied it (403).");
    console.log("Skipping token checks: they need an allowlisted IP (-c operatorCidrs=<your-ip>/32).");
    return;
  }
  if (anonymous.status !== 401) throw new Error(`FAIL: request without token returned ${anonymous.status}: ${anonymous.text.slice(0, 200)}`);
  console.log("PASS token gate: request without token was rejected with 401.");

  const { apiToken } = await readSecretJson(SecretArn);
  const listed = await post(McpUrl, listTools, apiToken);
  if (listed.status !== 200) throw new Error(`FAIL: tools/list returned ${listed.status}: ${listed.text.slice(0, 200)}`);
  const tools = (JSON.parse(listed.text) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
  console.log(`PASS MCP tools/list: ${tools.join(", ")}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
