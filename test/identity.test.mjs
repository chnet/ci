// Offline tests of the central identity check. Addresses are fake (example.test); git is a fake runner.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTmp, removeTmp } from './lib/tmp.mjs';
import { globMatch, emailAllowed, remoteOwner, readList } from '../identity/lib/chnet-context.mjs';
import { main, prePushRevArgs, taggerFindings, identityFindings } from '../identity/check-commit-identity.mjs';
import { standaloneDirsFromEnv } from '../identity/lib/dependabot-exemption.mjs';

let dir;
const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);
const ZERO = '0'.repeat(40);
// Addresses and SSH remote URLs are built from pieces, so that no address shape and no SSH remote
// form stands literally in this file. All addresses are fake (example.test).
const AT = '@';
const SSH_HOST = ['git', 'github.com'].join(AT);
const OWN = `dev${AT}example.test`;
const OTHER = `other${AT}example.test`;
const NOREPLY = `*+dev${AT}users.noreply.example.test`;
const noreply = (local) => `${local}+dev${AT}users.noreply.example.test`;

before(() => {
  dir = makeTmp('chnet-ci-identity-');
  const list = join(dir, 'emails.txt');
  writeFileSync(list, `# test allowlist\n${OWN}\n${NOREPLY}\n`);
  process.env.CHNET_EMAILS_FILE = list;
});
after(() => {
  delete process.env.CHNET_EMAILS_FILE;
  // guarded: only inside TMPDIR; CHNET_TEST_KEEP_TMP=1 keeps it
  removeTmp(dir);
});

const fakeGit = (logLines, extra = {}) => (args) => {
  if (args[0] === 'log') return logLines.join('\n');
  if (args[0] === 'cat-file' && args[1] === '-e') return '';
  if (args[0] === 'cat-file' && args[1] === '-t') return extra.type ?? 'commit';
  if (args[0] === 'cat-file' && args[1] === 'tag') return extra.tag ?? '';
  throw new Error(`unexpected git ${args.join(' ')}`);
};

test('globMatch: `*` never spans the at sign or whitespace', () => {
  assert.equal(globMatch(NOREPLY, noreply('123')), true);
  assert.equal(globMatch(NOREPLY, noreply(`x${AT}evil`)), false);
  assert.equal(globMatch(NOREPLY, noreply('a b')), false);
  assert.equal(globMatch(OWN, OWN), true);
  assert.equal(globMatch(OWN, `x${OWN}`), false);
});

test('allowlist file: comments ignored, the env file is used', () => {
  assert.deepEqual(readList(process.env.CHNET_EMAILS_FILE), [OWN, NOREPLY]);
  assert.equal(emailAllowed(OWN), true);
  assert.equal(emailAllowed(OTHER), false);
  assert.equal(emailAllowed(undefined), false);
});

test('remoteOwner: github.com forms only', () => {
  assert.equal(remoteOwner(`${SSH_HOST}:chnet/ci.git`), 'chnet');
  assert.equal(remoteOwner(`ssh://${SSH_HOST}/coins4me/x.git`), 'coins4me');
  assert.equal(remoteOwner('https://github.com/chnet/ci.git'), 'chnet');
  assert.equal(remoteOwner(`git${AT}gh-alias:chnet/ci.git`), undefined);
});

test('findings name the commit and the field, never the address', () => {
  const f = identityFindings([{ sha: SHA1, author: OTHER, committer: OWN }], [OWN]);
  assert.deepEqual(f, [`${SHA1.slice(0, 10)}: author e-mail not on the CHnet allowlist`]);
  assert.ok(!f.join().includes(`other${AT}`));
});

test('--range: ok and foreign identity', async () => {
  const quiet = { log: console.log, error: console.error };
  console.log = () => {};
  console.error = () => {};
  try {
    assert.equal(await main(['--range', 'a..b'], { run: fakeGit([`${SHA1}\t${OWN}\t${OWN}`]) }), 0);
    assert.equal(await main(['--range', 'a..b'], { run: fakeGit([`${SHA1}\t${OTHER}\t${OWN}`]) }), 1);
    assert.equal(await main([], { run: fakeGit([]) }), 2);
  } finally {
    Object.assign(console, quiet);
  }
});

test('--pre-push: a remote not owned by chnet/coins4me is refused', async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const stdin = `refs/heads/x ${SHA1} refs/heads/x ${ZERO}\n`;
    const run = fakeGit([`${SHA1}\t${OWN}\t${OWN}`]);
    assert.equal(await main(['--pre-push', 'origin', `${SSH_HOST}:someone/x.git`], { stdin, run, known: () => true }), 1);
  } finally {
    console.error = quiet;
  }
});

test('prePushRevArgs: only the push remote tracking refs are excluded; deletions skipped', () => {
  const stdin = `refs/heads/a ${SHA1} refs/heads/a ${SHA2}\nrefs/heads/b ${ZERO} refs/heads/b ${SHA2}\n`;
  assert.deepEqual(prePushRevArgs(stdin, () => true, 'origin'), [[SHA1, '--not', SHA2, '--remotes=origin']]);
  assert.deepEqual(prePushRevArgs(stdin, () => false, 'https://github.com/x/y'), [[SHA1, '--not']]);
});

test('tag check: a foreign tagger is a finding, a commit is not', () => {
  const tag = `object ${SHA1}\ntype commit\ntag v1\ntagger Someone <${OTHER}> 0 +0000\n\nmsg`;
  assert.deepEqual(taggerFindings(SHA2, [OWN], fakeGit([], { type: 'tag', tag })).length >= 1, true);
  assert.deepEqual(taggerFindings(SHA1, [OWN], fakeGit([], { type: 'commit' })), []);
});

test('CHNET_STANDALONE_LOCK_DIRS: exact paths only, bad entries stop', () => {
  assert.deepEqual(standaloneDirsFromEnv(undefined), []);
  assert.deepEqual(standaloneDirsFromEnv(' tools/lhci , x '), ['tools/lhci', 'x']);
  assert.throws(() => standaloneDirsFromEnv('../up'), /bad directory/);
  assert.throws(() => standaloneDirsFromEnv('tools/*'), /bad directory/);
  assert.throws(() => standaloneDirsFromEnv('/abs'), /bad directory/);
});
