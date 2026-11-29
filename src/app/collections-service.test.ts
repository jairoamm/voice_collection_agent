import { describe, expect, it } from "vitest";
import { MemoryEmailSender, type EmailMessage, type EmailSender } from "../adapters/email.js";
import { MockPaymentProvider, type CreatePaymentInput, type PaymentLink, type PaymentProvider } from "../adapters/payments.js";
import type { PlaybookPassage, PlaybookSearch } from "../adapters/playbook.js";
import { simulatedSystems } from "../adapters/systems.js";
import { MemoryStore } from "../store/memory-store.js";
import { CollectionsService, type ToolContext } from "./collections-service.js";
import { AppError } from "./errors.js";

const NOW = new Date("2026-11-11T15:00:00Z");
const CTX: ToolContext = { conversationId: "conv_test_1", accountId: "VR-1001", channel: "phone" };
const DANIEL = { dateOfBirth: "1988-04-12", zipCode: "33130" };
const DANIEL_DEAL = { planType: "discounted_plan", firstPaymentUsd: 40, installmentUsd: 50, discountPct: 20 };

class FakePlaybook implements PlaybookSearch {
  readonly questions: string[] = [];
  async search(question: string): Promise<PlaybookPassage[]> {
    this.questions.push(question);
    return [{ text: "Northbank assigned the account to Vela. The customer may call Northbank at 1-800-555-0123.", source: "northbank.md" }];
  }
}

class FailingPayments implements PaymentProvider {
  readonly name = "stripe" as const;
  async createPayment(_input: CreatePaymentInput): Promise<PaymentLink> {
    throw new Error("Stripe is down");
  }
}

class FailingEmail implements EmailSender {
  async send(_message: EmailMessage): Promise<{ deliveredTo: string }> {
    throw new Error("SES is down");
  }
}

function setup(overrides: { payments?: PaymentProvider; email?: EmailSender } = {}): {
  service: CollectionsService;
  store: MemoryStore;
  playbook: FakePlaybook;
  email: MemoryEmailSender;
} {
  const store = new MemoryStore();
  const playbook = new FakePlaybook();
  const email = new MemoryEmailSender();
  const service = new CollectionsService({
    systems: simulatedSystems(),
    store,
    payments: overrides.payments ?? new MockPaymentProvider(store, "http://127.0.0.1:4173"),
    playbooks: playbook,
    email: overrides.email ?? email,
    now: () => NOW,
  });
  return { service, store, playbook, email };
}

async function expectAppError(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(AppError);
  await expect(promise).rejects.toMatchObject({ code });
}

describe("CollectionsService: verification", () => {
  it("should refuse account actions when identity is not verified", async () => {
    const { service } = setup();
    await expectAppError(service.createArrangement(CTX, DANIEL_DEAL), "identity_not_verified");
    await expectAppError(service.searchPlaybook(CTX, { question: "talk to Northbank" }), "identity_not_verified");
  });

  it("should return the profile facts and allowed offers only after successful verification", async () => {
    const { service } = setup();
    const failed = await service.verifyIdentity(CTX, { dateOfBirth: "1988-04-13", zipCode: "33130" });
    expect(failed).toMatchObject({ verified: false, attempts_remaining: 1 });
    expect(JSON.stringify(failed)).not.toContain("1,200");

    const verified = await service.verifyIdentity(CTX, DANIEL);
    expect(verified["_state"]).toEqual({ verified: true, collection_on_hold: false });
    expect(verified).toMatchObject({
      verified: true,
      collection_on_hold: false,
      account: { balance: "$1,200.00", creditor: "Northbank" },
      profile: { broken_promises_last_30_days: 2, hardship_reported: false },
    });
    expect(verified).not.toHaveProperty("strategy");
    const profile = verified["profile"] as Record<string, string>;
    expect(profile["pay_cycle"]).toContain("Friday, November 13");
    expect(profile["income"]).toContain("Variable");
    const offers = verified["allowed_offers"] as Record<string, string>;
    expect(offers["discounted_plan"]).toContain("Up to 20% off ($960.00");
    expect(offers["settlement"]).toContain("30% off is $840.00");
    expect(offers).not.toHaveProperty("hardship_plan");
  });

  it("should describe monthly installments when the customer's payday is unknown", async () => {
    const { service } = setup();
    const result = await service.verifyIdentity({ ...CTX, accountId: "VR-1002" }, { dateOfBirth: "1984-09-23", zipCode: "30309" });
    const offers = result["allowed_offers"] as Record<string, string>;
    expect(offers["payment_plan"]).toContain("monthly starting");
  });
});

