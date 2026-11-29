import { describe, expect, it } from "vitest";
import { assessAccount, inferPayCycle } from "./assessment.js";
import { findCustomerProfile, type CustomerProfile } from "./crm.js";
import { addMonths } from "./dates.js";
import { mandateFor } from "./mandate.js";
import { findPlacedAccount, type PlacedAccount } from "./portfolio.js";

const TODAY = "2026-11-11"; // a Wednesday

function load(accountId: string): { account: PlacedAccount; profile: CustomerProfile } {
  const account = findPlacedAccount(accountId, TODAY);
  const profile = findCustomerProfile(accountId, TODAY);
  if (!account || !profile) throw new Error(`missing seed ${accountId}`);
  return { account, profile };
}

describe("inferPayCycle", () => {
  it("should detect a biweekly Friday pay cycle when past payments arrived every other Friday", () => {
    const { profile } = load("VR-1001");
    expect(inferPayCycle(profile, TODAY)).toEqual({ frequency: "biweekly", weekday: "Friday", nextPayday: "2026-11-13" });
  });

  it("should return unknown when payments are not on a regular biweekly schedule", () => {
    const { profile } = load("VR-1002");
    expect(inferPayCycle(profile, TODAY).frequency).toBe("unknown");
  });
});

describe("assessAccount", () => {
  it("should state broken promises and variable income as facts without choosing a strategy", () => {
    const { account, profile } = load("VR-1001");
    const assessment = assessAccount(account, profile, mandateFor("northbank"), TODAY);
    expect(assessment.holds).toEqual([]);
    expect(assessment.facts).toMatchObject({ brokenPromisesLast30Days: 2, incomePattern: "variable", hardshipReported: false, daysSincePlacement: 21 });
    expect(assessment).not.toHaveProperty("strategyId");
  });

  it("should list every offer the mandate allows with limits aligned to the customer's payday", () => {
    const { account, profile } = load("VR-1001");
    const { offers } = assessAccount(account, profile, mandateFor("northbank"), TODAY);
    expect(offers.paymentPlan).toMatchObject({
      minFirstPaymentCents: 4_000,
      suggestedFirstPaymentCents: 6_000,
      suggestedInstallmentCents: 5_000,
      defaultCadence: "biweekly",
      firstBiweeklyDate: "2026-11-13",
    });
    expect(offers.discountedPlan).toEqual({ maxDiscountPct: 20, minFirstPaymentCents: 4_000, minInstallmentCents: 4_000, finishBy: "2027-08-11" });
    expect(offers.settlement).toEqual({ suggestedDiscountPct: 15, maxDiscountPct: 30, payBy: "2026-12-11" });
    expect(offers.hardshipPlan).toBeUndefined();
  });

  it("should default to monthly installments when the pay cycle is unknown", () => {
    const { account, profile } = load("VR-1002");
    const assessment = assessAccount(account, profile, mandateFor("northbank"), TODAY);
    expect(assessment.offers.paymentPlan.defaultCadence).toBe("monthly");
    expect(assessment.facts).toMatchObject({ brokenPromisesLast30Days: 0, incomePattern: "regular" });
  });

  it("should offer a hardship plan when the CRM documents a hardship", () => {
    const { account, profile } = load("VR-1003");
    const { offers } = assessAccount(account, profile, mandateFor("northbank"), TODAY);
    expect(offers.hardshipPlan).toEqual({ minInstallmentCents: 2_500, months: 6, firstDate: "2026-12-11" });
  });

  it("should offer a hardship plan when the customer declares a hardship during the call", () => {
    const { account, profile } = load("VR-1001");
    const { offers } = assessAccount(account, profile, mandateFor("northbank"), TODAY, { hardshipDeclared: true });
    expect(offers.hardshipPlan).toBeDefined();
  });

  it("should put collection on hold when the CRM has a compliance flag", () => {
    const { account, profile } = load("VR-1001");
    const flagged = { ...profile, flags: { ...profile.flags, bankruptcy: true } };
    expect(assessAccount(account, flagged, mandateFor("northbank"), TODAY).holds).toEqual(["bankruptcy filing"]);
  });
});

describe("addMonths", () => {
  it("should clamp to the last day when the next month is shorter", () => {
    expect(addMonths("2027-01-31", 1)).toBe("2027-02-28");
    expect(addMonths("2026-11-11", 9)).toBe("2027-08-11");
  });
});
