import type { AccountAssessment, Cadence, PaymentPlanLimits } from "./assessment.js";
import { addDays, addMonths, isIsoDate, spokenDate, type IsoDate } from "./dates.js";
import { formatUsd, type Cents } from "./money.js";
import type { PlacedAccount } from "./portfolio.js";

/**
 * Validates what the agent negotiated against the creditor's limits and computes the payment schedule.
 * The agent chooses the strategy and proposes numbers; this module decides whether they are allowed.
 */
export const PLAN_TYPES = ["payment_plan", "discounted_plan", "settlement", "hardship_plan", "pay_in_full"] as const;
export type PlanType = (typeof PLAN_TYPES)[number];
export const CADENCES = ["biweekly", "monthly"] as const;

export interface ArrangementRequest {
  planType: string;
  firstPaymentCents: Cents;
  /** settlement and pay_in_full only: when the single payment is due. Defaults to today. */
  firstPaymentDate?: string;
  installmentCents?: Cents;
  discountPct?: number;
  cadence?: string;
}

export interface ScheduledPayment {
  dueDate: IsoDate;
  amountCents: Cents;
}

export interface ArrangementPlan {
  planType: PlanType;
  balanceCents: Cents;
  /** Due today, or on a later date for a scheduled single payment. Absent when nothing is due now. */
  firstPayment?: ScheduledPayment;
  installments: ScheduledPayment[];
  cadence?: Cadence;
  /** What the customer pays in total under this arrangement. */
  totalCents: Cents;
  discountPct: number;
  discountCents: Cents;
  /** True for discounted plans: the discount is lost if a payment is missed. */
  discountConditional: boolean;
  /** Balance still owed after the last payment (hardship plans, reviewed by a specialist). */
  remainingAfterPlanCents: Cents;
}

export class ArrangementError extends Error {
  constructor(
    readonly code: "plan_not_available" | "amount_out_of_range" | "plan_too_long" | "date_out_of_range" | "missing_value",
    message: string,
  ) {
    super(message);
    this.name = "ArrangementError";
  }
}

export function isPlanType(value: string): value is PlanType {
  return (PLAN_TYPES as readonly string[]).includes(value);
}

function cadenceOf(request: ArrangementRequest, limits: PaymentPlanLimits): Cadence {
  if (request.cadence === undefined) return limits.defaultCadence;
  if (request.cadence === "biweekly" || request.cadence === "monthly") return request.cadence;
  throw new ArrangementError("amount_out_of_range", `cadence must be one of: ${CADENCES.join(", ")}.`);
}

function firstInstallmentDate(limits: PaymentPlanLimits, cadence: Cadence): IsoDate {
  return cadence === "biweekly" ? limits.firstBiweeklyDate : limits.firstMonthlyDate;
}

function dueDate(first: IsoDate, cadence: Cadence, index: number): IsoDate {
  return cadence === "biweekly" ? addDays(first, index * 14) : addMonths(first, index);
}

/** Splits `remaining` into installments of `installment`; the last one takes whatever is left. */
function schedule(remaining: Cents, installment: Cents, first: IsoDate, cadence: Cadence): ScheduledPayment[] {
  const count = Math.ceil(remaining / installment);
  return Array.from({ length: count }, (_, i) => ({
    dueDate: dueDate(first, cadence, i),
    amountCents: i === count - 1 ? remaining - installment * (count - 1) : installment,
  }));
}

/** Rounded up to whole dollars, so the agent can say it naturally. */
function lowestInstallment(remaining: Cents, maxCount: number): Cents {
  return Math.ceil(remaining / maxCount / 100) * 100;
}

function requireDiscount(request: ArrangementRequest, max: number, planName: string): number {
  const pct = request.discountPct;
  if (pct === undefined) {
    throw new ArrangementError("missing_value", `discount_pct is required for a ${planName} (at most ${max}%).`);
  }
  if (!(pct > 0 && pct <= max)) {
    throw new ArrangementError("amount_out_of_range", `The discount on a ${planName} can be at most ${max}%.`);
  }
  return pct;
}

