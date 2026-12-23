import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { privateDetailsIn, hasKeyComment, withoutKeyComment } from '../lib/privateDetails.js';
import { validateRegistration } from '../lib/registry.js';

const HASH = 'a'.repeat(64);
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAABAgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4f'; // a whole key: 32 bytes, 0 to 31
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
    ['reads ~/clients/notes.md', 'a home folder path'],
    ['copies /root/backup first', 'a home folder path'],
    ['ask someone@' + 'somewhere.io first', 'an email address'],
    ['ssh box.tail1234' + '.ts.net', 'an internal host name'],
    [`${'ey' + 'J'}${'hbGciOiJIUzI1NiJ9'}.${'ey' + 'J'}${'zdWIiOiIxMjM0In0'}.${'c2ln'.repeat(6)}`, 'something shaped like a secret'],
    [`${'AI' + 'za'}${'Sy0'.repeat(12)}`, 'something shaped like a secret'],
    [`${'glp' + 'at-'}${'x1'.repeat(10)}`, 'something shaped like a secret'],
    [`${'whs' + 'ec_'}${'x1'.repeat(16)}`, 'something shaped like a secret'],
    ['token=<your-token>' + 'hunter22', 'something shaped like a secret'],
    ['token=<your-token> password=' + 'hunter22', 'something shaped like a secret'],
    ['token=<' + 'hunter22>', 'something shaped like a secret'],
    ['the box at 10.1\u200b.2.3', 'a network address'],
    ['ask someone\uff20' + 'somewhere.io first', 'an email address'],
    ['ssh build\uff0einternal first', 'an internal host name'],
    ['host\u200b10.1.2.3', 'a network address'],
    ['build.internal\u200b.x', 'an internal host name'],
    ['a/b\u200b/root', 'a home folder path'],
    ['z\u200bsk-' + 'a1B2'.repeat(10), 'something shaped like a secret'],
    ['clear \u001b[2J the screen', 'a control character'],
    ['a\u009b31m b', 'a control character'],
    ['reads \u202egnp.exe', 'a control character'],
  ];
  for (const [text, kind] of cases) assert.deepEqual(privateDetailsIn(text), [kind], text);
});

test('ordinary skill text is not refused', () => {
  for (const text of [
    'Diagnose clusters like a veteran.', 'Upgrades v1.2.3.4 to 2.0.0 at 10:30:15', 'Serves on 127.0.0.1:3000 or ::1',
    'Documentation range 192.0.2.10', 'Rotates API tokens and secrets: safely', 'https://github.com/example/skill',
    'Handles token counting, password resets and local files', 'Reads std::vector docs', undefined,
    'Set token=<your-token> or api_key: "<your api key>", then run', 'Installs into ~/.claude/skills/example',
    'git clone git@github.com:example/skill.git', 'Mail someone@example.com', 'Uses @scope/pkg@1.2.3-beta', 'Approx ~5/day',
    'See https://example.com/root/page', 'Café ✅ 日本語 👩‍💻',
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

test('names and nested values inside meta are scanned too, and never repeated', () => {
  for (const meta of [
    { 'box 10.1.2.3': 'x' }, { tags: ['fine', '10.1.2.3'] }, { links: { '10.1.2.3': 'x' } }, { links: { a: { b: '10.1.2.3' } } },
  ]) {
    const errors = errorsFor({ meta });
    assert.equal(errors.length, 1, JSON.stringify(meta));
    assert.match(errors[0], /contains a network address$/);
    assert.doesNotMatch(errors[0], /10\.1/);
  }
  assert.match(errorsFor({ meta: { tags: ['\u001b[2J'] } })[0], /control character/);
  for (const body of [{ license: 'x\u0007' }, { author: 'x\u0007' }, { meta: { name: 'x\u0007' } }, { meta: { name: 'two\nlines' } }]) {
    assert.match(errorsFor(body)[0], /control character/, JSON.stringify(body));
  }
});

test('an email address is allowed as the author and nowhere else', () => {
  const email = 'someone@' + 'somewhere.io';
  assert.deepEqual(errorsFor({ author: `Someone <${email}>` }), []);
  assert.deepEqual(errorsFor({ author: `${email} at 10.1.2.3` }), ['author contains a network address']);
  assert.deepEqual(errorsFor({ license: email }), ['license contains an email address']);
  assert.deepEqual(errorsFor({ meta: { description: `Mail ${email}`, author: email } }),
    ['meta.description contains an email address', 'meta.author contains an email address']);
});

test('a key comment is refused by the registry and removed by the client helper', () => {
  assert.match(errorsFor({ publicKey: `${KEY} someone@laptop` })[0], /comment/);
  assert.deepEqual(errorsFor({ publicKey: KEY }), []);
  assert.deepEqual(errorsFor({ publicKey: 'ed25519:' + 'a'.repeat(64) }), []);
  assert.equal(hasKeyComment('-----BEGIN PUBLIC KEY-----\nabc def ghi\n-----END PUBLIC KEY-----'), false);
  assert.equal(withoutKeyComment(`${KEY} someone@laptop with spaces\n`), KEY);
  assert.equal(withoutKeyComment(KEY), KEY);
  for (const space of [' ', '\n', '\r\n\t']) {
    assert.match(errorsFor({ publicKey: `${space}${KEY} someone@laptop` })[0], /comment/);
    assert.equal(withoutKeyComment(`${space}${KEY} someone@laptop`), KEY);
  }
});

test('meta as a whole has a size limit', () => {
  assert.deepEqual(errorsFor({ meta: { x: 'a'.repeat(5000) } }), ['meta too long']);
  assert.deepEqual(errorsFor({ meta: { x: 'a'.repeat(3000) } }), []);
});

test('a long crafted value cannot stall the registry', () => {
  const long = 60000;
  const spaces = ' '.repeat(long);
  for (const extra of [
    { meta: { x: 'a'.repeat(long) } }, { meta: { x: 'a.'.repeat(long / 2) } }, { meta: { x: `a@${'a.'.repeat(long / 2)}` } },
    { publicKey: `-----BEGIN PUBLIC KEY-----${spaces}` }, { publicKey: `ssh-ed25519${spaces}` },
    { signature: `-----BEGIN SSH SIGNATURE-----${spaces}x` }, { signature: `-----BEGIN SSH SIGNATURE-----${' '.repeat(7900)}x` },
    { meta: { x: 'a-'.repeat(1900) } }, { meta: { x: 'ey' + 'J-eyJ-'.repeat(600) } }, { author: 'a'.repeat(long) },
    { meta: { x: '\ufdfa'.repeat(3900) } },
  ]) {
    const start = performance.now();
    errorsFor(extra);
    assert.ok(performance.now() - start < 500, `${JSON.stringify(extra).slice(0, 50)} took ${Math.round(performance.now() - start)} ms`);
  }
});
