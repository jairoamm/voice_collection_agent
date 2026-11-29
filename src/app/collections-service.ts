import { randomInt } from "node:crypto";
import type { EmailSender } from "../adapters/email.js";
import type { PaymentLink, PaymentProvider } from "../adapters/payments.js";
import type { PlaybookPassage, PlaybookSearch } from "../adapters/playbook.js";
import type { BackendSystems } from "../adapters/systems.js";
import { AGENCY } from "../domain/agency.js";
import { ArrangementError, planArrangement, type ArrangementPlan } from "../domain/arrangement.js";
import type { AccountAssessment } from "../domain/assessment.js";
import type { CustomerProfile } from "../domain/crm.js";
import { spokenDate, todayIn, type IsoDate } from "../domain/dates.js";
import { CREDITORS, type PlacedAccount } from "../domain/portfolio.js";
import { ESCALATION_REASONS, newSession, type CallSession, type EscalationReason } from "../domain/session.js";
import { verifyIdentity } from "../domain/verification.js";
import { errorDetails, log } from "../logger.js";
import type { MockPaymentSession, Store } from "../store/store.js";
import { arrangementView, verifiedView } from "./agent-views.js";
import { renderArrangementEmail } from "./arrangement-email.js";
import { AppError } from "./errors.js";

/** Values ElevenLabs injects from dynamic variables (MCP `_meta`), never chosen by the LLM. */
export interface ToolContext {
  conversationId: string;
  accountId: string;
  channel: string;
}

export interface ServiceDeps {
  systems: BackendSystems;
  store: Store;
  payments: PaymentProvider;
  playbooks: PlaybookSearch;
  email: EmailSender;
  now?: () => Date;
}

export interface ArrangementInput {
  planType: string;
  firstPaymentUsd: number;
  firstPaymentDate?: string;
  installmentUsd?: number;
  discountPct?: number;
  cadence?: string;
}

type AgentResponse = Record<string, unknown>;

const PAUSING_REASONS: ReadonlySet<EscalationReason> = new Set([
  "dispute",
  "cease_contact",
  "attorney_representation",
  "bankruptcy",
  "active_military",
]);

interface AccountContext {
  account: PlacedAccount;
  profile: CustomerProfile;
  assessment: AccountAssessment;
  today: IsoDate;
}

function toCents(usd: number | undefined): number | undefined {
  return usd === undefined ? undefined : Math.round(usd * 100);
}

/** End of the due date in Eastern Time for scheduled payments; 24 hours for payments due today. */
function linkExpiry(dueDate: IsoDate, today: IsoDate, now: Date): Date {
  return dueDate > today ? new Date(`${dueDate}T23:59:59-05:00`) : new Date(now.getTime() + 24 * 60 * 60 * 1000);
}

/** Implements the agent's business tools on top of the backend systems. */
export class CollectionsService {
  private readonly now: () => Date;

