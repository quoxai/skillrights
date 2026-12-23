// Item 1 of the Phase One reconciliation honesty slate (2026-09-11): a
// registration that carries a public key and a signature is CHECKED at
// submission time, and the answer is recorded on the record. Before this,
// arbitrary bytes were accepted while the directory badge said "signed".
//
// What a true answer means here is narrow on purpose: the submitted
// signature verifies, under the submitted key, over the submitted artifact
// hash. Anything the registry cannot relate to that hash (an SSH signature
// over a manifest file it never receives, for instance) is FALSE, which
// reads on every surface as "signature submitted", never "verified".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { openStore } from '../lib/store.js';
import { register, validateRegistration, verifySubmittedSignature } from '../lib/registry.js';
import { canonicalJSON } from '../lib/canonical.js';
import { leafHash } from '../lib/merkle.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'srsig-'));
}

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    privateKey,
    pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    rawHex: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex'),
    sign: (message) => edSign(null, Buffer.from(message), privateKey),
  };
}

test('a real Ed25519 signature over the artifact hash verifies (PEM, raw hex, ed25519: prefixed)', () => {
  const k = keypair();
  const sigB64 = k.sign(HASH_A).toString('base64');
  const sigHex = k.sign(HASH_A).toString('hex');

  assert.equal(verifySubmittedSignature(HASH_A, k.pem, sigB64), true, 'PEM key, base64 signature');
  assert.equal(verifySubmittedSignature(HASH_A, k.rawHex, sigHex), true, 'raw hex key, hex signature');
  assert.equal(verifySubmittedSignature(HASH_A, `ed25519:${k.rawHex}`, `ed25519:${sigB64}`), true, 'prefixed forms');
});

test('an OpenSSH ed25519 public key line is accepted as a key encoding', () => {
  const k = keypair();
  const raw = Buffer.from(k.rawHex, 'hex');
  const name = Buffer.from('ssh-ed25519');
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, name.length]), name,
    Buffer.from([0, 0, 0, raw.length]), raw,
  ]);
  const sshLine = `ssh-ed25519 ${blob.toString('base64')} test@example.com`;
  assert.equal(verifySubmittedSignature(HASH_A, sshLine, k.sign(HASH_A).toString('base64')), true);
});

test('signatures over other bytes, garbage keys and garbage signatures are false, never a throw', () => {
  const k = keypair();
  const other = keypair();
  assert.equal(verifySubmittedSignature(HASH_A, k.pem, k.sign(HASH_B).toString('base64')), false, 'signed a different hash');
  assert.equal(verifySubmittedSignature(HASH_A, other.pem, k.sign(HASH_A).toString('base64')), false, 'wrong key');
  assert.equal(verifySubmittedSignature(HASH_A, 'not a key', 'not a signature'), false);
  assert.equal(verifySubmittedSignature(HASH_A, k.pem, 'not a signature'), false);
  assert.equal(verifySubmittedSignature(HASH_A, undefined, 'x'), false);
  assert.equal(verifySubmittedSignature(HASH_A, k.pem, undefined), false);
});