function singlePaymentDate(request: ArrangementRequest, today: IsoDate, payBy: IsoDate): IsoDate {
  const date = request.firstPaymentDate ?? today;
  if (!isIsoDate(date) || date < today || date > payBy) {
    throw new ArrangementError("date_out_of_range", `The payment must be due between today and ${spokenDate(payBy)} (YYYY-MM-DD).`);
  }
  return date;
}

function checkFirstPayment(first: Cents, min: Cents, total: Cents): void {
  if (first < min) {
    throw new ArrangementError("amount_out_of_range", `The first payment must be at least ${formatUsd(min)} today. Ask if they can do that amount.`);
  }
  if (first >= total) {
    throw new ArrangementError("amount_out_of_range", "The first payment covers the whole amount; use settlement or pay_in_full instead.");
  }
}

function paymentPlan(account: PlacedAccount, a: AccountAssessment, r: ArrangementRequest, today: IsoDate): ArrangementPlan {
  const limits = a.offers.paymentPlan;
  checkFirstPayment(r.firstPaymentCents, limits.minFirstPaymentCents, account.balanceCents);
  const cadence = cadenceOf(r, limits);
  const installment = r.installmentCents ?? limits.suggestedInstallmentCents;
  if (installment < limits.minInstallmentCents) {
    throw new ArrangementError("amount_out_of_range", `Each installment must be at least ${formatUsd(limits.minInstallmentCents)}.`);
  }
  const remaining = account.balanceCents - r.firstPaymentCents;
  const maxCount = cadence === "biweekly" ? Math.floor((limits.maxMonths * 26) / 12) : limits.maxMonths;
  if (Math.ceil(remaining / installment) > maxCount) {
    throw new ArrangementError(
      "plan_too_long",
      `That installment makes the plan longer than ${limits.maxMonths} months. The lowest installment that fits is ${formatUsd(lowestInstallment(remaining, maxCount))}.`,
    );
  }
  return {
    planType: "payment_plan",
    balanceCents: account.balanceCents,
    firstPayment: { dueDate: today, amountCents: r.firstPaymentCents },
    installments: schedule(remaining, installment, firstInstallmentDate(limits, cadence), cadence),
    cadence,
    totalCents: account.balanceCents,
    discountPct: 0,
    discountCents: 0,
    discountConditional: false,
    remainingAfterPlanCents: 0,
  };
}

function discountedPlan(account: PlacedAccount, a: AccountAssessment, r: ArrangementRequest, today: IsoDate): ArrangementPlan {
  const limits = a.offers.discountedPlan;
  const pct = requireDiscount(r, limits.maxDiscountPct, "discounted plan");
  const discountCents = Math.round((account.balanceCents * pct) / 100);
  const totalCents = account.balanceCents - discountCents;
  checkFirstPayment(r.firstPaymentCents, limits.minFirstPaymentCents, totalCents);
  const cadence = cadenceOf(r, a.offers.paymentPlan);
  const installment = r.installmentCents ?? a.offers.paymentPlan.suggestedInstallmentCents;
  if (installment < limits.minInstallmentCents) {
    throw new ArrangementError("amount_out_of_range", `Each installment must be at least ${formatUsd(limits.minInstallmentCents)}.`);
  }
  const first = firstInstallmentDate(a.offers.paymentPlan, cadence);
  let maxCount = 0;
  while (dueDate(first, cadence, maxCount) <= limits.finishBy) maxCount += 1;
  const remaining = totalCents - r.firstPaymentCents;
  if (Math.ceil(remaining / installment) > maxCount) {
    throw new ArrangementError(
      "plan_too_long",
      `A discounted plan must finish by ${spokenDate(limits.finishBy)}. The lowest installment that fits is ${formatUsd(lowestInstallment(remaining, maxCount))}.`,
    );
  }
  return {
    planType: "discounted_plan",
    balanceCents: account.balanceCents,
    firstPayment: { dueDate: today, amountCents: r.firstPaymentCents },
    installments: schedule(remaining, installment, first, cadence),
    cadence,
    totalCents,
    discountPct: pct,
    discountCents,
    discountConditional: true,
    remainingAfterPlanCents: 0,
  };
}

