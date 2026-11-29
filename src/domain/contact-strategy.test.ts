import { describe, expect, it } from "vitest";
import { assessAccount } from "./assessment.js";
import { decideContact, localClock, rankQueue, type ContactInput } from "./contact-strategy.js";
import { findCustomerProfile } from "./crm.js";
import { mandateFor } from "./mandate.js";
import { findPlacedAccount } from "./portfolio.js";

const TODAY = "2026-11-13"; // a Friday
const MORNING_ET = new Date("2026-11-13T15:30:00Z"); // 10:30 AM ET, 7:30 AM PT

function input(accountId: string): ContactInput {
  const account = findPlacedAccount(accountId, TODAY);
  const profile = findCustomerProfile(accountId, TODAY);
  if (!account || !profile) throw new Error(`missing seed ${accountId}`);
  return { account, profile, assessment: assessAccount(account, profile, mandateFor("northbank"), TODAY) };
}

function check(decision: ReturnType<typeof decideContact>, id: string): { passed: boolean; detail: string } {
  const found = decision.checks.find((c) => c.id === id);
  if (!found) throw new Error(`missing check ${id}`);
  return found;
}

describe("decideContact", () => {
  it("should make Daniel callable with high priority when he broke two promises and his payday is within a week", () => {
    const decision = decideContact(input("VR-1001"), MORNING_ET, TODAY);

    expect(decision.status).toBe("ready");
    expect(decision.priority).toBe(78);
    expect(decision.factors.map((f) => f.label).slice(0, 3)).toEqual([
      "Broke 2 promises to pay in the last 12 days",
      "Payday expected Friday, November 20",
      "Placed 21 days ago: the first 30 days recover best",
    ]);
    expect(decision.checks.every((c) => c.passed)).toBe(true);
    expect(check(decision, "recent_conversation").detail).toBe("Last conversation 8 days ago");
    expect(check(decision, "calling_window").detail).toBe("10:30 AM ET there now");
  });

  it("should not call an account with an open dispute", () => {
    const decision = decideContact(input("VR-1004"), MORNING_ET, TODAY);

    expect(decision.status).toBe("do_not_call");
    expect(decision.blockedBy?.detail).toBe("Open dispute: no collection calls until the debt is verified");
    expect(decision.nextAttempt).toBeUndefined();
  });

  it("should hold calls while a promise to pay is pending and until the Reg F wait after the conversation ends", () => {
    const decision = decideContact(input("VR-1006"), MORNING_ET, TODAY);

    expect(decision.status).toBe("not_now");
    expect(decision.blockedBy).toMatchObject({ id: "pending_promise", detail: "$300.00 promised by Monday, November 16" });
    expect(check(decision, "recent_conversation")).toMatchObject({ passed: false, detail: "Spoke with the customer 2 days ago" });
    expect(decision.nextAttempt).toBe("Wednesday, November 18");
  });

  it("should stop calling when seven calls were placed in the last seven days", () => {
    const decision = decideContact(input("VR-1005"), MORNING_ET, TODAY);

    expect(decision.status).toBe("not_now");
    expect(decision.blockedBy).toMatchObject({ id: "call_frequency", detail: "7 of 7 calls in the last 7 days" });
    expect(decision.nextAttempt).toBe("Tomorrow, Saturday, November 14");
  });

  it("should not call before 8 AM at the customer's location", () => {
    const decision = decideContact(input("VR-1007"), MORNING_ET, TODAY);

    expect(decision.status).toBe("not_now");
    expect(decision.blockedBy).toMatchObject({ id: "calling_window", detail: "7:30 AM PT there now: outside the calling window" });
    expect(decision.nextAttempt).toBe("Today at 8:00 AM PT");
  });

  it("should allow the same account once the local calling window opens", () => {
    const decision = decideContact(input("VR-1007"), new Date("2026-11-13T16:05:00Z"), TODAY);

    expect(decision.status).toBe("ready");
  });

  it("should not call after 9 PM local time and offer the next morning", () => {
    const decision = decideContact(input("VR-1001"), new Date("2026-11-14T02:00:00Z"), TODAY);

    expect(decision.status).toBe("not_now");
    expect(decision.blockedBy?.id).toBe("calling_window");
    expect(decision.nextAttempt).toBe("Tomorrow at 8:00 AM ET");
  });

  it("should give a new placement that was never called a first-call boost", () => {
    const decision = decideContact(input("VR-1002"), MORNING_ET, TODAY);

    expect(decision.status).toBe("ready");
    expect(decision.factors.map((f) => f.label)).toEqual(
      expect.arrayContaining(["New placement: received 3 days ago", "Not reached by phone yet"]),
    );
  });
});

describe("rankQueue", () => {
  it("should rank callable accounts by priority and list the others after them without a rank", () => {
    const ids = ["VR-1001", "VR-1002", "VR-1003", "VR-1004", "VR-1005", "VR-1006", "VR-1007", "VR-1008"];
    const ranked = rankQueue(ids.map((id) => decideContact(input(id), MORNING_ET, TODAY)));

    expect(ranked.map((d) => [d.accountId, d.status, d.rank])).toEqual([
      ["VR-1001", "ready", 1],
      ["VR-1002", "ready", 2],
      ["VR-1008", "ready", 3],
      ["VR-1003", "ready", 4],
      ["VR-1005", "not_now", undefined],
      ["VR-1006", "not_now", undefined],
      ["VR-1007", "not_now", undefined],
      ["VR-1004", "do_not_call", undefined],
    ]);
  });
});

describe("localClock", () => {
  it("should report midnight as hour 0 in the customer's time zone", () => {
    expect(localClock(new Date("2026-11-13T05:00:00Z"), "America/New_York")).toMatchObject({ hour: 0, minute: 0, time: "12:00 AM", zone: "ET" });
  });
});
