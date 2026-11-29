import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { AppError } from "../app/errors.js";
import type { CollectionsService } from "../app/collections-service.js";
import { PostCallPayload, type PostCallService } from "../app/post-call.js";
import { isAuthorized } from "../http/auth.js";
import { SIGNATURE_HEADER, verifyElevenLabsSignature } from "../http/webhook-signature.js";
import { errorDetails, log } from "../logger.js";
import { createMcpServer } from "../mcp/server.js";
import { errorResponse, json, lowerCaseHeaders } from "./http.js";

const SESSION_ID = /^cs_(?:mock|test|live)_[A-Za-z0-9_-]{10,200}$/;

export interface ApiDeps {
  service: CollectionsService;
  apiToken: string;
  /** Post-call webhook: writes each call's outcome back to the CRM. */
  postCall?: PostCallService;
  /** HMAC secret ElevenLabs generated for the post-call webhook. Without it the webhook route rejects everything. */
  webhookSecret?: string;
  /** Re-reads the secret, bypassing the cache, when the cached one is missing or does not match. */
  refreshWebhookSecret?: () => Promise<string | undefined>;
  now?: () => Date;
}

export const POST_CALL_WEBHOOK_RESOURCE = "/webhooks/elevenlabs";

function rawBody(event: APIGatewayProxyEvent): string {
  if (!event.body) return "";
  return event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
}

/**
 * ElevenLabs post-call webhook. Authenticated by its HMAC signature (it carries no bearer token). 4xx answers are not
 * retried by ElevenLabs; 5xx answers are, so a missing secret during a rotation returns 503.
 */
async function handlePostCall(event: APIGatewayProxyEvent, deps: ApiDeps, headers: Record<string, string>, requestId: string): Promise<APIGatewayProxyResult> {
  if (event.httpMethod.toUpperCase() !== "POST") return errorResponse(405, "method_not_allowed", "Use POST.", requestId);
  if (!deps.postCall) {
    log("error", "Post-call webhook received but not configured", { requestId });
    return errorResponse(503, "webhook_not_configured", "The post-call webhook is not configured yet.", requestId);
  }
  const body = rawBody(event);
  const now = (deps.now ?? (() => new Date()))();
  let check = verifyElevenLabsSignature(body, headers[SIGNATURE_HEADER], deps.webhookSecret, now);
  if (!check.valid && (check.reason === "no_secret" || check.reason === "bad_signature") && deps.refreshWebhookSecret) {
    // A deploy may have created or rotated the secret after this instance cached it: check once more with a fresh copy.
    check = verifyElevenLabsSignature(body, headers[SIGNATURE_HEADER], await deps.refreshWebhookSecret(), now);
  }
  if (!check.valid && check.reason === "no_secret") {
    log("error", "Post-call webhook received but its secret is not configured", { requestId });
    return errorResponse(503, "webhook_not_configured", "The post-call webhook is not configured yet.", requestId);
  }
  if (!check.valid) {
    log("warn", "Post-call webhook rejected", { requestId, reason: check.reason });
    return errorResponse(401, "invalid_signature", "Missing or invalid webhook signature.", requestId);
  }
  let payload: PostCallPayload;
  try {
    payload = PostCallPayload.parse(JSON.parse(body));
  } catch {
    log("warn", "Post-call webhook payload not understood", { requestId });
    return errorResponse(400, "invalid_payload", "Unexpected webhook payload.", requestId);
  }
  return json(200, await deps.postCall.record(payload));
}

/** Stateless MCP over Streamable HTTP: one server and transport per request, plain JSON responses. */
async function handleMcp(event: APIGatewayProxyEvent, service: CollectionsService, headers: Record<string, string>): Promise<APIGatewayProxyResult> {
  const server = createMcpServer(service);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const body = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body) : undefined;
    const request = new Request(`https://${event.requestContext.domainName ?? "localhost"}${event.path}`, {
      method: "POST",
      headers,
      body,
    });
    const response = await transport.handleRequest(request);
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });
    return { statusCode: response.status, headers: responseHeaders, body: await response.text() };
  } finally {
    await server.close();
  }
}

export function createApiHandler(deps: ApiDeps): (event: APIGatewayProxyEvent) => Promise<APIGatewayProxyResult> {
  return async (event) => {
    const requestId = event.requestContext.requestId;
    const headers = lowerCaseHeaders(event.headers);
    const method = event.httpMethod.toUpperCase();
    try {
      if (event.resource === POST_CALL_WEBHOOK_RESOURCE) return await handlePostCall(event, deps, headers, requestId);
      // Network access is already limited to ElevenLabs' egress IPs by the API Gateway resource policy;
      // the token is the second, independent check.
      if (!isAuthorized(headers["authorization"], deps.apiToken)) {
        return errorResponse(401, "unauthorized", "Missing or invalid credentials.", requestId);
      }
      if (event.resource === "/mcp") {
        if (method !== "POST") return errorResponse(405, "method_not_allowed", "This MCP server is stateless; use POST.", requestId);
        return await handleMcp(event, deps.service, headers);
      }
      if (event.resource === "/payments/checkout/sessions/{sessionId}" && method === "GET") {
        const sessionId = event.pathParameters?.["sessionId"] ?? "";
        if (!SESSION_ID.test(sessionId)) return errorResponse(400, "invalid_session_id", "Malformed payment session id.", requestId);
        return json(200, await deps.service.mockPaymentStatus(sessionId));
      }
      return errorResponse(404, "not_found", "Route not found.", requestId);
    } catch (error) {
      if (error instanceof AppError) return errorResponse(error.status, error.code, error.message, requestId);
      log("error", "Unhandled API error", { requestId, resource: event.resource, ...errorDetails(error) });
      return errorResponse(500, "internal_error", "Something went wrong on our side.", requestId);
    }
  };
}
