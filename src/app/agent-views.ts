import type { ArrangementPlan, ScheduledPayment } from "../domain/arrangement.js";
import type { AccountAssessment, OfferLimits } from "../domain/assessment.js";
import { arrangementStatus, fullName, type ActiveArrangement, type ContactAttempt, type CustomerProfile } from "../domain/crm.js";
import { daysBetween, spokenDate, type IsoDate } from "../domain/dates.js";
import { formatUsd } from "../domain/money.js";
import { CREDITORS, type PlacedAccount } from "../domain/portfolio.js";

/**
 * Agent-facing views. The LLM reads these tool results, so values arrive pre-formatted ("$1,200.00",
 * "Friday, November 13") and every response says what to do next. The verified view states facts and
 * limits; choosing the collection strategy is the agent's job.
 */
export function describeContact(contact: ContactAttempt, today: IsoDate): string {
  const days = daysBetween(contact.date, today);
  const ago = days === 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
  const channel = contact.channel === "call" ? "Call" : contact.channel === "sms" ? "Text" : "Email";
  if (contact.outcome === "promise_broken" && contact.promisedCents && contact.promisedDate) {
    return `${channel} ${ago}: promised ${formatUsd(contact.promisedCents)} by ${spokenDate(contact.promisedDate)}; not paid`;
  }
  if (contact.outcome === "promise_to_pay" && contact.promisedCents && contact.promisedDate) {
    return `${channel} ${ago}: promised ${formatUsd(contact.promisedCents)} by ${spokenDate(contact.promisedDate)}`;
  }
  if (contact.outcome === "arrangement" && contact.confirmationNumber) {
    const plan = (contact.planType ?? "arrangement").replaceAll("_", " ");
    const paid = contact.paidCents ? `; paid ${formatUsd(contact.paidCents)}` : "";
    return `${channel} ${ago} with Sofia: agreed to a ${plan} (${contact.confirmationNumber})${paid}`;
  }
  if (contact.outcome === "escalated") {
    return `${channel} ${ago} with Sofia: escalated to a specialist (${(contact.escalationReason ?? "other").replaceAll("_", " ")})`;
  }
  const labels: Partial<Record<ContactAttempt["outcome"], string>> = {
    callback_requested: "with Sofia: asked to be called back",
    no_agreement: "with Sofia: no agreement",
    not_verified: "with Sofia: identity not verified",
  };
  const label = labels[contact.outcome];
  if (label) return `${channel} ${ago} ${label}`;
  return `${channel} ${ago}: ${contact.outcome.replaceAll("_", " ")}`;
}

/** One sentence about the plan the customer is already on, for a later call. */
export function describeArrangement(arrangement: ActiveArrangement, today: IsoDate): string {
  const { next, missed } = arrangementStatus(arrangement, today);
  const plan = `${arrangement.confirmationNumber}, a ${arrangement.planType.replaceAll("_", " ")} agreed ${daysBetween(arrangement.createdOn, today) === 0 ? "today" : `on ${spokenDate(arrangement.createdOn)}`}`;
  if (missed) return `${plan}. The payment of ${formatUsd(missed.amountCents)} due ${spokenDate(missed.dueDate)} was missed.`;
  if (next) return `${plan}. Next payment: ${formatUsd(next.amountCents)} due ${next.dueDate === today ? "today" : spokenDate(next.dueDate)}.`;
  return `${plan}. Every scheduled payment has been made.`;
}

function describeIncome(assessment: AccountAssessment, profile: CustomerProfile): string {
  const notes = profile.notes.length ? ` CRM note: ${profile.notes.join(" ")}` : "";
  const label = { variable: "Variable.", regular: "Regular.", unknown: "Unknown." }[assessment.facts.incomePattern];
  return `${label}${notes}`;
}

function describePastPayments(assessment: AccountAssessment, creditorName: string): string {
  const past = assessment.facts.pastPayments;
  if (past.count === 0 || past.typicalAmountCents === undefined || !past.lastDate) return `No payments to ${creditorName} on record.`;
  const cadence = assessment.payCycle.frequency === "biweekly" ? `, every other ${assessment.payCycle.weekday}` : "";
  return `${past.count} payments of about ${formatUsd(past.typicalAmountCents)} to ${creditorName} before charge-off${cadence}; the last one on ${spokenDate(past.lastDate)}.`;
}

function describeOffers(offers: OfferLimits, balanceCents: number): Record<string, string> {
  const plan = offers.paymentPlan;
  const biweekly = `every two weeks starting ${spokenDate(plan.firstBiweeklyDate)}`;
  const cadence = plan.defaultCadence === "biweekly" ? `${biweekly} (the customer's payday)` : `monthly starting ${spokenDate(plan.firstMonthlyDate)}, or ${biweekly}`;
  const at = (pct: number): string => formatUsd(Math.round(balanceCents * (1 - pct / 100)));
  const settlement = offers.settlement;
  const discounted = offers.discountedPlan;
  const described: Record<string, string> = {
    payment_plan:
      `No discount. First payment today of at least ${formatUsd(plan.minFirstPaymentCents)} (suggest ${formatUsd(plan.suggestedFirstPaymentCents)}). ` +
      `Then installments ${cadence}, at least ${formatUsd(plan.minInstallmentCents)} each (suggest ${formatUsd(plan.suggestedInstallmentCents)}), for at most ${plan.maxMonths} months.`,
    discounted_plan:
      `Up to ${discounted.maxDiscountPct}% off (${at(discounted.maxDiscountPct)} in total at ${discounted.maxDiscountPct}%), kept only if every payment is on time; a missed payment cancels the discount. ` +
      `First payment today of at least ${formatUsd(discounted.minFirstPaymentCents)}, then installments of at least ${formatUsd(discounted.minInstallmentCents)}, every two weeks or monthly, finishing by ${spokenDate(discounted.finishBy)}.`,
    settlement:
      `Single payment with up to ${settlement.maxDiscountPct}% off: ${settlement.suggestedDiscountPct}% off is ${at(settlement.suggestedDiscountPct)}, ${settlement.maxDiscountPct}% off is ${at(settlement.maxDiscountPct)}. ` +
      `Due today or on a date up to ${spokenDate(settlement.payBy)}.`,
  };
  if (offers.hardshipPlan) {
    const hardship = offers.hardshipPlan;
    described["hardship_plan"] =
      `No payment today. ${hardship.months} monthly payments of at least ${formatUsd(hardship.minInstallmentCents)} starting ${spokenDate(hardship.firstDate)}; ` +
      "a hardship specialist reviews the account before the plan ends.";
  }
  described["pay_in_full"] = `${formatUsd(offers.payInFullCents)}, today or on a date up to ${spokenDate(settlement.payBy)}.`;
  return described;
}

