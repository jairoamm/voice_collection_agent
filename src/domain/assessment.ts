import type { CustomerProfile } from "./crm.js";
import { addDays, addMonths, daysBetween, type IsoDate } from "./dates.js";
import type { Mandate } from "./mandate.js";
import type { Cents } from "./money.js";
import type { PlacedAccount } from "./portfolio.js";

/**
 * Account assessment. The backend states facts and limits; the agent chooses the collection strategy.
 *
 * - Facts: what the systems know about the customer's capacity and willingness to pay.
 * - Offers: every arrangement the creditor's mandate allows for this account, with its exact limits.
 * - Holds: legal stops (dispute, attorney, bankruptcy...). They are rules, not judgment calls.
 *
 * Whatever the agent negotiates is validated again in arrangement.ts against these same limits.
 */
export type Cadence = "biweekly" | "monthly";
export type IncomePattern = "variable" | "regular" | "unknown";

export interface PayCycle {
  frequency: "biweekly" | "unknown";
  weekday?: string;
  nextPayday?: IsoDate;
}

export interface ProfileFacts {
  brokenPromisesLast30Days: number;
  previousContacts: number;
  incomePattern: IncomePattern;
  hardshipReported: boolean;
  yearsWithCreditor: number;
  daysSincePlacement: number;
  pastPayments: { count: number; typicalAmountCents?: Cents; lastDate?: IsoDate };
  propensity: { score: number; band: "low" | "medium" | "high" };
}

export interface PaymentPlanLimits {
  minFirstPaymentCents: Cents;
  suggestedFirstPaymentCents: Cents;
  minInstallmentCents: Cents;
  suggestedInstallmentCents: Cents;
  maxMonths: number;
  defaultCadence: Cadence;
  /** Next payday when the pay cycle is known, so installments land when the customer has money. */
  firstBiweeklyDate: IsoDate;
  firstMonthlyDate: IsoDate;
}

export interface DiscountedPlanLimits {
  maxDiscountPct: number;
  minFirstPaymentCents: Cents;
  minInstallmentCents: Cents;
  /** Last installment must be due on or before this date. */
  finishBy: IsoDate;
}

export interface SettlementLimits {
  suggestedDiscountPct: number;
  maxDiscountPct: number;
  payBy: IsoDate;
}

export interface HardshipPlanLimits {
  minInstallmentCents: Cents;
  months: number;
  firstDate: IsoDate;
}

export interface OfferLimits {
  paymentPlan: PaymentPlanLimits;
  discountedPlan: DiscountedPlanLimits;
  settlement: SettlementLimits;
  /** Only when a hardship is documented in the CRM or declared during the call. */
  hardshipPlan?: HardshipPlanLimits;
  payInFullCents: Cents;
}

export interface AccountAssessment {
  holds: string[];
  facts: ProfileFacts;
  payCycle: PayCycle;
  offers: OfferLimits;
}

export function inferPayCycle(profile: CustomerProfile, today: IsoDate): PayCycle {
  const dates = [...profile.paymentHistory.map((p) => p.date)].sort();
  if (dates.length < 3) return { frequency: "unknown" };
  const allFridays = dates.every((d) => new Date(`${d}T12:00:00Z`).getUTCDay() === 5);
  const gaps = dates.slice(1).map((d, i) => daysBetween(dates[i]!, d));
  if (!allFridays || !gaps.every((gap) => gap === 14)) return { frequency: "unknown" };
  const last = dates.at(-1)!;
  const cyclesAhead = Math.floor(daysBetween(last, today) / 14) + 1;
  return { frequency: "biweekly", weekday: "Friday", nextPayday: addDays(last, cyclesAhead * 14) };
}

function brokenPromises(profile: CustomerProfile, today: IsoDate, withinDays: number): number {
  return profile.contactHistory.filter((c) => c.outcome === "promise_broken" && daysBetween(c.date, today) <= withinDays).length;
}

function incomePattern(profile: CustomerProfile): IncomePattern {
  if (profile.notes.some((n) => /income varies|variable income|rideshare|gig/i.test(n))) return "variable";
  return profile.paymentHistory.length >= 3 ? "regular" : "unknown";
}

