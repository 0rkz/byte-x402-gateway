/**
 * X-BYTE-Attestation-PQ — the hybrid post-quantum stamp (ML-DSA-65, FIPS 204)
 * that rides NEXT TO the classical X-BYTE-Attestation receipt.
 *
 * WHAT IS SIGNED. M = "BYTE-Attestation-PQ/v1" ‖ 0x00 ‖ D, where D is the
 * 32-byte EIP-712 digest of EXACTLY the PayloadAttestation the secp256k1 key
 * signs in attestation.ts (same publisher, payloadHash, payloadLength,
 * deadline, same domain). Pure ML-DSA-65, empty context. Byte-compatible with
 * @foreseal/gate's src/core/pq.ts (same prefix, kid and header format), so one
 * buyer-side verifier checks both producers.
 *
 * WIRE. {"v":1,"alg":"ML-DSA-65","kid":"…","sig":"<base64url>"} in its own
 * header, ~4.5 KB. The classical header is unchanged. The 1,952-byte public key
 * is NEVER sent per response: it is published in the discovery receipt block
 * (x402.json / agent.json `receipt.pq`) and pinned by the buyer.
 *
 * OPT-IN, FAIL CLOSED. Enabled only when GATEWAY_ATTESTATION_PQ_KEY_FILE names a
 * PKCS#8 PEM ML-DSA-65 private key. Unset → sendAttestedRaw sets no PQ header,
 * the classical X-BYTE-Attestation header and the body it signs are unchanged,
 * and no receipt.pq is published. Two things still show with it unset: the
 * CORS Access-Control-Expose-Headers list (index.ts) always names
 * X-BYTE-Attestation-PQ, and /health carries pq_signing_ok:null. Unset makes no
 * ML-DSA call, so that path does not need the signing floor (Node >= 24.15.0,
 * package.json engines). Set but unusable (unreadable file, not ML-DSA-65, or
 * a Node without ML-DSA raw key export — needs >= 24.15.0) → sendAttestedRaw
 * refuses paid responses with 503, the same posture as a missing classical key:
 * a configured PQ stamp is never silently dropped. A key that loaded but fails
 * to sign at request time refuses that request the same way, and /health shows
 * pq_signing_ok:false until a later paid response signs again.
 *
 * Signing uses node:crypto (OpenSSL). The verifier side (@noble/post-quantum)
 * has no independent audit yet; that is one reason this is a hybrid and never
 * replaces the classical signature.
 */

import { readFileSync } from "node:fs";
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { hashTypedData, type Hex } from "viem";

export const PQ_HEADER = "X-BYTE-Attestation-PQ" as const;
export const PQ_ALG = "ML-DSA-65" as const;
export const PQ_VERSION = 1 as const;
export const PQ_MESSAGE_PREFIX = "BYTE-Attestation-PQ/v1" as const;
export const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;
export const ML_DSA_65_SIGNATURE_BYTES = 3309;
const KID_CHARS = 22;

export interface PqAttestation {
  v: typeof PQ_VERSION;
  alg: typeof PQ_ALG;
  kid: string;
  sig: string;
}

export interface StampFields {
  domain: { name: string; version: string; chainId: number; verifyingContract: Hex };
  types: {
    PayloadAttestation: readonly { readonly name: string; readonly type: string }[];
  };
  publisher: string;
  payloadHash: string;
  payloadLength: number;
  deadline: number;
}

export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** kid = base64url(sha256(raw public key)), first 22 chars. */
export function pqKid(publicKey: Uint8Array): string {
  return toBase64Url(createHash("sha256").update(publicKey).digest()).slice(0, KID_CHARS);
}

/** M = prefix ‖ 0x00 ‖ 32-byte digest. */
export function pqMessage(digest: Hex): Uint8Array {
  const d = Buffer.from(digest.slice(2), "hex");
  if (d.length !== 32) throw new Error("pqMessage: digest must be 32 bytes");
  return Buffer.concat([Buffer.from(PQ_MESSAGE_PREFIX, "utf8"), Buffer.from([0]), d]);
}

/** The EIP-712 digest the secp256k1 key signs for these fields. */
export function stampDigest(f: StampFields): Hex {
  return hashTypedData({
    domain: f.domain,
    types: f.types as unknown as Record<string, readonly { name: string; type: string }[]>,
    primaryType: "PayloadAttestation",
    message: {
      publisher: f.publisher as Hex,
      payloadHash: f.payloadHash as Hex,
      payloadLength: BigInt(f.payloadLength),
      deadline: BigInt(f.deadline),
    },
  });
}

export function encodePqHeader(att: PqAttestation): string {
  return JSON.stringify({ v: att.v, alg: att.alg, kid: att.kid, sig: att.sig });
}

// ── key state (loaded once at module load, like the classical key) ───────────

interface LoadedPqKey {
  key: KeyObject;
  kid: string;
  publicKey: Uint8Array;
}

