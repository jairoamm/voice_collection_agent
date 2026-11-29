import { createHash, timingSafeEqual } from "node:crypto";

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time comparison. Hashing first makes both buffers the same length. */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * ElevenLabs authenticates MCP and webhook tool calls with a workspace secret sent in the Authorization
 * header. Both `Bearer <token>` and a raw `<token>` are accepted, because the MCP "secret token" field
 * stores the full header value.
 */
export function isAuthorized(authorizationHeader: string | undefined, expectedToken: string): boolean {
  if (!authorizationHeader || expectedToken.length < 32) return false;
  const presented = authorizationHeader.trim().replace(/^Bearer\s+/i, "");
  return presented.length > 0 && safeEqual(presented, expectedToken);
}
