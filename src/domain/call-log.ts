import type { ArrangementPlan } from "./arrangement.js";
import type { ActiveArrangement, ComplianceFlags, ContactAttempt, ContactOutcome, CustomerProfile } from "./crm.js";
import type { IsoDate } from "./dates.js";
import type { Cents } from "./money.js";
import type { CallSession, EscalationReason, PaymentStatus } from "./session.js";

/**
 * The CRM's call log: one record per call with Sofia, written by the post-call webhook.
 *
 * Facts come from Vela's own call state (verification, arrangement, payment, escalations), which the MCP tools
 * wrote during the call. ElevenLabs' post-call analysis adds what only the conversation knows: the strategy the
 * agent chose, a summary, why earlier promises broke and whether a hardship came up.
 */
export interface CallRecord {
  accountId: string;
  conversationId: string;
  /** Call start, ISO timestamp. */
  startedAt: string;
  /** Call start in the agency's calendar. */
  date: IsoDate;
  durationSecs?: number;
  verified: boolean;
  outcome: ContactOutcome;
  arrangement?: {
    confirmationNumber: string;
    planType: string;
    totalCents: Cents;
    discountPct: number;
    payments: Array<{ dueDate: IsoDate; amountCents: Cents }>;
  };
  payment?: { amountCents: Cents; status: PaymentStatus };
  escalations: Array<{ reason: EscalationReason; caseNumber: string }>;
  strategy?: string;
  summary?: string;
  brokenPromiseReason?: string;
  hardshipMentioned?: boolean;
  recordedAt: string;
}

/** What ElevenLabs' post-call analysis extracted (data collection), already validated. */
export interface CallAnalysis {
  callOutcome?: string;
  strategy?: string;
  summary?: string;
  brokenPromiseReason?: string;
  hardshipMentioned?: boolean;
}

const FLAG_FOR_ESCALATION: Partial<Record<EscalationReason, keyof ComplianceFlags>> = {
  dispute: "disputeOpen",
  cease_contact: "ceaseRequested",
  attorney_representation: "attorneyRepresented",
  bankruptcy: "bankruptcy",
  active_military: "activeMilitary",
};

function schedule(plan: ArrangementPlan): Array<{ dueDate: IsoDate; amountCents: Cents }> {
  const payments = [...(plan.firstPayment ? [plan.firstPayment] : []), ...plan.installments];
  return payments.map(({ dueDate, amountCents }) => ({ dueDate, amountCents }));
}

/** Facts from the call state win over the analysis; the analysis only fills in what the call state cannot know. */
function outcomeFor(session: CallSession | undefined, analysis: CallAnalysis): ContactOutcome {
  if (session?.arrangement) return "arrangement";
  if (session && session.escalations.length > 0) return "escalated";
  if (session?.verification.status === "verified") {
    if (analysis.callOutcome === "refused") return "refused";
    if (analysis.callOutcome === "callback_requested") return "callback_requested";
    return "no_agreement";
  }
  if (analysis.callOutcome === "wrong_party") return "wrong_party";
  return "not_verified";
}

export function buildCallRecord(input: {
  accountId: string;
  conversationId: string;
  startedAt: Date;
  date: IsoDate;
  durationSecs?: number;
  session?: CallSession;
  analysis: CallAnalysis;
  recordedAt: Date;
}): CallRecord {
  const { session, analysis } = input;
  const verified = session?.verification.status === "verified";
  const arrangement = session?.arrangement;
  return {
    accountId: input.accountId,
    conversationId: input.conversationId,
    startedAt: input.startedAt.toISOString(),
    date: input.date,
    ...(input.durationSecs !== undefined ? { durationSecs: input.durationSecs } : {}),
    verified,
    outcome: outcomeFor(session, analysis),
    ...(arrangement
      ? {
          arrangement: {
            confirmationNumber: arrangement.confirmationNumber,
            planType: arrangement.planType,
            totalCents: arrangement.totalCents,
            discountPct: arrangement.discountPct,
            payments: schedule(arrangement),
          },
        }
      : {}),
    ...(session?.payment ? { payment: { amountCents: session.payment.amountCents, status: session.payment.status } } : {}),
    escalations: (session?.escalations ?? []).map(({ reason, caseNumber }) => ({ reason, caseNumber })),
    // The analysis describes the account only when the right person was on the line.
    ...(verified && analysis.strategy ? { strategy: analysis.strategy } : {}),
    ...(analysis.summary ? { summary: analysis.summary } : {}),
    ...(verified && analysis.brokenPromiseReason ? { brokenPromiseReason: analysis.brokenPromiseReason } : {}),
    ...(verified && analysis.hardshipMentioned !== undefined ? { hardshipMentioned: analysis.hardshipMentioned } : {}),
    recordedAt: input.recordedAt.toISOString(),
  };
}

function toContact(record: CallRecord): ContactAttempt {
  const contact: ContactAttempt = { date: record.date, channel: "call", outcome: record.outcome, conversationId: record.conversationId };
  if (record.arrangement) {
    contact.confirmationNumber = record.arrangement.confirmationNumber;
    contact.planType = record.arrangement.planType;
    const first = record.arrangement.payments[0];
    if (first) {
      contact.promisedCents = first.amountCents;
      contact.promisedDate = first.dueDate;
    }
  }
  if (record.payment?.status === "paid") contact.paidCents = record.payment.amountCents;
  const escalation = record.escalations[0];
  if (escalation) contact.escalationReason = escalation.reason;
  return contact;
}

function toArrangement(record: CallRecord): ActiveArrangement | undefined {
  if (!record.arrangement) return undefined;
  const firstPaid = record.payment?.status === "paid";
  return {
    confirmationNumber: record.arrangement.confirmationNumber,
    planType: record.arrangement.planType,
    createdOn: record.date,
    totalCents: record.arrangement.totalCents,
    discountPct: record.arrangement.discountPct,
    // Only the payment taken during the call is known to be paid; later payments are tracked by the core.
    payments: record.arrangement.payments.map((payment, index) => ({ ...payment, paid: index === 0 && firstPaid })),
  };
}

/** The CRM profile as it stands after the recorded calls: contacts, compliance flags, hardship and arrangement. */
export function applyCallRecords(profile: CustomerProfile, records: CallRecord[]): CustomerProfile {
  if (records.length === 0) return profile;
  const ordered = [...records].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const flags = { ...profile.flags };
  let hardshipReported = profile.hardshipReported;
  let arrangement = profile.arrangement;
  for (const record of ordered) {
    for (const escalation of record.escalations) {
      const flag = FLAG_FOR_ESCALATION[escalation.reason];
      if (flag) flags[flag] = true;
      if (escalation.reason === "hardship_review") hardshipReported = true;
    }
    if (record.hardshipMentioned) hardshipReported = true;
    arrangement = toArrangement(record) ?? arrangement;
  }
  return {
    ...profile,
    flags,
    hardshipReported,
    contactHistory: [...profile.contactHistory, ...ordered.map(toContact)],
    ...(arrangement ? { arrangement } : {}),
  };
}
