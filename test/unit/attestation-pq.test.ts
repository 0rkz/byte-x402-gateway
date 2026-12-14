/**
 * Hybrid post-quantum stamp — PQ key CONFIGURED and usable.
 *
 * Every test file runs in its own process under `node --test`, and the keys
 * are read once at module load, so the env is set BEFORE the modules are
 * imported (dynamic import in before()). Test keys only: the ML-DSA key is
 * generated per run into a temp dir and removed; the secp256k1 key is
 * generated per run in-process. Needs Node >= 24.15.0 (node:crypto ML-DSA and
 * its raw-public key export).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, recoverTypedDataAddress, type Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";

// A fresh random classical key per run (SEC C1): the tests only compare
// addresses recovered from it, so no private-key literal lives in the repo.
const DEV_KEY = generatePrivateKey();
const dir = mkdtempSync(join(tmpdir(), "gw-pq-"));
const pemFile = join(dir, "pq.pem");

type AttMod = typeof import("../../src/lib/attestation.js");
type PqMod = typeof import("../../src/lib/attestation-pq.js");
let att: AttMod;
let pqm: PqMod;
let mlDsaVerify: (sig: Uint8Array, msg: Uint8Array, pk: Uint8Array) => boolean;

before(async () => {
  writeFileSync(
    pemFile,
    generateKeyPairSync("ml-dsa-65").privateKey.export({ format: "pem", type: "pkcs8" }) as string,
    { mode: 0o600 },
  );
  process.env.GATEWAY_ATTESTATION_KEY = DEV_KEY;
  process.env.GATEWAY_ATTESTATION_PQ_KEY_FILE = pemFile;
  att = await import("../../src/lib/attestation.js");
  pqm = await import("../../src/lib/attestation-pq.js");
  const noble = (await import("@noble/post-quantum/ml-dsa.js")) as {
    ml_dsa65: { verify: (s: Uint8Array, m: Uint8Array, pk: Uint8Array) => boolean };
  };
  mlDsaVerify = (s, m, pk) => noble.ml_dsa65.verify(s, m, pk);
});

after(() => rmSync(dir, { recursive: true, force: true }));

function mockRes() {
  const out = { status: 200, headers: {} as Record<string, string>, body: "" as unknown, ctype: "" };
  const res: any = {
    setHeader: (k: string, v: string) => { out.headers[k] = v; },
    type: (t: string) => { out.ctype = t; return res; },
    status: (s: number) => { out.status = s; return res; },
    json: (b: unknown) => { out.body = b; },
    send: (b: string) => { out.body = b; },
  };
  return { res, out };
}

const b64u = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));

test("paid response carries BOTH stamps; the PQ one verifies (noble) over the classical digest", async () => {
  assert.equal(pqm.pqConfigured(), true);
  assert.equal(pqm.pqSigningOk(), true);
  const { res, out } = mockRes();
  const body = JSON.stringify({ feed: "pq-test", asset: "BTC", price: 64000 });
  await att.sendAttestedRaw(res, body);

  assert.equal(out.status, 200);
  assert.equal(out.body, body, "body bytes unchanged");
  const classical = JSON.parse(out.headers["X-BYTE-Attestation"]!);
  const pqHeader = out.headers["X-BYTE-Attestation-PQ"];
  assert.ok(pqHeader, "PQ header present");
  const pq = JSON.parse(pqHeader!);
  assert.deepEqual(Object.keys(pq), ["v", "alg", "kid", "sig"]);
  assert.equal(pq.v, 1);
  assert.equal(pq.alg, "ML-DSA-65");

  // classical leg still intact
  assert.equal(keccak256(new TextEncoder().encode(body)), classical.payloadHash);
  const rec = await recoverTypedDataAddress({
    domain: classical.domain,
    types: att.TYPES,
    primaryType: "PayloadAttestation",
    message: {
      publisher: classical.publisher,
      payloadHash: classical.payloadHash,
      payloadLength: BigInt(classical.payloadLength),
      deadline: BigInt(classical.deadline),
    },
    signature: classical.signature as Hex,
  });
  assert.equal(rec.toLowerCase(), classical.publisher.toLowerCase());

  // PQ leg: pinned key from the OUT-OF-BAND publication, kid matches
  const info = pqm.pqPublicInfo()!;
  const pk = b64u(info.publicKey);
  assert.equal(pk.length, 1952);
  assert.equal(pq.kid, info.kid);
  assert.equal(pq.kid, pqm.pqKid(pk));
  const m = pqm.pqMessage(pqm.stampDigest({ ...classical, types: att.TYPES }));
  const sig = b64u(pq.sig);
  assert.equal(sig.length, 3309);
  assert.equal(mlDsaVerify(sig, m, pk), true);

  // and it is bound to THIS stamp: a moved deadline does not verify
  const moved = pqm.pqMessage(pqm.stampDigest({ ...classical, deadline: classical.deadline + 1, types: att.TYPES }));
  assert.equal(mlDsaVerify(sig, moved, pk), false);
  const flipped = sig.slice();
  flipped[7] ^= 1;
  assert.equal(mlDsaVerify(flipped, m, pk), false);
});

test("byte-compatible with @foreseal/gate: a gate-signed vector verifies with the gateway's message + kid", async () => {
  const v = JSON.parse(readFileSync(join(__dirname, "fixtures", "pq-hybrid-vector.json"), "utf8"));
  const classical = JSON.parse(v.attestationHeader);
  const pq = JSON.parse(v.pqHeader);
  const pk = b64u(v.pqPublicKey);
  assert.equal(pqm.pqKid(pk), pq.kid);
  const m = pqm.pqMessage(pqm.stampDigest({ ...classical, types: att.TYPES }));
  assert.equal(mlDsaVerify(b64u(pq.sig), m, pk), true);
  assert.equal(mlDsaVerify(b64u(pq.sig), m, b64u(v.otherPqPublicKey)), false);
});

test("header size: measured and under 8 KB with the classical header", async () => {
  const { res, out } = mockRes();
  await att.sendAttestedRaw(res, JSON.stringify({ x: "y".repeat(2000) }), { feed: "sanctions-screen" });
  const c = Buffer.byteLength(out.headers["X-BYTE-Attestation"]!);
  const p = Buffer.byteLength(out.headers["X-BYTE-Attestation-PQ"]!);
  console.log(`[header-size] gateway X-BYTE-Attestation=${c} B, X-BYTE-Attestation-PQ=${p} B, total=${c + p} B`);
  assert.ok(p < 4600, `PQ header ${p} B`);
  assert.ok(c + p < 8192);
});

test("CORS exposes the PQ header to browsers (source pin)", () => {
  const src = readFileSync(join(__dirname, "..", "..", "src", "index.ts"), "utf8");
  assert.match(src, /Access-Control-Expose-Headers",\s*\n?\s*"X-BYTE-Attestation, X-BYTE-Attestation-PQ,/);
  assert.match(src, /pq: pqReceiptBlock\(\)/);
});

test("a request-time signing failure flags /health, does NOT latch, and the next request signs", async () => {
  assert.equal(pqm.pqLastSignFailed(), false, "earlier paid responses signed");
  // The key is loaded; malformed fields make signPqWith throw inside signPqStamp.
  assert.throws(() => pqm.signPqStamp({} as never));
  assert.equal(pqm.pqLastSignFailed(), true, "/health must see the failure");
  assert.equal(pqm.pqSigningOk(), true, "load-time state unchanged, so the pre-check still lets requests try");

  const { res, out } = mockRes();
  const body = JSON.stringify({ feed: "pq-test", after: "failure" });
  await att.sendAttestedRaw(res, body);
  assert.equal(out.status, 200, "one failure must not 503 every later request");
  assert.ok(out.headers["X-BYTE-Attestation"]);
  assert.ok(out.headers["X-BYTE-Attestation-PQ"]);
  assert.equal(pqm.pqLastSignFailed(), false, "a successful signature clears the flag");
});

test("health reads the request-time flag; the signing catch logs its error (source pins)", () => {
  const idx = readFileSync(join(__dirname, "..", "..", "src", "index.ts"), "utf8");
  assert.match(idx, /const pqOk = pqConfigured\(\) \? pqSigningOk\(\) && !pqLastSignFailed\(\) : null;/);
  const a = readFileSync(join(__dirname, "..", "..", "src", "lib", "attestation.ts"), "utf8");
  assert.match(a, /\} catch \(err\) \{[\s\S]{0,200}refusePq\(res, err instanceof Error \? err\.message : String\(err\)\);/);
  assert.match(a, /if \(pqConfigured\(\) && !pqSigningOk\(\)\) \{/, "pre-check stays on load-time state");
});
