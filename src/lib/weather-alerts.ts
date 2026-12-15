/**
 * weather-alerts — gateway-side pre-settlement check (plan
 * ops/plans/PPB_UPGRADE_PLAN_2026-12-14.md md5 93f8c3af, Part B §1 rule 2).
 *
 * Runs in index.ts's POST-oracle body validator, i.e. AFTER the payment
 * wrapper: an unpaid probe still gets its 402 (Bazaar crawlers need it), and a
 * paid request with an unusable point gets a 400 — which cancels settlement
 * (@x402/express cancels on any status >= 400), so it is never charged.
 *
 * The upstream (data-feeds/weather/alerts_geo.py) re-validates everything and
 * is authoritative; this is the cheap box check the plan puts in the gateway.
 * COVERAGE_BOXES must equal alerts_geo.py's — test/unit/weather-alerts.test.ts
 * pins the two against each other when the data-feeds checkout is present.
 *
 * PRIVACY: nothing here echoes a coordinate. Details name the field and the
 * rule, never the value (the location is the caller's, plan rule 5).
 *
 * Pure (no imports) so tests can load it without index.ts's app.listen().
 * index.ts mounts the middleware and limiter options built here, passing its
 * own normalizeGatePath and clientIpKey in, so the tests exercise the exact
 * functions the gateway runs (fix round 6, plan c3267c65, SEC F6-1 to F6-3).
 */

/** The one path this module guards, in normalizeGatePath's canonical form. */
export const WEATHER_ALERTS_PATH = "/feeds/weather-alerts";

/** [latMin, latMax, lonMin, lonMax]. Generous on purpose: NWS /points (422
 *  no_nws_grid upstream) is the real arbiter. VI, Guam/CNMI and AS are left out
 *  until probed. */
export const WEATHER_ALERTS_COVERAGE_BOXES: Readonly<Record<string, readonly [number, number, number, number]>> = {
  conus: [24.0, 49.6, -125.1, -66.8],
  alaska: [51.0, 71.6, -180.0, -129.9],
  aleutians_west_of_180: [50.5, 55.5, 172.0, 180.0],
  hawaii: [18.5, 22.5, -160.8, -154.5],
  puerto_rico: [17.8, 18.6, -68.0, -65.2],
};

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Truncate toward zero to 4 decimals, for the box check only. Float arithmetic
 *  can land 0.0001 off the upstream's Decimal truncation (authoritative); that
 *  only matters exactly on a box edge, where the upstream decides. */
export function trunc4(v: number): number {
  return Math.trunc(v * 10_000) / 10_000;
}

export function inWeatherAlertsCoverage(lat: number, lon: number): boolean {
  return Object.values(WEATHER_ALERTS_COVERAGE_BOXES).some(
    ([a, b, c, d]) => lat >= a && lat <= b && lon >= c && lon <= d,
  );
}

export interface PreCheckRefusal {
  error: "invalid_request_body" | "out_of_coverage";
  detail: string;
}

/**
 * null = let the request through to the upstream. Only lat/lon and coverage
 * are checked here; every other field is validated upstream (a 400 there is
 * equally never charged).
 */
export function weatherAlertsPreCheck(body: unknown): PreCheckRefusal | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { error: "invalid_request_body", detail: "weather-alerts: request body must be a JSON object" };
  }
  const { lat, lon } = body as Record<string, unknown>;
  if (!isNum(lat) || lat < -90 || lat > 90) {
    return { error: "invalid_request_body", detail: "weather-alerts: lat must be a number in [-90, 90]" };
  }
  if (!isNum(lon) || lon < -180 || lon > 180) {
    return { error: "invalid_request_body", detail: "weather-alerts: lon must be a number in [-180, 180]" };
  }
  if (!inWeatherAlertsCoverage(trunc4(lat), trunc4(lon))) {
    return {
      error: "out_of_coverage",
      detail: "weather-alerts v1 covers the US: CONUS, Alaska, Hawaii, Puerto Rico",
    };
  }
  return null;
}

/** Upstream 503 codes that mean "retry shortly" — passed through as 503 (not
 *  collapsed to 502) so a caller can tell a freshness refusal from an outage.
 *  Every one is uncharged either way (status >= 400). */
export const WEATHER_ALERTS_RETRYABLE_503: ReadonlySet<string> = new Set([
  "alerts_unavailable",
  "outlook_unavailable",
  "points_unavailable",
  "upstream_busy",
]);

