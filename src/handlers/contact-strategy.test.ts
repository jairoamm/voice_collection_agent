import type { Context } from "aws-lambda";
import { describe, expect, it } from "vitest";
import { simulatedSystems } from "../adapters/systems.js";
import { CallQueueService } from "../app/call-queue.js";
import { createQueueHandler, parseAsOf } from "./contact-strategy.js";

const handler = createQueueHandler(new CallQueueService(simulatedSystems()));

const NOW = new Date("2026-11-13T10:00:00Z");
const CONTEXT = { awsRequestId: "req-123" } as Context;

describe("parseAsOf", () => {
  it("should default to now when asOf is missing", () => {
    expect(parseAsOf(undefined, NOW)).toBe(NOW);
  });

  it("should accept an ISO timestamp within 36 hours of now", () => {
    expect(parseAsOf("2026-11-13T15:30:00Z", NOW)?.toISOString()).toBe("2026-11-13T15:30:00.000Z");
  });

  it("should reject malformed, non-string or far-away timestamps", () => {
    expect(parseAsOf("tomorrow", NOW)).toBeUndefined();
    expect(parseAsOf(1_700_000_000, NOW)).toBeUndefined();
    expect(parseAsOf("2026-11-20T15:30:00Z", NOW)).toBeUndefined();
  });
});

describe("contact strategy handler", () => {
  it("should return a structured error with the request id when asOf is invalid", async () => {
    await expect(handler({ asOf: "not-a-date" }, CONTEXT)).resolves.toEqual({
      error: { code: "invalid_as_of", message: "asOf must be an ISO timestamp within 36 hours of now.", requestId: "req-123" },
    });
  });

  it("should return the ranked queue for a valid request", async () => {
    const response = await handler({}, CONTEXT);

    expect("queue" in response && response.queue.entries).toHaveLength(8);
  });
});
