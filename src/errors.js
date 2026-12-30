export class ApiError extends Error {
  constructor(service, status, detail, request) {
    super(`${service} ${request ? request + " " : ""}returned ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "ApiError";
    this.service = service;
    this.status = status;
    this.detail = detail;
  }
}

/** Shortens an error body for logs and state lines; never more than one line. */
export function shortBody(text, max = 300) {
  const oneLine = String(text ?? "").replace(/\s+/g, " ").trim();
  return oneLine.length > max ? oneLine.slice(0, max - 1) + "…" : oneLine;
}

// Preserve a server's cooldown across cron runs without storing raw headers.
export function withRetryAfter(error, response) {
  if (response.status !== 429) return error;
  const value = response.headers?.get("retry-after")?.trim();
  if (!value) return error;
  const now = Date.now();
  const seconds = /^\d+$/.test(value);
  const retryAt = seconds ? now + Number(value) * 1000 : Date.parse(value);
  if (retryAt > now && retryAt <= 8.64e15 && (seconds || new Date(retryAt).toUTCString() === value)) {
    error.retryAt = retryAt;
  }
  return error;
}
