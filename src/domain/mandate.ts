import type { Cents } from "./money.js";
import type { CreditorId } from "./portfolio.js";

/**
 * The creditor's mandate: what the agency may offer on the creditor's behalf. It lives in the backend,
 * never in the knowledge base or the prompt, so the agent cannot offer more than the contract allows.
 */
export interface Mandate {
  creditorId: CreditorId;
  /** Longest standard payment plan. */
  maxPlanMonths: number;
  minPaymentTodayCents: Cents;
  minInstallmentCents: Cents;
  /** Single-payment settlement. */
  maxSettlementDiscountPct: number;
  settlementWindowDays: number;
  /** Discount kept only if every installment is paid on time; the plan must finish within the window. */
  maxPlanDiscountPct: number;
  maxDiscountedPlanMonths: number;
  /** Temporary reduced payments for documented hardship, reviewed by a specialist before the plan ends. */
  hardshipMinInstallmentCents: Cents;
  hardshipPlanMonths: number;
}

const MANDATES: Record<CreditorId, Mandate> = {
  northbank: {
    creditorId: "northbank",
    maxPlanMonths: 12,
    minPaymentTodayCents: 4_000,
    minInstallmentCents: 4_000,
    maxSettlementDiscountPct: 30,
    settlementWindowDays: 30,
    maxPlanDiscountPct: 20,
    maxDiscountedPlanMonths: 9,
    hardshipMinInstallmentCents: 2_500,
    hardshipPlanMonths: 6,
  },
};

export function mandateFor(creditorId: CreditorId): Mandate {
  return MANDATES[creditorId];
}
