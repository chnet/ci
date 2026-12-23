// Offline tests of the CVE step: npm audit answers are canned (auditReportVersion 2 shape).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gate, findings, parseExceptions, covered, main, SetupError, lockDirs, unlisted, normDir } from '../cve/npm-audit-gate.mjs';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTmp, removeTmp } from './lib/tmp.mjs';

const A1 = 'GHSA-2222-3333-4444';
const A2 = 'GHSA-5555-6666-7777';
const A3 = 'GHSA-8888-9999-cccc';
const adv = (id, severity, source = 1) => ({ source, name: 'x', title: 't', url: `https://github.com/advisories/${id}`, severity });

/** An npm audit report with the given vulnerable packages. */
function report(vulns) {
  return { auditReportVersion: 2, vulnerabilities: vulns, metadata: { vulnerabilities: {} } };
}
const direct = (name, severity, ids, fix = true) => ({ [name]: { name, severity, via: ids.map((id) => adv(id, severity)), fixAvailable: fix } });

const TODAY = '2026-12-23';

test('findings: only high/critical, advisories resolved through transitive entries', () => {
  const r = report({
    ...direct('a', 'high', [A1]),
    b: { name: 'b', severity: 'critical', via: ['c'], fixAvailable: { name: 'b', version: '2.0.0' } },
    c: { name: 'c', severity: 'critical', via: [adv(A2, 'critical')], fixAvailable: true },
    ...direct('low', 'moderate', [A3]),
  });
  const f = findings(r);
  assert.deepEqual(f.map((x) => [x.pkg, x.severity, x.fix, x.advisories.join()]), [
    ['a', 'high', true, A1],
    ['b', 'critical', true, A2],
    ['c', 'critical', true, A2],
  ]);
});

test('findings: an npm error or a foreign shape throws (fail closed)', () => {
  assert.throws(() => findings({ error: { code: 'ENOLOCK' } }), /npm audit error: ENOLOCK/);
  assert.throws(() => findings({ auditReportVersion: 1, advisories: {} }), /auditReportVersion 2/);
  assert.throws(() => findings(null), /not an object/);
});

test('all runtime dirs are scanned even when the first one blocks; one verdict at the end', () => {
  const seen = [];
  const answers = {
    'lambda/api': report(direct('a', 'high', [A1])),
    'lambda/sites': report(direct('parse5', 'high', [A2])),
    web: report({}),
  };
  const scan = (dir, runtime) => {
    seen.push([dir, runtime]);
    return answers[dir];
  };
  const res = gate({ runtime: ['lambda/api', 'lambda/sites', 'web'], scan });
  assert.deepEqual(seen, [['lambda/api', true], ['lambda/sites', true], ['web', true]]);
  assert.equal(res.blocking, 2);
  assert.equal(res.lines.at(-1), 'CVE gate: 2 blocking finding(s)');
});

test('tooling findings are reported and never block; runtime without a fix is reported', () => {
  const tool = report({ ...direct('vite', 'high', [A1]), ...direct('esbuild', 'critical', [A2]) });
  const scan = (dir, runtime) => (runtime ? report(direct('nofix', 'critical', [A3], false)) : tool);
  const res = gate({ runtime: ['lambda/x'], tooling: ['.', 'web', 'site', 'website'], scan });
  assert.equal(res.blocking, 0);
  assert.equal(res.report.tooling.length, 4);
  assert.ok(res.report.tooling.every((t) => t.findings.length === 2 && t.findings.every((f) => f.verdict === 'tooling (reported)')));
  assert.equal(res.report.runtime[0].findings[0].verdict, 'no fix yet (reported)');
  assert.ok(res.lines.some((l) => l.startsWith('::warning title=CVE tooling website::high 1, critical 1')));
});

test('a runtime scan error blocks; a tooling scan error only warns; the others still run', () => {
  const scan = (dir) => {
    if (dir === 'broken') throw new Error('no package-lock.json');
    return report({});
  };
  const r1 = gate({ runtime: ['broken', 'ok'], scan });
  assert.equal(r1.blocking, 1);
  assert.equal(r1.report.runtime.length, 2);
  const r2 = gate({ runtime: ['ok'], tooling: ['broken'], scan });
  assert.equal(r2.blocking, 0);
  assert.ok(r2.lines.some((l) => l.startsWith('::warning title=CVE tooling broken::scan failed')));
});

test('a valid exception covers a runtime finding; an expired one does not', () => {
  const ex = parseExceptions(
    JSON.stringify({
      schema: 'chnet-cve-exceptions/1',
      exceptions: [
        { id: A1, reason: 'the code path is not reachable in the Lambda', expires: '2027-02-01' },
        { id: A2, reason: 'waiting for the upstream release 8.1.1', expires: '2026-12-01' },
      ],
    }),
    TODAY,
  );
  const scan = () => report({ ...direct('a', 'high', [A1]), ...direct('b', 'high', [A2]) });
  const res = gate({ runtime: ['lambda/x'], exceptions: ex, scan });
  assert.equal(res.blocking, 1);
  const v = Object.fromEntries(res.report.runtime[0].findings.map((f) => [f.pkg, f.verdict]));
  assert.deepEqual(v, { a: 'excepted', b: 'blocks' });
  assert.deepEqual(res.report.exceptions_expired, [A2]);
});

