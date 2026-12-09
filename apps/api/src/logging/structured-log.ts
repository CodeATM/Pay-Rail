import type { Request } from "express";
import { AppError } from "@payrail/shared";

const SENSITIVE_KEY =
  /(authorization|proxy-authorization|cookie|secret|token|password|passwd|credential|api[-_]?key|database[-_]?url|connection[-_]?string|signature|private[-_]?key|access[-_]?key|customer|email|phone|card|pan|ssn|address)/i;
const CREDENTIAL_URL = /[a-z][a-z\d+.-]*:\/\/[^/\s:@]+:[^/\s@]+@[^\s]+/gi;
const BEARER_TOKEN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SENSITIVE_INLINE =
  /(authorization|proxy-authorization|cookie|secret|token|password|passwd|credential|api[-_]?key|database[-_]?url|connection[-_]?string|signature|private[-_]?key|access[-_]?key|email|phone|card|pan|ssn)\s*[=:]\s*("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi;

const REDACTED = "[REDACTED]";

/** Driver error fields that identify a failure without carrying row values. */
const SAFE_ERROR_FIELDS = [
  "code",
  "errno",
  "syscall",
  "constraint",
  "routine",
  "schema",
  "table",
  "column",
  "sqlState",
  "sqlstate",
] as const;

export function redactForLog(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return value.replace(CREDENTIAL_URL, REDACTED).replace(BEARER_TOKEN, `Bearer ${REDACTED}`);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return value;
  }
  if (value instanceof Error) {
    // Error.message and Error.stack can contain URLs, headers or provider
    // payloads. logApiError uses safeErrorDiagnosis() instead.
    const errorValue = value as Error & { code?: unknown; status?: number };
    return {
      name: errorValue.name,
      ...(typeof errorValue.code === "string" ? { code: errorValue.code } : {}),
      ...(typeof errorValue.status === "number" ? { status: errorValue.status } : {}),
    };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return REDACTED;
    seen.add(value);
    return value.map((item) => redactForLog(item, seen));
  }
  if (typeof value === "object") {
    if (seen.has(value)) return REDACTED;
    seen.add(value);
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = SENSITIVE_KEY.test(key) ? REDACTED : redactForLog(entry, seen);
    }
    return result;
  }
  return REDACTED;
}

function redactErrorText(value: string): string {
  const redacted = redactForLog(value);
  const text = typeof redacted === "string" ? redacted : REDACTED;
  return text.replace(SENSITIVE_INLINE, (_match, key: string) => `${key}=${REDACTED}`);
}

/** Stack frame locations only. The first line contains the message and is dropped. */
function errorStackFrames(stack: string): string[] {
  return stack
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 8)
    .map(redactErrorText);
}

function errorPart(value: unknown, includeDetails: boolean): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    return includeDetails ? { name: "StringError", message: redactErrorText(value) } : undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;

  const source = value as Record<string, unknown>;
  const part: Record<string, unknown> = {};

  if (typeof source.name === "string") part.name = source.name;
  for (const field of SAFE_ERROR_FIELDS) {
    const fieldValue = source[field];
    if (typeof fieldValue === "string" || typeof fieldValue === "number") {
      part[field] = fieldValue;
    }
  }
  if (typeof source.stack === "string") {
    const frames = errorStackFrames(source.stack);
    if (frames.length > 0) part.stackFrames = frames;
  }
  if (includeDetails) {
    if (typeof source.message === "string") part.message = redactErrorText(source.message);
    if (typeof source.stack === "string") part.stack = redactErrorText(source.stack);
  }

  return Object.keys(part).length > 0 ? part : undefined;
}

/** Structured cause information for 500s. Never includes driver `detail` text. */
export function safeErrorDiagnosis(error: unknown, includeDetails = false): unknown {
  const parts: Record<string, unknown>[] = [];
  const seen = new WeakSet<object>();
  let current: unknown = error;

  for (let depth = 0; current !== undefined && current !== null && depth < 6; depth += 1) {
    if (typeof current === "object" && seen.has(current)) break;
    if (typeof current === "object") seen.add(current);

    const part = errorPart(current, includeDetails);
    if (part) parts.push(part);

    current = (current as { cause?: unknown } | null)?.cause;
  }

  if (parts.length === 0) return { name: "UnknownError" };
  return parts.length === 1 ? parts[0] : parts;
}

type LogLevel = "info" | "warn" | "error";

export function logStructured(level: LogLevel, event: string, context: Record<string, unknown>): void {
  const line = JSON.stringify(redactForLog({ level, event, ...context }));
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.info(line);
  }
}

export interface LogApiErrorOptions {
  /** Include redacted error messages and stacks. Never enabled in production. */
  includeDetails?: boolean;
}

const WEBHOOK_PATH = /^\/webhooks\/[^/]+\/[^/]+\/[^/]+$/;

function safeRequestPath(path: string): string {
  // The final URL segment is the webhook URL's capability token. The dedicated
  // webhook logs carry a one-way fingerprint for correlation instead.
  return WEBHOOK_PATH.test(path) ? path.replace(/[^/]+$/, "[REDACTED]") : path;
}

export function logApiError(
  request: Request,
  error: unknown,
  options: LogApiErrorOptions = {},
): void {
  const appError = error instanceof AppError ? error : undefined;
  const errorType =
    error instanceof Error ? error.name : typeof error === "string" ? "StringError" : "UnknownError";
  const includeDetails = options.includeDetails === true;

  logStructured("error", "api_error", {
    requestId: request.requestId,
    method: request.method,
    path: safeRequestPath(request.path),
    status: appError?.status ?? 500,
    errorType,
    code: appError?.code ?? "internal_error",
    ...(appError
      ? { message: appError.message }
      : { diagnosis: safeErrorDiagnosis(error, includeDetails) }),
  });
}
