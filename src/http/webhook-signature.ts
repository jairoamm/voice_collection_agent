import { createHmac } from "node:crypto";
import { safeEqual } from "./auth.js";

/**
 * Verifies the HMAC signature ElevenLabs puts on its webhooks, the same check the official SDKs run
 * (constructEvent / construct_event): header `ElevenLabs-Signature: t=<unix seconds>,v0=<hex>`, where the hex is
 * HMAC-SHA256(secret, "<t>.<raw body>") with the secret ElevenLabs generated when the webhook was created.
 */
export const SIGNATURE_HEADER = "elevenlabs-signature";
/** Same tolerance as the SDKs. It also covers ElevenLabs' retry schedule (the last retry comes 30 minutes later). */
const MAX_AGE_SECONDS = 30 * 60;
/** Stricter than the SDKs: a timestamp from the future is a replay or a broken clock. */
const MAX_FUTURE_SKEW_SECONDS = 5 * 60;

export type SignatureFailure = "no_secret" | "missing_header" | "malformed_header" | "stale_timestamp" | "future_timestamp" | "bad_signature";
export type SignatureCheck = { valid: true } | { valid: false; reason: SignatureFailure };

export function verifyElevenLabsSignature(rawBody: string, header: string | undefined, secret: string | undefined, now: Date): SignatureCheck {
  if (!secret || secret.length < 16) return { valid: false, reason: "no_secret" };
  if (!header) return { valid: false, reason: "missing_header" };
  let timestamp: string | undefined;
  let signature: string | undefined;
  for (const part of header.split(",")) {
    const item = part.trim();
    if (item.startsWith("t=")) timestamp = item.slice(2);
    else if (item.startsWith("v0=")) signature = item;
  }
  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || !signature) return { valid: false, reason: "malformed_header" };
  const age = Math.floor(now.getTime() / 1000) - Number(timestamp);
  if (age > MAX_AGE_SECONDS) return { valid: false, reason: "stale_timestamp" };
  if (age < -MAX_FUTURE_SKEW_SECONDS) return { valid: false, reason: "future_timestamp" };
  const expected = `v0=${createHmac("sha256", secret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex")}`;
  return safeEqual(signature, expected) ? { valid: true } : { valid: false, reason: "bad_signature" };
}

/** Signs a body the way ElevenLabs does. For tests and local tooling only. */
export function signElevenLabsWebhook(rawBody: string, secret: string, timestampSeconds: number): string {
  const digest = createHmac("sha256", secret).update(`${timestampSeconds}.${rawBody}`, "utf8").digest("hex");
  return `t=${timestampSeconds},v0=${digest}`;
}