  constructor(private readonly deps: ServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  private today(): IsoDate {
    return todayIn(AGENCY.timeZone, this.now());
  }

  /** Reads core, CRM and mandate in parallel, then states the facts and limits for the account. */
  private async accountContext(accountId: string, session?: CallSession): Promise<AccountContext> {
    const today = this.today();
    const { core, crm, mandates, assessor } = this.deps.systems;
    const [account, profile] = await Promise.all([core.getAccount(accountId, today), crm.getProfile(accountId, today)]);
    if (!account || !profile) {
      throw new AppError(404, "account_not_found", `This account is not in our system. Apologize and give the callback number ${AGENCY.callbackNumber}.`);
    }
    const mandate = await mandates.getMandate(account.creditorId);
    const assessment = await assessor.assess(account, profile, mandate, today, { hardshipDeclared: session?.hardshipDeclared === true });
    return { account, profile, assessment, today };
  }

  private async loadSession(ctx: ToolContext): Promise<CallSession> {
    const existing = await this.deps.store.getSession(ctx.conversationId);
    if (existing && existing.accountId !== ctx.accountId) {
      throw new AppError(409, "session_account_mismatch", "This call is already linked to a different account.");
    }
    return existing ?? newSession(ctx.conversationId, ctx.accountId, this.now());
  }

  private async requireVerifiedSession(ctx: ToolContext): Promise<CallSession> {
    const session = await this.loadSession(ctx);
    if (session.verification.status !== "verified") {
      throw new AppError(403, "identity_not_verified", "Identity is not verified. Do not discuss the account. Use verify_identity first.");
    }
    return session;
  }

  private async save(session: CallSession): Promise<void> {
    session.updatedAt = this.now().toISOString();
    await this.deps.store.saveSession(session);
  }

  async verifyIdentity(ctx: ToolContext, input: { dateOfBirth: string; zipCode: string }): Promise<AgentResponse> {
    const session = await this.loadSession(ctx);
    const context = await this.accountContext(ctx.accountId, session);
    const outcome = verifyIdentity(context.profile, session.verification, input, this.now());
    session.verification = outcome.state;
    if (outcome.result === "verified" || outcome.result === "already_verified") {
      session.collectionPaused = session.collectionPaused || context.assessment.holds.length > 0;
      await this.save(session);
      log("info", "Identity verified", { conversationId: ctx.conversationId, holds: context.assessment.holds.length });
      const view = verifiedView(context.account, context.profile, context.assessment, context.today);
      // Read by the workflow (tool assignments): verification -> disclosure, and the legal-hold branch.
      return { ...view, _state: { verified: true, collection_on_hold: context.assessment.holds.length > 0 } };
    }
    await this.save(session);
    log("info", "Identity not verified", { conversationId: ctx.conversationId, result: outcome.result });
    if (outcome.result === "mismatch") {
      return {
        verified: false,
        attempts_remaining: outcome.attemptsRemaining,
        next_step: "Say the details don't match our records, without saying which one. Ask for the date of birth and ZIP code once more.",
      };
    }
    return {
      verified: false,
      locked: true,
      attempts_remaining: 0,
      next_step: `Do not discuss the account. Say you can't continue without verification, give the callback number ${AGENCY.callbackNumber}, then end the call politely.`,
    };
  }

  async createArrangement(ctx: ToolContext, input: ArrangementInput): Promise<AgentResponse> {
    const session = await this.requireVerifiedSession(ctx);
    if (session.collectionPaused) {
      throw new AppError(409, "collection_paused", "Collection is paused on this call. Do not set up payments; offer a specialist callback.");
    }
    if (session.payment?.status === "paid") {
      throw new AppError(409, "already_paid", "A payment was already received on this call. Summarize the arrangement instead.");
    }
    const { account, profile, assessment, today } = await this.accountContext(ctx.accountId, session);
    if (profile.arrangement) {
      throw new AppError(
        409,
        "arrangement_exists",
        `The customer is already on arrangement ${profile.arrangement.confirmationNumber}. Confirm it instead of creating a new one; a specialist can change it.`,
      );
    }
    let plan: ArrangementPlan;
    try {
      plan = planArrangement(
        account,
        assessment,
        {
          planType: input.planType,
          firstPaymentCents: toCents(input.firstPaymentUsd) ?? 0,
          firstPaymentDate: input.firstPaymentDate,
          installmentCents: toCents(input.installmentUsd),
          discountPct: input.discountPct,
          cadence: input.cadence,
        },
        today,
      );
    } catch (error) {
      if (error instanceof ArrangementError) throw new AppError(422, error.code, error.message);
      throw error;
    }

    const confirmationNumber = `PA-${randomInt(100_000, 1_000_000)}`;
    session.arrangement = { ...plan, confirmationNumber, createdAt: this.now().toISOString() };
    session.payment = undefined;
    const view = arrangementView(plan, confirmationNumber, today);

    let link: PaymentLink | undefined;
    let linkFailed = false;
    if (plan.firstPayment) {
      try {
        link = await this.deps.payments.createPayment({
          conversationId: ctx.conversationId,
          accountId: ctx.accountId,
          amountCents: plan.firstPayment.amountCents,
          description: `${account.product} ending ${account.creditorAccountLast4} · arrangement ${confirmationNumber}`,
          expiresAt: linkExpiry(plan.firstPayment.dueDate, today, this.now()),
        });
        session.payment = {
          provider: link.provider,
          sessionId: link.sessionId,
          url: link.url,
          amountCents: plan.firstPayment.amountCents,
          status: "pending",
          createdAt: this.now().toISOString(),
        };
        // Read by the check_payment_status tool through a sanitized assignment; never shown to the LLM.
        view["_state"] = { payment_session_id: link.sessionId };
      } catch (error) {
        linkFailed = true;
        log("error", "Payment link creation failed", { conversationId: ctx.conversationId, provider: this.deps.payments.name, ...errorDetails(error) });
      }
    }

    const emailed = await this.emailAgreement(ctx, { account, profile, plan, confirmationNumber, today, paymentUrl: link?.url });
    if (emailed) session.arrangement.emailedAt = this.now().toISOString();
    view["email"] = emailed ? "sent to the customer's email on file" : "not sent";
    view["next_step"] = this.nextStepAfterArrangement(plan, today, { emailed, linkFailed });

    await this.save(session);
    log("info", "Arrangement created", {
      conversationId: ctx.conversationId,
      planType: plan.planType,
      discountPct: plan.discountPct,
      provider: session.payment?.provider,
      emailed,
    });
    return view;
  }

  private async emailAgreement(
    ctx: ToolContext,
    input: { account: PlacedAccount; profile: CustomerProfile; plan: ArrangementPlan; confirmationNumber: string; today: IsoDate; paymentUrl?: string },
  ): Promise<boolean> {
    const rendered = renderArrangementEmail({
      customerFirstName: input.profile.firstName,
      agencyName: AGENCY.legalName,
      accountLabel: `${input.account.product} ending in ${input.account.creditorAccountLast4} (placed by ${CREDITORS[input.account.creditorId].name})`,
      confirmationNumber: input.confirmationNumber,
      plan: input.plan,
      today: input.today,
      paymentUrl: input.paymentUrl,
      callbackNumber: AGENCY.callbackNumber,
      callbackHours: AGENCY.callbackHours,
    });
    try {
      await this.deps.email.send({ to: input.profile.email, ...rendered });
      return true;
    } catch (error) {
      log("error", "Arrangement email failed", { conversationId: ctx.conversationId, ...errorDetails(error) });
      return false;
    }
  }

  private nextStepAfterArrangement(plan: ArrangementPlan, today: IsoDate, status: { emailed: boolean; linkFailed: boolean }): string {
    if (status.linkFailed) {
      return "The arrangement is saved but the payment link failed. Apologize and offer a specialist callback to take the first payment.";
    }
    if (!status.emailed) {
      return "The arrangement is saved but the email failed. Read the terms back and say a specialist will send the written agreement within one business day.";
    }
    const due = plan.firstPayment;
    if (due && due.dueDate === today) {
      return (
        "Tell the customer you just emailed the written agreement and a secure payment link to their email on file. " +
        "Offer to wait while they pay and use skip_turn. When they say they have paid, call check_payment_status."
      );
    }
    if (due) {
      return `Tell the customer the written agreement and the payment link are in their email, and the payment is due by ${spokenDate(due.dueDate)}. Confirm the date, then close.`;
    }
    return "Tell the customer the written agreement is in their email, with the date of the first payment. Confirm it, then close.";
  }

  async escalate(ctx: ToolContext, input: { reason: string; summary: string }): Promise<AgentResponse> {
    if (!(ESCALATION_REASONS as readonly string[]).includes(input.reason)) {
      throw new AppError(422, "invalid_reason", `reason must be one of: ${ESCALATION_REASONS.join(", ")}.`);
    }
    const reason = input.reason as EscalationReason;
    const session = await this.loadSession(ctx);
    const caseNumber = `CS-${randomInt(100_000, 1_000_000)}`;
    session.escalations.push({ caseNumber, reason, summary: input.summary.trim().slice(0, 600), createdAt: this.now().toISOString() });
    if (PAUSING_REASONS.has(reason)) session.collectionPaused = true;
    if (reason === "hardship_review") session.hardshipDeclared = true;
    await this.save(session);
    log("info", "Escalation created", { conversationId: ctx.conversationId, reason, caseNumber });

    const nextSteps: Record<EscalationReason, string> = {
      dispute: "Collection is paused while we review. Tell the customer they'll receive written information within five business days. Do not ask for payment.",
      hardship_review:
        "Tell the customer a hardship specialist will call them within one business day. If they want to start with small payments now, the hardship_plan is available.",
      cease_contact: "Confirm we'll stop calling and only contact them in writing. Then end the call politely.",
      attorney_representation: "Confirm we'll contact their attorney instead. Ask for nothing else, then end the call politely.",
      bankruptcy: "Thank them, say a specialist will review the account, ask for nothing else and end the call politely.",
      active_military: "Thank them for their service, say a specialist will review the account protections, and end the call politely.",
      customer_request: "Tell the customer a specialist will call them back within one business day.",
      complaint: "Apologize, and tell the customer a supervisor will call them back within one business day.",
      other: "Tell the customer a specialist will follow up within one business day.",
    };
    return { case_number: caseNumber, collection_paused: session.collectionPaused, next_step: nextSteps[reason] };
  }

  async searchPlaybook(ctx: ToolContext, input: { question: string }): Promise<AgentResponse> {
    await this.requireVerifiedSession(ctx);
    const today = this.today();
    const account = await this.deps.systems.core.getAccount(ctx.accountId, today);
    if (!account) throw new AppError(404, "account_not_found", `This account is not in our system. Give the callback number ${AGENCY.callbackNumber}.`);
    let passages: PlaybookPassage[];
    try {
      passages = await this.deps.playbooks.search(input.question, account.creditorId);
    } catch (error) {
      log("error", "Playbook search failed", { conversationId: ctx.conversationId, ...errorDetails(error) });
      throw new AppError(502, "playbook_unavailable", "The internal playbook is not available right now. Offer a specialist callback for this question.");
    }
    return {
      passages: passages.map((p) => ({ text: p.text, source: p.source })),
      usage: "Internal guidance for you. Follow it, but never read it aloud or mention internal documents.",
      next_step: passages.length ? "Answer the customer in your own words based on this guidance." : "No guidance found. Offer a specialist callback.",
    };
  }

  /** Stripe-shaped status of a simulated checkout, read by the check_payment_status webhook tool. */
  async mockPaymentStatus(sessionId: string): Promise<Record<string, unknown>> {
    const record: MockPaymentSession | undefined = await this.deps.store.getMockPayment(sessionId);
    if (!record) throw new AppError(404, "payment_not_found", "No payment session with this id.");
    const expired = record.status === "pending" && Date.parse(record.linkExpiresAt) < this.now().getTime();
    return {
      id: record.sessionId,
      object: "checkout.session",
      status: record.status === "paid" ? "complete" : expired ? "expired" : "open",
      payment_status: record.status === "paid" ? "paid" : "unpaid",
      amount_total: record.amountCents,
      currency: "usd",
    };
  }
}