function settlement(account: PlacedAccount, a: AccountAssessment, r: ArrangementRequest, today: IsoDate): ArrangementPlan {
  const limits = a.offers.settlement;
  const pct = requireDiscount(r, limits.maxDiscountPct, "settlement");
  const discountCents = Math.round((account.balanceCents * pct) / 100);
  const totalCents = account.balanceCents - discountCents;
  if (r.firstPaymentCents !== totalCents) {
    throw new ArrangementError(
      "amount_out_of_range",
      `A ${pct}% settlement is a single payment of ${formatUsd(totalCents)}. Set first_payment_usd to that value.`,
    );
  }
  return {
    planType: "settlement",
    balanceCents: account.balanceCents,
    firstPayment: { dueDate: singlePaymentDate(r, today, limits.payBy), amountCents: totalCents },
    installments: [],
    totalCents,
    discountPct: pct,
    discountCents,
    discountConditional: false,
    remainingAfterPlanCents: 0,
  };
}

function hardshipPlan(account: PlacedAccount, a: AccountAssessment, r: ArrangementRequest, today: IsoDate): ArrangementPlan {
  const limits = a.offers.hardshipPlan;
  if (!limits) {
    throw new ArrangementError(
      "plan_not_available",
      "A hardship plan needs a documented hardship. If the customer describes one, call escalate_to_specialist with reason hardship_review first.",
    );
  }
  const installment = r.installmentCents ?? limits.minInstallmentCents;
  if (installment < limits.minInstallmentCents) {
    throw new ArrangementError("amount_out_of_range", `Each hardship payment must be at least ${formatUsd(limits.minInstallmentCents)}.`);
  }
  const totalCents = r.firstPaymentCents + installment * limits.months;
  if (totalCents >= account.balanceCents) {
    throw new ArrangementError("amount_out_of_range", "Those payments cover the whole balance; use a payment_plan instead.");
  }
  return {
    planType: "hardship_plan",
    balanceCents: account.balanceCents,
    ...(r.firstPaymentCents > 0 ? { firstPayment: { dueDate: today, amountCents: r.firstPaymentCents } } : {}),
    installments: Array.from({ length: limits.months }, (_, i) => ({ dueDate: addMonths(limits.firstDate, i), amountCents: installment })),
    cadence: "monthly",
    totalCents,
    discountPct: 0,
    discountCents: 0,
    discountConditional: false,
    remainingAfterPlanCents: account.balanceCents - totalCents,
  };
}

function payInFull(account: PlacedAccount, a: AccountAssessment, r: ArrangementRequest, today: IsoDate): ArrangementPlan {
  if (r.firstPaymentCents !== account.balanceCents) {
    throw new ArrangementError("amount_out_of_range", `Paying in full means a single payment of ${formatUsd(account.balanceCents)}.`);
  }
  return {
    planType: "pay_in_full",
    balanceCents: account.balanceCents,
    firstPayment: { dueDate: singlePaymentDate(r, today, a.offers.settlement.payBy), amountCents: account.balanceCents },
    installments: [],
    totalCents: account.balanceCents,
    discountPct: 0,
    discountCents: 0,
    discountConditional: false,
    remainingAfterPlanCents: 0,
  };
}

export function planArrangement(
  account: PlacedAccount,
  assessment: AccountAssessment,
  request: ArrangementRequest,
  today: IsoDate,
): ArrangementPlan {
  if (assessment.holds.length > 0) {
    throw new ArrangementError("plan_not_available", "Collection is on hold for this account. Escalate to a specialist instead.");
  }
  if (!isPlanType(request.planType)) {
    throw new ArrangementError("plan_not_available", `plan_type must be one of: ${PLAN_TYPES.join(", ")}.`);
  }
  const amounts = [request.firstPaymentCents, ...(request.installmentCents === undefined ? [] : [request.installmentCents])];
  if (amounts.some((cents) => !Number.isInteger(cents) || cents < 0)) {
    throw new ArrangementError("amount_out_of_range", "Amounts must be positive dollar values with at most two decimals.");
  }
  switch (request.planType) {
    case "payment_plan":
      return paymentPlan(account, assessment, request, today);
    case "discounted_plan":
      return discountedPlan(account, assessment, request, today);
    case "settlement":
      return settlement(account, assessment, request, today);
    case "hardship_plan":
      return hardshipPlan(account, assessment, request, today);
    case "pay_in_full":
      return payInFull(account, assessment, request, today);
  }
}
