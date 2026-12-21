export class HttpError extends Error {
  constructor(public status: number, public code: string, message?: string, public details?: unknown, public headers?: Record<string, string>) {
    super(message ?? code);
  }
}
export const badRequest = (code: string, message?: string, details?: unknown) => new HttpError(400, code, message, details);
export const unauthorized = (code = "unauthorized", message = "Authentication required") => new HttpError(401, code, message);
export const forbidden = (code = "forbidden", message = "Not allowed") => new HttpError(403, code, message);
export const notFound = (code = "not_found", message = "Not found") => new HttpError(404, code, message);
export const conflict = (code: string, message?: string, details?: unknown) => new HttpError(409, code, message, details);
export const tooMany = (retryAfterSeconds: number) =>
  new HttpError(429, "rate_limited", "Too many requests, slow down", { retryAfterSeconds }, { "Retry-After": String(retryAfterSeconds) });
/** A dependency we need (auth store, sheet, LLM…) is down. Protected actions fail closed with this. */
export const unavailable = (code: string, message: string) => new HttpError(503, code, message);

/** Source can't write (CSV). API turns this into 409 read_only_source. */
export class ReadOnlySourceError extends HttpError {
  constructor(message = "This store's catalogue is connected read-only (CSV), so orders can't be stored. Connect a Google Sheet or Excel file to enable checkout.") {
    super(409, "read_only_source", message);
  }
}
