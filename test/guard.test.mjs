// Offline tests of the golive-guard. No network: the API is a map of canned answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { guard, options, list, SetupError, GATE_FILE } from '../.github/actions/golive-guard/guard.mjs';
import { readEntry } from '../.github/actions/golive-guard/zip.mjs';
import { readInputs, emptyInputs, makeApi, run } from '../.github/actions/golive-guard/main.mjs';

const REPO = 'chnet/example';
const COMMIT = 'c'.repeat(40);
const TREE = 'e'.repeat(40);
const HEAD = 'd'.repeat(40);
const CI = 'a'.repeat(40);
const BLOB = 'b'.repeat(40);
const NOW = Date.parse('2026-12-28T12:00:00Z');
const RUN = 4242;
const ART = 77;

/** A ZIP with one entry (stored or deflated), as upload-artifact would write it. */
export function zipOf(name, data, deflate = true) {
  const raw = Buffer.from(data);
  const body = deflate ? deflateRawSync(raw) : raw;
  const n = Buffer.from(name);
  const loc = Buffer.alloc(30);
  loc.writeUInt32LE(0x04034b50, 0);
  loc.writeUInt16LE(deflate ? 8 : 0, 8);
  loc.writeUInt32LE(body.length, 18);
  loc.writeUInt32LE(raw.length, 22);
  loc.writeUInt16LE(n.length, 26);
  const cen = Buffer.alloc(46);
  cen.writeUInt32LE(0x02014b50, 0);
  cen.writeUInt16LE(deflate ? 8 : 0, 10);
  cen.writeUInt32LE(body.length, 20);
  cen.writeUInt32LE(raw.length, 24);
  cen.writeUInt16LE(n.length, 28);
  cen.writeUInt32LE(0, 42);
  const cdOffset = loc.length + n.length + body.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cen.length + n.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([loc, n, body, cen, n, eocd]);
}

function goodResult(over = {}) {
  return {
    schema: 'chnet-gate/1',
    repository: REPO,
    run_id: RUN,
    run_attempt: 1,
    event: 'workflow_dispatch',
    commit: HEAD,
    tree: TREE,
    mode: 'full',
    enforce: true,
    result: 'pass',
    chnet_ci_sha: CI,
    checks: [],
    sonar: { project: 'example-rc', status: 'pass', quality_gate: 'OK', reason: '' },
    docs: { status: 'pass', reviewed_commit: HEAD },
    ...over,
  };
}

function goodRun(over = {}) {
  return {
    id: RUN,
    status: 'completed',
    conclusion: 'success',
    event: 'workflow_dispatch',
    path: '.github/workflows/gate.yml',
    head_branch: 'release/next',
    head_sha: HEAD,
    created_at: '2026-12-27T12:00:00Z',
    repository: { full_name: REPO },
    head_repository: { full_name: REPO },
    pull_requests: [],
    referenced_workflows: [{ path: `${GATE_FILE}@${CI}`, sha: CI, ref: 'refs/heads/main' }],
    ...over,
  };
}

/**
 * The canned API. `w` overrides parts of the world:
 * commit, deployBlob, runBlob, artifacts, run, result, zip, failOn (path prefix that throws).
 */
function world(w = {}) {
  const artifacts = w.artifacts ?? [
    { id: ART, name: `chnet-gate-${TREE}`, expired: false, created_at: '2026-12-27T12:10:00Z', workflow_run: { id: RUN } },
  ];
  const result = w.result ?? goodResult();
  const zip = w.zip ?? zipOf('gate-result.json', JSON.stringify(result));
  const json = new Map([
    [`/repos/${REPO}/git/commits/${COMMIT}`, w.commit ?? { sha: COMMIT, tree: { sha: TREE } }],
    [`/repos/${REPO}/contents/.github/workflows/gate.yml?ref=${COMMIT}`, w.deployBlob ?? { type: 'file', sha: BLOB }],
    [`/repos/${REPO}/contents/.github/workflows/gate.yml?ref=${HEAD}`, w.runBlob ?? { type: 'file', sha: BLOB }],
    [`/repos/${REPO}/actions/artifacts?name=chnet-gate-${TREE}&per_page=100`, { total_count: artifacts.length, artifacts }],
    [`/repos/${REPO}/actions/runs/${RUN}`, w.run ?? goodRun()],
  ]);
  for (const [k, v] of Object.entries(w.extraJson ?? {})) json.set(k, v);
  const calls = [];
  const api = {
    async json(path) {
      calls.push(path);
      if (w.failOn && path.startsWith(w.failOn)) throw new Error('GET answered 502');
      if (!json.has(path)) throw new Error(`GET ${path} answered 404`);
      return structuredClone(json.get(path));
    },
    async bytes(path) {
      calls.push(path);
      if (path !== `/repos/${REPO}/actions/artifacts/${ART}/zip`) throw new Error('GET zip answered 404');
      return zip;
    },
  };
  return { api, calls };
}