/**
 * Status the gateway returns for a NON-ok upstream response. Always >= 400, so
 * the x402 middleware cancels settlement and the caller is never charged for a
 * refusal: retryable 503s stay 503, other 5xx collapse to 502 (house rule), a
 * 4xx passes through, and anything else that is not ok (a 1xx/3xx that fetch
 * surfaces) becomes 502 rather than a status that could settle.
 */
export function weatherAlertsErrorStatus(upstreamStatus: number, detail: string): number {
  if (upstreamStatus === 503 && WEATHER_ALERTS_RETRYABLE_503.has(detail)) return 503;
  if (upstreamStatus >= 500) return 502;
  if (upstreamStatus >= 400) return upstreamStatus;
  return 502;
}

// ── fix round 6 (REV4 review of PR #10; plan c3267c65; SEC 974414a6) ───────

/** A relayed refusal code must look like one of the upstream's own fixed codes.
 *  Strict on purpose: a foreign service answering on the upstream port must not
 *  get arbitrary text in front of a buyer (REV4 #2). */
const UPSTREAM_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** Fallback code when an upstream refusal is not one of its own fixed codes. */
export const WEATHER_ALERTS_UPSTREAM_ERROR = "upstream_error";

/**
 * REV4 #2: the code a non-ok upstream response is relayed under, as `error` —
 * the same field the gateway's own pre-check refusals use (ERROR_SCHEMA in
 * openapi.ts), so `error === "out_of_coverage"` matches either source. The
 * upstream's human `detail` is NOT relayed (new buyer-facing words would need
 * LR); only the code, and only when it matches UPSTREAM_CODE_RE.
 */
export function weatherAlertsRefusalCode(rawBody: string): string {
  try {
    const body: unknown = JSON.parse(rawBody);
    if (body !== null && typeof body === "object" && !Array.isArray(body)) {
      const code = (body as Record<string, unknown>).error;
      if (typeof code === "string" && UPSTREAM_CODE_RE.test(code)) return code;
    }
  } catch {
    /* not JSON — fall through */
  }
  return WEATHER_ALERTS_UPSTREAM_ERROR;
}

/**
 * REV4 #4 under SEC F6-1: why a 2xx upstream body must NOT be served (and so
 * must not settle), or null when it may be. Checks claims, not the signature:
 * the body must be `{answer: {feed: "weather-alerts", …}, attestation: {signer,
 * signature, …}}` (alerts_geo.py query() and _sign_answer()), and the signer
 * must equal the gateway's published WEATHER_ALERTS_SIGNER. The comparison is
 * MANDATORY: with no signer configured the answer is refused (F6-1), so the
 * feed cannot sell until the deploy step sets it. Returns a fixed class name
 * only — never anything from the body (it holds the caller's point).
 */
export function weatherAlertsAnswerProblem(rawBody: string, expectedSigner: string | undefined): string | null {
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return "not_json";
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return "not_an_object";
  const { answer, attestation } = body as Record<string, unknown>;
  if (answer === null || typeof answer !== "object" || Array.isArray(answer)) return "no_answer";
  if ((answer as Record<string, unknown>).feed !== "weather-alerts") return "wrong_feed";
  if (attestation === null || typeof attestation !== "object" || Array.isArray(attestation)) return "no_attestation";
  const { signer, signature } = attestation as Record<string, unknown>;
  if (typeof signer !== "string" || signer.length === 0) return "no_signer";
  if (typeof signature !== "string" || signature.length === 0) return "no_signature";
  if (!weatherAlertsSignerConfigured(expectedSigner)) return "signer_not_configured";
  if (signer.toLowerCase() !== expectedSigner.toLowerCase()) return "signer_mismatch";
  return null;
}

/** The refusal code when no signer is published (LR record WQ, W2): served as
 *  503 with exactly `{"error": "signer_not_configured"}`, no detail. */
export const WEATHER_ALERTS_SIGNER_NOT_CONFIGURED = "signer_not_configured";

/** True iff a published weather-alerts signer is configured (fix round 7,
 *  REV6 #2): a 0x-prefixed 20-byte hex address (FD pass 1, L4 — a blank or
 *  malformed value counts as not configured, and gets the boot warning). The
 *  handler checks it BEFORE the upstream call, and weatherAlertsAnswerProblem
 *  checks it again after (F6-1), on the same value. */
