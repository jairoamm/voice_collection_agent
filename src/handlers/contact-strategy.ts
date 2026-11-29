import type { Context } from "aws-lambda";
import { simulatedSystems } from "../adapters/systems.js";
import { CallQueueService, type QueueView } from "../app/call-queue.js";
import { errorDetails, log } from "../logger.js";
import { DynamoStore } from "../store/dynamo-store.js";
import { requireEnv } from "./config.js";

/**
 * Contact strategy Lambda: builds the prioritized call queue for the collector console.
 *
 * It has no HTTP route. The console invokes it with IAM credentials (lambda:InvokeFunction), so nothing new is
 * reachable from the internet. In production the same queue would also feed the outbound dialer on a schedule.
 */
/** asOf may move the clock this far from now (demo rehearsals outside calling hours); anything else is rejected. */
const MAX_AS_OF_SKEW_MS = 36 * 60 * 60 * 1000;

export interface QueueRequest {
  /** ISO timestamp to build the queue as of; defaults to now. */
  asOf?: unknown;
}

export type QueueResponse = { queue: QueueView } | { error: { code: string; message: string; requestId: string } };

export function parseAsOf(value: unknown, now: Date): Date | undefined {
  if (value === undefined || value === null || value === "") return now;
  if (typeof value !== "string") return undefined;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || Math.abs(parsed.getTime() - now.getTime()) > MAX_AS_OF_SKEW_MS) return undefined;
  return parsed;
}

export function createQueueHandler(service: CallQueueService): (event: QueueRequest | null, context: Context) => Promise<QueueResponse> {
  return async (event, context) => {
    const started = Date.now();
    const asOf = parseAsOf(event?.asOf, new Date());
    if (!asOf) {
      log("warn", "Call queue request rejected", { awsRequestId: context.awsRequestId, reason: "invalid_as_of" });
      return {
        error: {
          code: "invalid_as_of",
          message: "asOf must be an ISO timestamp within 36 hours of now.",
          requestId: context.awsRequestId,
        },
      };
    }
    try {
      const queue = await service.buildQueue(asOf);
      log("info", "Call queue built", {
        awsRequestId: context.awsRequestId,
        entries: queue.entries.length,
        ready: queue.entries.filter((e) => e.status === "ready").length,
        durationMs: Date.now() - started,
      });
      return { queue };
    } catch (error) {
      log("error", "Call queue failed", { awsRequestId: context.awsRequestId, ...errorDetails(error) });
      throw error;
    }
  };
}

let deployed: ReturnType<typeof createQueueHandler> | undefined;

/** Lambda entry point. The CRM includes the call log, so a call that ended in a plan or a dispute changes the ranking. */
export function handler(event: QueueRequest | null, context: Context): Promise<QueueResponse> {
  deployed ??= createQueueHandler(new CallQueueService(simulatedSystems(new DynamoStore(requireEnv("TABLE_NAME")))));
  return deployed(event, context);
}
