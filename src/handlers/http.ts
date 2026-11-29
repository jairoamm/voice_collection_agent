import type { APIGatewayProxyResult } from "aws-lambda";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

export function json(statusCode: number, body: unknown): APIGatewayProxyResult {
  return { statusCode, headers: { ...JSON_HEADERS }, body: JSON.stringify(body) };
}

/** Structured error body: { error: { code, message, requestId } }. */
export function errorResponse(statusCode: number, code: string, message: string, requestId: string): APIGatewayProxyResult {
  return json(statusCode, { error: { code, message, requestId } });
}

export function lowerCaseHeaders(headers: Record<string, string | undefined> | null | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) if (value !== undefined) result[key.toLowerCase()] = value;
  return result;
}
