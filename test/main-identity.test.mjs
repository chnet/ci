// Offline tests of identity/check-main-identity.mjs (push to the base branch, fork exemption).
// The branches: (1) CHnet author passes; (1b) a Dependabot commit passes only when the API confirms
// signature, login, account id and web-flow, and a merged PR that Dependabot opened; (2) outside
// author + GitHub web-flow committer + a confirmed merged PR meets the denylist and fails closed
// without it; (3) anything else fails.
// Real git in guarded temp repos (test/lib/tmp.mjs), no network. Addresses are fake and built from
// pieces, so that no address shape stands literally in this file.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkCommits,
  DEPENDABOT_ID,
  dependabotFindings,
  domainDenied,
  main,
  mergedPrFor,
  parseDenylist,
  pushRevArgs,
} from '../identity/check-main-identity.mjs';
import { DEPENDABOT, WEB_FLOW } from '../identity/lib/dependabot-exemption.mjs';
import { makeTmp, removeTmp } from './lib/tmp.mjs';

const AT = '@';
const OK = `dev${AT}example.test`;
const GH = WEB_FLOW.email;
const OUTSIDE = `someone${AT}contributor.example`;
const BLOCKED = `someone${AT}sub.blocked.example`;
const DENY = 'blocked.example';
const quiet = () => {
  const lines = [];
  return { lines, log: { log: (m) => lines.push(m), error: (m) => lines.push(m) } };
};

let base;
let n = 0;
before(() => {
  base = makeTmp('chnet-ci-mainid-');
  const list = join(base, 'emails.txt');
  writeFileSync(list, `# test allowlist\n${OK}\n${GH}\n`);
  process.env.CHNET_EMAILS_FILE = list;
});
after(() => {
  delete process.env.CHNET_EMAILS_FILE;
  // guarded: only inside TMPDIR; CHNET_TEST_KEEP_TMP=1 keeps it
  removeTmp(base);
});

function repoWith(commits) {
  const dir = join(base, `r${n++}`);
  const env = {
    PATH: process.env.PATH,
    HOME: base,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const g = (args, extra = {}) => execFileSync('git', args, { encoding: 'utf8', env: { ...env, ...extra } }).trim();
  g(['init', '-q', '-b', 'main', dir]);
  const commit = (author, committer) =>
    g(['-C', dir, 'commit', '-q', '--allow-empty', '-m', 'c'], {
      GIT_AUTHOR_NAME: 'a',
      GIT_AUTHOR_EMAIL: author,
      GIT_COMMITTER_NAME: 'c',
      GIT_COMMITTER_EMAIL: committer,
    });
  commit(OK, OK);
  const beforeSha = g(['-C', dir, 'rev-parse', 'HEAD']);
  const shas = [];
  for (const [a, c] of commits) {
    commit(a, c);
    shas.push(g(['-C', dir, 'rev-parse', 'HEAD']));
  }
  const run = (args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env });
  return { before: beforeSha, head: shas.at(-1) ?? beforeSha, shas, run, dir, g };
}

async function runMain(repo, { denylist, merged = [] } = {}) {
  const q = quiet();
  const code = await main(
    { BEFORE_SHA: repo.before, HEAD_SHA: repo.head, AUTHOR_DOMAIN_DENYLIST: denylist },
    { run: repo.run, prFor: async (sha) => (merged.includes(sha) ? 42 : null), log: q.log }
  );
  return { code, out: q.lines.join('\n') };
}

test('(1) CHnet author passes whatever the allowed committer; no secret needed', async () => {
  const repo = repoWith([
    [OK, OK],
    [OK, GH], // own squash merge
  ]);
  for (const denylist of [undefined, '', DENY]) {
    const r = await runMain(repo, { denylist });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /2 commit\(s\) checked/);
  }
});

test('(1) the committer is still checked: CHnet author with a foreign committer fails', async () => {
  const r = await runMain(repoWith([[OK, OUTSIDE]]), { denylist: DENY });
  assert.equal(r.code, 1);
  assert.match(r.out, /committer e-mail not on the CHnet allowlist/);
  assert.doesNotMatch(r.out, /contributor\.example/);
});

