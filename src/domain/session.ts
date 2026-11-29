import type { ArrangementPlan } from "./arrangement.js";
import { initialVerification, type VerificationState } from "./verification.js";

export type PaymentProviderName = "stripe" | "mock";
export type PaymentStatus = "pending" | "paid" | "expired";

export interface PaymentRecord {
  provider: PaymentProviderName;
  sessionId: string;
  url: string;
  amountCents: number;
  status: PaymentStatus;
  createdAt: string;
}

export interface Arrangement extends ArrangementPlan {
  confirmationNumber: string;
  createdAt: string;
  /** When the written agreement was emailed; absent if the email failed. */
  emailedAt?: string;
}

export const ESCALATION_REASONS = [
  "dispute",
  "hardship_review",
  "cease_contact",
  "attorney_representation",
  "bankruptcy",
  "active_military",
  "customer_request",
  "complaint",
  "other",
] as const;
export type EscalationReason = (typeof ESCALATION_REASONS)[number];

export interface Escalation {
  caseNumber: string;
  reason: EscalationReason;
  summary: string;
  createdAt: string;
}

/**
 * State of one call. Each ElevenLabs conversation gets its own copy, so every call (including reviewers
 * trying the public agent link) starts from the same account state.
 */
export interface CallSession {
  conversationId: string;
  accountId: string;
  createdAt: string;
  updatedAt: string;
  verification: VerificationState;
  /** Set when the customer describes a hardship during the call; unlocks the hardship plan. */
  hardshipDeclared?: boolean;
  arrangement?: Arrangement;
  payment?: PaymentRecord;
  escalations: Escalation[];
  collectionPaused: boolean;
}

export function newSession(conversationId: string, accountId: string, now: Date = new Date()): CallSession {
  const at = now.toISOString();
  return {
    conversationId,
    accountId,
    createdAt: at,
    updatedAt: at,
    verification: initialVerification(),
    escalations: [],
    collectionPaused: false,
  };
}
