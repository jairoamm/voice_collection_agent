import { SESv2Client } from "@aws-sdk/client-sesv2";
import type { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from "aws-lambda";
import { SesEmailSender } from "../adapters/email.js";
import { MockPaymentProvider, StripePaymentProvider } from "../adapters/payments.js";
import { BedrockPlaybookSearch } from "../adapters/playbook.js";
import { simulatedSystems } from "../adapters/systems.js";
import { CollectionsService } from "../app/collections-service.js";
import { PostCallService } from "../app/post-call.js";
import { errorDetails, log } from "../logger.js";
import { DynamoStore } from "../store/dynamo-store.js";
import { createApiHandler } from "./api-app.js";
import { loadSecrets, requireEnv } from "./config.js";
import { errorResponse } from "./http.js";

const store = new DynamoStore(requireEnv("TABLE_NAME"));
const playbooks = new BedrockPlaybookSearch(requireEnv("KNOWLEDGE_BASE_ID"));
const demoPageBaseUrl = requireEnv("DEMO_PAGE_BASE_URL");
/** At most one forced secret refresh per instance every 30 seconds, whatever the webhook traffic. */
const WEBHOOK_SECRET_REFRESH_MS = 30_000;
let lastWebhookSecretRefresh = 0;

async function refreshWebhookSecret(): Promise<string | undefined> {
  const force = Date.now() - lastWebhookSecretRefresh > WEBHOOK_SECRET_REFRESH_MS;
  if (force) lastWebhookSecretRefresh = Date.now();
  return (await loadSecrets({ refresh: force })).elevenLabsWebhookSecret;
}

// Demo: SES sandbox, so every customer email is redirected to the single verified demo inbox.
const email = new SesEmailSender(new SESv2Client({}), requireEnv("EMAIL_FROM"), process.env["EMAIL_REDIRECT_TO"] || undefined);

/**
 * Lambda entry point behind the REST API: /mcp (MCP server), /payments (simulated checkout status) and
 * /webhooks/elevenlabs (post-call webhook that writes the outcome back to the CRM).
 */
export async function handler(event: APIGatewayProxyEvent, context: Context): Promise<APIGatewayProxyResult> {
  const started = Date.now();
  let result: APIGatewayProxyResult;
  try {
    const secrets = await loadSecrets();
    const payments = secrets.stripeSecretKey
      ? new StripePaymentProvider(secrets.stripeSecretKey, demoPageBaseUrl)
      : new MockPaymentProvider(store, demoPageBaseUrl);
    // The CRM reads the call log, so a later call sees what earlier calls agreed.
    const systems = simulatedSystems(store);
    const service = new CollectionsService({ systems, store, payments, playbooks, email });
    const postCall = new PostCallService({ store, core: systems.core, agentId: secrets.elevenLabsAgentId });
    result = await createApiHandler({
      service,
      apiToken: secrets.apiToken,
      postCall,
      webhookSecret: secrets.elevenLabsWebhookSecret,
      refreshWebhookSecret,
    })(event);
  } catch (error) {
    log("error", "API initialization failed", { awsRequestId: context.awsRequestId, ...errorDetails(error) });
    result = errorResponse(503, "unavailable", "The service is starting up or misconfigured. Try again shortly.", event.requestContext.requestId);
  }
  log("info", "Request completed", {
    method: event.httpMethod,
    resource: event.resource,
    status: result.statusCode,
    durationMs: Date.now() - started,
    requestId: event.requestContext.requestId,
  });
  return result;
}