function propensity(profile: CustomerProfile, account: PlacedAccount, today: IsoDate): ProfileFacts["propensity"] {
  let score = 0.5;
  score += Math.min(profile.yearsWithCreditor, 4) * 0.05;
  score -= brokenPromises(profile, today, 90) * 0.12;
  if (profile.hardshipReported) score -= 0.2;
  if (daysBetween(account.placedDate, today) <= 7) score += 0.1;
  const rounded = Math.round(Math.min(Math.max(score, 0.05), 0.95) * 100) / 100;
  return { score: rounded, band: rounded < 0.4 ? "low" : rounded < 0.65 ? "medium" : "high" };
}

function complianceHolds(profile: CustomerProfile): string[] {
  const { flags } = profile;
  return [
    flags.disputeOpen && "open dispute",
    flags.ceaseRequested && "cease-communication request",
    flags.attorneyRepresented && "attorney representation",
    flags.bankruptcy && "bankruptcy filing",
    flags.activeMilitary && "active military duty (SCRA)",
    flags.deceased && "deceased flag",
  ].filter((reason): reason is string => typeof reason === "string");
}

function roundToFiveDollars(cents: Cents): Cents {
  return Math.max(500, Math.round(cents / 500) * 500);
}

function typicalPayment(profile: CustomerProfile): ProfileFacts["pastPayments"] {
  const payments = [...profile.paymentHistory].sort((a, b) => a.date.localeCompare(b.date));
  if (payments.length === 0) return { count: 0 };
  const amounts = payments.map((p) => p.amountCents).sort((a, b) => a - b);
  return { count: payments.length, typicalAmountCents: amounts[Math.floor(amounts.length / 2)], lastDate: payments.at(-1)!.date };
}

export function assessAccount(
  account: PlacedAccount,
  profile: CustomerProfile,
  mandate: Mandate,
  today: IsoDate,
  options: { hardshipDeclared?: boolean } = {},
): AccountAssessment {
  const payCycle = inferPayCycle(profile, today);
  const facts: ProfileFacts = {
    brokenPromisesLast30Days: brokenPromises(profile, today, 30),
    previousContacts: profile.contactHistory.length,
    incomePattern: incomePattern(profile),
    hardshipReported: profile.hardshipReported,
    yearsWithCreditor: profile.yearsWithCreditor,
    daysSincePlacement: daysBetween(account.placedDate, today),
    pastPayments: typicalPayment(profile),
    propensity: propensity(profile, account, today),
  };

  // Standard plan: aim to finish in about 85% of the allowed length, starting with ~5% of the balance today.
  const suggestedFirst = Math.max(mandate.minPaymentTodayCents, roundToFiveDollars(account.balanceCents * 0.05));
  const targetInstallments = Math.floor(((mandate.maxPlanMonths * 26) / 12) * 0.85);
  const suggestedInstallment = Math.max(
    mandate.minInstallmentCents,
    roundToFiveDollars((account.balanceCents - suggestedFirst) / targetInstallments),
  );
  const hardship = profile.hardshipReported || options.hardshipDeclared === true;

  const offers: OfferLimits = {
    paymentPlan: {
      minFirstPaymentCents: mandate.minPaymentTodayCents,
      suggestedFirstPaymentCents: suggestedFirst,
      minInstallmentCents: mandate.minInstallmentCents,
      suggestedInstallmentCents: suggestedInstallment,
      maxMonths: mandate.maxPlanMonths,
      defaultCadence: payCycle.frequency === "biweekly" ? "biweekly" : "monthly",
      firstBiweeklyDate: payCycle.nextPayday ?? addDays(today, 14),
      firstMonthlyDate: addMonths(today, 1),
    },
    discountedPlan: {
      maxDiscountPct: mandate.maxPlanDiscountPct,
      minFirstPaymentCents: mandate.minPaymentTodayCents,
      minInstallmentCents: mandate.minInstallmentCents,
      finishBy: addMonths(today, mandate.maxDiscountedPlanMonths),
    },
    settlement: {
      suggestedDiscountPct: Math.min(15, mandate.maxSettlementDiscountPct),
      maxDiscountPct: mandate.maxSettlementDiscountPct,
      payBy: addDays(today, mandate.settlementWindowDays),
    },
    ...(hardship
      ? {
          hardshipPlan: {
            minInstallmentCents: mandate.hardshipMinInstallmentCents,
            months: mandate.hardshipPlanMonths,
            firstDate: addMonths(today, 1),
          },
        }
      : {}),
    payInFullCents: account.balanceCents,
  };

  return { holds: complianceHolds(profile), facts, payCycle, offers };
}
