import { normalizeDate, type IsoDate } from "./dates.js";

export const MAX_FAILED_VERIFICATIONS = 2;

export type VerificationStatus = "pending" | "verified" | "locked";

export interface VerificationState {
  status: VerificationStatus;
  failedAttempts: number;
  verifiedAt?: string;
}

/** Identity data on file in the CRM. Never sent to the LLM. */
export interface IdentityOnFile {
  dateOfBirth: IsoDate;
  zipCode: string;
}

export interface VerificationInput {
  dateOfBirth: string;
  zipCode: string;
}

export type VerificationOutcome =
  | { result: "verified"; state: VerificationState }
  | { result: "already_verified"; state: VerificationState }
  | { result: "mismatch"; state: VerificationState; attemptsRemaining: number }
  | { result: "locked"; state: VerificationState };

export function initialVerification(): VerificationState {
  return { status: "pending", failedAttempts: 0 };
}

function normalizeZip(zip: string): string {
  return zip.replace(/\D/g, "").slice(0, 5);
}

/**
 * Right-party verification. The comparison happens server-side, so the LLM never sees the values on
 * file, and the response never says which field was wrong.
 */
export function verifyIdentity(
  onFile: IdentityOnFile,
  current: VerificationState,
  input: VerificationInput,
  now: Date = new Date(),
): VerificationOutcome {
  if (current.status === "verified") return { result: "already_verified", state: current };
  if (current.status === "locked") return { result: "locked", state: current };

  const matches =
    normalizeDate(input.dateOfBirth) === onFile.dateOfBirth && normalizeZip(input.zipCode) === onFile.zipCode;
  if (matches) {
    return { result: "verified", state: { ...current, status: "verified", verifiedAt: now.toISOString() } };
  }

  const failedAttempts = current.failedAttempts + 1;
  if (failedAttempts >= MAX_FAILED_VERIFICATIONS) {
    return { result: "locked", state: { ...current, status: "locked", failedAttempts } };
  }
  return {
    result: "mismatch",
    state: { ...current, failedAttempts },
    attemptsRemaining: MAX_FAILED_VERIFICATIONS - failedAttempts,
  };
}
