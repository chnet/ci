// chnet-context.mjs (chnet/ci) — the shared part of the commit identity checks: allowlist and
// owner of a remote.
//
// The allowlist is a file of the PROJECT: env CHNET_EMAILS_FILE, else
// config/chnet-commit-emails.txt below the current directory (the repo root in CI and in hooks).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const CHNET_OWNERS = ['coins4me', 'chnet'];

/** Non-comment, non-empty first words of a list file. */
export function readList(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((l) => {
      const hash = l.indexOf('#');
      return (hash >= 0 ? l.slice(0, hash) : l).trim().split(/\s+/)[0];
    })
    .filter(Boolean);
}

export const emailsFile = () =>
  process.env.CHNET_EMAILS_FILE ?? resolve(process.cwd(), 'config/chnet-commit-emails.txt');

/** Glob match with `*` only (allowlist syntax). A `*` never spans `@` or whitespace. */
export function globMatch(pattern, value) {
  const parts = pattern.split('*');
  if (parts.length === 1) return pattern === value;
  const first = parts[0];
  const last = parts.at(-1);
  if (value.length < first.length + last.length) return false;
  if (!value.startsWith(first) || !value.endsWith(last)) return false;
  const covered = [];
  let pos = first.length;
  const end = value.length - last.length;
  for (const part of parts.slice(1, -1)) {
    const i = value.indexOf(part, pos);
    if (i < 0 || i + part.length > end) return false;
    covered.push(value.slice(pos, i));
    pos = i + part.length;
  }
  covered.push(value.slice(pos, end));
  return covered.every((c) => !c.includes('@') && !/\s/.test(c));
}

export function emailAllowed(email, patterns = readList(emailsFile())) {
  return typeof email === 'string' && patterns.some((p) => globMatch(p, email.trim()));
}

/** GitHub owner of a github.com remote URL, or undefined (SSH host aliases are refused on purpose). */
export function remoteOwner(url) {
  const m =
    // `[@]` matches the same single sign; written so to keep the SSH remote form out of literal text
    /^git[@]github\.com:([^/]+)\//.exec(url) ??
    /^ssh:\/\/git[@]github\.com\/([^/]+)\//.exec(url) ??
    /^https:\/\/(?:[^@/]+@)?github\.com\/([^/]+)\//.exec(url);
  return m?.[1];
}
