// Registration validation, SRID minting, receipts, and receipt
// verification. What a registration proves, and does not, is fixed text in
// spec/REGISTRY-DESIGN.md: existence-by-time, signer claim, chronology.
// Never ownership. Nothing in this module adjudicates anything; caps and
// formats are the only judgement applied.

import { verify as edVerify } from 'node:crypto';
import { ulid } from './ulid.js';
import { canonicalJSON, sha256Hex } from './canonical.js';
import { leafHash, verifyInclusion } from './merkle.js';
import { isKeyFormat, isSignatureFormat, verifySubmittedSignature } from './signature.js';
import { hasKeyComment, privateDetailsInRegistration } from './privateDetails.js';

export { verifySubmittedSignature };

const SHA256_RE = /^[a-f0-9]{64}$/;

// 'private' is the pre-2026-09-11 spelling of 'unlisted', accepted forever
// as an alias so older clients keep working. It was renamed because the
// public log endpoint serves every record regardless of directory
// visibility: the mode only ever controlled the Directory listing, never
// confidentiality, and calling it private said otherwise. Records written
// before the rename keep the bytes they were written with; new records
// normalise to 'unlisted'.
const MODE_ALIASES = { private: 'unlisted' };
const MODES = new Set(['private', 'unlisted', 'public']);

export function normaliseMode(mode) {
  return MODE_ALIASES[mode] || mode;
}

// Kept word-for-word in step with the CLI's cli/lib/receipt.js copy.
export const WHAT_THIS_PROVES =
  'This receipt establishes that the artifact hash above was registered in the SkillRights transparency log at the recorded time, together with the claimed author, key and signature exactly as submitted. The registry records the claims verbatim; it checks a submitted signature against the submitted hash where the format allows, and records that answer as signatureVerified, which is false whenever the check could not be made. Registration does not prove legal ownership, authorship, or originality.';

const CAPS = {
  license: 120,
  author: 200,
  publicKey: 800,
  signature: 8000,
  metaName: 120,
  metaDescription: 500,
  metaRepository: 300,
  meta: 4000, // the whole object as JSON
};

function capped(value, cap) {
  return typeof value === 'string' && value.length <= cap;
}

