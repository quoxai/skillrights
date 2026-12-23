// Private details have no place in a public, append-only log, because nothing
// in it can be taken back. The CLI refuses before sending and the registry
// refuses on arrival, so an old client is covered too. cli/lib and
// registry/lib hold the same file (registry/test/privateDetails.test.js fails
// if they drift).
//
// This catches shapes, not meaning: a clean scan is not a promise that the
// text is safe to publish, which is why the CLI also shows the whole record.

import net from 'node:net';

const SECRET_SHAPES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk|pk|rk)[-_](?:live|test|ant|proj)[-_][A-Za-z0-9_-]{8,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bnpm_[A-Za-z0-9]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[A-Z0-9]{16}\b/,
  /\bAIza[A-Za-z0-9_-]{30,}/,
  /\bglpat-[A-Za-z0-9_-]{16,}/,
  /\bwhsec_[A-Za-z0-9+/=]{16,}/,
  /(?<![\w-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // a JWT
  /\bbearer\s+[A-Za-z0-9._~+/-]{16,}/i,
  // A whole value like <your-token> is documentation, not a secret.
  /\b(?:password|passwd|secret|token|api[-_]?key)\s*[=:]\s*(?!["'`]?<[a-z][a-z _-]*>["'`]?(?:[\s.,;)]|$))\S{6,}/i,
  /\/\/[^\s/:@]+:[^\s/@]+@/,
];

// Loopback, "any", and the ranges reserved for documentation (RFC 5737, RFC 3849).
const EXAMPLE_ADDRESS = /^(?:127\.|0\.0\.0\.0$|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|::1?$|2001:0?db8:)/i;

function hasAddress(text) {
  // Not preceded by a letter, digit or dot, so v1.2.3.4 reads as a version.
  const v4 = text.match(/(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w]|\.\d)/g) || [];
  const v6 = text.split(/[\s,;()[\]{}<>"'`/]+/).map((t) => t.replace(/[.:]$/, '')).filter((t) => t.includes(':'));
  return [...v4, ...v6].some((a) => net.isIP(a) && !EXAMPLE_ADDRESS.test(a));
}

// Example domains (RFC 2606) and the git@host form of a repository address name nobody.
function hasEmail(text) {
  return [...text.matchAll(/(?<![\w.+-])([\w.+-]+)@((?:[\w-]+\.)+[a-z]{2,})(?![\w-])/gi)]
    .some(([, user, domain]) => user !== 'git' && !/(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid)$/i.test(domain));
}

// Terminal escapes, line breaks, and the characters that reverse the reading direction.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

// Where a skill is installed, the same for everybody.
const HOME_PATH = /(?:\/home\/|\/Users\/|\\Users\\)[\w.-]+|(?<![\w./-])\/root\b|(?<![\w/])~\/(?!\.(?:claude|codex|agents)\/skills\b)/;

const INTERNAL_HOST = /(?<![\w-])[\w-]+\.(?:local|lan|internal|intranet|corp|home\.arpa|ts\.net)\b(?!\.\w)/i;

/** The kinds of private detail in one piece of text. Never returns the text itself. */
export function privateDetailsIn(text) {
  if (typeof text !== 'string') return [];
  // Both as sent and as a person would read it: invisible characters gone,
  // full-width letters plain. Either reading alone can hide something.
  const readings = [text, text.normalize('NFKC').replace(/\p{Cf}/gu, '')];
  const found = (test) => readings.some(test);
  const kinds = [];
  if (found(hasAddress)) kinds.push('a network address');
  if (found((t) => SECRET_SHAPES.some((re) => re.test(t)))) kinds.push('something shaped like a secret');
  if (found((t) => INTERNAL_HOST.test(t))) kinds.push('an internal host name');
  if (found((t) => HOME_PATH.test(t))) kinds.push('a home folder path');
  if (found(hasEmail)) kinds.push('an email address');
  if (CONTROL.test(text)) kinds.push('a control character');
  return kinds;
}

// Every piece of text in a value, nested field names included.
function textsIn(value) {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(textsIn);
  return Object.entries(value).flatMap(([k, v]) => (typeof v === 'string' ? [`${k}: ${v}`] : [k, ...textsIn(v)]));
}

/**
 * Every problem in the text fields of a registration, as readable lines that
 * name the field and the kind but never repeat the value.
 */
export function privateDetailsInRegistration(body) {
  const fields = [['author', body.author], ['license', body.license]];
  for (const [key, value] of Object.entries(body.meta || {})) {
    // A field name can hold a private detail too, and then it is not repeated.
    if (privateDetailsIn(key).length) fields.push(['a meta field name', key], ['a meta field', value]);
    else fields.push([`meta.${key}`, value]);
  }
  const problems = fields.flatMap(([field, value]) =>
    [...new Set(textsIn(value).flatMap(privateDetailsIn))]
      // The author line is how somebody chooses to be named, and that may be an email address.
      .filter((kind) => field !== 'author' || kind !== 'an email address')
      .map((kind) => `${field} contains ${kind}`));
  if (hasKeyComment(body.publicKey)) problems.push('publicKey carries a comment, which is usually user@host: send only the key type and the key');
  return problems;
}

const SSH_KEY_WITH_COMMENT = /^\s*((?:ssh|ecdsa|sk)-\S+\s+\S+)\s+\S/;

export function hasKeyComment(publicKey) {
  return typeof publicKey === 'string' && SSH_KEY_WITH_COMMENT.test(publicKey);
}

/** An OpenSSH public key line without its trailing comment. Other formats are returned unchanged. */
export function withoutKeyComment(publicKey) {
  const m = typeof publicKey === 'string' && publicKey.match(SSH_KEY_WITH_COMMENT);
  return m ? m[1] : publicKey;
}