test('(2) merged fork PR passes with the denylist; a hit (also a subdomain) fails without naming it', async () => {
  const repo = repoWith([[OUTSIDE, GH]]);
  let r = await runMain(repo, { denylist: DENY, merged: repo.shas });
  assert.equal(r.code, 0, r.out);
  const blocked = repoWith([[BLOCKED, GH]]);
  r = await runMain(blocked, { denylist: ' Blocked.Example , other.example', merged: blocked.shas });
  assert.equal(r.code, 1);
  assert.match(r.out, /merged PR 42: author denylist match/);
  assert.doesNotMatch(r.out, /blocked\.example|other\.example|someone/i);
});

test('(2) fail closed: an empty or missing secret fails a merged fork PR', async () => {
  const repo = repoWith([[OUTSIDE, GH]]);
  for (const denylist of [undefined, '', ' , ']) {
    const r = await runMain(repo, { denylist, merged: repo.shas });
    assert.equal(r.code, 1, JSON.stringify(denylist));
    assert.match(r.out, /denylist secret missing, fail closed/);
  }
});

test('(3) outside author without a confirmed merged PR, or not committed by GitHub, fails', async () => {
  let r = await runMain(repoWith([[OUTSIDE, GH]]), { denylist: DENY });
  assert.equal(r.code, 1);
  assert.match(r.out, /author e-mail not on the CHnet allowlist/);
  r = await runMain(repoWith([[OUTSIDE, OUTSIDE]]), { denylist: DENY, merged: [] });
  assert.equal(r.code, 1);
  assert.match(r.out, /committer e-mail not on the CHnet allowlist/);
  assert.match(r.out, /author e-mail not on the CHnet allowlist/);
  assert.doesNotMatch(r.out, /contributor\.example/);
});

test('a failing PR lookup fails the check (exit 1), it never passes by error', async () => {
  const repo = repoWith([[OUTSIDE, GH]]);
  const q = quiet();
  const code = await main(
    { BEFORE_SHA: repo.before, HEAD_SHA: repo.head, AUTHOR_DOMAIN_DENYLIST: DENY },
    { run: repo.run, prFor: async () => { throw new Error('GitHub API 403 for commit x'); }, log: q.log }
  );
  assert.equal(code, 1);
  assert.match(q.lines.join('\n'), /GitHub API 403/);
});

test('the PR lookup is only asked for outside authors committed by GitHub', async () => {
  const asked = [];
  const prFor = async (sha) => (asked.push(sha), 7);
  const commits = [
    { sha: 'a'.repeat(40), author: OUTSIDE, committer: OUTSIDE },
    { sha: 'b'.repeat(40), author: OK, committer: GH },
    { sha: 'c'.repeat(40), author: OUTSIDE, committer: GH },
  ];
  const findings = await checkCommits(commits, { patterns: [OK, GH], denylist: [DENY], prFor });
  assert.deepEqual(asked, ['c'.repeat(40)]);
  assert.equal(findings.length, 2); // a: author + committer
});

