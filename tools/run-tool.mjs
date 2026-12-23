#!/usr/bin/env node
// run-tool.mjs — runs one pinned tool of tools.lock.json and records its check file.
//   unpinned (empty url or sha256)    -> fail "unpinned"     (no tool runs unverified)
//   kind other than archive            -> fail "kind <k> not wired yet"
//   download sha256 differs            -> fail "sha256 mismatch"
//   tool exit 0 / non-0                -> pass / fail
// Usage: node run-tool.mjs <name> --checks <dir> --work <dir> [--non-blocking]
//                          [--ci <chnet-ci path>] [--base <sha>] [--head <sha>] [-- extra args]
// Exit 0 always after a recorded result (the gate decides in assemble.mjs); 2 = setup error.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { record } from '../result/record.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HEX64 = /^[0-9a-f]{64}$/;

export function loadLock(file = join(HERE, 'tools.lock.json')) {
  const lock = JSON.parse(readFileSync(file, 'utf8'));
  if (lock.schema !== 'chnet-tools/1' || typeof lock.tools !== 'object') throw new Error('tools.lock.json: bad schema');
  return lock.tools;
}

/** Replace {ci} {base} {head} in the tool arguments. */
export const fill = (args, vars) => args.map((a) => a.replace(/\{(ci|base|head)\}/g, (_, k) => vars[k] ?? ''));

/**
 * Decide and run. deps: fetchBytes(url) -> Buffer, extract(archiveFile, dir), exec(bin, args) -> exit code.
 * Returns { status, reason }.
 */
export async function runTool(tool, { work, vars, extra = [] }, deps) {
  if (!tool) return { status: 'fail', reason: 'tool not in tools.lock.json' };
  if (!tool.url || !HEX64.test(String(tool.sha256))) return { status: 'fail', reason: 'unpinned (no url or sha256 in tools.lock.json)' };
  if (tool.kind !== 'archive') return { status: 'fail', reason: `kind ${tool.kind} not wired yet` };
  let bytes;
  try {
    bytes = await deps.fetchBytes(tool.url);
  } catch (err) {
    return { status: 'fail', reason: `download failed: ${String(err?.message ?? err).slice(0, 80)}` };
  }
  const got = createHash('sha256').update(bytes).digest('hex');
  if (got !== tool.sha256) return { status: 'fail', reason: 'sha256 mismatch' };
  mkdirSync(work, { recursive: true });
  const archive = join(work, 'tool.archive');
  writeFileSync(archive, bytes);
  deps.extract(archive, work);
  const code = deps.exec(join(work, tool.bin), [...fill(tool.args ?? [], vars), ...extra]);
  return code === 0 ? { status: 'pass', reason: '' } : { status: 'fail', reason: `exit ${code}` };
}

const realDeps = {
  async fetchBytes(url) {
    if (!url.startsWith('https://')) throw new Error('url is not https');
    const r = await fetch(url, { redirect: 'follow' });
    if (!r.ok) throw new Error(`answered ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  },
  extract(archive, dir) {
    execFileSync('tar', ['-xf', archive, '-C', dir], { stdio: 'inherit' });
  },
  exec(bin, args) {
    return spawnSync(bin, args, { stdio: 'inherit' }).status ?? 1;
  },
};

export async function main(argvAll, { tools = undefined, deps = realDeps } = {}) {
  const dd = argvAll.indexOf('--');
  const argv = dd >= 0 ? argvAll.slice(0, dd) : argvAll;
  const extra = dd >= 0 ? argvAll.slice(dd + 1) : [];
  const flag = (n) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const name = argv[0];
  const checks = flag('--checks');
  const work = flag('--work');
  if (!name || !checks || !work) {
    console.log('::error title=chnet gate::run-tool.mjs <name> --checks <dir> --work <dir>');
    return 2;
  }
  const all = tools ?? loadLock();
  const res = await runTool(all[name], { work: join(work, name), vars: { ci: flag('--ci') ?? '', base: flag('--base') ?? '', head: flag('--head') ?? '' }, extra }, deps);
  const nb = argv.includes('--non-blocking') ? ['--non-blocking'] : [];
  console.log(`${name}: ${res.status}${res.reason ? ` (${res.reason})` : ''}`);
  return record([checks, name, res.status, res.reason, ...nb]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