// Defence in depth beside the canonicalization fix (audit, 2026-09-11): a key
// named __proto__ used to be dropped from the hashed bytes while the store
// kept it. Canonicalization now preserves every key, and a submission
// carrying one of these keys ANYWHERE is refused outright, so no record can
// depend on prototype-shaped names surviving a round trip. No legitimate
// registration has ever contained them.
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function findForbiddenKey(value, trail = '') {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findForbiddenKey(value[i], `${trail}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) return `${trail}${trail ? '.' : ''}${key}`;
      const hit = findForbiddenKey(value[key], `${trail}${trail ? '.' : ''}${key}`);
      if (hit) return hit;
    }
  }
  return null;
}

export function validateRegistration(body) {
  const errors = [];
  if (!body || typeof body !== 'object') return { ok: false, code: 'invalid_registration', errors: ['body must be a JSON object'] };

  const forbidden = findForbiddenKey(body);
  if (forbidden) {
    return {
      ok: false,
      code: 'invalid_record_key',
      errors: [`key '${forbidden}' is not allowed in a registration`],
    };
  }

  if (typeof body.hash !== 'string' || !SHA256_RE.test(body.hash)) {
    errors.push('hash must be a lowercase hex sha256');
  }
  if (!MODES.has(body.mode)) errors.push("mode must be 'unlisted' or 'public' ('private' is accepted as the old name for 'unlisted')");
  if (body.license !== undefined && !capped(body.license, CAPS.license)) errors.push('license too long or not a string');
  if (body.author !== undefined && !capped(body.author, CAPS.author)) errors.push('author too long or not a string');
  if (body.publicKey !== undefined && !capped(body.publicKey, CAPS.publicKey)) errors.push('publicKey too long or not a string');
  if (body.signature !== undefined && !capped(body.signature, CAPS.signature)) errors.push('signature too long or not a string');
  if (body.supersedes !== undefined && (typeof body.supersedes !== 'string' || !SHA256_RE.test(body.supersedes))) {
    errors.push('supersedes must be a lowercase hex sha256');
  }
  if (body.meta !== undefined) {
    if (body.mode !== 'public') errors.push('meta is only allowed on public registrations');
    else if (!body.meta || typeof body.meta !== 'object') errors.push('meta must be an object');
    else {
      if (body.meta.name !== undefined && !capped(body.meta.name, CAPS.metaName)) errors.push('meta.name too long');
      if (body.meta.description !== undefined && !capped(body.meta.description, CAPS.metaDescription)) errors.push('meta.description too long');
      if (body.meta.repository !== undefined && !capped(body.meta.repository, CAPS.metaRepository)) errors.push('meta.repository too long');
      if (JSON.stringify(body.meta).length > CAPS.meta) errors.push('meta too long');
    }
  }
  // Only text of an allowed size is scanned, so a huge value cannot stall the service.
  if (errors.length > 0) return { ok: false, code: 'invalid_registration', errors };

  if (typeof body.publicKey === 'string' && !hasKeyComment(body.publicKey) && !isKeyFormat(body.publicKey)) {
    errors.push('publicKey is not in a format the registry knows: an OpenSSH public key line, a PEM public key, or 32 bytes in hex');
  }
  if (typeof body.signature === 'string' && !isSignatureFormat(body.signature)) {
    errors.push('signature is not in a format the registry knows: 64 bytes in hex or base64, or an SSH signature in the skillrights namespace');
  }
  // The log is public and permanent: refuse here, whatever client sent it.
  errors.push(...privateDetailsInRegistration(body));
  return { ok: errors.length === 0, code: errors.length === 0 ? null : 'invalid_registration', errors };
}

export function register(store, body, now = () => new Date()) {
  const v = validateRegistration(body);
  if (!v.ok) {
    const err = new Error(v.code === 'invalid_record_key' ? 'forbidden key in registration' : 'invalid registration');
    err.code = v.code || 'invalid_registration';
    err.errors = v.errors;
    throw err;
  }

  // Checked at submission time, recorded beside the bytes it describes.
  // Additive and NEW-records-only: a record that carries no signature gains
  // no field, so every record written before 2026-09-11 hashes to exactly
  // the bytes its receipt was issued over.
  const signatureVerified =
    body.signature === undefined
      ? undefined
      : verifySubmittedSignature(body.hash, body.publicKey, body.signature);

  const record = {
    srid: `sr:skill:${ulid(now().getTime())}`,
    seq: store.size(),
    ts: now().toISOString(),
    mode: normaliseMode(body.mode),
    artifact: { algorithm: 'sha256', sha256: body.hash },
    ...(body.license !== undefined ? { license: body.license } : {}),
    ...(body.author !== undefined ? { author: body.author } : {}),
    ...(body.publicKey !== undefined ? { publicKey: body.publicKey.trim() } : {}),
    ...(body.signature !== undefined ? { signature: body.signature } : {}),
    ...(signatureVerified !== undefined ? { signatureVerified } : {}),
    ...(body.supersedes !== undefined ? { supersedes: body.supersedes } : {}),
    ...(body.meta !== undefined ? { meta: body.meta } : {}),
  };

  const { leafIndex, treeHead, proof } = store.append(record);

  const receipt = {
    version: 1,
    srid: record.srid,
    record,
    leafIndex,
    inclusionProof: proof,
    treeHead,
    whatThisProves: WHAT_THIS_PROVES,
  };
  return { record, receipt };
}

/** Offline receipt verification: leaf recompute -> inclusion proof -> tree head signature.
 *  Kept behaviourally identical to the CLI's and collector's verifyReceiptBundle:
 *  the three are deliberate duplicates, and the audit of 2026-09-10 found this
 *  copy had drifted (no seq binding, no display-srid binding), producing a real
 *  three-way disagreement on the same bundle. The cross-implementation suite
 *  now asserts this function's REJECTIONS too, not just its accepts. */
export function verifyReceipt(receipt, publicKeyPem) {
  try {
    // The record's own seq is inside the hashed bytes; leafIndex is not.
    if (typeof receipt.record.seq === 'number' && receipt.record.seq !== receipt.leafIndex) return false;
    // The top-level srid is display copy outside the hash; bind it too.
    if (receipt.srid && receipt.record && receipt.srid !== receipt.record.srid) return false;
    const leaf = leafHash(Buffer.from(canonicalJSON(receipt.record)));
    const { size, root, ts, signature } = receipt.treeHead;
    if (!verifyInclusion(leaf, receipt.leafIndex, size, receipt.inclusionProof, root)) return false;
    const headBytes = Buffer.from(canonicalJSON({ size, root, ts }));
    if (receipt.treeHead.keyId && receipt.treeHead.keyId !== sha256Hex(publicKeyPem).slice(0, 16)) return false;
    return edVerify(null, headBytes, publicKeyPem, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}
