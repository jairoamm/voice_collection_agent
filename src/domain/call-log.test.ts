import { describe, expect, it } from "vitest";
import { simulatedSystems } from "../adapters/systems.js";
import { CallQueueService } from "../app/call-queue.js";
import { MemoryStore } from "../store/memory-store.js";
import type { ArrangementPlan } from "./arrangement.js";
import { applyCallRecords, buildCallRecord, type CallAnalysis } from "./call-log.js";
import { findCustomerProfile } from "./crm.js";
import { newSession, type CallSession } from "./session.js";

const TODAY = "2026-11-13"; // Friday
const STARTED = new Date("2026-11-13T15:30:00Z");
const MORNING_ET = new Date("2026-11-13T15:30:00Z");
const ANALYSIS: CallAnalysis = {
  callOutcome: "arrangement_paid",
  strategy: "rebuild_commitment",
  summary: "Daniel agreed to a discounted plan and paid $40.",
  brokenPromiseReason: "my income goes up and down",
  hardshipMentioned: false,
};

const PLAN: ArrangementPlan = {
  planType: "discounted_plan",
  balanceCents: 120_000,
  firstPayment: { dueDate: TODAY, amountCents: 4_000 },
  installments: [
    { dueDate: "2026-11-20", amountCents: 5_000 },
    { dueDate: "2026-12-04", amountCents: 5_000 },
  ],
  cadence: "biweekly",
  totalCents: 96_000,
  discountPct: 20,
  discountCents: 24_000,
  discountConditional: true,
  remainingAfterPlanCents: 0,
};

function verifiedSession(changes: Partial<CallSession> = {}): CallSession {
  const session = newSession("conv_demo000000001", "VR-1001", STARTED);
  session.verification = { status: "verified", failedAttempts: 0, verifiedAt: STARTED.toISOString() };
  return { ...session, ...changes };
}

function record(session: CallSession | undefined, analysis: CallAnalysis = ANALYSIS) {
  return buildCallRecord({
    accountId: "VR-1001",
    conversationId: "conv_demo000000001",
    startedAt: STARTED,
    date: TODAY,
    durationSecs: 136,
    ...(session ? { session } : {}),
    analysis,
    recordedAt: new Date("2026-11-13T15:35:00Z"),
  });
}

describe("buildCallRecord", () => {
  it("should take the arrangement and the payment from Vela's call state, and the strategy from the analysis", () => {
    const session = verifiedSession({
      arrangement: { ...PLAN, confirmationNumber: "PA-511309", createdAt: STARTED.toISOString(), emailedAt: STARTED.toISOString() },
      payment: { provider: "mock", sessionId: "cs_mock_x", url: "http://127.0.0.1:4173/pay/x", amountCents: 4_000, status: "paid", createdAt: STARTED.toISOString() },
    });

    expect(record(session)).toMatchObject({
      outcome: "arrangement",
      verified: true,
      strategy: "rebuild_commitment",
      arrangement: { confirmationNumber: "PA-511309", planType: "discounted_plan", payments: [{ dueDate: TODAY, amountCents: 4_000 }, {}, {}] },
      payment: { amountCents: 4_000, status: "paid" },
    });
  });

  it("should record an unverified call without the account details from the analysis", () => {
    const result = record(undefined, { ...ANALYSIS, callOutcome: "wrong_party" });

    expect(result).toMatchObject({ outcome: "wrong_party", verified: false, escalations: [] });
    expect(result).not.toHaveProperty("strategy");
    expect(result).not.toHaveProperty("brokenPromiseReason");
  });

  it("should prefer the escalation in the call state over what the analysis says", () => {
    const session = verifiedSession({ escalations: [{ caseNumber: "CS-100200", reason: "dispute", summary: "Not my debt", createdAt: STARTED.toISOString() }] });

    expect(record(session, { ...ANALYSIS, callOutcome: "refused" })).toMatchObject({ outcome: "escalated", escalations: [{ reason: "dispute", caseNumber: "CS-100200" }] });
  });
});

describe("applyCallRecords", () => {
  it("should add the call, the plan and the payment made during the call to the CRM profile", () => {
    const session = verifiedSession({
      arrangement: { ...PLAN, confirmationNumber: "PA-511309", createdAt: STARTED.toISOString() },
      payment: { provider: "mock", sessionId: "cs_mock_x", url: "u", amountCents: 4_000, status: "paid", createdAt: STARTED.toISOString() },
    });
    const profile = applyCallRecords(findCustomerProfile("VR-1001", TODAY)!, [record(session)]);

    expect(profile.contactHistory.at(-1)).toMatchObject({ date: TODAY, channel: "call", outcome: "arrangement", confirmationNumber: "PA-511309", paidCents: 4_000 });
    expect(profile.arrangement?.payments.map((p) => p.paid)).toEqual([true, false, false]);
  });

  it("should set the legal-hold flag when the customer disputed the debt on the call", () => {
    const session = verifiedSession({ escalations: [{ caseNumber: "CS-100200", reason: "dispute", summary: "", createdAt: STARTED.toISOString() }] });

    expect(applyCallRecords(findCustomerProfile("VR-1001", TODAY)!, [record(session)]).flags.disputeOpen).toBe(true);
  });
});

describe("contact strategy after a call is written back", () => {
  it("should move Daniel from first in the queue to call later once he is on a plan", async () => {
    const store = new MemoryStore();
    const queue = new CallQueueService(simulatedSystems(store));
    expect((await queue.buildQueue(MORNING_ET)).entries[0]).toMatchObject({ accountId: "VR-1001", rank: 1 });

    const session = verifiedSession({
      arrangement: { ...PLAN, confirmationNumber: "PA-511309", createdAt: STARTED.toISOString() },
      payment: { provider: "mock", sessionId: "cs_mock_x", url: "u", amountCents: 4_000, status: "paid", createdAt: STARTED.toISOString() },
    });
    await store.saveCallRecord(record(session));
    const daniel = (await queue.buildQueue(MORNING_ET)).entries.find((e) => e.accountId === "VR-1001")!;

    expect(daniel).toMatchObject({
      status: "not_now",
      rank: null,
      blockedReason: "On plan PA-511309: next payment $50.00 due Friday, November 20",
      nextAttempt: "Saturday, November 21",
    });
    expect(daniel.checks.find((c) => c.id === "recent_conversation")).toMatchObject({ passed: false, detail: "Spoke with the customer today" });
    expect(daniel.history[0]).toBe("Call today with Sofia: agreed to a discounted plan (PA-511309); paid $40.00");
  });

  it("should stop calling a customer who disputed the debt on the call", async () => {
    const store = new MemoryStore();
    const session = verifiedSession({ escalations: [{ caseNumber: "CS-100200", reason: "dispute", summary: "", createdAt: STARTED.toISOString() }] });
    await store.saveCallRecord(record(session));

    const daniel = (await new CallQueueService(simulatedSystems(store)).buildQueue(MORNING_ET)).entries.find((e) => e.accountId === "VR-1001")!;

    expect(daniel).toMatchObject({ status: "do_not_call", blockedReason: "Open dispute: no collection calls until the debt is verified" });
  });

  it("should record each conversation once when the webhook is delivered twice", async () => {
    const store = new MemoryStore();

    expect(await store.saveCallRecord(record(verifiedSession()))).toBe(true);
    expect(await store.saveCallRecord(record(verifiedSession()))).toBe(false);
    expect(await store.listCallRecords("VR-1001")).toHaveLength(1);
  });
});
