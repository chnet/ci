// Offline tests of run-tool.mjs and record.mjs: fetch, extract and exec are stubs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runTool, fill, loadLock, main } from '../tools/run-tool.mjs';
import { record } from '../result/record.mjs';
import { makeTmp, removeTmp } from './lib/tmp.mjs';

let base;
before(() => {
  base = makeTmp('chnet-ci-tools-');
});
after(() => {
  // guarded: only inside TMPDIR; CHNET_TEST_KEEP_TMP=1 keeps it
  removeTmp(base);
});

const BYTES = Buffer.from('fake tool archive');
const SHA = createHash('sha256').update(BYTES).digest('hex');
const tool = (over = {}) => ({ kind: 'archive', url: 'https://example.test/t.tgz', sha256: SHA, bin: 'tool', args: ['--x', '{ci}/r.yml', '{base}..{head}'], ...over });
const deps = (code = 0, seen = []) => ({
  fetchBytes: async () => BYTES,
  extract: () => {},
  exec: (bin, args) => {
    seen.push([bin, args]);
    return code;
  },
});

test('the shipped lock is unpinned on purpose: every tool fails as unpinned', async () => {
  const tools = loadLock();
  assert.deepEqual(Object.keys(tools).sort(), ['actionlint', 'checkov', 'gitleaks', 'semgrep', 'sonar-scanner', 'zizmor']);
  for (const t of Object.values(tools)) {
    const r = await runTool(t, { work: join(base, 'w0'), vars: {} }, deps());
    assert.equal(r.status, 'fail');
    assert.match(r.reason, /^unpinned/);
  }
});

test('a pinned archive runs with its arguments filled', async () => {
  const seen = [];
  const r = await runTool(tool(), { work: join(base, 'w1'), vars: { ci: '/ci', base: 'b', head: 'h' } }, deps(0, seen));
  assert.deepEqual(r, { status: 'pass', reason: '' });
  assert.deepEqual(seen[0][1], ['--x', '/ci/r.yml', 'b..h']);
});

test('sha256 mismatch, failed download, other kinds and tool failure all fail', async () => {
  const w = { work: join(base, 'w2'), vars: {} };
  assert.equal((await runTool(tool({ sha256: 'f'.repeat(64) }), w, deps())).reason, 'sha256 mismatch');
  assert.match((await runTool(tool(), w, { ...deps(), fetchBytes: async () => { throw new Error('answered 404'); } })).reason, /download failed: answered 404/);
  assert.equal((await runTool(tool({ kind: 'pip' }), w, deps())).reason, 'kind pip not wired yet');
  assert.equal((await runTool(tool(), w, deps(3))).reason, 'exit 3');
  assert.match((await runTool(undefined, w, deps())).reason, /not in tools.lock.json/);
});

test('main records the check file, blocking unless --non-blocking', async () => {
  const checks = join(base, 'checks');
  assert.equal(await main(['gitleaks', '--checks', checks, '--work', join(base, 'w3')], { tools: { gitleaks: tool() }, deps: deps() }), 0);
  assert.deepEqual(JSON.parse(readFileSync(join(checks, 'gitleaks.json'), 'utf8')), { id: 'gitleaks', status: 'pass', reason: '', blocking: true });
  await main(['checkov', '--checks', checks, '--work', join(base, 'w3'), '--non-blocking'], { tools: { checkov: tool({ sha256: '' }) }, deps: deps() });
  const c = JSON.parse(readFileSync(join(checks, 'checkov.json'), 'utf8'));
  assert.equal(c.status, 'fail');
  assert.equal(c.blocking, false);
});

test('main passes the arguments after -- to the tool', async () => {
  const seen = [];
  await main(['gitleaks', '--checks', join(base, 'c2'), '--work', join(base, 'w4'), '--', '-Dk=v'], { tools: { gitleaks: tool({ args: [] }) }, deps: deps(0, seen) });
  assert.deepEqual(seen[0][1], ['-Dk=v']);
});

test('record refuses bad ids and statuses; fill leaves other braces', () => {
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(record([join(base, 'r'), '../x', 'pass']), 2);
    assert.equal(record([join(base, 'r'), 'x', 'ok']), 2);
  } finally {
    console.log = log;
  }
  assert.deepEqual(fill(['{other}', '{ci}'], { ci: 'c' }), ['{other}', 'c']);
});
