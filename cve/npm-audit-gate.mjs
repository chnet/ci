#!/usr/bin/env node
// npm-audit-gate.mjs — the CVE step of the chnet gate.
//
// Scans EVERY listed directory first and decides at the end (a failing directory never hides the
// next one). Two scopes:
//   runtime  `npm audit --omit=dev --json`: high/critical WITH an available fix blocks, unless a
//            valid exception covers every high/critical advisory of that package.
//   tooling  `npm audit --json` (build and dev dependencies): reported, never blocks; a covered
//            finding shows as `tooling (excepted)`, so its expiry still forces a review.
// A runtime directory whose scan fails (no lockfile, npm error, bad JSON) blocks: fail closed.
// Lockfile census: every package-lock.json in the tree (outside node_modules, .git and cdk.out)
// must be in --runtime or --tooling. An unlisted one is a setup error, so no lockfile is silently
// left unscanned. chnet/ci itself lies outside the workspace (runner.temp), so it is not skipped here.
//
// Exceptions: a JSON file in the project, by default .github/cve-exceptions.json:
//   { "schema": "chnet-cve-exceptions/1",
//     "exceptions": [ { "id": "GHSA-xxxx-xxxx-xxxx", "reason": "why it is acceptable for now",
//                       "expires": "YYYY-MM-DD", "dirs": ["lambda/api"] } ] }
// `dirs` is optional (all dirs). An exception lives at most 366 days from today. An expired
// exception no longer covers anything and is reported. A malformed file is a setup error.
//
// Usage: node npm-audit-gate.mjs --runtime <d1,d2> [--tooling <d3,d4>] [--exceptions <file>]
//                                [--report <out.json>] [--today YYYY-MM-DD]
// Exit 0 = nothing blocks, 1 = a runtime finding or runtime scan error blocks, 2 = setup error.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';

export const EXC_SCHEMA = 'chnet-cve-exceptions/1';
const GHSA = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HIGH = new Set(['high', 'critical']);
const DAY_MS = 86400000;

export class SetupError extends Error {}

const csv = (v) => String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** A directory as the lists name it: `./a/b/` and `a/b` are the same, the root is `.`. */
export const normDir = (d) => posix.normalize(String(d).replace(/\\/g, '/')).replace(/\/+$/, '') || '.';

const SKIP = new Set(['node_modules', '.git', 'cdk.out']);

/** Every directory under `root` that holds a package-lock.json (relative, `.` = root). No symlinks. */
export function lockDirs(root = '.') {
  const out = [];
  const walk = (rel) => {
    const entries = readdirSync(join(root, rel), { withFileTypes: true });
    if (entries.some((e) => e.isFile() && e.name === 'package-lock.json')) out.push(rel);
    for (const e of entries) {
      if (e.isDirectory() && !SKIP.has(e.name)) walk(rel === '.' ? e.name : `${rel}/${e.name}`);
    }
  };
  walk('.');
  return out.sort();
}

/** The lockfile dirs that are in neither list (setup error when not empty). */
export function unlisted(found, runtime, tooling) {
  const listed = new Set([...runtime, ...tooling].map(normDir));
  return found.map(normDir).filter((d) => !listed.has(d));
}

/** Parse and check the exceptions file text; returns [{id, reason, expires, dirs|null, expired}]. */
export function parseExceptions(text, today) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new SetupError('exceptions file is not JSON');
  }
  if (doc?.schema !== EXC_SCHEMA) throw new SetupError(`exceptions schema must be ${EXC_SCHEMA}`);
  if (!Array.isArray(doc.exceptions)) throw new SetupError('exceptions must be a list');
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  const seen = new Set();
  return doc.exceptions.map((e, i) => {
    const at = `exception ${i + 1}`;
    if (!GHSA.test(String(e?.id))) throw new SetupError(`${at}: id must be a GHSA id`);
    if (typeof e.reason !== 'string' || e.reason.trim().length < 10) throw new SetupError(`${at} (${e.id}): reason missing or shorter than 10 characters`);
    if (!DATE.test(String(e.expires)) || Number.isNaN(Date.parse(`${e.expires}T00:00:00Z`))) throw new SetupError(`${at} (${e.id}): expires must be YYYY-MM-DD`);
    const expMs = Date.parse(`${e.expires}T00:00:00Z`);
    if (expMs - todayMs > 366 * DAY_MS) throw new SetupError(`${at} (${e.id}): expires more than 366 days ahead`);
    if (e.dirs !== undefined && (!Array.isArray(e.dirs) || e.dirs.length === 0 || !e.dirs.every((d) => typeof d === 'string' && d))) throw new SetupError(`${at} (${e.id}): dirs must be a non-empty list of paths`);
    const key = `${e.id}|${(e.dirs ?? ['*']).join(',')}`;
    if (seen.has(key)) throw new SetupError(`${at} (${e.id}): duplicate`);
    seen.add(key);
    return { id: e.id, reason: e.reason.trim(), expires: e.expires, dirs: e.dirs ?? null, expired: expMs < todayMs };
  });
}

function ghsaOf(url) {
  const m = /\/(GHSA(?:-[23456789cfghjmpqrvwx]{4}){3})\b/.exec(String(url ?? ''));
  return m ? m[1] : null;
}

/**
 * Findings of one `npm audit --json` report (auditReportVersion 2): one per vulnerable package with
 * severity high/critical: { pkg, severity, fix, advisories: [GHSA or source id] }. Advisories of
 * transitive entries (`via` names another package) are resolved through that entry.
 */
