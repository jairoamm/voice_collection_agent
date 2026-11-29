import { describe, expect, it } from "vitest";
import { isAuthorized } from "./auth.js";

const TOKEN = "a".repeat(48);

describe("isAuthorized", () => {
  it("should accept the token with or without the Bearer prefix", () => {
    expect(isAuthorized(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(isAuthorized(TOKEN, TOKEN)).toBe(true);
  });

  it("should reject a missing or different token", () => {
    expect(isAuthorized(undefined, TOKEN)).toBe(false);
    expect(isAuthorized("Bearer nope", TOKEN)).toBe(false);
    expect(isAuthorized("Bearer ", TOKEN)).toBe(false);
  });

  it("should fail closed when the configured token is too short", () => {
    expect(isAuthorized("Bearer short", "short")).toBe(false);
  });
});
