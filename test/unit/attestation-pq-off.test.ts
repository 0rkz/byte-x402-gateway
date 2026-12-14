/**
 * Hybrid post-quantum stamp — PQ key NOT configured (today's production
 * state). sendAttestedRaw must send the classical receipt only: no PQ header,
 * the body unchanged, and no PQ publication. (Outside this file, the CORS
 * expose list still names the PQ header and /health carries
 * pq_signing_ok:null.) No ML-DSA call is made on this path, so this file also
 * passes below the Node >= 24.15.0 signing floor; that checks the off path
 * does not depend on it. Own process, env set before import.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { keccak256 } from "viem";
import { generatePrivateKey } from "viem/accounts";

// A fresh random classical key per run (SEC C1): the tests only compare
// addresses recovered from it, so no private-key literal lives in the repo.
const DEV_KEY = generatePrivateKey();
let att: typeof import("../../src/lib/attestation.js");
let pqm: typeof import("../../src/lib/attestation-pq.js");

before(async () => {
  process.env.GATEWAY_ATTESTATION_KEY = DEV_KEY;
  delete process.env.GATEWAY_ATTESTATION_PQ_KEY_FILE;
  att = await import("../../src/lib/attestation.js");
  pqm = await import("../../src/lib/attestation-pq.js");
});

test("no PQ key → classical receipt only, body unchanged, nothing PQ published", async () => {
  assert.equal(pqm.pqConfigured(), false);
  assert.equal(pqm.pqSigningOk(), false);
  assert.equal(pqm.pqPublicInfo(), null);
  const headers: Record<string, string> = {};
  let sent: unknown;
  let status = 200;
  const res: any = {
    setHeader: (k: string, v: string) => { headers[k] = v; },
    type: () => res,
    status: (s: number) => { status = s; return res; },
    json: (b: unknown) => { sent = b; },
    send: (b: unknown) => { sent = b; },
  };
  const body = JSON.stringify({ feed: "classical", n: 1 });
  await att.sendAttestedRaw(res, body);
  assert.equal(status, 200);
  assert.equal(sent, body);
  assert.deepEqual(Object.keys(headers), ["X-BYTE-Attestation"]);
  const a = JSON.parse(headers["X-BYTE-Attestation"]!);
  assert.deepEqual(Object.keys(a), ["alg", "domain", "publisher", "payloadHash", "payloadLength", "deadline", "signature"]);
  assert.equal(a.payloadHash, keccak256(new TextEncoder().encode(body)));
  assert.equal(pqm.signPqStamp({} as never), null);
});