const RAW = { repository: REPO, commit: COMMIT, 'chnet-ci-shas': CI };

async function runGuard(w = {}, raw = {}, extra = {}) {
  let now = NOW;
  const sleeps = [];
  const { api, calls } = world(w);
  const res = await guard(
    { ...RAW, ...raw },
    { api: extra.api ?? api, now: () => now, sleep: async (ms) => { sleeps.push(ms); now += ms; extra.onSleep?.(); } },
  );
  return { res, calls, sleeps };
}

/** A negative case: must not pass, in enforce mode must fail, and the reason must name `why`. */
async function refused(w, why, raw = {}) {
  const { res } = await runGuard(w, { mode: 'enforce', ...raw });
  assert.equal(res.status, 'fail', `expected fail, got ${res.status}: ${res.reason}`);
  assert.equal(res.exit, 1);
  assert.match(res.reason, why);
  const ro = await runGuard(w, raw);
  assert.equal(ro.res.status, 'warn');
  assert.equal(ro.res.exit, 0);
  assert.match(ro.res.reason, /^report-only: /);
}

test('green gate for the tree passes, in both modes', async () => {
  for (const mode of ['report-only', 'enforce']) {
    const { res } = await runGuard({}, { mode });
    assert.equal(res.status, 'pass');
    assert.equal(res.exit, 0);
    assert.equal(res.tree, TREE);
    assert.equal(res.runId, RUN);
  }
});

test('the guard asks only GET paths of its own repo and needs no checkout', async () => {
  const { calls } = await runGuard();
  assert.ok(calls.length >= 6);
  assert.ok(calls.every((p) => p.startsWith(`/repos/${REPO}/`)));
});

// --- one test per tagged check ------------------------------------------------------------------

test('G:tree — a commit without a tree is no gate', async () => {
  await refused({ commit: { sha: COMMIT } }, /no tree for the deploy commit/);
});

test('G:deploy-blob — no caller file at the deploy commit is no gate', async () => {
  await refused({ deployBlob: { type: 'dir', sha: BLOB } }, /gate-workflow missing at the deploy commit/);
});

test('G:name — an artifact for another tree does not count', async () => {
  const artifacts = [{ id: ART, name: `chnet-gate-${'f'.repeat(40)}`, expired: false, created_at: '2026-12-27T12:10:00Z', workflow_run: { id: RUN } }];
  await refused({ artifacts }, /artifact name does not match the tree/);
});

test('G:expired — an expired artifact does not count', async () => {
  const artifacts = [{ id: ART, name: `chnet-gate-${TREE}`, expired: true, created_at: '2026-12-27T12:10:00Z', workflow_run: { id: RUN } }];
  await refused({ artifacts }, /artifact expired/);
});

test('G:run-id-api — the run read must be the artifact run', async () => {
  await refused({ run: goodRun({ id: RUN + 1 }) }, /artifact run and run read differ/);
});

test('G:green — a failed or running gate does not count', async () => {
  await refused({ run: goodRun({ conclusion: 'failure' }) }, /gate run is not green/);
  await refused({ run: goodRun({ status: 'in_progress', conclusion: null }) }, /gate run is not green/);
});

test('G:event — a scheduled run never counts, even when listed', async () => {
  await refused({ run: goodRun({ event: 'schedule' }) }, /event schedule does not count/, { events: 'push,schedule,workflow_dispatch' });
  await refused({ run: goodRun({ event: 'push' }) }, /event push does not count/, { events: 'workflow_dispatch' });
});

test('G:path — a run of another workflow file does not count', async () => {
  await refused({ run: goodRun({ path: '.github/workflows/other.yml' }) }, /run is not from gate-workflow/);
});

test('G:fork — a run from a fork does not count', async () => {
  await refused({ run: goodRun({ head_repository: { full_name: 'someone/example' } }) }, /run from another repo or a fork/);
});

