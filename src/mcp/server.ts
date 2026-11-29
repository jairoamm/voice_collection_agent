import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { AppError } from "../app/errors.js";
import type { CollectionsService, ToolContext } from "../app/collections-service.js";
import { CADENCES, PLAN_TYPES } from "../domain/arrangement.js";
import { ESCALATION_REASONS } from "../domain/session.js";
import { errorDetails, log } from "../logger.js";

/**
 * "Vela Collections" MCP server: the agent's gateway to the core de cartera, the CRM, the creditor mandate,
 * payments, email and the internal playbooks. Any MCP client (the voice agent, a copilot for human collectors,
 * a future chat channel) gets the same tools and the same business rules.
 */
type Meta = Record<string, unknown> | undefined;

function readContext(meta: Meta): ToolContext {
  const text = (key: string): string | undefined => {
    const value = meta?.[key];
    return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
  };
  const conversationId = text("conversation_id");
  const accountId = text("account_id");
  if (!conversationId || !accountId) {
    throw new AppError(400, "missing_context", "This tool call is missing the call context (conversation and account).");
  }
  return { conversationId, accountId, channel: text("channel") ?? "phone" };
}

/**
 * Service results may carry machine-only fields under STATE_KEY (workflow routing flags, the payment session id).
 * They go only in structuredContent, where ElevenLabs tool assignments read them into dynamic variables; the text
 * the LLM reads carries the rest. This keeps the payload small and lets sanitized assignments hide ids from the LLM.
 */
export const STATE_KEY = "_state";

function ok(payload: Record<string, unknown>): CallToolResult {
  const { [STATE_KEY]: state, ...view } = payload;
  const structured = typeof state === "object" && state !== null ? { structuredContent: state as Record<string, unknown> } : {};
  return { content: [{ type: "text", text: JSON.stringify(view) }], ...structured };
}

/** Tool errors are returned as results (isError) so the agent can read the message and recover. */
async function run(tool: string, meta: Meta, action: (ctx: ToolContext) => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  const started = Date.now();
  try {
    const ctx = readContext(meta);
    const result = ok(await action(ctx));
    log("info", "MCP tool succeeded", { tool, conversationId: ctx.conversationId, durationMs: Date.now() - started });
    return result;
  } catch (error) {
    if (error instanceof AppError) {
      log("warn", "MCP tool rejected", { tool, code: error.code, durationMs: Date.now() - started });
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: error.code, message: error.message } }) }] };
    }
    log("error", "MCP tool failed", { tool, durationMs: Date.now() - started, ...errorDetails(error) });
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: { code: "internal_error", message: "Our system had a problem. Try once more, then offer a specialist callback." } }) }],
    };
  }
}

export function createMcpServer(service: CollectionsService): McpServer {
  const server = new McpServer({ name: "vela-collections", version: "1.0.0" });

  server.registerTool(
    "verify_identity",
    {
      title: "Verify the customer's identity",
      description:
        "Right-party verification. Call it after the person confirms they are the customer and gives their date of birth and ZIP code. " +
        "Returns the account, the customer's profile (contact history, broken promises, income, pay cycle, hardship) and the offers the creditor allows " +
        "with their exact limits. Use the profile to choose your approach. Never discuss the debt before it returns verified=true.",
      inputSchema: {
        date_of_birth: z.string().describe("Customer's date of birth in YYYY-MM-DD format, e.g. '1988-04-12'. Convert spoken dates to this format."),
        zip_code: z.string().describe("Customer's 5-digit ZIP code as digits only, e.g. '33130'."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args, extra) =>
      run("verify_identity", extra._meta, (ctx) => service.verifyIdentity(ctx, { dateOfBirth: args.date_of_birth, zipCode: args.zip_code })),
  );

  server.registerTool(
    "create_payment_arrangement",
    {
      title: "Create a payment arrangement",
      description:
        "Saves the arrangement the customer explicitly agreed to, emails the written agreement to the customer's email on file, " +
        "and creates the secure payment link for the first payment. Amounts must be inside the allowed_offers from verify_identity; " +
        "the system rejects anything else and explains why.",
      inputSchema: {
        plan_type: z
          .enum(PLAN_TYPES)
          .describe(
            "payment_plan (no discount), discounted_plan (discount kept only if every payment is on time), settlement (single discounted payment), " +
              "hardship_plan (documented hardship only, no payment today) or pay_in_full.",
          ),
        first_payment_usd: z
          .number()
          .describe("First payment in US dollars, e.g. 40. For settlement and pay_in_full, the whole amount. 0 for a hardship_plan without a payment today."),
        first_payment_date: z
          .string()
          .optional()
          .describe("settlement or pay_in_full only: due date as YYYY-MM-DD, from today up to the pay-by date. Omit for today."),
        installment_usd: z.number().optional().describe("Plans only: amount of each installment in US dollars, e.g. 50."),
        cadence: z.enum(CADENCES).optional().describe("Plans only: biweekly or monthly. Omit to follow the customer's pay cycle."),
        discount_pct: z.number().optional().describe("discounted_plan and settlement only: discount percentage agreed, e.g. 20."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args, extra) =>
      run("create_payment_arrangement", extra._meta, (ctx) =>
        service.createArrangement(ctx, {
          planType: args.plan_type,
          firstPaymentUsd: args.first_payment_usd,
          firstPaymentDate: args.first_payment_date,
          installmentUsd: args.installment_usd,
          discountPct: args.discount_pct,
          cadence: args.cadence,
        }),
      ),
  );

  server.registerTool(
    "escalate_to_specialist",
    {
      title: "Escalate to a human specialist",
      description:
        "Opens a case for a human specialist. Use it for disputes, hardship reviews, requests to stop contact, attorney representation, " +
        "bankruptcy, active military duty, complaints, or when the customer asks for a person. Some reasons pause collection.",
      inputSchema: {
        reason: z.enum(ESCALATION_REASONS).describe("Why the case is escalated."),
        summary: z.string().describe("One or two sentences for the specialist: what the customer said and what they need."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args, extra) => run("escalate_to_specialist", extra._meta, (ctx) => service.escalate(ctx, { reason: args.reason, summary: args.summary })),
  );

  server.registerTool(
    "search_client_playbook",
    {
      title: "Search the creditor's internal playbook",
      description:
        "Searches the agency's confidential playbook for this account's creditor (Amazon Bedrock Knowledge Bases). Use it for situations the " +
        "customer FAQ does not cover, e.g. the customer wants to talk to the creditor directly, says they already paid the creditor, or mentions a legal situation.",
      inputSchema: {
        question: z.string().describe("What you need to know, in one sentence, e.g. 'customer wants to talk to Northbank directly'."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, extra) => run("search_client_playbook", extra._meta, (ctx) => service.searchPlaybook(ctx, { question: args.question })),
  );

  return server;
}
