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
