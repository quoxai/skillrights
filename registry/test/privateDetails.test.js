import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { privateDetailsIn, hasKeyComment, withoutKeyComment } from '../lib/privateDetails.js';
import { validateRegistration } from '../lib/registry.js';

const HASH = 'a'.repeat(64);
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIABCDEFG';
const errorsFor = (extra) => validateRegistration({ hash: HASH, mode: 'public', ...extra }).errors;

test('the CLI and the registry hold the same file', () => {
  const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.equal(read('../lib/privateDetails.js'), read('../../cli/lib/privateDetails.js'));
});

test('private details are found', () => {
  // Built from parts so no secret scanner reads this file as a leak.
  const cases = [
    ['Deploys to 8.8.4.4 over ssh', 'a network address'],
    ['the box at 10.1.2.3.', 'a network address'],
    ['http://172.16.0.9:3000/admin', 'a network address'],
    ['listens on [2a01:4f9:c010::7]', 'a network address'],
    [`use ${'sk-' + 'ant-' + 'x'.repeat(24)}`, 'something shaped like a secret'],
    [`${'gh' + 'p_'}${'A1'.repeat(15)}`, 'something shaped like a secret'],
    ['password=' + 'hunter22', 'something shaped like a secret'],
    ['https://bot:' + 'pw123@example.com/x', 'something shaped like a secret'],
    ['ssh build.internal first', 'an internal host name'],
    ['reads /home/someone/notes', 'a home folder path'],
  ];
  for (const [text, kind] of cases) assert.deepEqual(privateDetailsIn(text), [kind], text);
});

test('ordinary skill text is not refused', () => {
  for (const text of [
    'Diagnose clusters like a veteran.', 'Upgrades v1.2.3.4 to 2.0.0 at 10:30:15', 'Serves on 127.0.0.1:3000 or ::1',
    'Documentation range 192.0.2.10', 'Rotates API tokens and secrets: safely', 'https://github.com/example/skill',
    'Handles token counting, password resets and local files', 'Reads std::vector docs', undefined,
  ]) assert.deepEqual(privateDetailsIn(text), [], String(text));
});

test('the registry refuses private details in every text field, naming the field and not the value', () => {
  for (const body of [
    { author: 'ops at 10.1.2.3' }, { meta: { name: 'box 10.1.2.3' } },
    { meta: { description: 'Deploys to 10.1.2.3' } }, { meta: { repository: 'http://10.1.2.3/repo' } },
    { meta: { anythingElse: 'x 10.1.2.3' } },
  ]) {
    const errors = errorsFor(body);
    assert.equal(errors.length, 1, JSON.stringify(body));
    assert.match(errors[0], /^(author|meta\.\w+) contains a network address$/);
  }
  assert.equal(validateRegistration({ hash: HASH, mode: 'unlisted', author: 'ops at 10.1.2.3' }).ok, false);
});

test('a key comment is refused by the registry and removed by the client helper', () => {
  assert.match(errorsFor({ publicKey: `${KEY} someone@laptop` })[0], /comment/);
  assert.deepEqual(errorsFor({ publicKey: KEY }), []);
  assert.deepEqual(errorsFor({ publicKey: 'ed25519:' + 'a'.repeat(64) }), []);
  assert.equal(hasKeyComment('-----BEGIN PUBLIC KEY-----\nabc def ghi\n-----END PUBLIC KEY-----'), false);
  assert.equal(withoutKeyComment(`${KEY} someone@laptop with spaces\n`), KEY);
  assert.equal(withoutKeyComment(KEY), KEY);
});