export function weatherAlertsSignerConfigured(signer: unknown): signer is string {
  return typeof signer === "string" && /^0x[0-9a-fA-F]{40}$/.test(signer);
}

/** Structural request/response shapes, so this module stays import-free. */
interface GuardReq {
  method: string;
  path: string;
  originalUrl: string;
  headers: Record<string, string | string[] | undefined>;
}
interface GuardRes {
  status(code: number): { json(body: unknown): unknown };
  setHeader(name: string, value: string): unknown;
}

/** True iff this request targets the weather-alerts route under the gate's own
 *  normalization (case, duplicate slashes, %2F, trailing slash), with "\" folded
 *  to "/" first: @x402/core's route matcher folds backslashes (normalizePath in
 *  core server/index.js), so `/feeds\weather-alerts` still gets a 402 challenge
 *  whose resource.url is built from req.originalUrl (FD pass 1, L1). Folding
 *  here only, not in normalizeGatePath, which is gateway-wide (F-GW4). */
export function isWeatherAlertsPath(req: Pick<GuardReq, "path">, normalize: (p: string) => string): boolean {
  return normalize(req.path.replace(/\\/g, "/")) === WEATHER_ALERTS_PATH;
}

/**
 * REV4 #6 under SEC F6-2: refuse any request to the weather-alerts route whose
 * raw URL carries a "?" — BEFORE the payment middleware, so no 402 challenge's
 * resource.url (built from req.originalUrl) ever carries a query string, and so
 * a point sent as ?lat=&lon= never reaches the facilitator. Raw "?" on purpose:
 * a bare trailing "?" parses to an empty query. Fixed body; never echoes it.
 * Fix round 7 (REV6 #1): a raw "#" is refused the same way, with the same
 * body (LR WQ W1): a client that sends a fragment unstripped would otherwise
 * put the point in resource.url. "%23" is a path byte, not a fragment.
 */
export function weatherAlertsQueryGuard(normalize: (p: string) => string) {
  return (req: GuardReq, res: GuardRes, next: () => void): unknown => {
    if (isWeatherAlertsPath(req, normalize) && /[?#]/.test(req.originalUrl)) {
      return res.status(400).json({ error: "query_string_not_allowed" });
    }
    return next();
  };
}

/**
 * Fix round 7 (REV6 #7): `Cache-Control: no-store` on every response of the
 * weather-alerts route — the answer embeds the caller's point and every query
 * shares one URL. Mounted before the query guard and the paid limiter, so
 * their 400 and 429 carry it too.
 */
export function weatherAlertsNoStore(normalize: (p: string) => string) {
  return (req: GuardReq, res: GuardRes, next: () => void): unknown => {
    if (isWeatherAlertsPath(req, normalize)) res.setHeader("Cache-Control", "no-store");
    return next();
  };
}

/** Paid requests per IP per minute on weather-alerts (founder GO, fix round 6:
 *  "#3 option A at 60/min/IP"). Also a product limit: one paying caller can
 *  make at most 1 query/s. */
export const WEATHER_ALERTS_PAID_LIMIT_PER_MIN = 60;

/** A POST to the weather-alerts route carrying an x402 payment header (either
 *  name @x402 reads). Unpaid probes get a 402 and never reach NWS: not counted. */
export function isWeatherAlertsPaidPost(req: GuardReq, normalize: (p: string) => string): boolean {
  if (req.method !== "POST" || !isWeatherAlertsPath(req, normalize)) return false;
  const h = req.headers;
  return Boolean(h["payment-signature"] || h["x-payment"]);
}

/**
 * REV4 #3 option A under SEC F6-3: options for an express-rate-limit limiter
 * that index.ts mounts on every path BEFORE the payment middleware, keyed by
 * the gateway's clientIpKey. Over the limit it answers 429 before verify, so
 * nothing is charged and no NWS call is made. Bounds the NWS budget one IP can
 * spend on verified-but-never-settled requests to 60 of NWS_RPS 5 × 60 = 300.
 */
export function weatherAlertsPaidLimiterOptions<K>(keyGenerator: K, normalize: (p: string) => string) {
  return {
    windowMs: 60_000,
    limit: WEATHER_ALERTS_PAID_LIMIT_PER_MIN,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator,
    skip: (req: GuardReq) => !isWeatherAlertsPaidPost(req, normalize),
    message: { error: "rate_limited" },
  };
}
