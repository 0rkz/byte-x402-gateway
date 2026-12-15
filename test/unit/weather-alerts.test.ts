/**
 * weather-alerts (plan ops/plans/PPB_UPGRADE_PLAN_2026-12-14.md md5 93f8c3af,
 * Part B §1) — gateway wiring, pre-settlement check, price, and the pins
 * against the upstream (data-feeds/weather/alerts_geo.py).
 *
 * index.ts can't be imported (app.listen at import), so its wiring is pinned
 * from source, the same way post-oracles.test.ts and oracle-attestation.test.ts
 * do it. Upstream pins skip when the data-feeds checkout is absent (set
 * BYTE_UPSTREAM_ROOT to a dir holding data-feeds/).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { feedRegistry } from "../../src/lib/config.js";
import { POST_ORACLES, ORACLE_BODY_ATTESTATION } from "../../src/lib/post-oracles.js";
import {
  buildOpenApiDoc,
  ORACLE_REQUEST_SCHEMAS,
  ORACLE_REQUEST_EXAMPLES,
  ORACLE_RESPONSE_EXAMPLES,
} from "../../src/lib/openapi.js";
import {
  weatherAlertsPreCheck,
  inWeatherAlertsCoverage,
  trunc4,
  WEATHER_ALERTS_COVERAGE_BOXES,
  WEATHER_ALERTS_RETRYABLE_503,
  weatherAlertsErrorStatus,
} from "../../src/lib/weather-alerts.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const upstreamRoot = process.env.BYTE_UPSTREAM_ROOT ?? resolve(repoRoot, "..");
const upstreamFile = resolve(upstreamRoot, "data-feeds/weather/alerts_geo.py");
const upstreamSkip = existsSync(upstreamFile) ? false : `upstream not found at ${upstreamFile} (set BYTE_UPSTREAM_ROOT)`;

/** Source lines with `//` and block-comment lines dropped. */
const code = (src: string) => src.split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");
const indexSrc = readFileSync(resolve(repoRoot, "src/index.ts"), "utf8");
const index = code(indexSrc);

function postHandler(id: string): string {
  const start = index.indexOf(`app.post("/feeds/${id}"`);
  assert.ok(start !== -1, `no app.post handler for /feeds/${id}`);
  return index.slice(start, index.indexOf("\n});", start));
}

const feed = feedRegistry.find((f) => f.id === "weather-alerts");

// ── registry, price, classification ───────────────────────────────────────
test("registry: weather-alerts is a priced, non-publisher POST oracle at $0.10 (founder GO 2026-12-14, D4)", () => {
  assert.ok(feed, "weather-alerts in feedRegistry");
  assert.equal(feed!.priceAtomic, "100000");
  assert.equal(feed!.endpoint, "/feeds/weather-alerts");
  assert.equal(feed!.publisher, undefined, "no GET broadcast route");
  assert.equal(feed!.disclaimerCategory, "civic");
  assert.ok(POST_ORACLES.has("weather-alerts"));
  assert.equal(ORACLE_BODY_ATTESTATION["weather-alerts"], "always");
});

test("registry: GET /feeds/weather (the listed feed) is unchanged by this slug", () => {
  const w = feedRegistry.find((f) => f.id === "weather");
  assert.ok(w);
  assert.equal(w!.priceAtomic, "5000");
  assert.ok(!POST_ORACLES.has("weather"));
});