// (1b) Dependabot. The API answer of a real Dependabot squash merge, with one field changed per case.
const botAnswer = (sha, change = () => {}) => {
  const body = {
    sha,
    commit: {
      author: { email: DEPENDABOT.email },
      committer: { email: GH },
      verification: { verified: true },
    },
    author: { login: DEPENDABOT.login, id: DEPENDABOT_ID },
    committer: { login: WEB_FLOW.login },
  };
  change(body);
  return body;
};
const baseOf = (full_name) => ({ base: { repo: { full_name } } });
/** The merged PR of `sha` as the API lists it, opened by Dependabot; `more` changes fields. */
const botPr = (sha, more = {}) => ({
  number: 42,
  ...baseOf('chnet/example'),
  merged_at: '2026-12-01T10:00:00Z',
  merge_commit_sha: sha,
  user: { login: DEPENDABOT.login, id: DEPENDABOT_ID },
  ...more,
});
const answer = (status, body, link = '') => ({
  ok: status === 200,
  status,
  headers: { get: (h) => (h === 'link' ? link : null) },
  json: async () => body,
});
const noList = (number) => assert.fail(`the commit list of PR ${number} is not asked for`);
/** Fake API for the lookups of 1b: the commit, its PRs (`pulls(sha, page)`), a PR's commits (`list(number, page)`). */
const botApi = (change, status = 200, pulls = (sha) => answer(200, [botPr(sha)]), list = noList) => async (url, opts) => {
  const m = new RegExp(
    '^https://api\\.github\\.com/repos/chnet/example/' +
      '(?:commits/([0-9a-f]{40})(/pulls\\?per_page=100&page=(\\d))?|pulls/(\\d+)/commits\\?per_page=100&page=(\\d))$'
  ).exec(url);
  assert.ok(m, 'only the expected API addresses');
  assert.equal(opts.headers.authorization, 'Bearer t');
  if (m[4]) return list(Number(m[4]), Number(m[5]));
  return m[2] ? pulls(m[1], Number(m[3])) : answer(status, botAnswer(m[1], change));
};

/** main() on one Dependabot-shaped commit; the lookup of branch 2 always says "merged", so a fall-through shows. */
async function runBot(fetchImpl, { denylist, committer = GH } = {}) {
  const repo = repoWith([[DEPENDABOT.email, committer]]);
  const asked = [];
  const q = quiet();
  const code = await main(
    { BEFORE_SHA: repo.before, HEAD_SHA: repo.head, AUTHOR_DOMAIN_DENYLIST: denylist },
    {
      run: repo.run,
      prFor: async (sha) => (asked.push(sha), 42),
      dependabotFor: (sha) => dependabotFindings(sha, { repo: 'chnet/example', token: 't', fetchImpl }),
      log: q.log,
    }
  );
  return { code, asked, out: q.lines.join('\n') };
}

test('(1b) a confirmed Dependabot squash merge passes, with and without the secret, never through branch 2', async () => {
  assert.equal(DEPENDABOT.email.split('+')[0], String(DEPENDABOT_ID), 'the id is the one in the noreply address');
  for (const denylist of [undefined, '', DENY]) {
    const r = await runBot(botApi(), { denylist });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.asked, []);
  }
});

