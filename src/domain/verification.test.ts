import { describe, expect, it } from "vitest";
import { initialVerification, verifyIdentity } from "./verification.js";

const onFile = { dateOfBirth: "1988-04-12", zipCode: "33130" };

describe("verifyIdentity", () => {
  it("should verify when date of birth and ZIP match, accepting US date format and spaced digits", () => {
    const outcome = verifyIdentity(onFile, initialVerification(), { dateOfBirth: "04/12/1988", zipCode: "3 3 1 3 0" });
    expect(outcome.result).toBe("verified");
    expect(outcome.state.status).toBe("verified");
  });

  it("should allow one retry without saying which field was wrong", () => {
    const outcome = verifyIdentity(onFile, initialVerification(), { dateOfBirth: "1988-04-12", zipCode: "33131" });
    expect(outcome).toMatchObject({ result: "mismatch", attemptsRemaining: 1 });
  });

  it("should lock after the second failed attempt and stay locked even with correct data", () => {
    const first = verifyIdentity(onFile, initialVerification(), { dateOfBirth: "1990-01-01", zipCode: "33130" });
    const second = verifyIdentity(onFile, first.state, { dateOfBirth: "1990-01-01", zipCode: "33130" });
    expect(second.result).toBe("locked");
    const third = verifyIdentity(onFile, second.state, onFile);
    expect(third.result).toBe("locked");
  });
});