test("outside-facing copy is LR's pinned words and avoids the words LR2 barred", () => {
  const challenge = /"weather-alerts":\s*\n\s*"([^"]+)"/.exec(indexSrc);
  assert.ok(challenge, "PAYMENT_CHALLENGE_DESCRIPTION has a weather-alerts entry");
  // Description and challenge text are LR's words (LR record 28e892c0 VU4/VU5,
  // words file 76072fe3 #2/#3; the hashes below are the words file's). The
  // example note is unchanged (VU1 read it; VU6a's optional rewording was not
  // folded). Any wording change must touch this test and go back to LR.
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  assert.equal(sha(feed!.description), "ad28d0bb33b3f26713adc8b60dfa9f7d107a16faf59b4fabe3468e2780b310a3", "registry description changed: LR must read it");
  assert.equal(sha(challenge![1]), "3e06cc79f74f0045352eed6256aa15d417f0047db6b5e8922518c8c9b4b7ad78", "402 challenge text changed: LR must read it");
  assert.equal(sha(ORACLE_RESPONSE_EXAMPLES["weather-alerts"]._note as string), "7265e23f25dbdc82ad612afd0824bc8dc3bbd840a141ad7758af363b88612346", "OpenAPI note changed: LR must read it");
  assert.ok(challenge![1].length <= 300, `challenge description is ${challenge![1].length} chars (> 300 budget)`);
  // LR2 BX2b: the word "guarantee" must not reach weather-alerts copy at all
  // (not even "not guaranteed"); BX1: no "official". Covers every string this
  // feed adds: registry + challenge description and its OpenAPI request/answer
  // schemas and response example.
  const doc = buildOpenApiDoc();
  const op = (doc.paths as Record<string, Record<string, any>>)["/feeds/weather-alerts"].post;
  const added = [
    feed!.description,
    challenge![1],
    JSON.stringify(ORACLE_REQUEST_SCHEMAS["weather-alerts"]),
    JSON.stringify(op.responses["200"]?.content?.["application/json"]?.schema?.properties?.answer ?? {}),
    JSON.stringify(ORACLE_RESPONSE_EXAMPLES["weather-alerts"]),
  ];
  // One exemption, exact: LR's own VU5 sentence, which DENIES being an official
  // source (founder fold GO 2026-12-15 kept it by name). BX1 still bars
  // "official" everywhere else, so "official NWS alerts" would fail here.
  const VU5_SENTENCE =
    "It does not replace official warnings: in an emergency, follow the National Weather Service and local authorities.";
  assert.equal(feed!.description.split(VU5_SENTENCE).length - 1, 1, "VU5 sentence present exactly once");
  for (const text of added) {
    assert.doesNotMatch(text, /guarantee/i, "no 'guarantee' (LR2 BX2b)");
    assert.doesNotMatch(text.split(VU5_SENTENCE).join(""), /\bofficial\b/i, "no 'official' (LR2 BX1)");
  }
});

// ── pre-settlement check ──────────────────────────────────────────────────
test("pre-check: lat/lon types and ranges → 400 invalid_request_body", () => {
  for (const body of [null, [], "x", {}, { lat: "41", lon: -87 }, { lat: 41, lon: Infinity }, { lat: 91, lon: 0 }, { lat: 0, lon: -181 }, { lat: true, lon: -87 }]) {
    const r = weatherAlertsPreCheck(body);
    assert.ok(r, `refused: ${JSON.stringify(body)}`);
    assert.equal(r!.error, "invalid_request_body");
  }
});

test("pre-check: coverage boxes (probed edges + the Aleutians across 180°)", () => {
  const inside: Record<string, [number, number]> = {
    Chicago: [41.8781, -87.6298], Honolulu: [21.3069, -157.8583], "San Juan": [18.4655, -66.1057],
    Fairbanks: [64.8378, -147.7164], Attu: [52.9, 173.2], "Key West": [24.5551, -81.78],
    "Gulf 27,-92 (box passes; upstream 422s on no grid)": [27, -92], "Toronto (box passes; upstream 422s)": [43.6532, -79.3832],
  };
  const outside: Record<string, [number, number]> = {
    London: [51.5074, -0.1278], Guam: [13.4443, 144.7937], "St Thomas VI (not probed)": [18.3381, -64.8941],
    "Mexico City": [19.4326, -99.1332],
  };
  for (const [n, [la, lo]] of Object.entries(inside)) assert.equal(weatherAlertsPreCheck({ lat: la, lon: lo }), null, n);
  for (const [n, [la, lo]] of Object.entries(outside)) assert.equal(weatherAlertsPreCheck({ lat: la, lon: lo })?.error, "out_of_coverage", n);
});

test("pre-check never echoes the caller's point", () => {
  for (const body of [{ lat: 51.50741, lon: -0.12781 }, { lat: 91.12345, lon: 0 }, { lat: 41.5, lon: "-87.12345" }]) {
    const r = weatherAlertsPreCheck(body);
    assert.ok(r);
    assert.doesNotMatch(JSON.stringify(r), /51\.50|0\.127|91\.12|87\.12/);
  }
});

test("trunc4 truncates toward zero", () => {
  assert.equal(trunc4(41.87819), 41.8781);
  assert.equal(trunc4(-87.62989), -87.6298);
  assert.ok(inWeatherAlertsCoverage(trunc4(49.60009), trunc4(-95)), "49.6000x truncates onto the box edge");
});