test('(1b) spoofed name or e-mail without the account fails, also with the secret and a merged PR', async () => {
  const cases = {
    'no account behind the e-mail': (b) => { b.author = null; },
    'id missing': (b) => { delete b.author.id; },
    'another id under the same login': (b) => { b.author.id = DEPENDABOT_ID + 1; },
    'id as a string': (b) => { b.author.id = String(DEPENDABOT_ID); },
    'another login with the id': (b) => { b.author.login = 'someone'; },
    'the API names another e-mail': (b) => { b.commit.author.email = OUTSIDE; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const r = await runBot(botApi(change), { denylist: DENY });
    assert.equal(r.code, 1, name);
    assert.match(r.out, /dependabot exemption: (author account id is not|GitHub does not name dependabot)/, name);
    assert.deepEqual(r.asked, [], name);
  }
});

test('(1b) unverified signature or a committer that is not web-flow fails', async () => {
  const cases = {
    unverified: [(b) => { b.commit.verification.verified = false; }, /signature not verified/],
    'verification missing': [(b) => { delete b.commit.verification; }, /signature not verified/],
    'committer login': [(b) => { b.committer.login = 'someone'; }, /does not name web-flow/],
    'committer address in the answer': [(b) => { b.commit.committer.email = OUTSIDE; }, /does not name web-flow/],
    'committer account missing': [(b) => { b.committer = null; }, /does not name web-flow/],
    'another commit': [(b) => { b.sha = 'f'.repeat(40); }, /answered another commit/],
  };
  for (const [name, [change, reason]] of Object.entries(cases)) {
    const r = await runBot(botApi(change), { denylist: DENY });
    assert.equal(r.code, 1, name);
    assert.match(r.out, reason, name);
    assert.deepEqual(r.asked, [], name);
  }
  // the commit itself has another committer: no Dependabot commit, and not GitHub's merge either
  const r = await runBot(botApi(), { denylist: DENY, committer: OK });
  assert.equal(r.code, 1);
  assert.match(r.out, /author e-mail not on the CHnet allowlist/);
});

test('(1b) an API error fails closed, it never falls through to the merged-PR branch', async () => {
  const cases = {
    status: [botApi(undefined, 404), /GitHub API status 404/],
    network: [async () => { throw new Error('offline'); }, /not reachable/],
    'not JSON': [async () => ({ ok: true, status: 200, json: async () => { throw new Error('x'); } }), /not JSON/],
  };
  for (const [name, [fetchImpl, reason]] of Object.entries(cases)) {
    const r = await runBot(fetchImpl, { denylist: DENY });
    assert.equal(r.code, 1, name);
    assert.match(r.out, reason, name);
    assert.deepEqual(r.asked, [], name);
  }
  const noToken = await dependabotFindings('a'.repeat(40), { repo: 'chnet/example', fetchImpl: botApi() });
  assert.match(noToken.join(), /GITHUB_TOKEN not set/);
});

test('(1b) the API host is fixed: the test override of the exemption lib has no effect here', async () => {
  process.env.CHNET_TEST_GITHUB_API = 'http://127.0.0.1:9';
  try {
    const r = await runBot(botApi()); // botApi accepts api.github.com only
    assert.equal(r.code, 0, r.out);
  } finally {
    delete process.env.CHNET_TEST_GITHUB_API;
  }
});

/** main() with a perfect commit answer (verified, bot id, web-flow); only the PR answer differs. */
async function assertPrRefused(name, pulls, reason, list) {
  const r = await runBot(botApi(undefined, 200, pulls, list), { denylist: DENY });
  assert.equal(r.code, 1, name);
  assert.match(r.out, reason, name);
  assert.deepEqual(r.asked, [], name);
}

test('(1b) a fork PR with a copied Dependabot address fails: the PR has another creator', async () => {
  const reason = /the merged PR was not opened by Dependabot/;
  const by = (user) => (sha) => answer(200, [botPr(sha, { user })]);
  await assertPrRefused('another account', by({ login: 'someone', id: 7 }), reason);
  await assertPrRefused('the login with another id', by({ login: DEPENDABOT.login, id: 7 }), reason);
  await assertPrRefused('id as a string', by({ login: DEPENDABOT.login, id: String(DEPENDABOT_ID) }), reason);
  await assertPrRefused('deleted account', by(null), reason);
  const two = (sha) => answer(200, [botPr(sha), botPr(sha, { number: 43, user: { login: 'someone', id: 7 } })]);
  await assertPrRefused('one of two PRs has another creator', two, reason);
});

test('(1b) no merged PR with exactly this merge commit fails', async () => {
  const reason = /in no merged PR that Dependabot opened/;
  await assertPrRefused('no PR: an empty answer', () => answer(200, []), reason);
  await assertPrRefused('not merged', (sha) => answer(200, [botPr(sha, { merged_at: null })]), reason);
  const other = { merge_commit_sha: 'e'.repeat(40) };
  const foreign = (sha) => answer(200, [botPr(sha, { ...other, user: { login: 'someone', id: 7 } })]);
  await assertPrRefused('another merge commit, another creator', foreign, reason);
  const bot = (sha) => answer(200, [botPr(sha, other)]);
  await assertPrRefused('another merge commit, sha not in the list', bot, reason, () => answer(200, [{ sha: 'f'.repeat(40) }]));
  await assertPrRefused('another merge commit, empty list', bot, reason, () => answer(200, []));
});

test('(1b) a squash of a foreign PR is refused even if a Dependabot PR lists the commit', async () => {
  // rule a) decides alone: the default `list` fails the test if the commit list is asked for
  const pulls = (sha) =>
    answer(200, [
      botPr(sha, { user: { login: 'someone', id: 7 } }),
      botPr(sha, { number: 43, merge_commit_sha: 'e'.repeat(40) }),
    ]);
  await assertPrRefused('squash of a foreign PR', pulls, /the merged PR was not opened by Dependabot/);
});

test('(1b) a Dependabot PR of another repo (a fork) never counts', async () => {
  const reason = /in no merged PR that Dependabot opened/;
  const other = { merge_commit_sha: 'e'.repeat(40) };
  const own = (sha) => botPr(sha, { ...other, number: 7, user: { login: 'someone', id: 7 } });
  const fork = baseOf('outsider/example');
  // as a): the sha is the merge commit of the fork's PR; our own PR with the commit is an outsider's
  const asMerge = (sha) => answer(200, [own(sha), botPr(sha, { ...fork, number: 3 })]);
  await assertPrRefused("merge commit of a fork's PR", asMerge, reason);
  // as b): the fork's PR has the number of our own foreign PR, whose list holds the sha
  let wanted;
  const sameNumber = (sha) => ((wanted = sha), answer(200, [own(sha), botPr(sha, { ...other, ...fork, number: 7 })]));
  await assertPrRefused("number of a fork's PR", sameNumber, reason, () => answer(200, [{ sha: wanted }]));
  const similar = (sha) => answer(200, [botPr(sha, baseOf('chnet/example-2')), botPr(sha, baseOf('x-chnet/example'))]);
  await assertPrRefused('a name that only contains ours', similar, reason);
});

test('(1b) a listed PR that names no base repo fails, also next to a good one', async () => {
  const reason = /PR lookup failed \(a listed PR names no base repo\)/;
  const cases = {
    'no base': { base: undefined },
    'base is null': { base: null },
    'no repo': { base: {} },
    'repo is null': { base: { repo: null } },
    'no name': { base: { repo: {} } },
    'empty name': baseOf(''),
    'name is no text': baseOf(['chnet/example']),
  };
  for (const [name, more] of Object.entries(cases)) {
    await assertPrRefused(name, (sha) => answer(200, [botPr(sha), botPr(sha, { ...more, number: 43 })]), reason);
  }
  await assertPrRefused('an empty entry', (sha) => answer(200, [botPr(sha), null]), reason);
  await assertPrRefused('not merged', (sha) => answer(200, [botPr(sha), botPr(sha, { base: null, merged_at: null })]), reason);
});

test("(1b) a good Dependabot PR passes next to a fork's PR, and the repo name is compared without case", async () => {
  const foreign = { ...baseOf('outsider/example'), number: 3, user: { login: 'someone', id: 7 } };
  const good = {
    "next to a fork's PR": (sha) => answer(200, [botPr(sha, foreign), botPr(sha)]),
    'the head is a fork, the base is ours': (sha) => answer(200, [botPr(sha, { head: { repo: { full_name: 'x/example' } } })]),
    'upper case': (sha) => answer(200, [botPr(sha, baseOf('CHnet/Example'))]),
  };
  for (const [name, pulls] of Object.entries(good)) {
    const r = await runBot(botApi(undefined, 200, pulls));
    assert.equal(r.code, 0, `${name}: ${r.out}`);
  }
});

test('(1b) long lists are read completely or fail, never half', async () => {
  const other = { merge_commit_sha: 'e'.repeat(40) };
  const filler = (sha) => Array.from({ length: 100 }, () => botPr(sha, other));
  const foreign = (sha) => botPr(sha, { user: { login: 'someone', id: 7 } });
  const notBot = /the merged PR was not opened by Dependabot/;
  // PR list: page 1 looks good, the foreign PR stands on page 2 (full page, or a link to the next page)
  await assertPrRefused('page 2 after a full page', (sha, page) => answer(200, page === 1 ? [botPr(sha), ...filler(sha).slice(1)] : [foreign(sha)]), notBot);
  const next = '<https://api.github.com/x>; rel="next"';
  await assertPrRefused('page 2 after a link', (sha, page) => answer(200, page === 1 ? [botPr(sha)] : [foreign(sha)], page === 1 ? next : ''), notBot);
  await assertPrRefused('page 2 has an error', (sha, page) => (page === 1 ? answer(200, [botPr(sha)], next) : answer(500, [])), /PR lookup failed/);
  await assertPrRefused('never ends', (sha) => answer(200, [botPr(sha)], next), /too long to read completely/);
  // commit list: the sha is in it, but the list can not be read to its end
  const bot = (sha) => answer(200, [botPr(sha, other)]);
  let wanted;
  const seen = (sha) => ((wanted = sha), bot(sha));
  await assertPrRefused('commit list never ends', seen, /too long to read completely/, () => answer(200, [{ sha: wanted }], next));
  await assertPrRefused('commit list page 2 has an error', seen, /PR lookup failed/, (_, page) => (page === 1 ? answer(200, [{ sha: wanted }], next) : answer(500, [])));
  await assertPrRefused('commit list has an error', bot, /PR lookup failed/, () => answer(404, []));
  // and the good case: the sha stands on page 2 of the commit list
  const onPage2 = (_, page) => answer(200, page === 1 ? Array.from({ length: 100 }, () => ({ sha: 'f'.repeat(40) })) : [{ sha: wanted }]);
  const r = await runBot(botApi(undefined, 200, seen, onPage2));
  assert.equal(r.code, 0, r.out);
});

test('(1b) an error of the PR lookup fails closed', async () => {
  const reason = /PR lookup failed/;
  await assertPrRefused('status', () => answer(403, []), reason);
  await assertPrRefused('status with a good body', (sha) => answer(500, [botPr(sha)]), reason);
  await assertPrRefused('network', () => { throw new Error('offline'); }, reason);
  await assertPrRefused('not a list', () => answer(200, { message: 'x' }), /PR lookup failed \(.* is not a list\)/);
  const badJson = () => ({ ok: true, status: 200, json: async () => { throw new Error('x'); } });
  await assertPrRefused('not JSON', badJson, reason);
});

/** main -> release/next; a Dependabot commit goes in by merge commit; then the release merge to main. */
function releaseRepo() {
  const repo = repoWith([]);
  const as = (author, committer) => ({
    GIT_AUTHOR_NAME: 'a',
    GIT_AUTHOR_EMAIL: author,
    GIT_COMMITTER_NAME: 'c',
    GIT_COMMITTER_EMAIL: committer,
  });
  const at = (args, env) => repo.g(['-C', repo.dir, ...args], env);
  const tip = () => at(['rev-parse', 'HEAD']);
  at(['checkout', '-q', '-b', 'release/next']);
  at(['checkout', '-q', '-b', 'dependabot/x']);
  at(['commit', '-q', '--allow-empty', '-m', 'bump'], as(DEPENDABOT.email, GH));
  const bump = tip();
  at(['checkout', '-q', 'release/next']);
  at(['merge', '-q', '--no-ff', '-m', 'merge bump', 'dependabot/x'], as(OK, GH));
  const intoNext = tip();
  at(['checkout', '-q', 'main']);
  at(['merge', '-q', '--no-ff', '-m', 'release', 'release/next'], as(OK, GH));
  return { ...repo, bump, intoNext, head: tip() };
}

test('(1b) release merge to main: the commit of a Dependabot PR that was merged by merge commit', async () => {
  const repo = releaseRepo();
  const asked = [];
  const release = { number: 50, merge_commit_sha: repo.head, user: { login: 'someone', id: 7 } };
  const pulls = (sha) =>
    (asked.push(sha), answer(200, [botPr(sha, release), botPr(sha, { merge_commit_sha: repo.intoNext })]));
  const list = (number) => answer(200, number === 42 ? [{ sha: repo.bump }] : assert.fail('only the PR of Dependabot'));
  const q = quiet();
  const code = await main(
    { BEFORE_SHA: repo.before, HEAD_SHA: repo.head },
    {
      run: repo.run,
      prFor: async () => assert.fail('branch 2 is never asked'),
      dependabotFor: (sha) =>
        dependabotFindings(sha, { repo: 'chnet/example', token: 't', fetchImpl: botApi(undefined, 200, pulls, list) }),
      log: q.log,
    }
  );
  assert.deepEqual(asked, [repo.bump], 'only the bump goes to 1b, the two merge commits pass in 1');
  assert.equal(code, 0, q.lines.join('\n'));
  assert.match(q.lines.join('\n'), /3 commit\(s\) checked/);
});

test('(1b) release merge to main: if GitHub names only the release PR, the bump fails (closed)', async () => {
  const release = { number: 50, merge_commit_sha: 'e'.repeat(40), user: { login: 'someone', id: 7 } };
  const reason = /in no merged PR that Dependabot opened/;
  await assertPrRefused('only the release PR', (sha) => answer(200, [botPr(sha, release)]), reason);
});

test('helpers: denylist parsing, domain match, push range', () => {
  assert.equal(parseDenylist(undefined), null);
  assert.equal(parseDenylist(' , '), null);
  assert.deepEqual(parseDenylist(`${AT}a.example, B.example,`), ['a.example', 'b.example']);
  assert.ok(domainDenied(`x${AT}blocked.example`, [DENY]));
  assert.ok(domainDenied(`x${AT}mail.blocked.example`, [DENY]));
  assert.ok(!domainDenied(`x${AT}notblocked.example`, [DENY]));
  const known = (sha) => sha === 'aaa';
  assert.deepEqual(pushRevArgs('aaa', 'bbb', known), ['aaa..bbb']);
  assert.deepEqual(pushRevArgs('0'.repeat(40), 'bbb', known), ['bbb^!']);
  assert.deepEqual(pushRevArgs('', 'bbb', known), ['bbb^!']);
  assert.deepEqual(pushRevArgs('ccc', 'bbb', known), ['bbb^!'], 'force push over an unknown tip');
});

test('mergedPrFor: only a merged PR whose merge commit is the sha; a bad sha is refused', async () => {
  const sha = 'd'.repeat(40);
  const fake = (status, body) => async (url, opts) => {
    assert.match(url, /\/repos\/chnet\/example\/commits\/d{40}\/pulls\?per_page=100&page=1$/);
    assert.equal(opts.headers.authorization, 'Bearer t');
    return { ok: status === 200, status, json: async () => body };
  };
  const o = { repo: 'chnet/example', token: 't' };
  const prs = [
    { number: 1, merged_at: null, merge_commit_sha: sha, ...baseOf('chnet/example') },
    { number: 2, merged_at: '2026-11-12T10:00:00Z', merge_commit_sha: 'e'.repeat(40), ...baseOf('chnet/example') },
    { number: 4, merged_at: '2026-11-12T10:00:00Z', merge_commit_sha: sha, ...baseOf('outsider/example') },
    { number: 3, merged_at: '2026-11-12T10:00:00Z', merge_commit_sha: sha, ...baseOf('CHnet/example') },
  ];
  assert.equal(await mergedPrFor(sha, { ...o, fetchImpl: fake(200, prs) }), 3);
  assert.equal(await mergedPrFor(sha, { ...o, fetchImpl: fake(200, prs.slice(0, 3)) }), null, "a fork's PR does not count");
  const anyUrl = async () => ({ ok: true, status: 200, json: async () => prs });
  assert.equal(await mergedPrFor(sha, { ...o, repo: 'chnet/Example', fetchImpl: anyUrl }), 3, 'our name in upper case');
  const noBase = [...prs, { number: 5, merged_at: null, merge_commit_sha: sha }];
  await assert.rejects(mergedPrFor(sha, { ...o, fetchImpl: fake(200, noBase) }), /names no base repo/);
  await assert.rejects(mergedPrFor(sha, { ...o, fetchImpl: fake(404, {}) }), /GitHub API 404/);
  await assert.rejects(mergedPrFor('../x', { ...o, fetchImpl: fake(200, prs) }), /not 40-hex/);
});

test('usage error exits 2', async () => {
  const q = quiet();
  assert.equal(await main({}, { log: q.log }), 2);
});
