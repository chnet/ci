// Offline tests of sonar-ensure-up/ensure-up.sh with stub aws, curl and sleep (no network, no AWS).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp, removeTmp } from './lib/tmp.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '../.github/actions/sonar-ensure-up/ensure-up.sh');
let base;
let n = 0;
before(() => {
  base = makeTmp('chnet-ci-sonar-');
});
after(() => {
  // guarded: only inside TMPDIR; CHNET_TEST_KEEP_TMP=1 keeps it
  removeTmp(base);
});

// The aws stub answers from files in its folder and logs every call; curl answers UP after N probes.
const AWS_STUB = `#!/bin/bash
d=$(dirname "$0")
printf '%s\\n' "$*" >> "$d/aws.log"
case "$1 $2" in
  "ssm get-parameter") f="$d/ssm-$(printf '%s' "$4" | tr '/' '_')"; [ -f "$f" ] || exit 254; cat "$f" ;;
  "rds describe-db-instances") cat "$d/db-state" ;;
  "ec2 describe-instances") cat "$d/ec2-state" ;;
  "rds start-db-instance") [ ! -f "$d/refuse-db" ] ;;
  "ec2 start-instances") [ ! -f "$d/refuse-ec2" ] ;;
  *) exit 99 ;;
esac
`;
const CURL_STUB = `#!/bin/bash
d=$(dirname "$0")
c=$(cat "$d/probes" 2>/dev/null || printf 0)
printf '%s' $((c + 1)) > "$d/probes"
if [ "$c" -ge "$(cat "$d/up-after")" ]; then printf '{"status":"UP"}'; else exit 7; fi
`;

function stubs({ upAfter = 0, db = 'stopped', ec2 = 'stopped', ssm = { '/example/server/instance-id': 'i-0abc1234def567890', '/example/database/instance-id': 'example-db' }, refuse = [] } = {}) {
  const d = mkdtempSync(join(base, `s${++n}-`));
  for (const [name, body] of [['aws', AWS_STUB], ['curl', CURL_STUB], ['sleep', '#!/bin/bash\nexit 0\n']]) {
    writeFileSync(join(d, name), body);
    chmodSync(join(d, name), 0o755);
  }
  writeFileSync(join(d, 'up-after'), String(upAfter));
  writeFileSync(join(d, 'db-state'), db);
  writeFileSync(join(d, 'ec2-state'), ec2);
  for (const [k, v] of Object.entries(ssm)) writeFileSync(join(d, `ssm-${k.replaceAll('/', '_')}`), v);
  for (const r of refuse) writeFileSync(join(d, `refuse-${r}`), '');
  return d;
}

function run(d, env = {}) {
  const out = join(d, 'out.txt');
  const r = spawnSync('/bin/bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      AWS_BIN: join(d, 'aws'),
      CURL_BIN: join(d, 'curl'),
      SLEEP_BIN: join(d, 'sleep'),
      GITHUB_OUTPUT: out,
      STATUS_URL: 'https://sonar.example.test/api/system/status',
      SONAR_PARAM: '/example/server/instance-id',
      DB_PARAM: '/example/database/instance-id',
      WAIT_SECONDS: '60',
      ...env,
    },
  });
  const log = existsSync(join(d, 'aws.log')) ? readFileSync(join(d, 'aws.log'), 'utf8') : '';
  return { code: r.status, stdout: r.stdout, log, out: existsSync(out) ? readFileSync(out, 'utf8') : '' };
}

test('already UP: nothing is started, no AWS call', () => {
  const r = run(stubs({ upAfter: 0 }));
  assert.equal(r.code, 0);
  assert.equal(r.log, '');
  assert.match(r.out, /started=false/);
});

test('down: database and server are started, then UP', () => {
  const r = run(stubs({ upAfter: 2 }));
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.log, /rds start-db-instance --db-instance-identifier example-db/);
  assert.match(r.log, /ec2 start-instances --instance-ids i-0abc1234def567890/);
  assert.match(r.out, /started=true/);
});

test('ids from the inputs win over SSM', () => {
  const r = run(stubs({ upAfter: 1, ssm: {} }), { SONAR_ID_IN: 'i-0123456789abcdef0', DB_ID_IN: 'other-db' });
  assert.equal(r.code, 0, r.stdout);
  assert.doesNotMatch(r.log, /ssm get-parameter/);
  assert.match(r.log, /other-db/);
});

test('no fallback: an unreadable SSM parameter fails before any start', () => {
  const r = run(stubs({ upAfter: 1, ssm: { '/example/database/instance-id': 'example-db' } }));
  assert.equal(r.code, 1);
  assert.match(r.stdout, /SSM parameter \/example\/server\/instance-id not readable \(no fallback\)/);
  assert.doesNotMatch(r.log, /start-/);
});

test('neither an id nor a parameter path: a clear stop before any AWS call', () => {
  const server = run(stubs({ upAfter: 1 }), { SONAR_PARAM: '' });
  assert.equal(server.code, 1);
  assert.match(server.stdout, /set sonar-instance-id or sonar-instance-param/);
  assert.equal(server.log, '');
  const db = run(stubs({ upAfter: 1 }), { DB_PARAM: '' });
  assert.equal(db.code, 1);
  assert.match(db.stdout, /set db-instance-id or db-instance-param/);
  assert.equal(db.log, '');
  const ids = run(stubs({ upAfter: 1, ssm: {} }), { SONAR_PARAM: '', DB_PARAM: '', SONAR_ID_IN: 'i-0123456789abcdef0', DB_ID_IN: 'other-db' });
  assert.equal(ids.code, 0, ids.stdout);
});

test('the action itself names no parameter path', () => {
  const text = readFileSync(join(dirname(SCRIPT), 'action.yml'), 'utf8');
  for (const name of ['sonar-instance-param', 'db-instance-param']) {
    assert.match(text, new RegExp(`\\n  ${name}:\\n    description: .*\\n    required: false\\n    default: ''\\n`));
  }
});

test('a refused start fails (no warning-and-go-on)', () => {
  assert.match(run(stubs({ upAfter: 1, refuse: ['ec2'] })).stdout, /server start refused/);
  assert.match(run(stubs({ upAfter: 1, refuse: ['db'] })).stdout, /database start refused/);
});

test('odd states are not touched; already running needs no start', () => {
  assert.match(run(stubs({ upAfter: 1, db: 'stopping' })).stdout, /database is stopping; not starting it from CI/);
  const r = run(stubs({ upAfter: 1, db: 'available', ec2: 'running' }));
  assert.equal(r.code, 0);
  assert.doesNotMatch(r.log, /start-/);
});

test('not UP within the wait fails; bad inputs fail', () => {
  assert.match(run(stubs({ upAfter: 999 }), { WAIT_SECONDS: '30' }).stdout, /Sonar not UP after 30 s/);
  assert.match(run(stubs(), { STATUS_URL: 'http://sonar.example.test/' }).stdout, /status-url must be/);
  assert.match(run(stubs(), { WAIT_SECONDS: 'ten' }).stdout, /wait-seconds must be/);
  assert.match(run(stubs({ upAfter: 1 }), { SONAR_ID_IN: 'web-1' }).stdout, /no EC2 instance id form/);
});