type PqState =
  | { configured: false }
  | { configured: true; loaded: LoadedPqKey }
  | { configured: true; loaded: null; error: string };

/** "; ML-DSA signing needs Node >= 24.15.0, this is Node X" when `version` is
 *  below that floor, else "". A bad key file on a new enough Node must not be
 *  blamed on the Node version. Numeric compare: "24.9.0" is below "24.15.0".
 *  Exported for tests. */
export function nodeFloorHint(version: string = process.versions.node): string {
  const [major = 0, minor = 0] = version.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const below = major < 24 || (major === 24 && minor < 15);
  return below ? `; ML-DSA signing needs Node >= 24.15.0, this is Node ${version}` : "";
}

/** Load an ML-DSA-65 private key from a PKCS#8 PEM string. Throws on anything
 *  that is not a usable ML-DSA-65 private key on this Node. */
export function loadPqKeyFromPem(pem: string): LoadedPqKey {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch (err) {
    throw new Error(
      `could not load the ML-DSA-65 private key (${err instanceof Error ? err.message : String(err)})` +
        nodeFloorHint(),
    );
  }
  if (key.type !== "private" || key.asymmetricKeyType !== "ml-dsa-65") {
    throw new Error(`expected an ml-dsa-65 private key, got ${key.type}/${String(key.asymmetricKeyType)}`);
  }
  // The raw-public export format arrived in Node 24.15.0 (ML-DSA itself in
  // 24.6.0), so name the floor here instead of surfacing a bare TypeError.
  let publicKey: Uint8Array;
  try {
    publicKey = new Uint8Array(createPublicKey(key).export({ format: "raw-public" }));
  } catch (err) {
    throw new Error(
      `could not export the ML-DSA-65 public key (${err instanceof Error ? err.message : String(err)})` +
        nodeFloorHint(),
    );
  }
  if (publicKey.length !== ML_DSA_65_PUBLIC_KEY_BYTES) {
    throw new Error(`unexpected ML-DSA-65 public key length ${publicKey.length}`);
  }
  return { key, kid: pqKid(publicKey), publicKey };
}

function loadPqState(): PqState {
  const file = (process.env.GATEWAY_ATTESTATION_PQ_KEY_FILE || "").trim();
  if (!file) return { configured: false };
  try {
    return { configured: true, loaded: loadPqKeyFromPem(readFileSync(file, "utf8")) };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    // One loud line at startup. The path is operator config, not a secret; no
    // key material is logged.
    console.error(
      `[x402-gateway] FAIL CLOSED: GATEWAY_ATTESTATION_PQ_KEY_FILE is set but unusable (${error}) — ` +
        "paid responses will be refused with 503 until it is fixed or unset",
    );
    return { configured: true, loaded: null, error };
  }
}

const state: PqState = loadPqState();

/** True when a PQ key is configured (whether or not it loaded). */
export function pqConfigured(): boolean {
  return state.configured;
}

/** True when a PQ key is configured AND loaded at startup. Load-time state
 *  only: sendAttestedRaw's pre-check uses it, so a request-time failure never
 *  stops later requests from trying to sign (see pqLastSignFailed). */
export function pqSigningOk(): boolean {
  return state.configured && state.loaded !== null;
}

// Set when the configured key throws while signing a request, cleared by the
// next successful signature. Feeds /health only; never the refusal pre-check.
let lastSignFailed = false;

/** True when the most recent request-time PQ signature failed. */
export function pqLastSignFailed(): boolean {
  return lastSignFailed;
}

/** The public half to publish out of band, or null when PQ is off/broken. */
export function pqPublicInfo(): { kid: string; publicKey: string } | null {
  if (!state.configured || !state.loaded) return null;
  return { kid: state.loaded.kid, publicKey: toBase64Url(state.loaded.publicKey) };
}

/** Sign a stamp with a given loaded key (exported for tests). */
export function signPqWith(loaded: LoadedPqKey, fields: StampFields): PqAttestation {
  const sig = sign(null, pqMessage(stampDigest(fields)), loaded.key);
  if (sig.length !== ML_DSA_65_SIGNATURE_BYTES) {
    throw new Error(`unexpected ML-DSA-65 signature length ${sig.length}`);
  }
  return { v: PQ_VERSION, alg: PQ_ALG, kid: loaded.kid, sig: toBase64Url(sig) };
}

/** Sign with the configured key. Returns null when PQ is not configured;
 *  THROWS when it is configured but unusable (callers fail closed). */
export function signPqStamp(fields: StampFields): PqAttestation | null {
  if (!state.configured) return null;
  if (!state.loaded) throw new Error(`PQ key configured but unusable: ${state.error}`);
  try {
    const stamp = signPqWith(state.loaded, fields);
    lastSignFailed = false;
    return stamp;
  } catch (err) {
    lastSignFailed = true;
    throw err;
  }
}
