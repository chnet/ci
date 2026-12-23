// guard.mjs — golive-guard: a deploy may only go on when the chnet gate was green for exactly the
// tree of the deploy commit. Inputs: see README.md.
//
// The guard reads the Actions API with `contents: read` + `actions: read` only. It needs no checkout
// and no other right. Every check below is one line tagged `// G:<id>`; test/guard-mutants.sh removes
// each tagged line in turn and the test suite must then fail (each check is load-bearing).
//
// Fail closed: a setup error stops in every mode; "no gate" (nothing found, not green, any API or
// parse error) gives `warn` in report-only mode and `fail` in enforce mode.
import { readEntry } from './zip.mjs';

export const SCHEMA = 'chnet-gate/1';
export const GATE_FILE = 'chnet/ci/.github/workflows/gate.yml';
const ALLOWED_EVENTS = new Set(['push', 'pull_request', 'workflow_dispatch']);
const HEX40 = /^[0-9a-f]{40}$/;
const WORKFLOW_PATH = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const BRANCH = /^[A-Za-z0-9._/-]+$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const POLL_MS = 30 * 1000;

export class SetupError extends Error {}

/** Comma list to trimmed, non-empty items. */
export function list(value) {
  return String(value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Inputs as the action gets them (strings) to a checked options object; throws SetupError. */
export function options(raw) {
  const mode = String(raw.mode ?? 'report-only').trim();
  if (mode !== 'report-only' && mode !== 'enforce') throw new SetupError(`mode must be report-only or enforce, got '${mode}'`);
  const repo = String(raw.repository ?? '');
  if (!REPO.test(repo)) throw new SetupError('repository is not owner/name');
  const commit = String(raw.commit ?? '').trim();
  if (!HEX40.test(commit)) throw new SetupError('commit is not a 40-hex sha');
  const shas = list(raw['chnet-ci-shas']);
  if (shas.length === 0) throw new SetupError('chnet-ci-shas is empty');
  if (!shas.every((s) => HEX40.test(s))) throw new SetupError('chnet-ci-shas holds a value that is not a 40-hex sha');
  const gateWorkflow = String(raw['gate-workflow'] ?? '.github/workflows/gate.yml').trim();
  if (!WORKFLOW_PATH.test(gateWorkflow)) throw new SetupError('gate-workflow is not a .github/workflows/*.yml path');
  const asked = list(raw.events ?? 'push,pull_request,workflow_dispatch');
  const unknown = asked.filter((e) => e !== 'schedule' && !ALLOWED_EVENTS.has(e));
  if (unknown.length) throw new SetupError(`unknown events: ${unknown.join(',')}`);
  const events = asked.filter((e) => ALLOWED_EVENTS.has(e)); // schedule never counts, even if listed
  if (events.length === 0) throw new SetupError('no event left that counts');
  const branches = list(raw.branches ?? 'release/next,hotfix/next');
  if (branches.length === 0 || !branches.every((b) => BRANCH.test(b))) throw new SetupError('branches is empty or holds a bad name');
  const maxAgeDays = Number(raw['max-age-days'] ?? 30);
  if (!Number.isInteger(maxAgeDays) || maxAgeDays < 1) throw new SetupError('max-age-days must be a whole number >= 1');
  const waitSeconds = Number(raw['wait-seconds'] ?? 0);
  if (!Number.isInteger(waitSeconds) || waitSeconds < 0) throw new SetupError('wait-seconds must be a whole number >= 0');
  const requireMode = String(raw['require-mode'] ?? 'full').trim();
  if (requireMode !== 'full' && requireMode !== 'quick') throw new SetupError('require-mode must be full or quick');
  const allowWaiver = String(raw['allow-sonar-waiver'] ?? 'false').trim();
  if (allowWaiver !== 'true' && allowWaiver !== 'false') throw new SetupError('allow-sonar-waiver must be true or false');
  const requireSonar = String(raw['require-sonar'] ?? 'true').trim();
  if (requireSonar !== 'true' && requireSonar !== 'false') throw new SetupError('require-sonar must be true or false');
  return {
    mode,
    repo,
    commit,
    shas,
    gateWorkflow,
    events,
    branches,
    maxAgeDays,
    waitSeconds,
    requireMode,
    allowWaiver: allowWaiver === 'true',
    requireSonar: requireSonar === 'true',
  };
}

/** Why one artifact does not count, or '' when it does. `api` = { json(path), bytes(path) }. */
export async function judgeArtifact(o, tree, deployBlob, art, api, nowMs) {
  if (art.name !== `chnet-gate-${tree}`) return 'artifact name does not match the tree'; // G:name
  if (art.expired) return 'artifact expired'; // G:expired
  const runId = art.workflow_run?.id;
  const run = await api.json(`/repos/${o.repo}/actions/runs/${runId}`);
  if (run.id !== runId) return 'artifact run and run read differ'; // G:run-id-api
  if (run.status !== 'completed' || run.conclusion !== 'success') return 'gate run is not green'; // G:green
  if (!o.events.includes(run.event)) return `event ${run.event} does not count`; // G:event
  if (run.path !== o.gateWorkflow) return 'run is not from gate-workflow'; // G:path
  if (run.repository?.full_name !== o.repo || run.head_repository?.full_name !== o.repo) return 'run from another repo or a fork'; // G:fork
  if (!o.branches.includes(run.head_branch)) return `branch ${run.head_branch} does not count`; // G:branch
  if (run.event === 'pull_request' && !(run.pull_requests ?? []).some((p) => p.base?.ref === 'main' && o.branches.includes(p.head?.ref))) return 'pull_request run without a PR to main from a counted branch'; // G:pr-base
  if (!(nowMs - Date.parse(run.created_at) <= o.maxAgeDays * DAY_MS)) return 'gate run older than max-age-days'; // G:age
  if (!(run.referenced_workflows ?? []).some((w) => String(w.path ?? '').startsWith(`${GATE_FILE}@`) && o.shas.includes(w.sha))) return 'run does not use a pinned chnet/ci gate.yml'; // G:pinned
  const runBlob = await api.json(`/repos/${o.repo}/contents/${o.gateWorkflow}?ref=${run.head_sha}`);
  if (runBlob.type !== 'file' || runBlob.sha !== deployBlob) return 'caller gate file at the run head differs from the deploy commit'; // G:caller-blob
  const zip = await api.bytes(`/repos/${o.repo}/actions/artifacts/${art.id}/zip`);
  const r = JSON.parse(readEntry(zip, 'gate-result.json').toString('utf8'));
  if (r.schema !== SCHEMA) return 'result schema unknown'; // G:schema
  if (r.repository !== o.repo) return 'result names another repo'; // G:result-repo
  if (r.tree !== tree) return 'result tree differs'; // G:result-tree
  if (r.run_id !== run.id) return 'result run_id differs from its run'; // G:run-id-result
  if (r.mode !== o.requireMode) return `result mode ${r.mode} does not count`; // G:mode
  if (r.result !== 'pass') return `result is ${r.result}`; // G:result-pass
  if (!(r.sonar?.status === 'pass' || (r.sonar?.status === 'waived' && o.allowWaiver) || (r.sonar?.status === 'skipped' && !o.requireSonar))) return `sonar is ${r.sonar?.status}`; // G:sonar
  if (!o.shas.includes(r.chnet_ci_sha)) return 'result from an unpinned chnet/ci'; // G:result-sha
  if (!(run.referenced_workflows ?? []).some((w) => String(w.path ?? '').startsWith(`${GATE_FILE}@`) && w.sha === r.chnet_ci_sha)) return 'result chnet_ci_sha is not the gate.yml sha of its run'; // G:result-sha-run
  return '';
}

/** One look: { ok, runId, reasons[] }. API errors propagate. */
export async function lookOnce(o, tree, deployBlob, api, nowMs) {
  const q = `/repos/${o.repo}/actions/artifacts?name=${encodeURIComponent(`chnet-gate-${tree}`)}&per_page=100`;
  const page = await api.json(q);
  const arts = [...(page.artifacts ?? [])].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const reasons = [];
  for (const art of arts) {
    let why;
    try {
      why = await judgeArtifact(o, tree, deployBlob, art, api, nowMs);
    } catch (err) {
      why = `artifact ${art.id}: ${err?.message ?? err}`;
    }
    if (!why) return { ok: true, runId: art.workflow_run.id, reasons };
    reasons.push(why);
  }
  if (arts.length === 0) reasons.push(`no artifact chnet-gate-${tree}`);
  return { ok: false, runId: 0, reasons };
}

/**
 * The whole guard. deps = { api, now(), sleep(ms) }. Returns { status, tree, runId, reason, exit }.
 * status: pass | warn | fail. A SetupError is fail in every mode.
 */
export async function guard(raw, deps) {
  let o;
  try {
    o = options(raw);
  } catch (err) {
    if (err instanceof SetupError) return { status: 'fail', tree: '', runId: 0, reason: `setup: ${err.message}`, exit: 1 };
    throw err;
  }
  const noGate = (tree, reason) =>
    o.mode === 'enforce'
      ? { status: 'fail', tree, runId: 0, reason, exit: 1 }
      : { status: 'warn', tree, runId: 0, reason: `report-only: ${reason}`, exit: 0 };
  let tree = '';
  try {
    const c = await deps.api.json(`/repos/${o.repo}/git/commits/${o.commit}`);
    tree = c?.tree?.sha ?? '';
    if (!HEX40.test(tree)) return noGate('', 'no tree for the deploy commit'); // G:tree
    const blob = await deps.api.json(`/repos/${o.repo}/contents/${o.gateWorkflow}?ref=${o.commit}`);
    if (blob?.type !== 'file' || !blob.sha) return noGate(tree, 'gate-workflow missing at the deploy commit'); // G:deploy-blob
    const deadline = deps.now() + o.waitSeconds * 1000;
    for (;;) {
      const r = await lookOnce(o, tree, blob.sha, deps.api, deps.now());
      if (r.ok) return { status: 'pass', tree, runId: r.runId, reason: 'gate green for this tree', exit: 0 };
      if (deps.now() + POLL_MS > deadline) return noGate(tree, `no green gate (${r.reasons.length} checked: ${r.reasons.slice(0, 3).join('; ')})`);
      await deps.sleep(POLL_MS);
    }
  } catch (err) {
    return noGate(tree, `api error: ${err?.message ?? err}`); // fail closed
  }
}
