/**
 * Errors with an HTTP status and a stable code. Messages of 4xx errors are written for the agent:
 * the webhook tools use `tool_error_handling_mode: passthrough`, so the LLM reads them and recovers.
 */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export function badRequest(code: string, message: string): AppError {
  return new AppError(400, code, message);
}
