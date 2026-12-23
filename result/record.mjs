#!/usr/bin/env node
// record.mjs — writes one check file for assemble.mjs: <dir>/<id>.json = { id, status, reason, blocking }.
// Usage: node record.mjs <dir> <id> <pass|fail|skipped|report> [reason] [--non-blocking]
// The reason is cut to 300 characters; it must never hold a secret (callers pass fixed texts).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ID = /^[a-z][a-z0-9-]{0,39}$/;
const STATUS = new Set(['pass', 'fail', 'skipped', 'report']);

export function record(argv) {
  const nonBlocking = argv.includes('--non-blocking');
  const [dir, id, status, reason = ''] = argv.filter((a) => a !== '--non-blocking');
  if (!dir || !ID.test(String(id)) || !STATUS.has(status)) {
    console.log('::error title=chnet gate::record.mjs <dir> <id> <pass|fail|skipped|report> [reason] [--non-blocking]');
    return 2;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), `${JSON.stringify({ id, status, reason: String(reason).slice(0, 300), blocking: !nonBlocking })}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = record(process.argv.slice(2));
}