describe("CollectionsService: arrangements", () => {
  it("should create the discounted plan, email the written agreement and open a payment link for today", async () => {
    const { service, email } = setup();
    await service.verifyIdentity(CTX, DANIEL);
    const result = await service.createArrangement(CTX, DANIEL_DEAL);
    expect(result).toMatchObject({
      status: "created",
      plan_type: "discounted_plan",
      first_payment: { amount: "$40.00", due: "today" },
      installments: {
        summary: "18 payments of $50.00 every two weeks from Friday, November 13 to Friday, July 9, then a final payment of $20.00 on Friday, July 23",
        payments: 19,
        months: 8,
      },
      total: "$960.00",
      discount: "20% ($240.00), kept only if every payment is on time",
      email: "sent to the customer's email on file",
    });
    expect(String(result["next_step"])).toContain("skip_turn");

    const state = result["_state"] as { payment_session_id: string };
    expect(state.payment_session_id).toMatch(/^cs_mock_/);
    expect(result).not.toHaveProperty("payment");
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]).toMatchObject({ to: "daniel.reyes@example.com" });
    expect(email.sent[0]!.subject).toContain(String(result["confirmation_number"]));
    expect(email.sent[0]!.text).toContain(`http://127.0.0.1:4173/pay/${state.payment_session_id}`);
    expect(email.sent[0]!.text).toContain("Total you will pay: $960.00");
  });

  it("should report paid once the simulated checkout is completed", async () => {
    const { service, store } = setup();
    await service.verifyIdentity(CTX, DANIEL);
    const result = await service.createArrangement(CTX, DANIEL_DEAL);
    const { payment_session_id: session_id } = result["_state"] as { payment_session_id: string };
    expect(await service.mockPaymentStatus(session_id)).toMatchObject({ payment_status: "unpaid", status: "open", amount_total: 4_000 });

    const record = await store.getMockPayment(session_id);
    await store.saveMockPayment({ ...record!, status: "paid", paidAt: NOW.toISOString() });
    expect(await service.mockPaymentStatus(session_id)).toMatchObject({ payment_status: "paid", status: "complete" });
  });

  it("should schedule a settlement by a later date and tell the agent the due date", async () => {
    const { service } = setup();
    const maria = { ...CTX, conversationId: "conv_maria", accountId: "VR-1002" };
    await service.verifyIdentity(maria, { dateOfBirth: "1984-09-23", zipCode: "30309" });
    const result = await service.createArrangement(maria, { planType: "settlement", firstPaymentUsd: 688, discountPct: 20, firstPaymentDate: "2026-11-30" });
    expect(result).toMatchObject({ first_payment: { amount: "$688.00", due: "Monday, November 30" }, total: "$688.00" });
    expect(String(result["next_step"])).toContain("due by Monday, November 30");
  });

  it("should explain the allowed range when the negotiated amount is outside the mandate", async () => {
    const { service } = setup();
    await service.verifyIdentity(CTX, DANIEL);
    await expectAppError(service.createArrangement(CTX, { ...DANIEL_DEAL, discountPct: 30 }), "amount_out_of_range");
    await expectAppError(service.createArrangement(CTX, { planType: "payment_plan", firstPaymentUsd: 25 }), "amount_out_of_range");
  });

  it("should keep the arrangement and say so when the email cannot be sent", async () => {
    const { service, store } = setup({ email: new FailingEmail() });
    await service.verifyIdentity(CTX, DANIEL);
    const result = await service.createArrangement(CTX, DANIEL_DEAL);
    expect(result).toMatchObject({ status: "created", email: "not sent" });
    expect(String(result["next_step"])).toContain("email failed");
    expect((await store.getSession(CTX.conversationId))?.arrangement?.emailedAt).toBeUndefined();
  });

  it("should keep the arrangement and offer a callback when the payment provider fails", async () => {
    const { service } = setup({ payments: new FailingPayments() });
    await service.verifyIdentity(CTX, DANIEL);
    const result = await service.createArrangement(CTX, DANIEL_DEAL);
    expect(result).toMatchObject({ status: "created" });
    expect(result).not.toHaveProperty("_state");
    expect(String(result["next_step"])).toContain("payment link failed");
  });
});

describe("CollectionsService: escalations and playbook", () => {
  it("should unlock the hardship plan after the customer declares a hardship", async () => {
    const { service } = setup();
    await service.verifyIdentity(CTX, DANIEL);
    await expectAppError(service.createArrangement(CTX, { planType: "hardship_plan", firstPaymentUsd: 0, installmentUsd: 25 }), "plan_not_available");

    const escalation = await service.escalate(CTX, { reason: "hardship_review", summary: "Lost his job last week." });
    expect(escalation).toMatchObject({ collection_paused: false });
    const result = await service.createArrangement(CTX, { planType: "hardship_plan", firstPaymentUsd: 0, installmentUsd: 25 });
    expect(result).toMatchObject({ plan_type: "hardship_plan", first_payment: "none today", remaining_after_plan: "$1,050.00" });
  });

  it("should pause collection after a dispute", async () => {
    const { service } = setup();
    await service.verifyIdentity(CTX, DANIEL);
    const escalation = await service.escalate(CTX, { reason: "dispute", summary: "Says the balance is wrong." });
    expect(escalation).toMatchObject({ collection_paused: true });
    await expectAppError(service.createArrangement(CTX, DANIEL_DEAL), "collection_paused");
  });

  it("should search the creditor playbook with the account's creditor once verified", async () => {
    const { service, playbook } = setup();
    await service.verifyIdentity(CTX, DANIEL);
    const result = await service.searchPlaybook(CTX, { question: "customer wants to talk to Northbank directly" });
    expect(playbook.questions).toEqual(["customer wants to talk to Northbank directly"]);
    expect(String(result["usage"])).toContain("never read it aloud");
  });

  it("should reject a conversation that switches to a different account", async () => {
    const { service } = setup();
    await service.verifyIdentity(CTX, DANIEL);
    await expectAppError(service.verifyIdentity({ ...CTX, accountId: "VR-1002" }, DANIEL), "session_account_mismatch");
  });
});
