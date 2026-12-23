#!/usr/bin/env node
// docs-check.mjs — the docs gate of chnet/ci (full mode). It checks
// that the docs review (docs/.golive.json) belongs to this candidate, that the required
// pages exist, that relative links resolve and that every CDK stack is named in the architecture.
//
// Usage: node docs-check.mjs [--root .] [--exempt 'data/**,x/*.json'] [--cdk-out cdk.out] [--report out.json]
// Exit 0 = pass or skipped, 1 = fail, 2 = setup error.
// `--exempt` is the caller input docs-exempt-paths (no default here). A candidate whose changes since
// the reviewed commit all match it gives `skipped`, which counts as pass.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const GOLIVE_SCHEMA = 'chnet-golive/1';
const HEX40 = /^[0-9a-f]{40}$/;
export const REQUIRED = ['docs/operations/README.md', 'docs/development/README.md', 'docs/product/README.md'];
export const ARC42 = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'));

/** Glob (`**`, `*`, `?`) to a RegExp over repo paths with `/`. */
export function globRe(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function exemptMatcher(globs) {
  const res = globs.map(globRe);
  return (p) => res.some((r) => r.test(p));
}

const git = (root) => (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** All files below `dir` (repo-relative, `/`), hidden folders and symlinks skipped. */
export function walk(root, dir) {
  const out = [];
  const abs = join(root, dir);
  if (!existsSync(abs)) return out;
  for (const name of readdirSync(abs).sort()) {
    if (name.startsWith('.')) continue;
    const rel = `${dir}/${name}`;
    const st = statSync(join(root, rel), { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isDirectory()) out.push(...walk(root, rel));
    else if (st.isFile()) out.push(rel);
  }
  return out;
}

/** Relative link targets of a Markdown text (code blocks and inline code ignored). */
export function links(text) {
  const plain = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  const out = [];
  const re = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)|^\s*\[[^\]^]+\]:\s*(\S+)/gm;
  for (const m of plain.matchAll(re)) {
    const t = m[1] ?? m[2];
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(t)) continue;
    out.push(t);
  }
  return out;
}

/** The checks; `run` is a git runner (args to stdout). Returns { status, reason, problems, reviewed_commit }. */
export function check({ root, exempt = [], cdkOut = '', run = git(root) }) {
  const problems = [];
  const isExempt = exemptMatcher(exempt);
  const golivePath = join(root, 'docs/.golive.json');
  if (!existsSync(golivePath)) return { status: 'fail', reason: 'docs/.golive.json missing', problems: ['docs/.golive.json missing'], reviewed_commit: '' };
  let g;
  try {
    g = JSON.parse(readFileSync(golivePath, 'utf8'));
  } catch {
    return { status: 'fail', reason: 'docs/.golive.json is not JSON', problems: ['docs/.golive.json is not JSON'], reviewed_commit: '' };
  }
  const reviewed = String(g?.reviewed_commit ?? '');
  if (g?.schema !== GOLIVE_SCHEMA) problems.push(`docs/.golive.json schema must be ${GOLIVE_SCHEMA}`);
  if (!HEX40.test(reviewed)) problems.push('docs/.golive.json reviewed_commit is not a 40-hex sha');
  if (problems.length) return { status: 'fail', reason: problems[0], problems, reviewed_commit: reviewed };
  try {
    run(['merge-base', '--is-ancestor', reviewed, 'HEAD']);
  } catch {
    return { status: 'fail', reason: 'reviewed_commit is not an ancestor of the candidate', problems: ['reviewed_commit is not an ancestor of the candidate'], reviewed_commit: reviewed };
  }
  const changed = run(['diff', '--name-only', `${reviewed}..HEAD`]).split('\n').filter(Boolean);
  if (changed.length > 0 && exempt.length > 0 && changed.every(isExempt)) {
    return { status: 'skipped', reason: 'only docs-exempt paths changed', problems: [], reviewed_commit: reviewed };
  }
  const late = changed.filter((p) => !p.startsWith('docs/') && !isExempt(p));
  if (late.length) problems.push(`code changed after the docs review: ${late.length} path(s), first ${late[0]}`);
  for (const p of REQUIRED) if (!existsSync(join(root, p))) problems.push(`required page missing: ${p}`);
  const arch = walk(root, 'docs/architecture');
  for (const n of ARC42) if (!arch.some((p) => p.startsWith(`docs/architecture/${n}-`) && p.endsWith('.md'))) problems.push(`arc42 chapter ${n} missing in docs/architecture/`);
  const docs = walk(root, 'docs').filter((p) => p.endsWith('.md'));
  for (const p of docs) {
    for (const t of links(readFileSync(join(root, p), 'utf8'))) {
      const target = decodeURI(t.split('#')[0]);
      if (!target) continue;
      const resolved = normalize(join(dirname(p), target)).split(sep).join('/');
      if (resolved.startsWith('..') || !existsSync(join(root, resolved))) problems.push(`broken link in ${p}: ${t}`);
    }
  }
  if (cdkOut) {
    const manifest = join(root, cdkOut, 'manifest.json');
    if (!existsSync(manifest)) problems.push(`${cdkOut}/manifest.json missing`);
    else {
      const m = JSON.parse(readFileSync(manifest, 'utf8'));
      const stacks = Object.entries(m.artifacts ?? {})
        .filter(([, a]) => a?.type === 'aws:cloudformation:stack')
        .map(([id, a]) => a?.properties?.stackName ?? id);
      const text = arch.filter((p) => p.endsWith('.md')).map((p) => readFileSync(join(root, p), 'utf8')).join('\n');
      for (const s of stacks.sort()) if (!text.includes(s)) problems.push(`stack ${s} not named in docs/architecture/`);
    }
  }
  return problems.length
    ? { status: 'fail', reason: problems[0], problems, reviewed_commit: reviewed }
    : { status: 'pass', reason: 'docs reviewed for this candidate', problems: [], reviewed_commit: reviewed };
}

export function main(argv, { run, log = console.log } = {}) {
  const flag = (n) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const root = flag('--root') ?? '.';
  if (!existsSync(join(root, '.git')) && !run) {
    log('::error title=docs check::--root is not a git checkout');
    return 2;
  }
  const exempt = String(flag('--exempt') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const res = check({ root, exempt, cdkOut: flag('--cdk-out') ?? '', ...(run ? { run } : {}) });
  for (const p of res.problems) log(`::error title=docs check::${p}`);
  log(`docs check: ${res.status} (${res.reason})`);
  const out = flag('--report');
  if (out) writeFileSync(out, `${JSON.stringify(res, null, 2)}\n`);
  return res.status === 'fail' ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
