import { describe, expect, it } from "vitest";
import { planArrangement } from "../domain/arrangement.js";
import { assessAccount } from "../domain/assessment.js";
import { findCustomerProfile } from "../domain/crm.js";
import { mandateFor } from "../domain/mandate.js";
import { findPlacedAccount } from "../domain/portfolio.js";
import { renderArrangementEmail, type ArrangementEmailInput } from "./arrangement-email.js";

const TODAY = "2026-11-11";

function input(accountId: string, request: Parameters<typeof planArrangement>[2], paymentUrl?: string): ArrangementEmailInput {
  const account = findPlacedAccount(accountId, TODAY)!;
  const assessment = assessAccount(account, findCustomerProfile(accountId, TODAY)!, mandateFor("northbank"), TODAY);
  return {
    customerFirstName: "Daniel",
    agencyName: "Vela Recovery",
    accountLabel: "Northbank credit card ending in 4417",
    confirmationNumber: "PA-123456",
    plan: planArrangement(account, assessment, request, TODAY),
    today: TODAY,
    paymentUrl,
    callbackNumber: "1-800-555-0199",
    callbackHours: "Monday to Friday, 8 AM to 8 PM Eastern",
  };
}

describe("renderArrangementEmail", () => {
  it("should put the discounted plan terms, the payment link and the condition in writing", () => {
    const email = renderArrangementEmail(
      input("VR-1001", { planType: "discounted_plan", firstPaymentCents: 4_000, installmentCents: 5_000, discountPct: 20 }, "http://127.0.0.1:4173/pay/cs_mock_abc"),
    );
    expect(email.subject).toBe("Your payment arrangement with Vela Recovery (confirmation PA-123456)");
    expect(email.text).toContain("Discount: 20% ($240.00), kept only if every payment is made on time");
    expect(email.text).toContain("Payment due today: $40.00");
    expect(email.text).toContain("18 payments of $50.00 every two weeks, from Friday, November 13, 2026 to Friday, July 9, 2027");
    expect(email.text).toContain("a final payment of $20.00 on Friday, July 23, 2027");
    expect(email.text).toContain("Pay $40.00 securely: http://127.0.0.1:4173/pay/cs_mock_abc");
    expect(email.text).toContain("the discount no longer applies");
    expect(email.html).toContain('href="http://127.0.0.1:4173/pay/cs_mock_abc"');
  });

  it("should end with the debt collector disclosure and an opt-out", () => {
    const email = renderArrangementEmail(input("VR-1001", { planType: "payment_plan", firstPaymentCents: 4_000 }));
    expect(email.text).toContain("Vela Recovery is a debt collector. This is an attempt to collect a debt");
    expect(email.text).toContain("reply STOP");
  });

  it("should say nothing is due today and what remains after a hardship plan", () => {
    const email = renderArrangementEmail(input("VR-1003", { planType: "hardship_plan", firstPaymentCents: 0, installmentCents: 2_500 }));
    expect(email.text).toContain("Payment due today: None");
    expect(email.text).toContain("$2,300.00 remains");
    expect(email.text).not.toContain("securely");
  });

  it("should escape customer values in the HTML version", () => {
    const email = renderArrangementEmail({ ...input("VR-1001", { planType: "payment_plan", firstPaymentCents: 4_000 }), customerFirstName: "<b>Dan</b>" });
    expect(email.html).toContain("&lt;b&gt;Dan&lt;/b&gt;");
    expect(email.html).not.toContain("<b>Dan</b>");
  });
});
