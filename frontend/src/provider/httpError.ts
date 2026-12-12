// What a failed provider request says, without the noise around it.
//
// Errors reach the app in three shapes:
// - axios errors (the SDK's strict address reads), with `response.status`
//   and `response.data`;
// - Mesh's providers' errors: a JSON string `{"data":…,"headers":…,"status":…}`
//   (or `{"code":…,"message":…}` when nothing answered), sometimes inside an
//   Error message after a prefix;
// - plain Errors and strings.
// The headers are dropped: they say nothing a person can act on, and their
// values (request ids, dates) hold digits that read as status codes to a
// text search ("…-1797040444687-…" contains "404").

export interface HttpErrorInfo {
  /** The HTTP status, when the error came with one. */
  status: number | null;
  /** The provider's own message, or the error's, without headers. */
  message: string;
  /** The response body, when there was one. */
  body: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const asStatus = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= 100 && n <= 599 ? n : null;
};

/** The JSON object a text holds: the whole text, or what follows a prefix ("Provider failed: {…}"). */
function jsonIn(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(text.slice(start, end + 1)) as unknown;
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

/** A provider's message in a response body: Blockfrost's `{error, message}`, Koios's `{message, hint}`, or text. */
export function bodyMessage(body: unknown): string | null {
  if (typeof body === "string") {
    const t = body.trim();
    if (!t) return null;
    const inner = jsonIn(t);
    return inner ? bodyMessage(inner) ?? t : t;
  }
  if (!isObj(body)) return null;
  for (const k of ["message", "error", "hint", "details", "info"]) {
    const v = body[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

function fromObject(o: Record<string, unknown>, fallback: string): HttpErrorInfo {
  // Mesh: {data, headers, status}; Blockfrost bodies: {status_code, error, message}.
  const status = asStatus(o.status) ?? asStatus(o.status_code) ?? asStatus(isObj(o.data) ? o.data.status_code : undefined);
  const response = "data" in o || "headers" in o;
  const message = (response ? bodyMessage(o.data) : bodyMessage(o)) ?? (response || status !== null ? "" : fallback);
  return { status, message, body: response ? o.data : undefined };
}

const STATUS_IN_TEXT = /status(?: code)? (\d{3})\b/i;

/** The status and message of a failed provider request. */
export function httpErrorInfo(e: unknown): HttpErrorInfo {
  if (e instanceof Error || (isObj(e) && isObj(e.response))) {
    const err = e as { message?: unknown; response?: { status?: unknown; data?: unknown } };
    const message = typeof err.message === "string" ? err.message : "";
    if (isObj(err.response)) {
      const status = asStatus(err.response.status);
      return { status, message: bodyMessage(err.response.data) ?? message, body: err.response.data };
    }
    const inner = jsonIn(message);
    if (inner && ("status" in inner || "data" in inner || "status_code" in inner)) return fromObject(inner, message);
    const m = STATUS_IN_TEXT.exec(message);
    return { status: m ? asStatus(m[1]) : null, message, body: undefined };
  }
  if (typeof e === "string") {
    const inner = jsonIn(e);
    if (inner) return fromObject(inner, e);
    const m = STATUS_IN_TEXT.exec(e);
    return { status: m ? asStatus(m[1]) : null, message: e, body: undefined };
  }
  if (isObj(e)) {
    let text = "";
    try {
      text = JSON.stringify({ ...e, headers: undefined });
    } catch {
      text = String(e);
    }
    return fromObject(e, text);
  }
  return { status: null, message: e === undefined || e === null ? "" : String(e), body: undefined };
}

/** True when the provider answered 404: an address it has never seen, a transaction it does not know. */
export function isNotFoundError(e: unknown): boolean {
  const { status, message } = httpErrorInfo(e);
  if (status !== null) return status === 404;
  return /\bnot.?found\b/i.test(message);
}

/** "message (HTTP status)", without headers, at most `max` characters. */
export function shortHttpError(e: unknown, max = 200): string {
  const { status, message } = httpErrorInfo(e);
  const text = message.trim() || (status !== null ? "The provider answered with an error" : "Unknown error");
  const withStatus = status !== null && !text.includes(String(status)) ? `${text} (HTTP ${status})` : text;
  return withStatus.length > max ? withStatus.slice(0, max) + "…" : withStatus;
}
