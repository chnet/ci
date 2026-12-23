#!/usr/bin/env node
// assemble.mjs — builds gate-result.json (schema chnet-gate/1) from the
// check files of one gate run. Each check writes <dir>/<id>.json: { id, status, reason, blocking }
//   status   pass | fail | skipped | report
//   blocking true when a fail of this check fails the gate in enforce mode
// A required check without a file counts as fail ("no result"), so a step that never ran can not
// pass by silence. Sonar and docs come from their own files (sonar.json, docs.json).
//
// Usage: node assemble.mjs --dir <checks dir> --required <id,id> --out gate-result.json
// Exit 0 = result pass or report-only, 1 = result fail, 2 = setup error. Context from the env:
// GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_EVENT_NAME, CHNET_GATE_COMMIT,
// CHNET_GATE_TREE, CHNET_GATE_MODE, CHNET_GATE_ENFORCE, CHNET_CI_SHA, CHNET_GATE_STARTED.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SCHEMA = 'chnet-gate/1';
const HEX40 = /^[0-9a-f]{40}$/;
const ID = /^[a-z][a-z0-9-]{0,39}$/;
const STATUS = new Set(['pass', 'fail', 'skipped', 'report']);

export class SetupError extends Error {}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** One check entry from its file (or the missing-file fail). */
export function checkEntry(dir, id) {
  const file = join(dir, `${id}.json`);
  if (!existsSync(file)) return { id, status: 'fail', reason: 'no result (step did not run)', blocking: true };
  const c = readJson(file);
  if (!c || c.id !== id || !STATUS.has(c.status)) return { id, status: 'fail', reason: 'result file malformed', blocking: true };
  return { id, status: c.status, reason: String(c.reason ?? '').slice(0, 300), blocking: c.blocking !== false };
}

export function assemble({ dir, required, env, now = () => new Date().toISOString() }) {
  for (const id of required) if (!ID.test(id)) throw new SetupError(`bad check id '${id}'`);
  const mode = env.CHNET_GATE_MODE;
  if (mode !== 'quick' && mode !== 'full') throw new SetupError('CHNET_GATE_MODE must be quick or full');
  const enforce = env.CHNET_GATE_ENFORCE === 'true';
  for (const k of ['CHNET_GATE_COMMIT', 'CHNET_GATE_TREE', 'CHNET_CI_SHA']) if (!HEX40.test(String(env[k] ?? ''))) throw new SetupError(`${k} is not a 40-hex sha`);
  const runId = Number(env.GITHUB_RUN_ID);
  if (!Number.isSafeInteger(runId) || runId <= 0) throw new SetupError('GITHUB_RUN_ID missing');
  const checks = required.map((id) => checkEntry(dir, id));
  const sonarFile = readJson(join(dir, 'sonar.json'));
  const sonar = sonarFile && typeof sonarFile.status === 'string'
    ? { project: String(sonarFile.project ?? ''), status: sonarFile.status, quality_gate: String(sonarFile.quality_gate ?? ''), reason: String(sonarFile.reason ?? '') }
    : { project: '', status: 'not-run', quality_gate: '', reason: 'no sonar result' };
  const docsFile = readJson(join(dir, 'docs.json'));
  const docs = docsFile && typeof docsFile.status === 'string'
    ? { status: docsFile.status, reviewed_commit: String(docsFile.reviewed_commit ?? '') }
    : { status: 'not-run', reviewed_commit: '' };
  const failed = checks.filter((c) => c.status === 'fail' && c.blocking);
  // `report-only` only when a blocking check failed and enforce is off. A green run is
  // `pass` in both modes; the required list does not depend on enforce, so the guard may count it.
  const result = failed.length ? (enforce ? 'fail' : 'report-only') : 'pass';
  return {
    schema: SCHEMA,
    repository: String(env.GITHUB_REPOSITORY ?? ''),
    run_id: runId,
    run_attempt: Number(env.GITHUB_RUN_ATTEMPT ?? 1),
    event: String(env.GITHUB_EVENT_NAME ?? ''),
    commit: env.CHNET_GATE_COMMIT,
    tree: env.CHNET_GATE_TREE,
    mode,
    enforce,
    result,
    chnet_ci_sha: env.CHNET_CI_SHA,
    checks,
    sonar,
    docs,
    started: String(env.CHNET_GATE_STARTED ?? ''),
    ended: now(),
  };
}

export function main(argv, { env = process.env, log = console.log } = {}) {
  const flag = (n) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  try {
    const dir = flag('--dir');
    const out = flag('--out');
    if (!dir || !out) throw new SetupError('--dir and --out are required');
    const required = String(flag('--required') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (required.length === 0) throw new SetupError('--required is empty');
    const r = assemble({ dir, required, env });
    writeFileSync(out, `${JSON.stringify(r, null, 2)}\n`);
    for (const c of r.checks) log(`${c.status.padEnd(7)} ${c.id}${c.reason ? `: ${c.reason}` : ''}`);
    log(`chnet gate: ${r.result} (mode ${r.mode}, enforce ${r.enforce})`);
    return r.result === 'fail' ? 1 : 0;
  } catch (err) {
    if (err instanceof SetupError) {
      log(`::error title=chnet gate setup::${err.message}`);
      return 2;
    }
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
