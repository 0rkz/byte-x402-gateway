/**
 * Hybrid post-quantum stamp — PQ key CONFIGURED but UNUSABLE → fail closed.
 *
 * GATEWAY_ATTESTATION_PQ_KEY_FILE points at a valid PEM that is NOT ML-DSA-65
 * (a P-256 key). The classical key is fine. Every paid response must be refused
 * with 503 — never served with the classical receipt alone, and the body must
 * not leak. Own process (node --test), env set before import.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey } from "viem/accounts";

// A fresh random classical key per run (SEC C1): the tests only compare
// addresses recovered from it, so no private-key literal lives in the repo.
const DEV_KEY = generatePrivateKey();
const dir = mkdtempSync(join(tmpdir(), "gw-pq-bad-"));
let att: typeof import("../../src/lib/attestation.js");
let pqm: typeof import("../../src/lib/attestation-pq.js");

before(async () => {
  const pem = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
    format: "pem",
    type: "pkcs8",
  }) as string;
  const file = join(dir, "not-ml-dsa.pem");
  writeFileSync(file, pem, { mode: 0o600 });
  process.env.GATEWAY_ATTESTATION_KEY = DEV_KEY;
  process.env.GATEWAY_ATTESTATION_PQ_KEY_FILE = file;
  att = await import("../../src/lib/attestation.js");
  pqm = await import("../../src/lib/attestation-pq.js");
});

after(() => rmSync(dir, { recursive: true, force: true }));

test("configured-but-unusable PQ key → 503 attestation_pq_unavailable, no stamps, no body leak", async () => {
  assert.equal(pqm.pqConfigured(), true);
  assert.equal(pqm.pqSigningOk(), false);
  assert.equal(pqm.pqPublicInfo(), null, "nothing to publish");
  const headers: Record<string, string> = {};
  let status = 200;
  let payload: unknown;
  const res: any = {
    setHeader: (k: string, v: string) => { headers[k] = v; },
    type: () => res,
    status: (s: number) => { status = s; return res; },
    json: (b: unknown) => { payload = b; },
    send: (b: unknown) => { payload = b; },
  };
  const secret = JSON.stringify({ feed: "paid", value: "SECRET-PAYLOAD-123" });
  await att.sendAttestedRaw(res, secret);
  assert.equal(status, 503);
  assert.equal((payload as { error: string }).error, "attestation_pq_unavailable");
  assert.equal(JSON.stringify(payload).includes("SECRET-PAYLOAD-123"), false, "paid body must not leak");
  assert.equal(headers["X-BYTE-Attestation"], undefined);
  assert.equal(headers["X-BYTE-Attestation-PQ"], undefined);
  assert.throws(() => pqm.signPqStamp({} as never), /configured but unusable/);
});

test("the refusal log names the startup load failure, not a request-time one", async () => {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
  try {
    const res: any = { setHeader: () => {}, type: () => res, status: () => res, json: () => {}, send: () => {} };
    await att.sendAttestedRaw(res, "{}");
  } finally {
    console.error = orig;
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /did not load at startup/);
  assert.doesNotMatch(lines[0]!, /request time/);
});

test("Node-floor hint only below 24.15.0 (numeric compare)", () => {
  for (const v of ["20.20.2", "22.23.4", "24.6.0", "24.9.0", "24.14.9"]) {
    assert.match(pqm.nodeFloorHint(v), new RegExp(`needs Node >= 24\\.15\\.0, this is Node ${v.replace(/\./g, "\\.")}$`), v);
  }
  for (const v of ["24.15.0", "24.16.0", "25.0.0", "26.1.3"]) {
    assert.equal(pqm.nodeFloorHint(v), "", v);
  }
});

test("a bad key file on this Node is not blamed on the Node version", () => {
  const publicPem = generateKeyPairSync("ml-dsa-65").publicKey.export({ format: "pem", type: "spki" }) as string;
  for (const [label, pem] of [["public-key PEM", publicPem], ["garbage", "not a pem"]] as const) {
    let msg = "";
    try {
      pqm.loadPqKeyFromPem(pem);
    } catch (err) {
      msg = (err as Error).message;
    }
    assert.match(msg, /could not load the ML-DSA-65 private key/, label);
    if (pqm.nodeFloorHint() === "") assert.doesNotMatch(msg, /needs Node/, label);
    else assert.match(msg, /needs Node >= 24\.15\.0/, label);
  }
});
