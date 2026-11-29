import { z } from "zod";
import type { CoreClient } from "../adapters/systems.js";
import { AGENCY } from "../domain/agency.js";
import { buildCallRecord, type CallAnalysis } from "../domain/call-log.js";
import { todayIn } from "../domain/dates.js";
import { log } from "../logger.js";
import type { Store } from "../store/store.js";

/**
 * Post-call webhook: after ElevenLabs finishes analyzing a call, the outcome goes back to the CRM, so the contact
 * strategy and the next call see it. This closes the loop: prioritize → converse → act → learn.
 */
const ACCOUNT_ID = /^VR-\d{4}$/;
const STRATEGIES = new Set(["rebuild_commitment", "quick_settlement", "hardship_support", "compliance_hold"]);
const OUTCOMES = new Set([
  "arrangement_paid",
  "arrangement_unpaid",
  "escalated",
  "wrong_party",
  "verification_failed",
  "refused",
  "callback_requested",
  "other",
]);

const DataCollection = z.record(z.string(), z.object({ value: z.unknown().optional() }));

export const PostCallPayload = z.object({
  type: z.string(),
  data: z.object({
    agent_id: z.string(),
    conversation_id: z.string().regex(/^conv_[A-Za-z0-9]{10,64}$/),
    metadata: z.object({
      start_time_unix_secs: z.number().int().positive(),
      call_duration_secs: z.number().nonnegative().optional(),
    }),
    analysis: z
      .object({
        transcript_summary: z.string().nullish(),
        data_collection_results: DataCollection.nullish(),
      })
      .nullish(),
    conversation_initiation_client_data: z.object({ dynamic_variables: z.record(z.string(), z.unknown()).nullish() }).nullish(),
  }),
});
export type PostCallPayload = z.infer<typeof PostCallPayload>;

export type PostCallResult =
  | { status: "recorded" | "duplicate"; conversationId: string; accountId: string; outcome: string }
  | { status: "ignored"; reason: string; conversationId?: string };

export interface PostCallDeps {
  store: Pick<Store, "getSession" | "getMockPayment" | "saveCallRecord">;
  core: CoreClient;
  /** When set, webhooks for other agents in the workspace are ignored. */
  agentId?: string;
  now?: () => Date;
}

function text(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, limit) : undefined;
}

function readAnalysis(payload: PostCallPayload): CallAnalysis {
  const analysis = payload.data.analysis;
  const values = analysis?.data_collection_results ?? {};
  const value = (key: string): unknown => values[key]?.value;
  const strategy = value("strategy_chosen");
  const outcome = value("call_outcome");
  const hardship = value("hardship_mentioned");
  const result: CallAnalysis = {};
  if (typeof strategy === "string" && STRATEGIES.has(strategy)) result.strategy = strategy;
  if (typeof outcome === "string" && OUTCOMES.has(outcome)) result.callOutcome = outcome;
  if (typeof hardship === "boolean") result.hardshipMentioned = hardship;
  const summary = text(analysis?.transcript_summary, 600);
  if (summary) result.summary = summary;
  const reason = text(value("broken_promise_reason"), 300);
  if (reason) result.brokenPromiseReason = reason;
  return result;
}

export class PostCallService {
  private readonly now: () => Date;

  constructor(private readonly deps: PostCallDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async record(payload: PostCallPayload): Promise<PostCallResult> {
    const { data } = payload;
    const conversationId = data.conversation_id;
    if (payload.type !== "post_call_transcription") return { status: "ignored", reason: `event ${payload.type}`, conversationId };
    if (this.deps.agentId && data.agent_id !== this.deps.agentId) return { status: "ignored", reason: "other agent", conversationId };

    // The account comes from Vela's own call state when the tools ran; otherwise from the call variables.
    const session = await this.deps.store.getSession(conversationId);
    const variable = data.conversation_initiation_client_data?.dynamic_variables?.["account_id"];
    const accountId = session?.accountId ?? (typeof variable === "string" ? variable.trim().toUpperCase() : undefined);
    if (!accountId || !ACCOUNT_ID.test(accountId)) return { status: "ignored", reason: "no account", conversationId };
    const startedAt = new Date(data.metadata.start_time_unix_secs * 1000);
    const date = todayIn(AGENCY.timeZone, startedAt);
    if (!(await this.deps.core.getAccount(accountId, date))) return { status: "ignored", reason: "unknown account", conversationId };

    // The checkout updates the payment record, not the call session: read the payment's current status.
    if (session?.payment?.provider === "mock") {
      const payment = await this.deps.store.getMockPayment(session.payment.sessionId);
      if (payment) session.payment = { ...session.payment, status: payment.status };
    }
    const record = buildCallRecord({
      accountId,
      conversationId,
      startedAt,
      date,
      ...(data.metadata.call_duration_secs !== undefined ? { durationSecs: data.metadata.call_duration_secs } : {}),
      ...(session ? { session } : {}),
      analysis: readAnalysis(payload),
      recordedAt: this.now(),
    });
    const saved = await this.deps.store.saveCallRecord(record);
    log("info", saved ? "Call written back to the CRM" : "Call already in the CRM", { conversationId, accountId, outcome: record.outcome });
    return { status: saved ? "recorded" : "duplicate", conversationId, accountId, outcome: record.outcome };
  }
}