test('G:branch — a gate run on a feature branch does not count (faked caller on a feature PR)', async () => {
  await refused({ run: goodRun({ head_branch: 'topic/feature' }) }, /branch topic\/feature does not count/);
});

test('G:pr-base — a pull_request run counts only with base main and a counted head', async () => {
  const pr = (base, head) => [{ base: { ref: base }, head: { ref: head } }];
  await refused({ run: goodRun({ event: 'pull_request', pull_requests: pr('release/next', 'release/next') }) }, /pull_request run without a PR to main/);
  await refused({ run: goodRun({ event: 'pull_request', pull_requests: [] }) }, /pull_request run without a PR to main/);
  const ok = await runGuard({ run: goodRun({ event: 'pull_request', pull_requests: pr('main', 'release/next') }) }, { mode: 'enforce' });
  assert.equal(ok.res.status, 'pass');
});

test('G:age — a gate run older than max-age-days does not count', async () => {
  await refused({ run: goodRun({ created_at: '2026-11-01T00:00:00Z' }) }, /gate run older than max-age-days/);
  const fresh = await runGuard({ run: goodRun({ created_at: '2026-11-01T00:00:00Z' }) }, { 'max-age-days': '90' });
  assert.equal(fresh.res.status, 'pass');
});

test('G:pinned — a run that uses an unpinned chnet/ci gate.yml does not count', async () => {
  await refused({ run: goodRun({ referenced_workflows: [{ path: `${GATE_FILE}@${'9'.repeat(40)}`, sha: '9'.repeat(40) }] }) }, /run does not use a pinned chnet\/ci gate.yml/);
  await refused({ run: goodRun({ referenced_workflows: [] }) }, /run does not use a pinned/);
  await refused({ run: goodRun({ referenced_workflows: [{ path: `someone/ci/.github/workflows/gate.yml@${CI}`, sha: CI }] }) }, /run does not use a pinned/);
});

test('G:caller-blob — a changed caller file at the run head does not count (faked upload job)', async () => {
  await refused({ runBlob: { type: 'file', sha: '0'.repeat(40) } }, /caller gate file at the run head differs/);
});

test('G:schema — an unknown result schema does not count', async () => {
  await refused({ result: goodResult({ schema: 'chnet-gate/0' }) }, /result schema unknown/);
});

test('G:result-repo — a result of another repo does not count', async () => {
  await refused({ result: goodResult({ repository: 'chnet/other' }) }, /result names another repo/);
});

test('G:result-tree — a result for another tree does not count', async () => {
  await refused({ result: goodResult({ tree: 'f'.repeat(40) }) }, /result tree differs/);
});

test('G:run-id-result — a result copied from another run does not count', async () => {
  await refused({ result: goodResult({ run_id: RUN + 5 }) }, /result run_id differs from its run/);
});

test('G:mode — a quick gate does not count for require-mode full', async () => {
  await refused({ result: goodResult({ mode: 'quick' }) }, /result mode quick does not count/);
});

test('G:result-pass — report-only and fail results do not count', async () => {
  await refused({ result: goodResult({ result: 'report-only' }) }, /result is report-only/);
  await refused({ result: goodResult({ result: 'fail' }) }, /result is fail/);
});

test('G:sonar — a waived Sonar counts only with allow-sonar-waiver', async () => {
  const waived = goodResult({ sonar: { project: 'x', status: 'waived', reason: 'owner' } });
  await refused({ result: waived }, /sonar is waived/);
  await refused({ result: goodResult({ sonar: { status: 'fail' } }) }, /sonar is fail/);
  const ok = await runGuard({ result: waived }, { mode: 'enforce', 'allow-sonar-waiver': 'true' });
  assert.equal(ok.res.status, 'pass');
  const skipped = goodResult({ sonar: { project: '', status: 'skipped', reason: 'no sonar-project' } });
  await refused({ result: skipped }, /sonar is skipped/);
  const noSonar = await runGuard({ result: skipped }, { mode: 'enforce', 'require-sonar': 'false' });
  assert.equal(noSonar.res.status, 'pass');
  await refused({ result: goodResult({ sonar: { status: 'not-run' } }) }, /sonar is not-run/, { 'require-sonar': 'false' });
});

test('G:result-sha — a result from an unpinned chnet/ci does not count', async () => {
  await refused({ result: goodResult({ chnet_ci_sha: '9'.repeat(40) }) }, /result from an unpinned chnet\/ci/);
});

