// The build-for-me endpoint (docs/api.md): POST /api/build with an intent,
// answered with an unsigned transaction that the caller checks with the SDK's
// checkIntent, signs with its own wallet and submits itself.
//
// Pure: the host passes each request in and writes the answer out, and gives
// the function that reads the chain and builds (the SDK's buildIntent on a
// provider). scripts/vercel-api.mjs packs it as a Vercel function.
//
// The provider's budget is shared with every visitor of the app, so builds
// are limited per client address and per instance, and only a few run at
// once. No answer carries the provider's address: Demeter puts the key in the
// host name.

import { type BuiltIntent, type Intent, IntentError, IntentReadError, intentToJson, parseIntent, type TradeQuote } from "verdict-off-chain";

export type ApiRequest = { method: string; contentType?: string; body: string; ip: string };
export type ApiResponse = { status: number; headers: Record<string, string>; body: string };

/** An intent is a few hundred bytes; anything much larger is not one. */
export const MAX_BODY_BYTES = 4096;
/** Builds one client address may ask for each minute, per instance. */
export const BUILDS_PER_IP_PER_MINUTE = 10;
/** Builds one instance serves each minute, from every client together. */
export const BUILDS_PER_INSTANCE_PER_MINUTE = 60;
/** Builds one instance runs at the same time (each evaluates scripts locally). */
export const BUILDS_AT_ONCE = 4;

const NEXT =
  "Check the transaction with checkIntent(tx, intent, address) against your own reads of the chain, sign it with your wallet " +
  "and submit it yourself. Never send the signed transaction back to this server.";

/** A token bucket per key: `perMinute` requests, refilled evenly over the minute. */
export function rateLimiter(perMinute: number, now: () => number = Date.now) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  const rate = perMinute / 60_000;
  return {
    /** Take one request for `key`: 0 when allowed, else the seconds until one is. */
    take(key: string): number {
      const t = now();
      if (buckets.size > 10_000) for (const [k, b] of buckets) if (b.tokens + (t - b.at) * rate >= perMinute) buckets.delete(k);
      const b = buckets.get(key) ?? { tokens: perMinute, at: t };
      const tokens = Math.min(perMinute, b.tokens + (t - b.at) * rate);
      if (tokens < 1) {
        buckets.set(key, { tokens, at: t });
        return Math.max(1, Math.ceil((1 - tokens) / rate / 1000));
      }
      buckets.set(key, { tokens: tokens - 1, at: t });
      return 0;
    },
  };
}

export type BuildHandlerOptions = {
  build: (i: Intent) => Promise<BuiltIntent>;
  now?: () => number;
  perIp?: number;
  perInstance?: number;
  atOnce?: number;
  /** Strings no answer may contain (the provider's URL and host). */
  secrets?: string[];
};

const HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  // Any page or program may call it: there is no cookie or session to steal,
  // and the limits count client addresses, not origins.
  "access-control-allow-origin": "*",
};

const json = (status: number, body: unknown, extra: Record<string, string> = {}): ApiResponse => ({
  status,
  headers: { ...HEADERS, ...extra },
  body: JSON.stringify(body),
});

const fail = (status: number, error: string, extra: Record<string, string> = {}) => json(status, { error }, extra);

const decimal = (v: bigint, places = 6) => {
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(places + 1, "0");
  const frac = s.slice(-places).replace(/0+$/, "");
  return `${neg ? "-" : ""}${s.slice(0, -places)}${frac ? `.${frac}` : ""}`;
};

function quoteJson(q: TradeQuote | null) {
  if (!q) return null;
  return {
    route: q.route,
    side: q.side.toLowerCase(),
    quantity: q.qty.toString(),
    collateral: decimal(q.collateral),
    average: q.qty > 0n ? decimal(q.collateral / q.qty) : "0",
    lovelaceLeft: q.lovelace.toString(),
    fills: q.fills.map((f) => ({ order: `${f.order.utxo.input.txHash}#${f.order.utxo.input.outputIndex}`, take: f.take.toString(), give: f.give.toString() })),
  };
}

/** A message safe to send: no URL, none of `secrets`, one line, bounded. */
export function scrub(message: string, secrets: string[] = []): string {
  let m = message.replace(/\s+/g, " ").replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[address removed]");
  for (const s of secrets) if (s.length >= 4) m = m.split(s).join("[removed]");
  return m.length > 400 ? `${m.slice(0, 397)}...` : m;
}

/** The request handler. */
export function createBuildHandler(opts: BuildHandlerOptions): (req: ApiRequest) => Promise<ApiResponse> {
  const now = opts.now ?? Date.now;
  const perIp = rateLimiter(opts.perIp ?? BUILDS_PER_IP_PER_MINUTE, now);
  const perInstance = rateLimiter(opts.perInstance ?? BUILDS_PER_INSTANCE_PER_MINUTE, now);
  const atOnce = opts.atOnce ?? BUILDS_AT_ONCE;
  const secrets = (opts.secrets ?? []).filter((s) => s.length >= 4);
  let running = 0;

  return async (req) => {
    if (req.method === "OPTIONS") {
      return {
        status: 204,
        headers: { ...HEADERS, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "600" },
        body: "",
      };
    }
    if (req.method !== "POST") return fail(405, "Use POST with a JSON intent (docs/api.md)", { allow: "POST, OPTIONS" });
    if (!/^application\/json\b/i.test(req.contentType ?? "")) return fail(415, "Send the intent as application/json");
    if (new TextEncoder().encode(req.body).length > MAX_BODY_BYTES) return fail(413, `An intent is at most ${MAX_BODY_BYTES} bytes`);

    const wait = perIp.take(req.ip || "unknown");
    if (wait > 0) return fail(429, `Too many builds from this address; try again in ${wait} s`, { "retry-after": String(wait) });

    let intent: Intent;
    try {
      intent = parseIntent(JSON.parse(req.body) as unknown);
    } catch (e) {
      return fail(400, e instanceof IntentError ? e.message : "The body is not valid JSON");
    }

    const busy = perInstance.take("all");
    if (busy > 0 || running >= atOnce) {
      const after = String(Math.max(busy, 2));
      return fail(503, "The build server is busy; try again shortly", { "retry-after": after });
    }
    running++;
    try {
      const b = await opts.build(intent);
      return json(200, {
        tx: b.tx,
        txHash: b.txHash,
        fee: b.fee.toString(),
        validUntil: new Date(b.validUntil).toISOString(),
        summary: b.summary,
        quote: quoteJson(b.quote),
        intent: intentToJson(intent),
        next: NEXT,
      });
    } catch (e) {
      if (e instanceof IntentReadError) return fail(502, scrub(e.message, secrets));
      if (e instanceof IntentError) return fail(422, scrub(e.message, secrets));
      const message = e instanceof Error ? e.message : "";
      return fail(422, scrub(message ? `The transaction could not be built: ${message}` : "The transaction could not be built", secrets));
    } finally {
      running--;
    }
  };
}
