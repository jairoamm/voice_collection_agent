type Level = "info" | "warn" | "error";

/** One JSON line per log entry. Never pass customer PII or secrets in `context`. */
export function log(level: Level, message: string, context: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ level, message, ...context });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
}

export function errorDetails(error: unknown): Record<string, unknown> {
  return error instanceof Error ? { errorName: error.name, errorMessage: error.message } : { errorMessage: String(error) };
}