test('an SSH signature over a manifest the registry never sees is NOT verified', () => {
  // Honest by construction: the bytes ssh-keygen -Y signed are the manifest
  // file, which never leaves the author's machine, so the registry cannot
  // bind that signature to the submitted hash.
  const sshsig = '-----BEGIN SSH SIGNATURE-----\nU1NIU0lHAAAAAQ==\n-----END SSH SIGNATURE-----\n';
  assert.equal(verifySubmittedSignature(HASH_A, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5', sshsig), false);
});

test('register stores signatureVerified true for a good signature and false for one that does not match', () => {
  const store = openStore(tmpDir());
  const k = keypair();

  const good = register(store, {
    hash: HASH_A,
    mode: 'unlisted',
    publicKey: k.pem,
    signature: k.sign(HASH_A).toString('base64'),
  }).record;
  assert.equal(good.signatureVerified, true);

  const bad = register(store, {
    hash: HASH_B,
    mode: 'unlisted',
    publicKey: k.pem,
    signature: k.sign(HASH_A).toString('base64'),
  }).record;
  assert.equal(bad.signatureVerified, false);
});

// The log is public and permanent, so a key or signature field that holds
// anything else is refused, not stored as unverified.
const sshStr = (value) => {
  const bytes = Buffer.from(value);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(bytes.length);
  return Buffer.concat([len, bytes]);
};
const sshLine = (k) => `ssh-ed25519 ${Buffer.concat([sshStr('ssh-ed25519'), sshStr(Buffer.from(k.rawHex, 'hex'))]).toString('base64')}`;
const armour = (bytes) => `-----BEGIN SSH SIGNATURE-----\n${bytes.toString('base64').replace(/(.{70})/g, '$1\n')}\n-----END SSH SIGNATURE-----\n`;
const ED25519_CERT = 'ssh-ed25519-cert-v01@openssh.com';
// OpenSSH PROTOCOL.certkeys: the fields up to the key id and the user names.
const certBlob = (k) => Buffer.concat([
  sshStr(ED25519_CERT), sshStr(Buffer.alloc(32, 7)), sshStr(Buffer.from(k.rawHex, 'hex')),
  Buffer.alloc(8), Buffer.from([0, 0, 0, 1]), sshStr('someone@laptop'), sshStr(sshStr('someone')),
]);
const sshsig = (k, { namespace = 'skillrights', reserved = '', tail = '', key } = {}) => Buffer.concat([
  Buffer.from('SSHSIG'), Buffer.from([0, 0, 0, 1]),
  sshStr(key || Buffer.concat([sshStr('ssh-ed25519'), sshStr(Buffer.from(k.rawHex, 'hex'))])),
  sshStr(namespace), sshStr(reserved), sshStr('sha512'),
  sshStr(Buffer.concat([sshStr('ssh-ed25519'), sshStr(k.sign('x'))])), Buffer.from(tail),
]);

test('every signature format a client sends is accepted', () => {
  const k = keypair();
  const hex = k.sign(HASH_A).toString('hex');
  for (const signature of [
    hex, k.sign(HASH_A).toString('base64'), `ed25519:${hex}`, `skillrights-protect-v1:ed25519:${hex}`, `${hex}\n`, armour(sshsig(k)),
  ]) {
    assert.deepEqual(validateRegistration({ hash: HASH_A, mode: 'unlisted', publicKey: k.pem, signature }).errors, [], signature.slice(0, 40));
  }
});

test('a signature field that holds anything else is refused and nothing is stored', () => {
  const store = openStore(tmpDir());
  const k = keypair();
  const hex = k.sign(HASH_A).toString('hex');
  for (const signature of [
    '', 'not a signature', 'someone@corp.example 10.1.2.3', `someone@laptop:${hex}`, `${hex} someone@laptop`, 'ab'.repeat(32),
    '-----BEGIN SSH SIGNATURE-----\nsomeone at laptop\n-----END SSH SIGNATURE-----',
    armour(Buffer.from('SSHSIG someone@laptop')), `someone@laptop\n${armour(sshsig(k))}`, `${armour(sshsig(k))}someone@laptop`,
    armour(sshsig(k, { namespace: 'someone@laptop' })), armour(sshsig(k, { reserved: 'someone@laptop' })), armour(sshsig(k, { tail: 'someone@laptop' })),
  ]) {
    assert.throws(() => register(store, { hash: HASH_A, mode: 'unlisted', publicKey: k.pem, signature }), (err) => {
      assert.match(err.errors.join(' '), /signature is not in a format/);
      assert.doesNotMatch(err.errors.join(' '), /someone/);
      return true;
    }, signature.slice(0, 60));
  }
  assert.equal(store.size(), 0);
});

test('a key field that holds anything but one public key is refused and nothing is stored', () => {
  const store = openStore(tmpDir());
  const k = keypair();
  for (const publicKey of [
    '', 'not a key', 'someone@corp.example 10.1.2.3', `# laptop\n${sshLine(k)}`, `${k.pem}someone@laptop`, `someone@laptop\n${k.pem}`,
    `${sshLine(k)}\n${sshLine(k)}`, 'ssh-ed25519 ' + Buffer.from('someone@laptop').toString('base64'), `someone:${k.rawHex}`,
    k.pem.replace('KEY-----\n', 'KEY-----\nComment: laptop\n'),
  ]) {
    assert.throws(() => register(store, { hash: HASH_A, mode: 'unlisted', publicKey }), /invalid registration/, publicKey.slice(0, 60));
  }
  assert.equal(store.size(), 0);
});

test('every plain OpenSSH key type is accepted, alone and inside an SSH signature', () => {
  const k = keypair();
  const raw = Buffer.from(k.rawHex, 'hex');
  for (const [type, ...parts] of [
    ['ssh-ed25519', raw], ['ssh-rsa', Buffer.from([1, 0, 1]), Buffer.alloc(257, 1)],
    ['ecdsa-sha2-nistp256', 'nistp256', Buffer.alloc(65, 4)], ['ecdsa-sha2-nistp384', 'nistp384', Buffer.alloc(97, 4)],
    ['ecdsa-sha2-nistp521', 'nistp521', Buffer.alloc(133, 4)],
    ['sk-ssh-ed25519@openssh.com', raw, 'ssh:'], ['sk-ecdsa-sha2-nistp256@openssh.com', 'nistp256', Buffer.alloc(65, 4), 'ssh:'],
  ]) {
    const blob = Buffer.concat([type, ...parts].map(sshStr));
    const body = { hash: HASH_A, mode: 'unlisted', publicKey: `${type} ${blob.toString('base64')}`, signature: armour(sshsig(k, { key: blob })) };
    assert.deepEqual(validateRegistration(body).errors, [], type);
  }
});

// An OpenSSH certificate carries a key id, usually user@host, and user names.
// They are base64 inside the key, so the text scan cannot see them.
test('a certificate, or a key with readable text inside it, is refused as a key and inside an SSH signature', () => {
  const store = openStore(tmpDir());
  const k = keypair();
  const raw = Buffer.from(k.rawHex, 'hex');
  const blobs = [
    [ED25519_CERT, certBlob(k)],
    ['ssh-ed25519', certBlob(k)],
    ['ssh-ed25519', Buffer.concat(['ssh-ed25519', raw, 'someone@laptop'].map(sshStr))],
    ['ssh-ed25519', Buffer.concat([sshStr('ssh-ed25519'), sshStr(raw), Buffer.from('someone@laptop')])],
    ['ssh-ed25519', Buffer.concat(['ssh-ed25519', 'someone@laptop'].map(sshStr))],
    ['ssh-rsa', Buffer.concat(['ssh-rsa', 'someone@laptop', Buffer.alloc(257, 1)].map(sshStr))],
    ['ecdsa-sha2-nistp256', Buffer.concat(['ecdsa-sha2-nistp256', 'someone@laptop', Buffer.alloc(65, 4)].map(sshStr))],
    ['sk-ssh-ed25519@openssh.com', Buffer.concat(['sk-ssh-ed25519@openssh.com', raw, 'ssh:someone@laptop'].map(sshStr))],
    ['ssh-someone@laptop', Buffer.concat(['ssh-someone@laptop', raw].map(sshStr))],
  ];
  for (const type of ['ssh-rsa-cert-v01@openssh.com', 'ecdsa-sha2-nistp256-cert-v01@openssh.com', 'sk-ssh-ed25519-cert-v01@openssh.com']) {
    blobs.push([type, Buffer.concat([type, raw, 'someone@laptop'].map(sshStr))]);
  }
  for (const [type, blob] of blobs) {
    const name = `${type} ${blob.length}`;
    assert.throws(() => register(store, { hash: HASH_A, mode: 'unlisted', publicKey: `${type} ${blob.toString('base64')}` }),
      (err) => /publicKey is not in a format/.test(err.errors.join(' ')), name);
    assert.throws(() => register(store, { hash: HASH_A, mode: 'unlisted', signature: armour(sshsig(k, { key: blob })) }),
      (err) => /signature is not in a format/.test(err.errors.join(' ')), name);
  }
  assert.equal(store.size(), 0);
});

test('a key is stored without the spaces and newlines around it', () => {
  const store = openStore(tmpDir());
  const k = keypair();
  const signature = k.sign(HASH_A).toString('hex');
  for (const key of [sshLine(k), k.pem.trim(), k.rawHex, `ed25519:${k.rawHex}`]) {
    const { record } = register(store, { hash: HASH_A, mode: 'unlisted', publicKey: ` \n${key}\n`, signature });
    assert.equal(record.publicKey, key);
    assert.equal(record.signatureVerified, true);
  }
});

test('a signature with no key, or a key with no signature, is recorded honestly', () => {
  const store = openStore(tmpDir());
  const k = keypair();

  const sigOnly = register(store, { hash: HASH_A, mode: 'unlisted', signature: k.sign(HASH_A).toString('base64') }).record;
  assert.equal(sigOnly.signatureVerified, false, 'no key to check against');

  const keyOnly = register(store, { hash: HASH_B, mode: 'unlisted', publicKey: k.pem }).record;
  assert.equal('signatureVerified' in keyOnly, false, 'no signature, so nothing to report');
});

test('records without a signature carry no signatureVerified field at all', () => {
  const store = openStore(tmpDir());
  const { record } = register(store, { hash: HASH_A, mode: 'unlisted', author: 'a@example.com' });
  assert.equal('signatureVerified' in record, false);
  assert.deepEqual(Object.keys(record).sort(), ['artifact', 'author', 'mode', 'seq', 'srid', 'ts']);
});

test('the shipped production record still hashes to its published root (canonical bytes pinned)', () => {
  // sr:skill:01M26A1FG6KZ0A994WBQJEWY7Q, the first registration. It predates
  // signatureVerified and must keep its exact bytes: the new field is
  // additive for NEW records only. Pinned as a FROZEN FIXTURE: the live
  // receipt path was re-registered on 2026-09-11 (the verified-signature
  // dogfood), so reading it live made this test assert yesterday's file
  // (test went red for a day while production was fine: the test name lied).
  const bundlePath = path.join(HERE, 'fixtures', 'first-production-receipt.json');
  const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
  const record = bundle.receipt.record;
  assert.equal('signatureVerified' in record, false, 'an existing record must not gain fields');
  assert.equal(record.mode, 'public');
  const leaf = leafHash(Buffer.from(canonicalJSON(record))).toString('hex');
  assert.equal(leaf, bundle.receipt.treeHead.root, 'single-entry tree: leaf IS the published root');
  assert.equal(leaf, '7d81435671c78b22005818872394d51da9f7098c0224cc2503ffa8bc4f6f5624');
});

test('the CURRENT committed receipt is the second registration, verified-signature era', () => {
  const bundlePath = path.join(HERE, '..', '..', 'integrations', 'claude-skill', 'skillrights', '.skillrights.receipt.json');
  const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
  const record = bundle.receipt.record;
  assert.equal(record.srid, 'sr:skill:01M27J5PQAY039QZYR4N1PJD8N');
  assert.equal(record.signatureVerified, true, 'the dogfood registration was registry-verified');
});

test('validateRegistration still refuses a signature past the cap before any verification', () => {
  const v = validateRegistration({ hash: HASH_A, mode: 'unlisted', signature: 'x'.repeat(9000) });
  assert.equal(v.ok, false);
});