// ── index.ts wiring (from source) ─────────────────────────────────────────
test("index.ts: the box check runs in the post-payment validator, after the payment wrapper", () => {
  const wrapper = index.indexOf("return activePaymentMiddleware(req, res, next);");
  const check = index.indexOf("weatherAlertsPreCheck(req.body)");
  assert.ok(wrapper !== -1 && check !== -1);
  assert.ok(check > wrapper, "pre-check is mounted after the payment wrapper (unpaid probes still get 402)");
  assert.match(index, /if \(slug === "weather-alerts"\) \{\s*const refusal = weatherAlertsPreCheck\(req\.body\);\s*if \(refusal\) return res\.status\(400\)\.json\(refusal\);/);
});

test("index.ts: the handler forwards the BODY (never URL params), byte-for-byte, and passes retryable 503s through", () => {
  const h = postHandler("weather-alerts");
  assert.match(h, /fetch\(`\$\{config\.weatherAlertsUrl\}\/query`/);
  assert.match(h, /body: JSON\.stringify\(body\)/);
  assert.doesNotMatch(h, /req\.query|originalUrl|req\.params/);
  assert.match(h, /await sendAttestedRaw\(res, text\)/);
  assert.match(h, /if \(upstream\.ok\) \{\s*await sendAttestedRaw\(res, text\);\s*\} else \{/);
  assert.match(h, /res\.status\(weatherAlertsErrorStatus\(upstream\.status, detail\)\)\.json\(/);
  // The only res.status calls are the mapped error and the proxy-failure 502.
  assert.deepEqual([...h.matchAll(/res\.status\(([^)]*\)?)\)/g)].map((m) => m[1]).sort(), ["502", "weatherAlertsErrorStatus(upstream.status, detail)"]);
  // ALLOWLIST (fix plan 56743ee5, F3 / FD pass 3 G3e-g): `res` appears only in
  // these four forms, each exactly once. Anything else (res.json, res.jsonp,
  // res.type().send, res.set().json, res.status(422)...) could answer 2xx or the
  // wrong status, and a 2xx SETTLES the payment for a refusal.
  const allowed = [
    "async (req, res) =>",
    "await sendAttestedRaw(res, text);",
    "res.status(weatherAlertsErrorStatus(upstream.status, detail)).json({",
    "res.status(502).json({",
  ];
  // Run on the RAW source slice, comments included (FD fix-line pass 1, LOW-1):
  // the comment-stripped slice dropped any line starting with "/*", so
  // "/**/ res.json(...)" could hide from this check.
  const rawStart = indexSrc.indexOf(`app.post("/feeds/weather-alerts"`);
  const raw = indexSrc.slice(rawStart, indexSrc.indexOf("\n});", rawStart));
  let rest = raw;
  for (const form of allowed) {
    assert.equal(rest.split(form).length - 1, 1, `expected exactly one ${form}`);
    rest = rest.replace(form, "");
  }
  assert.equal(rest.match(/\bres\b/g), null, "res used outside the allowlisted forms");
  // Server-side logs never carry the request body (it holds the caller's point).
  for (const line of h.split("\n").filter((l) => /console\.|logProxyFailure/.test(l))) {
    assert.doesNotMatch(line, /\breq\b|\bbody\b/, line.trim());
  }
  assert.match(h, /signal: AbortSignal\.timeout\(UPSTREAM_FETCH_TIMEOUT_MS\)/);
});

test("index.ts: signer pin comes from env only (no hardcoded fallback)", () => {
  assert.match(index, /\["weather-alerts", process\.env\.WEATHER_ALERTS_SIGNER\]/);
});

// ── OpenAPI contract ──────────────────────────────────────────────────────
test("openapi: POST /feeds/weather-alerts at 100000 atomic, body schema requires lat+lon, no GET", () => {
  const doc = buildOpenApiDoc();
  const p = (doc.paths as Record<string, Record<string, any>>)["/feeds/weather-alerts"];
  assert.ok(p?.post, "POST operation");
  assert.equal(p.get, undefined);
  assert.deepEqual(p.post.requestBody.content["application/json"].schema.required, ["lat", "lon"]);
  assert.match(JSON.stringify(p.post["x-payment-info"]), /100000/);
});

test("openapi: the request example passes the schema's required keys and the pre-check", () => {
  const ex = ORACLE_REQUEST_EXAMPLES["weather-alerts"];
  const schema = ORACLE_REQUEST_SCHEMAS["weather-alerts"] as { required: string[]; properties: Record<string, unknown> };
  for (const k of schema.required) assert.ok(k in ex, k);
  for (const k of Object.keys(ex)) assert.ok(k in schema.properties, `example key ${k} is in the schema`);
  assert.equal(weatherAlertsPreCheck(ex), null);
});

// ── pins against the upstream ─────────────────────────────────────────────
const upstreamSrc = () => readFileSync(upstreamFile, "utf8");

test("upstream: coverage boxes equal alerts_geo.py COVERAGE_BOXES", { skip: upstreamSkip }, () => {
  const block = /COVERAGE_BOXES = \{([\s\S]*?)\n\}/.exec(upstreamSrc());
  assert.ok(block, "COVERAGE_BOXES in alerts_geo.py");
  const py: Record<string, number[]> = {};
  for (const m of block![1].matchAll(/"([a-z0-9_]+)":\s*\(([^)]+)\)/g)) py[m[1]] = m[2].split(",").map((x) => Number(x.trim()));
  const ts = Object.fromEntries(Object.entries(WEATHER_ALERTS_COVERAGE_BOXES).map(([k, v]) => [k, [...v]]));
  assert.deepEqual(py, ts);
});

test("upstream: request schema properties equal alerts_geo.py ALLOWED_KEYS", { skip: upstreamSkip }, () => {
  const m = /ALLOWED_KEYS = frozenset\(\{([\s\S]*?)\}\)/.exec(upstreamSrc());
  assert.ok(m, "ALLOWED_KEYS in alerts_geo.py");
  const py = [...m![1].matchAll(/"([a-z_]+)"/g)].map((x) => x[1]).sort();
  const props = Object.keys((ORACLE_REQUEST_SCHEMAS["weather-alerts"] as any).properties).sort();
  assert.deepEqual(py, props);
});

test("upstream: every retryable 503 code passed through is one the upstream actually raises as 503", { skip: upstreamSkip }, () => {
  const src = upstreamSrc();
  for (const code503 of WEATHER_ALERTS_RETRYABLE_503) {
    assert.match(src, new RegExp(`(Refusal\\(503, |_fail\\(\\w+, 503, )"${code503}"`), code503);
  }
});

test("upstream: default port matches the gateway fallback URL (8103)", { skip: upstreamSkip }, () => {
  assert.match(upstreamSrc(), /WEATHER_ALERTS_PORT", "8103"/);
  const cfg = readFileSync(resolve(repoRoot, "src/lib/config.ts"), "utf8");
  assert.match(cfg, /weatherAlertsUrl: process\.env\.WEATHER_ALERTS_URL \|\| "http:\/\/127\.0\.0\.1:8103"/);
});

// ── fix round after FD pass 1 (M4) ─────────────────────────────────────────
test("error status mapping: never < 400 (a refusal must cancel settlement); retryable 503s stay 503", () => {
  for (const code of WEATHER_ALERTS_RETRYABLE_503) assert.equal(weatherAlertsErrorStatus(503, code), 503, code);
  assert.equal(weatherAlertsErrorStatus(503, "signing_unavailable"), 502);
  assert.equal(weatherAlertsErrorStatus(503, "upstream error"), 502);
  assert.equal(weatherAlertsErrorStatus(500, "internal_error"), 502);
  assert.equal(weatherAlertsErrorStatus(400, "invalid_request"), 400);
  assert.equal(weatherAlertsErrorStatus(400, "out_of_coverage"), 400);
  assert.equal(weatherAlertsErrorStatus(422, "no_nws_grid"), 422);
  for (let st = 100; st < 600; st++) assert.ok(weatherAlertsErrorStatus(st, "alerts_unavailable") >= 400, String(st));
});

test("prices: every feed is pinned — the 12 at main fa9f15c unchanged, weather-alerts 100000 (founder GO 2026-12-14)", () => {
  // A price change anywhere must be a deliberate edit of this table (each
  // price needs its own founder GO).
  assert.deepEqual(Object.fromEntries(feedRegistry.map((f) => [f.id, f.priceAtomic])), {
    weather: "5000",
    earthquakes: "3000",
    "runtime-eol": "20000",
    "threat-intel": "50000",
    "address-reputation": "100000",
    "pkg-verdict": "100000",
    "sanctions-screen": "100000",
    "reasoning-verdict": "100000",
    "merchant-screen": "100000",
    "positioning-snapshot": "30000",
    "cctp-attestation-latency": "10000",
    "regime-signal": "20000",
    "weather-alerts": "100000",
  });
});

test("pre-check truncates before the box test (FD pass 2, G14)", () => {
  // 49.60009 is outside the CONUS box (max 49.6) untruncated, inside once truncated
  // to 4 decimals — the same point the upstream asks NWS for.
  assert.equal(weatherAlertsPreCheck({ lat: 49.60009, lon: -95 }), null);
  assert.equal(weatherAlertsPreCheck({ lat: 49.6001, lon: -95 })?.error, "out_of_coverage");
});
