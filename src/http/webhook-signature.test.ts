import { describe, expect, it } from "vitest";
import { signElevenLabsWebhook, verifyElevenLabsSignature } from "./webhook-signature.js";

const SECRET = "wsec_" + "s".repeat(40);
const BODY = JSON.stringify({ type: "post_call_transcription", data: { conversation_id: "conv_1" } });
const NOW = new Date("2026-11-13T15:30:00Z");
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);

describe("verifyElevenLabsSignature", () => {
  it("should accept a body signed with the webhook secret", () => {
    const header = signElevenLabsWebhook(BODY, SECRET, NOW_SECONDS - 60);

    expect(verifyElevenLabsSignature(BODY, header, SECRET, NOW)).toEqual({ valid: true });
  });

  it("should reject a body changed after signing", () => {
    const header = signElevenLabsWebhook(BODY, SECRET, NOW_SECONDS);

    expect(verifyElevenLabsSignature(BODY.replace("conv_1", "conv_2"), header, SECRET, NOW)).toEqual({ valid: false, reason: "bad_signature" });
  });

  it("should reject a signature made with another secret", () => {
    const header = signElevenLabsWebhook(BODY, "another-secret-of-enough-length", NOW_SECONDS);

    expect(verifyElevenLabsSignature(BODY, header, SECRET, NOW)).toEqual({ valid: false, reason: "bad_signature" });
  });

  it("should reject timestamps older than 30 minutes or more than 5 minutes in the future", () => {
    expect(verifyElevenLabsSignature(BODY, signElevenLabsWebhook(BODY, SECRET, NOW_SECONDS - 31 * 60), SECRET, NOW)).toEqual({
      valid: false,
      reason: "stale_timestamp",
    });
    expect(verifyElevenLabsSignature(BODY, signElevenLabsWebhook(BODY, SECRET, NOW_SECONDS + 6 * 60), SECRET, NOW)).toEqual({
      valid: false,
      reason: "future_timestamp",
    });
  });

  it("should fail closed without a secret or a well-formed header", () => {
    const header = signElevenLabsWebhook(BODY, SECRET, NOW_SECONDS);

    expect(verifyElevenLabsSignature(BODY, header, undefined, NOW)).toEqual({ valid: false, reason: "no_secret" });
    expect(verifyElevenLabsSignature(BODY, undefined, SECRET, NOW)).toEqual({ valid: false, reason: "missing_header" });
    expect(verifyElevenLabsSignature(BODY, "v0=abc", SECRET, NOW)).toEqual({ valid: false, reason: "malformed_header" });
    expect(verifyElevenLabsSignature(BODY, `t=abc,${header.split(",")[1]}`, SECRET, NOW)).toEqual({ valid: false, reason: "malformed_header" });
  });
});