test('G:result-sha-run — the result sha must be the gate.yml sha its run really used', async () => {
  const OTHER = '9'.repeat(40);
  await refused({ result: goodResult({ chnet_ci_sha: OTHER }) }, /result chnet_ci_sha is not the gate.yml sha of its run/, { 'chnet-ci-shas': `${CI},${OTHER}` });
});

// --- fail closed, setup, waiting, choice --------------------------------------------------------

test('no artifact at all is no gate', async () => {
  await refused({ artifacts: [] }, /no artifact chnet-gate-/);
});

test('an API error is no gate (fail closed), never a pass', async () => {
  await refused({ failOn: `/repos/${REPO}/actions/artifacts?` }, /api error: GET answered 502/);
  await refused({ failOn: `/repos/${REPO}/git/commits/` }, /api error/);
});

test('a broken artifact zip is no gate', async () => {
  await refused({ zip: Buffer.from('not a zip at all, padded to be long enough') }, /zip: no end of central directory/);
});

test('setup errors fail in every mode', async () => {
  const cases = [
    [{ 'chnet-ci-shas': '' }, /chnet-ci-shas is empty/],
    [{ 'chnet-ci-shas': 'abc' }, /not a 40-hex sha/],
    [{ mode: 'warn' }, /mode must be/],
    [{ events: 'schedule' }, /no event left that counts/],
    [{ events: 'push,release' }, /unknown events: release/],
    [{ branches: ' , ' }, /branches is empty/],
    [{ 'gate-workflow': '../gate.yml' }, /gate-workflow is not/],
    [{ commit: 'HEAD' }, /commit is not a 40-hex sha/],
    [{ 'wait-seconds': '-1' }, /wait-seconds/],
  ];
  for (const [raw, why] of cases) {
    for (const mode of ['report-only', 'enforce']) {
      const { res } = await runGuard({}, { mode, ...raw });
      assert.equal(res.status, 'fail', JSON.stringify(raw));
      assert.equal(res.exit, 1);
      assert.match(res.reason, why);
    }
  }
});

test('options: schedule is dropped, lists are trimmed', () => {
  const o = options({ ...RAW, events: ' push , schedule ', branches: 'main' });
  assert.deepEqual(o.events, ['push']);
  assert.deepEqual(o.branches, ['main']);
  assert.deepEqual(list(' a, ,b '), ['a', 'b']);
  assert.throws(() => options({ ...RAW, 'chnet-ci-shas': '' }), SetupError);
});

test('wait-seconds: looks again until the gate is there, then passes', async () => {
  let seen = 0;
  const empty = world({ artifacts: [] }).api;
  const full = world().api;
  const api = {
    json: async (p) => (p.includes('/actions/artifacts?') && seen++ < 2 ? empty.json(p) : full.json(p)),
    bytes: (p) => full.bytes(p),
  };
  const { res, sleeps } = await runGuard({}, { mode: 'enforce', 'wait-seconds': '120' }, { api });
  assert.equal(res.status, 'pass');
  assert.deepEqual(sleeps, [30000, 30000]);
});

test('wait-seconds: gives up after the wait', async () => {
  const { res, sleeps } = await runGuard({ artifacts: [] }, { mode: 'enforce', 'wait-seconds': '60' });
  assert.equal(res.status, 'fail');
  assert.equal(sleeps.length, 2);
});

test('a bad newest artifact does not hide an older good one', async () => {
  const OTHER = RUN + 1;
  const artifacts = [
    { id: 99, name: `chnet-gate-${TREE}`, expired: false, created_at: '2026-12-27T13:00:00Z', workflow_run: { id: OTHER } },
    { id: ART, name: `chnet-gate-${TREE}`, expired: false, created_at: '2026-12-27T12:10:00Z', workflow_run: { id: RUN } },
  ];
  const extraJson = { [`/repos/${REPO}/actions/runs/${OTHER}`]: goodRun({ id: OTHER, conclusion: 'failure' }) };
  const { res } = await runGuard({ artifacts, extraJson }, { mode: 'enforce' });
  assert.equal(res.status, 'pass');
  assert.equal(res.runId, RUN);
});

// --- zip and entry point ------------------------------------------------------------------------

