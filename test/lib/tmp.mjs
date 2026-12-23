// tmp.mjs — temp folders for the chnet/ci tests.
//
// makeTmp(prefix) creates a folder under os.tmpdir() (TMPDIR). removeTmp(dir) removes it only when
//   - CHNET_TEST_KEEP_TMP is not '1' ('1' keeps every temp folder), and
//   - the real path of dir lies strictly inside the real path of TMPDIR, and
//   - its base name starts with one of the test prefixes below.
// Anything else is refused with an error, before any file is touched.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';

export const PREFIXES = ['chnet-ci-', 'wiki-publish-test-'];

export class TmpGuardError extends Error {}

export function makeTmp(prefix) {
  if (!PREFIXES.some((p) => prefix.startsWith(p))) throw new TmpGuardError(`temp prefix '${prefix}' is not a test prefix`);
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Throws TmpGuardError unless dir may be removed (see the header). Touches no file. */
export function checkRemovable(dir, base = tmpdir()) {
  let real;
  let root;
  try {
    real = realpathSync(dir);
    root = realpathSync(base);
  } catch {
    throw new TmpGuardError('temp folder or TMPDIR does not resolve');
  }
  if (real === root || !real.startsWith(root + sep)) throw new TmpGuardError('temp folder is not inside TMPDIR');
  if (!PREFIXES.some((p) => basename(real).startsWith(p))) throw new TmpGuardError('temp folder has no test prefix');
  return real;
}

/** Removes dir after the checks; returns 'kept' (CHNET_TEST_KEEP_TMP=1) or 'removed'. */
export function removeTmp(dir, { env = process.env, base = tmpdir() } = {}) {
  const real = checkRemovable(dir, base);
  if (env.CHNET_TEST_KEEP_TMP === '1') return 'kept';
  rmSync(real, { recursive: true, force: true });
  return 'removed';
}
