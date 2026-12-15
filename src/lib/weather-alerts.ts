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
 */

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
      // DRAFT wording, for LR (outside-facing).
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
