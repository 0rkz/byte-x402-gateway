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
  WEATHER_ALERTS_UPSTREAM_ERROR,
  WEATHER_ALERTS_PAID_LIMIT_PER_MIN,
  weatherAlertsRefusalCode,
  weatherAlertsAnswerProblem,
  weatherAlertsQueryGuard,
  weatherAlertsPaidLimiterOptions,
  weatherAlertsNoStore,
  weatherAlertsSignerConfigured,
  WEATHER_ALERTS_SIGNER_NOT_CONFIGURED,
  isWeatherAlertsPath,
} from "../../src/lib/weather-alerts.js";
import { challengeOutputExample, PAYMENT_CHALLENGE_OUTPUT_EXAMPLE } from "../../src/lib/openapi.js";
import { normalizeGatePath } from "../../src/lib/receipt-emitter.js";
import express from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { request as httpRequest } from "node:http";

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
  // LR record WR (c9fd5aaa, fix round 7): one coverage sentence inserted after the first.
  assert.equal(sha(feed!.description), "027018efe6fe4d12a06a1e7c3861cd6ba9c7eb00933e7a4c034f1fee6fc839d3", "registry description changed: LR must read it");
  assert.equal(feed!.description.length, 1435);
  {
    const latDesc = (buildOpenApiDoc().paths as Record<string, Record<string, any>>)["/feeds/weather-alerts"].post
      .requestBody.content["application/json"].schema.properties.lat.description as string;
    assert.equal(sha(latDesc), "b1caceafe9c56e3360ad490b1a444a7126a9db8792794af961bfb874824b2812", "lat description changed: LR must read it (record WR)");
  }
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
  // Fix round 6 (REV4 #4, SEC F6-1): the 2xx path serves only an answer that
  // passed weatherAlertsAnswerProblem against the PUBLISHED signer.
  assert.match(h, /const signer = ORACLE_SIGNERS\["weather-alerts"\];/);
  assert.match(h, /const problem = upstream\.ok \? weatherAlertsAnswerProblem\(text, signer\) : null;/);
  assert.match(h, /if \(upstream\.ok && problem === null\) \{\s*await sendAttestedRaw\(res, text\);\s*\} else if \(problem !== null\) \{/);
  // REV4 #2: the relayed refusal carries the upstream code as `error`, no detail.
  assert.match(h, /res\.status\(weatherAlertsErrorStatus\(upstream\.status, code\)\)\.json\(\{ error: code \}\);/);
  assert.doesNotMatch(h, /safeUpstreamDetail/);
  // The only res.status calls: the unset-signer 503 (fix round 7), the
  // refused-answer 502, the mapped error, the proxy-failure 502.
  assert.deepEqual([...h.matchAll(/res\.status\(([^)]*\)?)\)/g)].map((m) => m[1]).sort(), ["502", "502", "503", "weatherAlertsErrorStatus(upstream.status, code)"]);
  // ALLOWLIST (fix plan 56743ee5, F3 / FD pass 3 G3e-g; fix round 6 adds the
  // refused-answer 502): `res` appears only in these forms, each exactly once.
  // Anything else (res.json, res.jsonp, res.type().send, res.set().json,
  // res.status(422)...) could answer 2xx or the wrong status, and a 2xx SETTLES
  // the payment for a refusal. Longest 502 form first: the loop removes in order.
  const allowed = [
    "async (req, res) =>",
    "res.status(503).json({ error: WEATHER_ALERTS_SIGNER_NOT_CONFIGURED });",
    "await sendAttestedRaw(res, text);",
    'res.status(502).json({ error: "upstream_invalid_answer" });',
    "res.status(weatherAlertsErrorStatus(upstream.status, code)).json({ error: code });",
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
    // Fix round 7 (REV6 #3): nor the upstream body (`text`): status + code only.
    assert.doesNotMatch(line, /\btext\b/, line.trim());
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
  assert.equal(weatherAlertsErrorStatus(503, WEATHER_ALERTS_UPSTREAM_ERROR), 502);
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

// ── fix round 6 (REV4 review of PR #10; plan c3267c65; SEC 974414a6 F6-1..3) ─

/** Start an express app on an ephemeral loopback port, run fn, close it. */
async function withApp(mount: (app: express.Express) => void, fn: (base: string) => Promise<void>): Promise<void> {
  const app = express();
  mount(app);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** POST with the path sent exactly as given (no URL normalization by the client). */
function rawPost(base: string, path: string): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  const { hostname, port } = new URL(base);
  return new Promise((resolveP, reject) => {
    const req = httpRequest({ hostname, port, path, method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolveP({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end("{}");
  });
}

/** Stand-in for the x402 payment gate: counts calls (each would be a verify),
 *  402s an unpaid request with a PAYMENT-REQUIRED header, else passes on. */
function stubPaymentGate(counter: { verify: number }) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    counter.verify += 1;
    if (!req.headers["payment-signature"] && !req.headers["x-payment"]) {
      res.setHeader("PAYMENT-REQUIRED", "challenge");
      return res.status(402).json({});
    }
    return next();
  };
}

// A body shaped exactly like alerts_geo.py query(): {answer, attestation}, with
// the keys _sign_answer() returns (pinned against the upstream source below).
const SIGNER = "0x1111111111111111111111111111111111111111";
const goodAnswer = (signer = SIGNER, feed = "weather-alerts") =>
  JSON.stringify({
    answer: { feed, v: 1, point: { lat: 25.7617, lon: -80.1918, grid: "MFL/110,50" }, alerts: { count: 0, items: [] } },
    attestation: {
      payloadHash: "0x" + "ab".repeat(32),
      payloadLength: 120,
      deadline: 1_900_000_000,
      signer,
      signature: "0x" + "cd".repeat(65),
      domain: { name: "BYTE Library", version: "1", chainId: 421614 },
    },
  });

test("REV4 #4 / SEC F6-1: only a weather-alerts answer that claims the configured signer may be served (claims only: the gateway does not recover the signature)", () => {
  assert.equal(weatherAlertsAnswerProblem(goodAnswer(), SIGNER), null);
  assert.equal(weatherAlertsAnswerProblem(goodAnswer(SIGNER.toUpperCase().replace("0X", "0x")), SIGNER), null, "case-insensitive");
  assert.equal(weatherAlertsAnswerProblem("", SIGNER), "not_json", "empty 200");
  assert.equal(weatherAlertsAnswerProblem("<html>ok</html>", SIGNER), "not_json");
  assert.equal(weatherAlertsAnswerProblem("null", SIGNER), "not_an_object");
  assert.equal(weatherAlertsAnswerProblem("[]", SIGNER), "not_an_object");
  assert.equal(weatherAlertsAnswerProblem("{}", SIGNER), "no_answer");
  assert.equal(weatherAlertsAnswerProblem(goodAnswer(SIGNER, "weather"), SIGNER), "wrong_feed", "a foreign service on 8103");
  const noAtt = JSON.parse(goodAnswer());
  delete noAtt.attestation;
  assert.equal(weatherAlertsAnswerProblem(JSON.stringify(noAtt), SIGNER), "no_attestation");
  const noSig = JSON.parse(goodAnswer());
  noSig.attestation.signature = "";
  assert.equal(weatherAlertsAnswerProblem(JSON.stringify(noSig), SIGNER), "no_signature");
  const noSigner = JSON.parse(goodAnswer());
  delete noSigner.attestation.signer;
  assert.equal(weatherAlertsAnswerProblem(JSON.stringify(noSigner), SIGNER), "no_signer");
  assert.equal(weatherAlertsAnswerProblem(goodAnswer("0x2222222222222222222222222222222222222222"), SIGNER), "signer_mismatch");
  // F6-1: the comparison is mandatory — no configured signer means refuse.
  assert.equal(weatherAlertsAnswerProblem(goodAnswer(), undefined), "signer_not_configured");
  assert.equal(weatherAlertsAnswerProblem(goodAnswer(), ""), "signer_not_configured");
});

test("upstream: the answer/attestation keys the gateway checks are the ones alerts_geo.py emits", { skip: upstreamSkip }, () => {
  const src = readFileSync(upstreamFile, "utf8");
  assert.match(src, /"feed": "weather-alerts"/, "answer.feed");
  assert.match(src, /resp = \{"answer": ans\}/, "answer key");
  assert.match(src, /resp\["attestation"\] = _sign_answer\(/, "attestation key");
  const fn = src.slice(src.indexOf("def _sign_answer("));
  assert.match(fn, /"signer": to_cs\(publisher_address\), "signature": signature/, "_sign_answer returns signer + signature");
});

test("REV4 #2: a relayed refusal carries the upstream's own code as `error`, never free text", () => {
  assert.equal(weatherAlertsRefusalCode('{"error":"invalid_request","detail":"hours must be an integer in [1, 48]"}'), "invalid_request");
  assert.equal(weatherAlertsRefusalCode('{"error":"out_of_coverage"}'), "out_of_coverage");
  assert.equal(weatherAlertsRefusalCode('{"error":"no_nws_grid","detail":"x"}'), "no_nws_grid");
  for (const bad of ['{"error":"Upstream Error"}', '{"error":"a b"}', `{"error":"${"a".repeat(65)}"}`, '{"detail":"invalid_request"}', '{"error":7}', "[]", "null", "<html>", ""]) {
    assert.equal(weatherAlertsRefusalCode(bad), WEATHER_ALERTS_UPSTREAM_ERROR, bad);
  }
  // Retryable 503s still map through the relayed code.
  assert.equal(weatherAlertsErrorStatus(503, weatherAlertsRefusalCode('{"error":"upstream_busy"}')), 503);
  assert.equal(weatherAlertsErrorStatus(503, weatherAlertsRefusalCode("<html>")), 502);
});

test("SEC F6-2: the normalizer the tests use is byte-identical to the payment gate's own", () => {
  const body = (src: string, at: number) => src.slice(at, src.indexOf("\n}\n", at) + 2);
  const gate = body(indexSrc, indexSrc.indexOf("function normalizeGatePath("));
  const em = readFileSync(resolve(repoRoot, "src/lib/receipt-emitter.ts"), "utf8");
  const twin = body(em, em.indexOf("export function normalizeGatePath(")).replace(/^export /, "");
  assert.ok(gate.length > 50);
  assert.equal(twin, gate);
});

test("REV4 #6 / SEC F6-2: any raw '?' on the weather-alerts route → 400 before the payment gate, every spelling", async () => {
  const counter = { verify: 0 };
  await withApp(
    (app) => {
      app.use(weatherAlertsQueryGuard(normalizeGatePath));
      app.use(stubPaymentGate(counter));
      app.use((_req, res) => res.status(200).json({ ok: true }));
    },
    async (base) => {
      for (const p of ["/feeds/weather-alerts?lat=1&lon=2", "/feeds/weather-alerts?", "/FEEDS/weather-alerts?lat=1", "//feeds/weather-alerts?lat=1", "/feeds//weather-alerts?x", "/feeds/weather-alerts/?lat=1", "/Feeds/Weather-Alerts/?lat=1",
        // Backslash spellings @x402's route matcher folds to "/" (FD pass 1, L1).
        "/feeds\\weather-alerts?lat=1", "/feeds/weather-alerts\\?lat=1", "/feeds/weather-alerts/\\?lat=1"]) {
        // Raw request: fetch() drops a bare trailing "?" before sending.
        const r = await rawPost(base, p);
        assert.equal(r.status, 400, p);
        assert.equal(r.headers["payment-required"], undefined, `${p}: no challenge`);
        assert.deepEqual(JSON.parse(r.body), { error: "query_string_not_allowed" }, p);
      }
      assert.equal(counter.verify, 0, "the payment gate never ran for a query-string request");
      const ok = await fetch(base + "/feeds/weather-alerts", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(ok.status, 402);
      assert.equal(ok.headers.get("payment-required"), "challenge");
      const other = await fetch(base + "/feeds/pkg-verdict?x=1", { method: "POST", body: "{}" });
      assert.equal(other.status, 402, "other routes are untouched by this guard");
    },
  );
});

test("REV4 #3A / SEC F6-3: the 61st paid POST per IP per minute gets 429 with no verify and no upstream call", async () => {
  assert.equal(WEATHER_ALERTS_PAID_LIMIT_PER_MIN, 60);
  const counter = { verify: 0 };
  let upstream = 0;
  await withApp(
    (app) => {
      app.use(rateLimit(weatherAlertsPaidLimiterOptions((req: express.Request) => ipKeyGenerator(req.ip ?? "unknown"), normalizeGatePath)));
      app.use(stubPaymentGate(counter));
      app.use((_req, res) => {
        upstream += 1;
        res.status(200).json({ ok: true });
      });
    },
    async (base) => {
      const paid = { method: "POST", headers: { "content-type": "application/json", "payment-signature": "x" }, body: "{}" };
      // Unpaid probes are not counted: 70 of them all reach the gate (402).
      for (let i = 0; i < 70; i++) assert.equal((await fetch(base + "/feeds/weather-alerts", { method: "POST", body: "{}" })).status, 402);
      // Paid POSTs to other routes are not counted.
      for (let i = 0; i < 70; i++) assert.equal((await fetch(base + "/feeds/pkg-verdict", paid)).status, 200);
      counter.verify = 0;
      upstream = 0;
      // 60 paid weather-alerts POSTs pass, across spellings the gate treats as the same route.
      for (let i = 0; i < 60; i++) {
        const p = ["/feeds/weather-alerts", "/FEEDS/weather-alerts", "//feeds/weather-alerts/"][i % 3];
        assert.equal((await fetch(base + p, paid)).status, 200, `paid #${i + 1} ${p}`);
      }
      assert.equal(counter.verify, 60);
      assert.equal(upstream, 60);
      const r61 = await fetch(base + "/feeds/weather-alerts", paid);
      assert.equal(r61.status, 429);
      assert.deepEqual(await r61.json(), { error: "rate_limited" });
      // X-PAYMENT (the v1 header name) counts too.
      const xp = await fetch(base + "/FEEDS/weather-alerts", { method: "POST", headers: { "x-payment": "x" }, body: "{}" });
      assert.equal(xp.status, 429);
      assert.equal(counter.verify, 60, "no verify for the refused requests");
      assert.equal(upstream, 60, "no upstream call for the refused requests");
    },
  );
});

test("index.ts: both guards are mounted on every path, after canonicalization and before the payment gate (SEC F6-2, F6-3)", () => {
  const noStore = index.indexOf("app.use(weatherAlertsNoStore(normalizeGatePath));");
  const general = index.indexOf("app.use(generalLimiter);");
  const preflight = index.indexOf('if (req.method === "OPTIONS") {');
  const canon = index.indexOf("originalUrl = canonical;");
  const guard = index.indexOf("app.use(weatherAlertsQueryGuard(normalizeGatePath));");
  const limiter = index.indexOf("app.use(rateLimit(weatherAlertsPaidLimiterOptions(clientIpKey, normalizeGatePath)));");
  const gate = index.indexOf('app.use((req, res, next) => {\n  if (req.method === "POST" && isPaidRoute(req)) {');
  assert.ok([noStore, general, preflight, canon, guard, limiter, gate].every((i) => i !== -1), "all anchors found");
  // Fix round 7 (FD pass 1, L5): no-store is mounted before the global limiter
  // and the CORS preflight, so their responses on this route carry it too.
  assert.ok(noStore < general && general < preflight && preflight < canon, "no-store → global limiter → preflight → canonicalize");
  assert.ok(canon < guard && guard < limiter && limiter < gate, "canonicalize → query guard → limiter → payment gate");
});

// Challenge-size cap (founder line 2026-12-15, SEC 547d246b A1/A2; replaces the
// round-6 REV4 #5 relative pin "weather-alerts <= the largest other").
// Why a cap at all: clients echo the 402 declaration back inside PAYMENT-SIGNATURE,
// and CDP verify has rejected a whole paymentPayload when an echoed field was too
// large ("'paymentPayload' is invalid", silently: merchant-screen's 924-char
// description, 2026-07-29; see the 402-CHALLENGE note in index.ts). CDP's limit on
// the echo is unknown, so HTTP header limits alone do not bound it.
// Live reference (SEC 547d246b, one unpaid request): address-reputation's
// PAYMENT-REQUIRED is 4992 B base64 = 3775 B JSON (bazaar 2777), whole response
// header block 6277 B; Node http.maxHeaderSize is 16384. At the cap a declaration
// is ~315 B of JSON over that served-live size (~+420 B base64).
// A2 (deploy): F8, the first real paid weather-alerts call on the public path, is
// the live proof. A 402/400 at verify after a signed payment there = STOP (not a
// rollback; nothing settles), and the fix goes to a shorter text or a
// description-free 402 schema through LR.
const CHALLENGE_DECLARATION_CAP_BYTES = 3072;

test("SEC 547d246b A1: every POST oracle's 402 declaration is at most 3072 bytes", () => {
  assert.match(index, /output: \{ example: challengeOutputExample\(feedId\) \}/);
  assert.deepEqual(PAYMENT_CHALLENGE_OUTPUT_EXAMPLE["weather-alerts"], { feed: "weather-alerts" });
  // Same arguments as index.ts getExtensions(feedId, true) (index.ts can't be
  // imported: app.listen at import), measured in UTF-8 bytes as echoed.
  const size = (id: string) =>
    Buffer.byteLength(JSON.stringify(
      declareDiscoveryExtension({
        bodyType: "json",
        input: ORACLE_REQUEST_EXAMPLES[id] ?? {},
        inputSchema: ORACLE_REQUEST_SCHEMAS[id] ?? { properties: {} },
        output: { example: challengeOutputExample(id) },
      } as never),
    ), "utf8");
  const ids = [...POST_ORACLES];
  assert.ok(ids.length >= 6 && ids.includes("weather-alerts") && ids.includes("address-reputation"));
  for (const id of ids) {
    const n = size(id);
    assert.ok(n <= CHALLENGE_DECLARATION_CAP_BYTES, `${id} 402 declaration ${n} B > cap ${CHALLENGE_DECLARATION_CAP_BYTES} B`);
  }
  // Measured the way the old pin measured: the largest oracle served live passes.
  assert.ok(size("address-reputation") > 2000, "measurement sanity: address-reputation is a large declaration");
  // Every other oracle's challenge example is unchanged.
  for (const id of POST_ORACLES) if (id !== "weather-alerts") assert.deepEqual(challengeOutputExample(id), ORACLE_RESPONSE_EXAMPLES[id] ?? { feed: id }, id);
});

// ── fix round 7 (REV6 review of PR #10; plan d43df752; SEC S7-1..S7-7; LR WP/WQ) ─

test("REV6 #1 / LR WQ W1: a raw '#' on the weather-alerts route → 400 query_string_not_allowed before the payment gate", async () => {
  const counter = { verify: 0 };
  await withApp(
    (app) => {
      app.use(weatherAlertsQueryGuard(normalizeGatePath));
      app.use(stubPaymentGate(counter));
      app.use((_req, res) => res.status(200).json({ ok: true }));
    },
    async (base) => {
      for (const p of ["/feeds/weather-alerts#", "/feeds/weather-alerts#lat=41.87&lon=-87.62", "/feeds/weather-alerts/#lat=1",
        "/FEEDS/weather-alerts#x", "//feeds/weather-alerts#x", "/feeds\\weather-alerts#lat=1", "/feeds/weather-alerts/\\#lat=1",
        "/feeds/weather-alerts?#lat=1", "/feeds/weather-alerts#?lat=1"]) {
        const r = await rawPost(base, p);
        assert.equal(r.status, 400, p);
        assert.equal(r.headers["payment-required"], undefined, `${p}: no challenge`);
        assert.deepEqual(JSON.parse(r.body), { error: "query_string_not_allowed" }, p);
      }
      assert.equal(counter.verify, 0, "the payment gate never ran for a '#' request");
      // "%23" is a path byte, not a fragment: not this route under the gate's own
      // normalization, so it is never a paid weather-alerts request and the guard
      // leaves it alone (in production it is not a paid route: no challenge).
      assert.equal(isWeatherAlertsPath({ path: "/feeds/weather-alerts%23lat=1" }, normalizeGatePath), false);
      const enc = await rawPost(base, "/feeds/weather-alerts%23lat=1");
      assert.notEqual(enc.status, 400, "%23 is not refused by the '#' guard");
    },
  );
});

test("REV6 #7: Cache-Control: no-store on every weather-alerts response (200, 400, 402, 429, 422, 502), not on other routes", async () => {
  const counter = { verify: 0 };
  await withApp(
    (app) => {
      app.use(weatherAlertsNoStore(normalizeGatePath));
      app.use(weatherAlertsQueryGuard(normalizeGatePath));
      app.use(rateLimit(weatherAlertsPaidLimiterOptions((req: express.Request) => ipKeyGenerator(req.ip ?? "unknown"), normalizeGatePath)));
      app.use(stubPaymentGate(counter));
      app.use((req, res) => {
        const want = Number(req.headers["x-want"] ?? 200);
        res.status(want).json(want === 200 ? { answer: {} } : { error: "x" });
      });
    },
    async (base) => {
      const cc = (r: Response) => r.headers.get("cache-control");
      const paid = (want: number) => ({ method: "POST", headers: { "content-type": "application/json", "payment-signature": "x", "x-want": String(want) }, body: "{}" });
      assert.equal(cc(await fetch(base + "/feeds/weather-alerts", paid(200))), "no-store", "200");
      assert.equal(cc(await fetch(base + "/feeds/weather-alerts", paid(422))), "no-store", "422");
      assert.equal(cc(await fetch(base + "/FEEDS/weather-alerts/", paid(502))), "no-store", "502");
      assert.equal(cc(await fetch(base + "/feeds/weather-alerts", { method: "POST", body: "{}" })), "no-store", "402");
      assert.equal((await rawPost(base, "/feeds/weather-alerts?lat=1")).headers["cache-control"], "no-store", "400 guard");
      for (let i = 0; i < 57; i++) await fetch(base + "/feeds/weather-alerts", paid(200));
      const r429 = await fetch(base + "/feeds/weather-alerts", paid(200));
      assert.equal(r429.status, 429);
      assert.equal(cc(r429), "no-store", "429 limiter");
      assert.equal(cc(await fetch(base + "/feeds/pkg-verdict", paid(200))), null, "other routes untouched");
    },
  );
});

test("REV6 #2 / SEC S7-4 / LR WQ W2: unset signer → 503 {error: signer_not_configured} BEFORE the upstream call", async () => {
  assert.equal(WEATHER_ALERTS_SIGNER_NOT_CONFIGURED, "signer_not_configured");
  for (const unset of [undefined, "", null, 0, " ", "0x123", "not-an-address", " " + SIGNER, SIGNER + "00", "0X" + SIGNER.slice(2)]) {
    assert.equal(weatherAlertsSignerConfigured(unset), false, `${String(unset)} (FD pass 1, L4: blank or malformed = not configured)`);
  }
  assert.equal(weatherAlertsSignerConfigured(SIGNER), true);
  assert.equal(weatherAlertsSignerConfigured("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"), true, "checksummed");
  assert.equal(weatherAlertsAnswerProblem(goodAnswer(), " "), "signer_not_configured", "a blank pin refuses after fetch too");
  // Source pins on the real handler: the check is its first statement after
  // reading the signer, it answers with exactly the 503 form and returns, and
  // it comes before the fetch. The after-fetch comparison (F6-1) uses the SAME
  // `signer` value, so an unset signer cannot reach it (LR WQ W2 condition).
  const h = postHandler("weather-alerts");
  assert.match(h, /const signer = ORACLE_SIGNERS\["weather-alerts"\];\s*if \(!weatherAlertsSignerConfigured\(signer\)\) \{\s*res\.status\(503\)\.json\(\{ error: WEATHER_ALERTS_SIGNER_NOT_CONFIGURED \}\);\s*return;\s*\}/);
  assert.ok(h.indexOf("weatherAlertsSignerConfigured(signer)") < h.indexOf("await fetch("), "signer check precedes the fetch");
  assert.equal(h.split("ORACLE_SIGNERS[").length - 1, 1, "the handler reads the signer map once");
  // Boot warning, once, outside any handler.
  assert.match(index, /if \(!weatherAlertsSignerConfigured\(ORACLE_SIGNERS\["weather-alerts"\]\)\) \{\s*console\.warn\(/);
  // Live, on a route shaped like the handler's first lines, with a counting upstream.
  let upstreamCalls = 0;
  const up = express();
  up.use((_req, res) => {
    upstreamCalls += 1;
    res.status(200).json({});
  });
  const upServer = up.listen(0, "127.0.0.1");
  await once(upServer, "listening");
  const upUrl = `http://127.0.0.1:${(upServer.address() as AddressInfo).port}`;
  try {
    for (const signer of [undefined, ""]) {
      await withApp(
        (app) => {
          app.post("/feeds/weather-alerts", async (_req, res) => {
            if (!weatherAlertsSignerConfigured(signer)) {
              res.status(503).json({ error: WEATHER_ALERTS_SIGNER_NOT_CONFIGURED });
              return;
            }
            await fetch(`${upUrl}/query`, { method: "POST", body: "{}", redirect: "error" });
            res.status(200).json({});
          });
        },
        async (base) => {
          const r = await fetch(base + "/feeds/weather-alerts", { method: "POST", body: "{}" });
          assert.equal(r.status, 503, "≥ 400: settlement cancelled");
          assert.equal(await r.text(), '{"error":"signer_not_configured"}', "exact body, no detail");
        },
      );
    }
    assert.equal(upstreamCalls, 0, "no upstream call with the signer unset");
  } finally {
    upServer.closeAllConnections();
    upServer.close();
  }
});

test("REV6 #6: the weather-alerts upstream fetch never follows a redirect", async () => {
  assert.match(postHandler("weather-alerts"), /redirect: "error",/);
  // What redirect: "error" does on Node 20.20.2: a 307 throws (→ the handler's catch → 502), and the Location is never fetched.
  let followed = 0;
  const up = express();
  up.post("/query", (_req, res) => res.redirect(307, "/elsewhere"));
  up.post("/elsewhere", (_req, res) => {
    followed += 1;
    res.status(200).json({});
  });
  const s = up.listen(0, "127.0.0.1");
  await once(s, "listening");
  try {
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/query`;
    await assert.rejects(fetch(url, { method: "POST", body: "{}", redirect: "error" }));
    assert.equal(followed, 0, "the redirect target was never called");
  } finally {
    s.closeAllConnections();
    s.close();
  }
});

const WP5_SENTENCE =
  "weather-alerts is the exception: while its signer is not configured it serves no answer; a call that would have been answered is refused with 503 signer_not_configured.";

test("LR WP5 (G9): the served signers note ends with LR's sentence, byte-exact", () => {
  assert.equal(createHash("sha256").update(WP5_SENTENCE, "utf8").digest("hex"), "8aa90ee2b026bca1c7008449d00cd625d5156b817af600a29897ab860a3144f3");
  assert.ok(index.includes(`"yet pinnable against an independent expected value. " +\n        "${WP5_SENTENCE}",\n      signers: {`),
    "appended with one space, last sentence of the note, right before `signers`");
  assert.equal(indexSrc.split(WP5_SENTENCE).length - 1, 1, "exactly once");
});

test("LR WK (G8): no stale DRAFT-for-LR comment remains on the weather-alerts words", () => {
  for (const f of ["src/index.ts", "src/lib/weather-alerts.ts", "src/lib/openapi.ts"]) {
    assert.doesNotMatch(readFileSync(resolve(repoRoot, f), "utf8"), /DRAFT[^\n]*for LR/, f);
  }
});

test("upstream: the zone refusal the gateway relays is LR's W3 code, raised as 422 (relayed unchanged)", { skip: upstreamSkip }, () => {
  assert.match(upstreamSrc(), /raise Refusal\(422, "no_nws_zones", "NWS zone data for this point is missing or unusable"\)/);
  assert.equal(weatherAlertsRefusalCode('{"error":"no_nws_zones","detail":"x"}'), "no_nws_zones");
  assert.equal(weatherAlertsErrorStatus(422, "no_nws_zones"), 422);
});