test('an exception covers a finding only when it covers every advisory, and only in its dirs', () => {
  const ex = parseExceptions(JSON.stringify({ schema: 'chnet-cve-exceptions/1', exceptions: [{ id: A1, reason: 'reviewed, not reachable here', expires: '2027-01-31', dirs: ['lambda/a'] }] }), TODAY);
  assert.equal(covered({ advisories: [A1] }, 'lambda/a', ex), true);
  assert.equal(covered({ advisories: [A1] }, 'lambda/b', ex), false);
  assert.equal(covered({ advisories: [A1, A2] }, 'lambda/a', ex), false);
  assert.equal(covered({ advisories: [] }, 'lambda/a', ex), false);
});

test('exceptions file: every rule is enforced', () => {
  const doc = (e) => JSON.stringify({ schema: 'chnet-cve-exceptions/1', exceptions: [e] });
  const ok = { id: A1, reason: 'a reason that is long enough', expires: '2027-06-30' };
  assert.equal(parseExceptions(doc(ok), TODAY).length, 1);
  const bad = [
    [{ ...ok, id: 'CVE-2026-1' }, /GHSA id/],
    [{ ...ok, reason: 'short' }, /reason missing or shorter/],
    [{ ...ok, reason: undefined }, /reason missing/],
    [{ ...ok, expires: '30.06.2027' }, /expires must be/],
    [{ ...ok, expires: '2028-06-30' }, /more than 366 days/],
    [{ ...ok, dirs: [] }, /dirs must be/],
  ];
  for (const [e, why] of bad) assert.throws(() => parseExceptions(doc(e), TODAY), why);
  assert.throws(() => parseExceptions('{', TODAY), SetupError);
  assert.throws(() => parseExceptions(JSON.stringify({ schema: 'x', exceptions: [] }), TODAY), /schema must be/);
  assert.throws(() => parseExceptions(JSON.stringify({ schema: 'chnet-cve-exceptions/1', exceptions: [ok, ok] }), TODAY), /duplicate/);
});

// Tests never read the cwd: no exceptions file there, and the lockfile census is a stub.
const NOEXC = ['--exceptions', '/nonexistent/cve.json'];
const noLocks = () => [];

test('main: exit codes and setup errors', () => {
  const log = [];
  const clean = () => report({});
  assert.equal(main(['--runtime', 'a,b', ...NOEXC], { scan: clean, today: TODAY, log: (l) => log.push(l), locks: noLocks }), 0);
  assert.equal(main(['--runtime', 'a', ...NOEXC], { scan: () => report(direct('a', 'critical', [A1])), today: TODAY, log: () => {}, locks: noLocks }), 1);
  assert.equal(main(['--tooling', 'a', ...NOEXC], { scan: clean, today: TODAY, log: () => {}, locks: noLocks }), 2);
  assert.equal(main(['--runtime', 'a', '--today', 'yesterday', ...NOEXC], { scan: clean, log: () => {}, locks: noLocks }), 2);
  assert.ok(log.includes('CVE gate: nothing blocks'));
});

test('lockfile census: an unlisted lockfile is a setup error; listed ones in any spelling pass', () => {
  const clean = () => report({});
  const log = [];
  const locks = () => ['.', 'lambda/api', 'tools/lhci'];
  assert.equal(main(['--runtime', '.,lambda/api', ...NOEXC], { scan: clean, today: TODAY, log: (l) => log.push(l), locks }), 2);
  assert.ok(log.some((l) => l.includes('lockfile in tools/lhci is in neither')));
  assert.equal(main(['--runtime', './,lambda/api/', '--tooling', './tools/lhci', ...NOEXC], { scan: clean, today: TODAY, log: () => {}, locks }), 0);
  assert.deepEqual(unlisted(['a', 'b/c'], ['./a'], []), ['b/c']);
  assert.equal(normDir('./'), '.');
});

test('lockDirs: finds every package-lock.json, skips node_modules, .git and cdk.out', () => {
  const root = makeTmp('chnet-ci-cve-');
  try {
    const put = (rel) => {
      mkdirSync(join(root, rel), { recursive: true });
      writeFileSync(join(root, rel, 'package-lock.json'), '{}');
    };
    // chnet/ci does not stay inside the workspace, so `.chnet-ci` is not skipped
    ['.', 'lambda/api', 'node_modules/x', '.git/y', '.chnet-ci', 'cdk.out/asset.1', 'tools/lhci'].forEach(put);
    assert.deepEqual(lockDirs(root), ['.', '.chnet-ci', 'lambda/api', 'tools/lhci']);
  } finally {
    // guarded: only inside TMPDIR; CHNET_TEST_KEEP_TMP=1 keeps it
    removeTmp(root);
  }
});

test('the example file parses, and covered tooling findings show as excepted', () => {
  const text = readFileSync(new URL('../examples/cve-exceptions.json', import.meta.url), 'utf8');
  const ex = parseExceptions(text, TODAY);
  assert.equal(ex.length, 2);
  assert.ok(ex.every((e) => !e.expired && e.reason.startsWith('PLACEHOLDER')));
  const id = ex[0].id;
  const scan = (dir, runtime) => (runtime ? report({}) : report(direct('vite', 'high', [id])));
  const res = gate({ runtime: ['lambda/api'], tooling: ['.', 'website'], exceptions: ex, scan });
  assert.equal(res.blocking, 0);
  assert.equal(res.report.tooling[0].findings[0].verdict, 'tooling (excepted)');
  assert.equal(res.report.tooling[1].findings[0].verdict, 'tooling (reported)');
});
