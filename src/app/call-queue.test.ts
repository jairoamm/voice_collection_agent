import { describe, expect, it } from "vitest";
import { simulatedSystems } from "../adapters/systems.js";
import { CallQueueService } from "./call-queue.js";

const MORNING_ET = new Date("2026-11-13T15:30:00Z"); // Friday, 10:30 AM ET

describe("CallQueueService", () => {
  it("should list every placed account with Daniel first when the queue is built in the morning", async () => {
    const queue = await new CallQueueService(simulatedSystems()).buildQueue(MORNING_ET);

    expect(queue.asOfLabel).toBe("Friday, November 13 · 10:30 AM ET");
    expect(queue.entries).toHaveLength(8);
    expect(queue.entries.map((e) => `${e.rank ?? "-"} ${e.customer.fullName} ${e.status}`)).toEqual([
      "1 Daniel Reyes ready",
      "2 Maria Torres ready",
      "3 Carlos Mendez ready",
      "4 Kevin Brooks ready",
      "- Priya Nair not_now",
      "- Robert Kim not_now",
      "- Linda Okafor not_now",
      "- James Whitfield do_not_call",
    ]);
  });

  it("should join the core, the CRM and the contact strategy for the console", async () => {
    const queue = await new CallQueueService(simulatedSystems()).buildQueue(MORNING_ET);
    const daniel = queue.entries[0]!;

    expect(daniel).toMatchObject({
      accountId: "VR-1001",
      priority: 78,
      blockedReason: null,
      nextAttempt: null,
      customer: { fullName: "Daniel Reyes", firstName: "Daniel", city: "Miami", state: "FL", localTime: "10:30 AM ET" },
      account: { creditor: "Northbank", product: "Northbank credit card ending in 4417", balance: "$1,200.00", placedDaysAgo: 21 },
      signals: { brokenPromisesLast30Days: 2, payCycle: "Every other Friday; next Friday, November 20", income: "Variable", hardshipReported: false },
    });
    expect(daniel.reasons[0]).toBe("Broke 2 promises to pay in the last 12 days");
    expect(daniel.history[0]).toBe("Call 8 days ago: promised $200.00 by Sunday, November 8; not paid");
    expect(daniel.checks).toHaveLength(5);
  });

  it("should explain why an account cannot be called and when to try again", async () => {
    const queue = await new CallQueueService(simulatedSystems()).buildQueue(MORNING_ET);
    const robert = queue.entries.find((e) => e.accountId === "VR-1006")!;

    expect(robert).toMatchObject({ rank: null, blockedReason: "$300.00 promised by Monday, November 16", nextAttempt: "Wednesday, November 18" });
    expect(robert.history[0]).toBe("Call 2 days ago: promised $300.00 by Monday, November 16");
  });
});
