import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInit } from '../lib/init.js';
import { runRegister, DEFAULT_REGISTRY } from '../lib/register.js';
import { createServer } from '../../registry/server.js';

const BIN = new URL('../bin/skillrights.js', import.meta.url).pathname;

async function skill(description, { comment } = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'skillrights-guards-'));
  const dir = path.join(work, 'skill');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: guard-case\ndescription: ${description}\nauthor: test-signer\n---\n\nBody.\n`);
  await runInit([dir], { license: 'notrain', yes: true });
  const key = path.join(work, 'testkey');
  if (comment) assert.equal(spawnSync('ssh-keygen', ['-t', 'ed25519', '-f', key, '-N', '', '-C', comment]).status, 0);
  return { work, dir, key };
}

/** A fetch that records calls and answers nothing useful. */
function noNetwork() {
  const calls = [];
  const fn = async (...a) => { calls.push(a); return { status: 500, json: async () => ({}) }; };
  return { fn, calls };
}

test('a description holding an address is refused and nothing is sent', async () => {
  const { dir, key } = await skill('Deploys to 10.1.2.3 over ssh.');
  const net = noNetwork();
  await assert.rejects(runRegister([dir], { key, public: true }, net.fn, () => {}), /nothing was sent: meta\.description contains a network address/);
  assert.equal(net.calls.length, 0);
});

test('--dry-run shows the whole record and sends nothing', async () => {
  const { dir, key } = await skill('Diagnose clusters.');
  const net = noNetwork();
  let shown = '';
  const r = await runRegister([dir], { key, public: true, 'dry-run': true }, net.fn, (l) => { shown += `${l}\n`; });
  assert.equal(r.dryRun, true);
  assert.equal(net.calls.length, 0);
  for (const t of ['guard-case', 'Diagnose clusters.', r.body.hash, 'mode: public', DEFAULT_REGISTRY]) assert.ok(shown.includes(t), t);
});

test('an unconfirmed registration sends nothing', async () => {
  const { dir, key } = await skill('Diagnose clusters.');
  const net = noNetwork();
  await assert.rejects(runRegister([dir], { key }, net.fn, () => {}, async () => false), /not confirmed/);
  assert.equal(net.calls.length, 0);
});

test('a test run cannot write to the real registry', async (t) => {
  const real = t.mock.method(globalThis, 'fetch', async () => { throw new Error('the network was reached'); });
  const { dir, key } = await skill('Diagnose clusters.');
  for (const registry of [undefined, 'https://REGISTRY.skillrights.org/']) {
    await assert.rejects(runRegister([dir], { key, ...(registry ? { registry } : {}) }, globalThis.fetch, () => {}), /refusing to write to the real registry/);
  }
  assert.equal(real.mock.callCount(), 0);
});

test('the command refuses to send when nobody can answer, and says how to go on', async () => {
  const { dir, key } = await skill('Diagnose clusters.');
  const r = spawnSync('node', [BIN, 'register', dir, '--key', key, '--registry', 'http://127.0.0.1:9'], { encoding: 'utf8', input: '' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /nothing was sent.*--yes/);
});

test('the key comment never reaches the log, and the signature still verifies', async () => {
  const { work, dir, key } = await skill('Diagnose clusters.', { comment: 'someone@laptop' });
  const server = createServer({ dataDir: path.join(work, 'data') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const r = await runRegister([dir], { key, registry: `http://127.0.0.1:${server.address().port}` }, fetch, () => {});
    assert.equal(r.signatureVerified, true);
    const log = fs.readFileSync(path.join(work, 'data', 'log.jsonl'), 'utf8');
    assert.ok(log.includes('ssh-ed25519 '));
    assert.ok(!log.includes('someone@laptop'));
  } finally {
    server.close();
  }
});
