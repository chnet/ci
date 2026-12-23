// Offline tests of sonar/scan.sh with stub curl and node (no network, no Sonar).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp, removeTmp } from './lib/tmp.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '../sonar/scan.sh');
let base;
let n = 0;
before(() => {
  base = makeTmp('chnet-ci-sscan-');
});
after(() => {
  // guarded: only inside TMPDIR; CHNET_TEST_KEEP_TMP=1 keeps it
  removeTmp(base);
});

// curl prints the file `status` (missing = unreachable); node answers -p with the file `scan`
// and logs every other call (the run-tool call with its arguments).
function stubs({ status = '{"status":"UP"}', scan = 'pass' } = {}) {
  const d = mkdtempSync(join(base, `s${++n}-`));
  writeFileSync(join(d, 'curl'), `#!/bin/bash\nd=$(dirname "$0")\n[ -f "$d/status" ] || exit 7\ncat "$d/status"\n`);
  writeFileSync(join(d, 'node'), `#!/bin/bash\nd=$(dirname "$0")\nif [ "$1" = -p ]; then case "$2" in *reason*) printf 'exit 3' ;; *) cat "$d/scan" ;; esac; exit 0; fi\nprintf '%s\\n' "$*" >> "$d/node.log"\n`);
  chmodSync(join(d, 'curl'), 0o755);
  chmodSync(join(d, 'node'), 0o755);
  if (status !== null) writeFileSync(join(d, 'status'), status);
  writeFileSync(join(d, 'scan'), scan);
  return d;
}

function run(d, env = {}) {
  const out = join(d, 'out.txt');
  const r = spawnSync('/bin/bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      CURL_BIN: join(d, 'curl'),
      NODE_BIN: join(d, 'node'),
      GITHUB_OUTPUT: out,
      PROJECT: 'example-project',
      HOST: 'https://sonar.example.test',
      SONAR_TOKEN: 'not-a-real-token',
      CI_DIR: '/ci',
      WORK: join(d, 'work'),
      ...env,
    },
  });
  const o = existsSync(out) ? readFileSync(out, 'utf8') : '';
  const log = existsSync(join(d, 'node.log')) ? readFileSync(join(d, 'node.log'), 'utf8') : '';
  return { code: r.status, out: o, log, stdout: r.stdout };
}

test('UP and a green scan: pass, OK; the scanner gets project, host and the gate wait', () => {
  const r = run(stubs());
  assert.equal(r.code, 0);
  assert.match(r.out, /^status=pass$/m);
  assert.match(r.out, /^quality-gate=OK$/m);
  assert.match(r.log, /sonar-scanner --checks .* -- -Dsonar.projectKey=example-project -Dsonar.host.url=https:\/\/sonar.example.test -Dsonar.qualitygate.wait=true/);
  assert.doesNotMatch(r.stdout + r.out, /not-a-real-token/);
});

test('a failed scan or quality gate: fail with the tool reason', () => {
  const r = run(stubs({ scan: 'fail' }));
  assert.match(r.out, /^status=fail$/m);
  assert.match(r.out, /^reason=scan or quality gate failed: exit 3$/m);
});

test('not reachable or not UP: fail, nothing scanned, nothing started', () => {
  for (const status of [null, '{"status":"STARTING"}']) {
    const r = run(stubs({ status }));
    assert.match(r.out, /^status=fail$/m);
    assert.match(r.out, /start it first/);
    assert.equal(r.log, '');
  }
});

test('setup: empty token, bad host, bad project all fail before any call', () => {
  assert.match(run(stubs(), { SONAR_TOKEN: '' }).out, /SONAR_TOKEN is empty/);
  assert.match(run(stubs(), { HOST: 'https://sonar.example.test/api' }).out, /without a path/);
  assert.match(run(stubs(), { HOST: 'http://sonar.example.test' }).out, /sonar-host must be/);
  assert.match(run(stubs(), { PROJECT: 'a b' }).out, /bad sonar-project/);
});
