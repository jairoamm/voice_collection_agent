import { describe, expect, it } from "vitest";
import { ArrangementError, planArrangement, type ArrangementRequest } from "./arrangement.js";
import { assessAccount, type AccountAssessment } from "./assessment.js";
import { findCustomerProfile } from "./crm.js";
import { mandateFor } from "./mandate.js";
import { findPlacedAccount, type PlacedAccount } from "./portfolio.js";

const TODAY = "2026-11-11";

function context(accountId: string, options: { hardshipDeclared?: boolean } = {}): { account: PlacedAccount; assessment: AccountAssessment } {
  const account = findPlacedAccount(accountId, TODAY)!;
  const assessment = assessAccount(account, findCustomerProfile(accountId, TODAY)!, mandateFor("northbank"), TODAY, options);
  return { account, assessment };
}

const daniel = context("VR-1001");

function plan(request: ArrangementRequest, ctx = daniel): ReturnType<typeof planArrangement> {
  return planArrangement(ctx.account, ctx.assessment, request, TODAY);
}

function expectError(fn: () => unknown, code: ArrangementError["code"]): ArrangementError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ArrangementError);
    expect((error as ArrangementError).code).toBe(code);
    return error as ArrangementError;
  }
  throw new Error("expected an ArrangementError");
}

describe("planArrangement: payment_plan", () => {
  it("should schedule biweekly installments from the next payday when the customer pays $40 today", () => {
    const result = plan({ planType: "payment_plan", firstPaymentCents: 4_000, installmentCents: 5_000 });
    expect(result.firstPayment).toEqual({ dueDate: TODAY, amountCents: 4_000 });
    expect(result.installments).toHaveLength(24);
    expect(result.installments[0]).toEqual({ dueDate: "2026-11-13", amountCents: 5_000 });
    expect(result.installments[1]?.dueDate).toBe("2026-11-27");
    expect(result.installments.at(-1)?.amountCents).toBe(1_000);
    const paid = result.firstPayment!.amountCents + result.installments.reduce((sum, p) => sum + p.amountCents, 0);
    expect(paid).toBe(daniel.account.balanceCents);
  });

  it("should use the suggested installment when the agent does not send one", () => {
    expect(plan({ planType: "payment_plan", firstPaymentCents: 6_000 }).installments[0]?.amountCents).toBe(5_000);
  });

  it("should reject a first payment below the mandate minimum", () => {
    const error = expectError(() => plan({ planType: "payment_plan", firstPaymentCents: 3_000 }), "amount_out_of_range");
    expect(error.message).toContain("$40.00");
  });

  it("should reject a plan longer than the mandate allows and say which installment fits", () => {
    const error = expectError(() => plan({ planType: "payment_plan", firstPaymentCents: 4_000, installmentCents: 4_000 }), "plan_too_long");
    expect(error.message).toContain("$45.00");
  });
});

describe("planArrangement: discounted_plan", () => {
  it("should take 20% off and keep the payday cadence when every payment is on time", () => {
    const result = plan({ planType: "discounted_plan", firstPaymentCents: 4_000, installmentCents: 5_000, discountPct: 20 });
    expect(result).toMatchObject({ totalCents: 96_000, discountCents: 24_000, discountPct: 20, discountConditional: true, cadence: "biweekly" });
    expect(result.installments).toHaveLength(19);
    expect(result.installments.at(-1)).toEqual({ dueDate: "2027-07-23", amountCents: 2_000 });
  });

  it("should reject a discount above the mandate and require the discount explicitly", () => {
    expectError(() => plan({ planType: "discounted_plan", firstPaymentCents: 4_000, discountPct: 25 }), "amount_out_of_range");
    expectError(() => plan({ planType: "discounted_plan", firstPaymentCents: 4_000 }), "missing_value");
  });

  it("should reject a discounted plan that would finish after the window and say which installment fits", () => {
    const error = expectError(
      () => plan({ planType: "discounted_plan", firstPaymentCents: 4_000, installmentCents: 4_000, discountPct: 20 }),
      "plan_too_long",
    );
    expect(error.message).toContain("$46.00");
  });
});

describe("planArrangement: settlement and pay_in_full", () => {
  it("should price a settlement as a single discounted payment today", () => {
    const result = plan({ planType: "settlement", firstPaymentCents: 102_000, discountPct: 15 });
    expect(result).toMatchObject({ firstPayment: { dueDate: TODAY, amountCents: 102_000 }, discountCents: 18_000, installments: [] });
  });

  it("should schedule a settlement for a later date inside the window", () => {
    const result = plan({ planType: "settlement", firstPaymentCents: 96_000, discountPct: 20, firstPaymentDate: "2026-11-30" });
    expect(result.firstPayment).toEqual({ dueDate: "2026-11-30", amountCents: 96_000 });
  });

  it("should reject a settlement date after the pay-by date", () => {
    expectError(() => plan({ planType: "settlement", firstPaymentCents: 96_000, discountPct: 20, firstPaymentDate: "2026-12-31" }), "date_out_of_range");
  });

  it("should state the exact settlement amount when the agent sends a different one", () => {
    const error = expectError(() => plan({ planType: "settlement", firstPaymentCents: 90_000, discountPct: 15 }), "amount_out_of_range");
    expect(error.message).toContain("$1,020.00");
  });

  it("should accept paying the full balance", () => {
    expect(plan({ planType: "pay_in_full", firstPaymentCents: 120_000 }).totalCents).toBe(120_000);
  });
});

describe("planArrangement: hardship_plan", () => {
  it("should refuse a hardship plan when no hardship is documented or declared", () => {
    expectError(() => plan({ planType: "hardship_plan", firstPaymentCents: 0, installmentCents: 2_500 }), "plan_not_available");
  });

  it("should schedule reduced monthly payments without a payment today for a documented hardship", () => {
    const result = plan({ planType: "hardship_plan", firstPaymentCents: 0, installmentCents: 2_500 }, context("VR-1003"));
    expect(result.firstPayment).toBeUndefined();
    expect(result.installments).toHaveLength(6);
    expect(result.installments[0]).toEqual({ dueDate: "2026-12-11", amountCents: 2_500 });
    expect(result.remainingAfterPlanCents).toBe(230_000);
  });

  it("should allow a hardship plan once the customer declares a hardship in the call", () => {
    const declared = context("VR-1001", { hardshipDeclared: true });
    expect(plan({ planType: "hardship_plan", firstPaymentCents: 0, installmentCents: 3_000 }, declared).totalCents).toBe(18_000);
  });
});

describe("planArrangement: guards", () => {
  it("should refuse any arrangement when collection is on hold", () => {
    const held = { ...daniel, assessment: { ...daniel.assessment, holds: ["open dispute"] } };
    expectError(() => plan({ planType: "payment_plan", firstPaymentCents: 4_000 }, held), "plan_not_available");
  });

  it("should reject unknown plan types and fractional cents", () => {
    expectError(() => plan({ planType: "skip_payments", firstPaymentCents: 0 }), "plan_not_available");
    expectError(() => plan({ planType: "payment_plan", firstPaymentCents: 4_000.5 }), "amount_out_of_range");
  });
});