test('zip: stored and deflated entries, size cap, missing entry', () => {
  const body = JSON.stringify({ a: 1 });
  assert.equal(readEntry(zipOf('gate-result.json', body, false), 'gate-result.json').toString(), body);
  assert.equal(readEntry(zipOf('gate-result.json', body, true), 'gate-result.json').toString(), body);
  assert.throws(() => readEntry(zipOf('x.json', body), 'gate-result.json'), /no entry gate-result.json/);
  assert.throws(() => readEntry(zipOf('gate-result.json', 'x'.repeat(2048)), 'gate-result.json', 1024), /larger than 1024 bytes/);
  assert.throws(() => readEntry(Buffer.from('tiny'), 'gate-result.json'), /not a zip archive/);
});

test('readInputs maps INPUT_* and skips empty values; emptyInputs names them', () => {
  const env = { GITHUB_REPOSITORY: REPO, 'INPUT_CHNET-CI-SHAS': CI, INPUT_MODE: 'enforce', INPUT_EVENTS: '' };
  assert.deepEqual(readInputs(env), { repository: REPO, 'chnet-ci-shas': CI, mode: 'enforce' });
  assert.deepEqual(emptyInputs(env), ['events']);
  assert.deepEqual(emptyInputs({ GITHUB_REPOSITORY: REPO }), [], 'unset is not empty');
});

test('main run(): an explicit empty input is a setup error in every mode, never a silent default', async () => {
  const base = { GITHUB_REPOSITORY: REPO, INPUT_TOKEN: 'x', INPUT_COMMIT: COMMIT, 'INPUT_CHNET-CI-SHAS': CI };
  const asked = [];
  const deps = { api: { json: async (p) => (asked.push(p), {}), bytes: async (p) => (asked.push(p), Buffer.alloc(0)) }, now: () => NOW, sleep: async () => {} };
  const quiet = console.log;
  console.log = () => {};
  try {
    for (const [key, extra] of [
      ['mode', { INPUT_MODE: '' }],
      ['branches', { INPUT_MODE: 'enforce', INPUT_BRANCHES: '' }],
      ['events', { INPUT_MODE: 'report-only', INPUT_EVENTS: '' }],
      ['chnet-ci-shas', { INPUT_MODE: 'enforce', 'INPUT_CHNET-CI-SHAS': '' }],
      ['require-mode', { 'INPUT_REQUIRE-MODE': '' }],
    ]) {
      const res = await run({ ...base, ...extra }, deps);
      assert.equal(res.status, 'fail', key);
      assert.equal(res.exit, 1, key);
      assert.equal(res.reason, `setup: empty value for ${key}`);
    }
    const two = await run({ ...base, INPUT_MODE: '', INPUT_EVENTS: '' }, deps);
    assert.equal(two.reason, 'setup: empty value for mode, events');
    assert.deepEqual(asked, [], 'no API call before the inputs are sound');
  } finally {
    console.log = quiet;
  }
});

test('main run(): INPUT_REQUIRE-SONAR=false reaches the guard (a skipped Sonar then counts)', async () => {
  const skipped = goodResult({ sonar: { project: '', status: 'skipped', reason: 'no sonar-project' } });
  const env = { GITHUB_REPOSITORY: REPO, INPUT_TOKEN: 'x', INPUT_COMMIT: COMMIT, 'INPUT_CHNET-CI-SHAS': CI, INPUT_MODE: 'enforce' };
  const deps = () => ({ api: world({ result: skipped }).api, now: () => NOW, sleep: async () => {} });
  const quiet = console.log;
  console.log = () => {};
  try {
    const off = await run({ ...env, 'INPUT_REQUIRE-SONAR': 'false' }, deps());
    assert.equal(off.status, 'pass', off.reason);
    const on = await run(env, deps());
    assert.equal(on.status, 'fail');
    assert.match(on.reason, /sonar is skipped/);
    const none = await run({ ...env, INPUT_TOKEN: '' }, deps());
    assert.equal(none.reason, 'setup: no token');
  } finally {
    console.log = quiet;
  }
});

test('makeApi sends the token as a bearer header and fails on a non-2xx answer', async () => {
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push([url, init.headers.Authorization]);
    return url.endsWith('/bad') ? { ok: false, status: 403 } : { ok: true, json: async () => ({ x: 1 }) };
  };
  const api = makeApi('t0ken', 'https://api.example.test', fetchFn);
  assert.deepEqual(await api.json('/good'), { x: 1 });
  await assert.rejects(api.json('/bad'), /answered 403/);
  assert.deepEqual(seen[0], ['https://api.example.test/good', 'Bearer t0ken']);
});