export function findings(report) {
  if (!report || typeof report !== 'object') throw new Error('npm audit answer is not an object');
  if (report.error) throw new Error(`npm audit error: ${report.error.code ?? report.error.summary ?? 'unknown'}`);
  if (report.auditReportVersion !== 2 || typeof report.vulnerabilities !== 'object') throw new Error('npm audit answer has no auditReportVersion 2');
  const vulns = report.vulnerabilities;
  const resolve = (name, seen = new Set()) => {
    if (seen.has(name) || !vulns[name]) return [];
    seen.add(name);
    const out = [];
    for (const v of vulns[name].via ?? []) {
      if (typeof v === 'string') out.push(...resolve(v, seen));
      else if (HIGH.has(v.severity)) out.push(ghsaOf(v.url) ?? `npm-${v.source}`);
    }
    return out;
  };
  const list = [];
  for (const [pkg, v] of Object.entries(vulns)) {
    if (!HIGH.has(v.severity)) continue;
    const advisories = [...new Set(resolve(pkg))].sort();
    list.push({ pkg, severity: v.severity, fix: Boolean(v.fixAvailable), advisories });
  }
  return list.sort((a, b) => a.pkg.localeCompare(b.pkg));
}

/** Whether every advisory of a finding is covered by a valid exception for `dir`. */
export function covered(finding, dir, exceptions) {
  if (finding.advisories.length === 0) return false;
  return finding.advisories.every((id) => exceptions.some((e) => !e.expired && e.id === id && (e.dirs === null || e.dirs.includes(dir))));
}

/** The default scanner: npm audit in `dir`, JSON on stdout (npm exits 1 when it finds anything). */
export function npmAudit(dir, runtime) {
  if (!existsSync(join(dir, 'package-lock.json'))) throw new Error('no package-lock.json');
  const args = ['audit', '--json', ...(runtime ? ['--omit=dev'] : [])];
  let out;
  try {
    out = execFileSync('npm', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    out = err?.stdout ?? '';
    if (!out) throw new Error(`npm audit failed: ${String(err?.stderr ?? err?.message ?? err).split('\n')[0]}`);
  }
  return JSON.parse(out);
}

/** Scan all dirs, then judge. Returns { blocking, report, lines }. Never stops early. */
export function gate({ runtime, tooling = [], exceptions = [], scan = npmAudit }) {
  const report = { runtime: [], tooling: [], exceptions_expired: exceptions.filter((e) => e.expired).map((e) => e.id), blocking: 0 };
  const lines = [];
  for (const [scope, dirs] of [['runtime', runtime], ['tooling', tooling]]) {
    for (const dir of dirs) {
      const entry = { dir, error: '', findings: [] };
      try {
        entry.findings = findings(scan(dir, scope === 'runtime'));
      } catch (err) {
        entry.error = String(err?.message ?? err);
      }
      for (const f of entry.findings) {
        if (scope === 'runtime' && f.fix && !covered(f, dir, exceptions)) f.verdict = 'blocks';
        else if (scope === 'runtime' && covered(f, dir, exceptions)) f.verdict = 'excepted';
        else if (scope === 'runtime') f.verdict = 'no fix yet (reported)';
        else if (covered(f, dir, exceptions)) f.verdict = 'tooling (excepted)';
        else f.verdict = 'tooling (reported)';
      }
      const blocks = entry.findings.filter((f) => f.verdict === 'blocks').length + (scope === 'runtime' && entry.error ? 1 : 0);
      report.blocking += blocks;
      report[scope].push(entry);
      const hc = entry.findings.reduce((n, f) => ({ ...n, [f.severity]: (n[f.severity] ?? 0) + 1 }), {});
      const tag = entry.error ? (scope === 'runtime' ? 'error' : 'warning') : blocks ? 'error' : entry.findings.length ? 'warning' : 'notice';
      const what = entry.error ? `scan failed: ${entry.error}` : `high ${hc.high ?? 0}, critical ${hc.critical ?? 0}, blocking ${blocks}`;
      lines.push(`::${tag} title=CVE ${scope} ${dir}::${what}`);
      for (const f of entry.findings) lines.push(`  ${scope} ${dir}: ${f.pkg} ${f.severity} [${f.advisories.join(' ') || 'no advisory id'}] ${f.verdict}`);
    }
  }
  for (const id of report.exceptions_expired) lines.push(`::warning title=CVE exception expired::${id} no longer covers anything`);
  lines.push(report.blocking ? `CVE gate: ${report.blocking} blocking finding(s)` : 'CVE gate: nothing blocks');
  return { blocking: report.blocking, report, lines };
}

export function main(argv, { scan = npmAudit, today = new Date().toISOString().slice(0, 10), log = console.log, locks = () => lockDirs('.') } = {}) {
  const flag = (n) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  try {
    const runtime = csv(flag('--runtime'));
    if (runtime.length === 0) throw new SetupError('--runtime needs at least one directory');
    const tooling = csv(flag('--tooling'));
    const missing = unlisted(locks(), runtime, tooling);
    if (missing.length) throw new SetupError(`lockfile in ${missing.join(', ')} is in neither cve-runtime-dirs nor cve-tooling-dirs`);
    const day = flag('--today') ?? today;
    if (!DATE.test(day)) throw new SetupError('--today must be YYYY-MM-DD');
    const excFile = flag('--exceptions') ?? '.github/cve-exceptions.json';
    const exceptions = existsSync(excFile) ? parseExceptions(readFileSync(excFile, 'utf8'), day) : [];
    const res = gate({ runtime, tooling, exceptions, scan });
    for (const l of res.lines) log(l);
    const out = flag('--report');
    if (out) writeFileSync(out, `${JSON.stringify(res.report, null, 2)}\n`);
    return res.blocking ? 1 : 0;
  } catch (err) {
    if (err instanceof SetupError) {
      log(`::error title=CVE setup::${err.message}`);
      return 2;
    }
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
