import type { ArrangementPlan, PlanType, ScheduledPayment } from "../domain/arrangement.js";
import { writtenDate, type IsoDate } from "../domain/dates.js";
import { formatUsd } from "../domain/money.js";

/**
 * The written agreement emailed after every arrangement. Collections terms are confirmed in writing,
 * and the email ends with the debt collector disclosure and an opt-out, as subsequent communications must.
 */
export interface ArrangementEmailInput {
  customerFirstName: string;
  agencyName: string;
  accountLabel: string;
  confirmationNumber: string;
  plan: ArrangementPlan;
  today: IsoDate;
  paymentUrl?: string;
  callbackNumber: string;
  callbackHours: string;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

const PLAN_LABELS: Record<PlanType, string> = {
  payment_plan: "Payment plan",
  discounted_plan: "Discounted payment plan",
  settlement: "Settlement, single payment",
  hardship_plan: "Temporary hardship plan",
  pay_in_full: "Payment in full",
};

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function scheduleLine(installments: ScheduledPayment[], cadence: ArrangementPlan["cadence"]): string | undefined {
  const first = installments[0];
  const last = installments.at(-1);
  if (!first || !last) return undefined;
  const every = cadence === "biweekly" ? "every two weeks" : "every month";
  const regular = installments.filter((p) => p.amountCents === first.amountCents);
  const lastRegular = regular.at(-1)!;
  const base = `${regular.length} payments of ${formatUsd(first.amountCents)} ${every}, from ${writtenDate(first.dueDate)} to ${writtenDate(lastRegular.dueDate)}`;
  return last.amountCents === first.amountCents ? `${base}.` : `${base}, and a final payment of ${formatUsd(last.amountCents)} on ${writtenDate(last.dueDate)}.`;
}

/** Ordered label/value rows shared by the text and HTML versions. */
function termRows(input: ArrangementEmailInput): Array<[string, string]> {
  const { plan } = input;
  const rows: Array<[string, string]> = [
    ["Confirmation number", input.confirmationNumber],
    ["Account", input.accountLabel],
    ["Arrangement", PLAN_LABELS[plan.planType]],
    ["Balance", formatUsd(plan.balanceCents)],
  ];
  if (plan.discountCents > 0) {
    const condition = plan.discountConditional ? ", kept only if every payment is made on time" : "";
    rows.push(["Discount", `${plan.discountPct}% (${formatUsd(plan.discountCents)})${condition}`]);
  }
  rows.push(["Total you will pay", formatUsd(plan.totalCents)]);
  if (plan.firstPayment) {
    const when = plan.firstPayment.dueDate === input.today ? "today" : `by ${writtenDate(plan.firstPayment.dueDate)}`;
    rows.push([`Payment due ${when}`, formatUsd(plan.firstPayment.amountCents)]);
  } else {
    rows.push(["Payment due today", "None"]);
  }
  const schedule = scheduleLine(plan.installments, plan.cadence);
  if (schedule) rows.push(["Then", schedule]);
  if (plan.remainingAfterPlanCents > 0) {
    rows.push(["After the plan", `${formatUsd(plan.remainingAfterPlanCents)} remains; a hardship specialist will review your account before the plan ends.`]);
  }
  return rows;
}

export function renderArrangementEmail(input: ArrangementEmailInput): RenderedEmail {
  const { plan } = input;
  const subject = `Your payment arrangement with ${input.agencyName} (confirmation ${input.confirmationNumber})`;
  const rows = termRows(input);
  const condition = plan.discountConditional
    ? "If a payment is missed, the discount no longer applies and the remaining full balance becomes due."
    : "";
  const questions = `Questions? Call us at ${input.callbackNumber}, ${input.callbackHours}.`;
  const disclosure = `${input.agencyName} is a debt collector. This is an attempt to collect a debt, and any information obtained will be used for that purpose.`;
  const optOut = "To stop receiving emails from us, reply STOP.";
  const payLabel = plan.firstPayment ? `Pay ${formatUsd(plan.firstPayment.amountCents)} securely` : "";

  const text = [
    `Hi ${input.customerFirstName},`,
    "",
    "Thank you for speaking with us today. This email confirms the arrangement you agreed to.",
    "",
    ...rows.map(([label, value]) => `${label}: ${value}`),
    ...(input.paymentUrl ? ["", `${payLabel}: ${input.paymentUrl}`] : []),
    ...(condition ? ["", condition] : []),
    "",
    questions,
    "",
    disclosure,
    optOut,
  ].join("\n");

  const tableRows = rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:6px 12px 6px 0;color:#555;vertical-align:top">${escapeHtml(label)}</td><td style="padding:6px 0">${escapeHtml(value)}</td></tr>`,
    )
    .join("");
  const button = input.paymentUrl
    ? `<p style="margin:24px 0"><a href="${escapeHtml(input.paymentUrl)}" style="background:#1f4fd8;color:#fff;padding:12px 20px;border-radius:6px;text-decoration:none;font-weight:600">${escapeHtml(payLabel)}</a></p>`
    : "";
  const html = [
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#1a1a1a;max-width:560px">`,
    `<h2 style="margin:0 0 4px">${escapeHtml(input.agencyName)}</h2>`,
    `<p>Hi ${escapeHtml(input.customerFirstName)},</p>`,
    "<p>Thank you for speaking with us today. This email confirms the arrangement you agreed to.</p>",
    `<table style="border-collapse:collapse">${tableRows}</table>`,
    button,
    condition ? `<p><strong>${escapeHtml(condition)}</strong></p>` : "",
    `<p>${escapeHtml(questions)}</p>`,
    `<p style="color:#555;font-size:13px">${escapeHtml(disclosure)}<br>${escapeHtml(optOut)}</p>`,
    "</div>",
  ].join("");

  return { subject, text, html };
}