export function verifiedView(
  account: PlacedAccount,
  profile: CustomerProfile,
  assessment: AccountAssessment,
  today: IsoDate,
): Record<string, unknown> {
  const creditor = CREDITORS[account.creditorId];
  if (assessment.holds.length > 0) {
    return {
      verified: true,
      collection_on_hold: true,
      customer_first_name: profile.firstName,
      hold_reasons: assessment.holds,
      next_step: "Do not discuss the balance or ask for payment. Call escalate_to_specialist with the matching reason, then close politely.",
    };
  }
  const { facts } = assessment;
  return {
    verified: true,
    collection_on_hold: false,
    customer_first_name: profile.firstName,
    account: {
      customer: fullName(profile),
      creditor: creditor.name,
      product: `${account.product} ending in ${account.creditorAccountLast4}`,
      balance: formatUsd(account.balanceCents),
      charged_off_on: spokenDate(account.chargeOffDate),
      with_vela_since: `${facts.daysSincePlacement} days ago`,
    },
    profile: {
      contact_history: profile.contactHistory.map((contact) => describeContact(contact, today)),
      broken_promises_last_30_days: facts.brokenPromisesLast30Days,
      hardship_reported: facts.hardshipReported,
      income: describeIncome(assessment, profile),
      pay_cycle:
        assessment.payCycle.frequency === "biweekly" && assessment.payCycle.nextPayday
          ? `Past payments arrived every other ${assessment.payCycle.weekday}. Next expected payday: ${spokenDate(assessment.payCycle.nextPayday)}. Confirm it with the customer.`
          : "Unknown. Ask the customer when they get paid.",
      past_payments: describePastPayments(assessment, creditor.name),
      years_with_creditor: facts.yearsWithCreditor,
      propensity_to_pay: facts.propensity.band,
      ...(profile.arrangement ? { active_arrangement: describeArrangement(profile.arrangement, today) } : {}),
    },
    allowed_offers: describeOffers(assessment.offers, account.balanceCents),
    next_step: profile.arrangement
      ? "Identity is verified. Do not verify again. The customer is already on an arrangement: confirm it and answer questions. Do not create a new one."
      : "Identity is verified. Do not verify again. Choose your approach from this profile and offer only the allowed_offers; the system rejects anything outside them.",
  };
}

/** One sentence the agent can say as is, so it never miscounts a different final payment. */
function describeInstallments(plan: ArrangementPlan, regular: number, last: ScheduledPayment, today: IsoDate): Record<string, unknown> {
  const every = plan.cadence === "biweekly" ? "every two weeks" : "every month";
  const regularCount = last.amountCents === regular ? plan.installments.length : plan.installments.length - 1;
  const lastRegular = plan.installments[regularCount - 1]!;
  const sentence =
    `${regularCount} payments of ${formatUsd(regular)} ${every} from ${spokenDate(plan.installments[0]!.dueDate)} to ${spokenDate(lastRegular.dueDate)}` +
    (last.amountCents === regular ? "" : `, then a final payment of ${formatUsd(last.amountCents)} on ${spokenDate(last.dueDate)}`);
  return {
    summary: sentence,
    payments: plan.installments.length,
    months: Math.max(1, Math.round(daysBetween(today, last.dueDate) / 30)),
  };
}

export function arrangementView(plan: ArrangementPlan, confirmationNumber: string, today: IsoDate): Record<string, unknown> {
  const installments = plan.installments;
  const regular = installments[0]?.amountCents;
  const last = installments.at(-1);
  return {
    status: "created",
    confirmation_number: confirmationNumber,
    plan_type: plan.planType,
    ...(plan.firstPayment
      ? {
          first_payment: {
            amount: formatUsd(plan.firstPayment.amountCents),
            due: plan.firstPayment.dueDate === today ? "today" : spokenDate(plan.firstPayment.dueDate),
          },
        }
      : { first_payment: "none today" }),
    ...(installments.length > 0 && regular !== undefined && last
      ? { installments: describeInstallments(plan, regular, last, today) }
      : {}),
    total: formatUsd(plan.totalCents),
    ...(plan.discountCents > 0
      ? { discount: `${plan.discountPct}% (${formatUsd(plan.discountCents)})${plan.discountConditional ? ", kept only if every payment is on time" : ""}` }
      : {}),
    ...(plan.remainingAfterPlanCents > 0 ? { remaining_after_plan: formatUsd(plan.remainingAfterPlanCents) } : {}),
  };
}
