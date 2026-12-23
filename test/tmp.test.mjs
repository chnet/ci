// node --test test/tmp.test.mjs — the temp-folder guard of the tests (test/lib/tmp.mjs).
// Every refusal is checked before any file is touched; nothing outside TMPDIR is created or removed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { makeTmp, removeTmp, checkRemovable, TmpGuardError } from './lib/tmp.mjs';

const keep = { env: { CHNET_TEST_KEEP_TMP: '1' } };

test('makeTmp: only test prefixes, always under TMPDIR', () => {
  assert.throws(() => makeTmp('other-'), TmpGuardError);
  const d = makeTmp('chnet-ci-tmpguard-');
  assert.ok(checkRemovable(d).startsWith(realpathSync(tmpdir()) + sep));
  assert.equal(removeTmp(d, keep), 'kept');
  assert.ok(existsSync(d));
});

test('removeTmp refuses TMPDIR itself, its parent and the root, before touching anything', () => {
  for (const p of [tmpdir(), dirname(tmpdir()), '/']) {
    assert.throws(() => removeTmp(p, { env: {} }), TmpGuardError, p);
    assert.ok(existsSync(p), p);
  }
});

test('removeTmp refuses a path that does not resolve, and a folder without a test prefix', () => {
  assert.throws(() => removeTmp(join(tmpdir(), 'chnet-ci-does-not-exist-x'), { env: {} }), /does not resolve/);
  const d = makeTmp('chnet-ci-tmpguard-');
  const plain = join(d, 'plain');
  mkdirSync(plain);
  assert.throws(() => removeTmp(plain, { env: {} }), /no test prefix/);
  assert.ok(existsSync(plain));
  assert.equal(removeTmp(d, keep), 'kept');
});

test('removeTmp refuses a prefixed symlink inside TMPDIR that points out of it', () => {
  const d = makeTmp('chnet-ci-tmpguard-');
  const link = join(d, 'chnet-ci-link');
  symlinkSync(dirname(tmpdir()), link);
  assert.throws(() => removeTmp(link, { env: {} }), /not inside TMPDIR/);
  assert.ok(existsSync(dirname(tmpdir())));
  assert.equal(removeTmp(d, keep), 'kept');
});

test('removeTmp keeps the folder when CHNET_TEST_KEEP_TMP=1', () => {
  const d = makeTmp('chnet-ci-tmpguard-');
  assert.equal(removeTmp(d, keep), 'kept');
  assert.ok(existsSync(d));
});

test('removeTmp removes a guarded folder when not kept (skipped with CHNET_TEST_KEEP_TMP=1)', { skip: process.env.CHNET_TEST_KEEP_TMP === '1' }, () => {
  const d = makeTmp('chnet-ci-tmpguard-');
  assert.equal(removeTmp(d, { env: {} }), 'removed');
  assert.equal(existsSync(d), false);
});
