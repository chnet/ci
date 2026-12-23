// Offline tests of the gate result assembler.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assemble, SetupError } from '../result/assemble.mjs';
import { makeTmp, removeTmp } from './lib/tmp.mjs';

let base;
let n = 0;
before(() => {
  base = makeTmp('chnet-ci-assemble-');
});
after(() => {
  // guarded: only inside TMPDIR; CHNET_TEST_KEEP_TMP=1 keeps it
  removeTmp(base);
});

const ENV = {
  GITHUB_REPOSITORY: 'chnet/example',
  GITHUB_RUN_ID: '4242',
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_EVENT_NAME: 'pull_request',
  CHNET_GATE_COMMIT: 'c'.repeat(40),
  CHNET_GATE_TREE: 'e'.repeat(40),
  CHNET_CI_SHA: 'a'.repeat(40),
  CHNET_GATE_MODE: 'full',
  CHNET_GATE_ENFORCE: 'true',
};

function dirWith(files) {
  const d = mkdtempSync(join(base, `d${++n}-`));
  for (const [name, v] of Object.entries(files)) writeFileSync(join(d, name), typeof v === 'string' ? v : JSON.stringify(v));
  return d;
}
const ok = (id) => ({ id, status: 'pass', reason: '' });

test('all required checks pass: result pass in both modes (report-only only when a check failed)', () => {
  const dir = dirWith({ 'identity.json': ok('identity'), 'cve.json': ok('cve') });
  const r = assemble({ dir, required: ['identity', 'cve'], env: ENV, now: () => 'T' });
  assert.equal(r.result, 'pass');
  assert.equal(r.schema, 'chnet-gate/1');
  assert.equal(r.run_id, 4242);
  assert.equal(r.tree, ENV.CHNET_GATE_TREE);
  assert.equal(assemble({ dir, required: ['identity', 'cve'], env: { ...ENV, CHNET_GATE_ENFORCE: 'false' } }).result, 'pass');
});

test('a blocking fail: result fail under enforce, report-only without', () => {
  const dir = dirWith({ 'identity.json': ok('identity'), 'cve.json': { id: 'cve', status: 'fail', reason: 'x', blocking: true } });
  assert.equal(assemble({ dir, required: ['identity', 'cve'], env: ENV }).result, 'fail');
  assert.equal(assemble({ dir, required: ['identity', 'cve'], env: { ...ENV, CHNET_GATE_ENFORCE: 'false' } }).result, 'report-only');
});

test('a missing or malformed check file is a blocking fail (no pass by silence)', () => {
  const dir = dirWith({ 'identity.json': ok('identity'), 'cve.json': '{', 'lint.json': { id: 'other', status: 'pass' } });
  const r = assemble({ dir, required: ['identity', 'cve', 'lint', 'tests'], env: ENV });
  assert.equal(r.result, 'fail');
  const by = Object.fromEntries(r.checks.map((c) => [c.id, c.reason]));
  assert.equal(by.cve, 'result file malformed');
  assert.equal(by.lint, 'result file malformed');
  assert.equal(by.tests, 'no result (step did not run)');
});

test('a non-blocking fail (report-only check) does not fail the gate', () => {
  const dir = dirWith({ 'knip.json': { id: 'knip', status: 'fail', reason: '3 unused exports', blocking: false } });
  assert.equal(assemble({ dir, required: ['knip'], env: ENV }).result, 'pass');
});

test('sonar and docs come from their own files; absent = not-run', () => {
  const dir = dirWith({ 'x.json': ok('x'), 'sonar.json': { project: 'p', status: 'pass', quality_gate: 'OK' }, 'docs.json': { status: 'skipped', reviewed_commit: 'b'.repeat(40) } });
  const r = assemble({ dir, required: ['x'], env: ENV });
  assert.deepEqual(r.sonar, { project: 'p', status: 'pass', quality_gate: 'OK', reason: '' });
  assert.equal(r.docs.status, 'skipped');
  const r2 = assemble({ dir: dirWith({ 'x.json': ok('x') }), required: ['x'], env: ENV });
  assert.equal(r2.sonar.status, 'not-run');
  assert.equal(r2.docs.status, 'not-run');
});

test('setup errors: bad mode, bad sha, no run id, bad check id', () => {
  const dir = dirWith({});
  assert.throws(() => assemble({ dir, required: ['x'], env: { ...ENV, CHNET_GATE_MODE: 'slow' } }), SetupError);
  assert.throws(() => assemble({ dir, required: ['x'], env: { ...ENV, CHNET_GATE_TREE: 'HEAD' } }), /CHNET_GATE_TREE/);
  assert.throws(() => assemble({ dir, required: ['x'], env: { ...ENV, GITHUB_RUN_ID: '' } }), /GITHUB_RUN_ID/);
  assert.throws(() => assemble({ dir, required: ['../x'], env: ENV }), /bad check id/);
});
