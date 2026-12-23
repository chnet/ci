#!/usr/bin/env node
// check-main-identity.mjs — commit identities of a push to the base branch (main), with the fork
// exemption. Same allowlist as check-commit-identity.mjs, with TWO exceptions: the squash merge of a Dependabot
// PR, and the squash merge of a fork PR (public contributions), which has an outside author. Both
// have GitHub's web-flow committer. Order per commit (the committer must be on the allowlist in
// every case; the web-flow address is on it):
//   1. author on the allowlist -> pass (own squash merges included, no secret needed)
//   1b. author = Dependabot's address, committer = GitHub web-flow -> the GitHub API must confirm
//      the commit: signature verified, author login dependabot[bot] with its fixed account id,
//      committer login web-flow; and that a merged PR of this repo (its base repo; PRs of forks do
//      not count, here and in 2) opened by the account with Dependabot's id
//      brought it in, as its merge commit or, if it is no PR's merge commit, as one of its commits
//      (login and account id of the author follow from the address in the commit, so they prove
//      nothing about who wrote it; the signature, web-flow and the PR's creator protect).
//      Confirmed -> pass, no secret needed. Not confirmed (also: API error, a list that can not be
//      read completely) -> fail; it never goes on to 2.
//   2. author not on it, committer = GitHub web-flow, and the GitHub API confirms the commit is the
//      merge commit of a merged PR -> the author's domain must not be one that this project does not
//      accept: input AUTHOR_DOMAIN_DENYLIST, comma-separated. A hit prints "denylist match".
//      FAIL CLOSED: an empty or missing input fails.
//   3. anything else -> fail.
// A finding names the commit and the field, not the e-mail. The API calls need `contents: read` (1b) and
// `pull-requests: read` (1b and 2).
//
// Env: BEFORE_SHA, HEAD_SHA (github.event.before / github.sha), GITHUB_REPOSITORY, GITHUB_TOKEN,
// AUTHOR_DOMAIN_DENYLIST (optional), CHNET_EMAILS_FILE. Exit 0 = ok, 1 = finding, 2 = usage.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { commitsOf, knownCommit } from './check-commit-identity.mjs';
import { emailAllowed, emailsFile, readList } from './lib/chnet-context.mjs';
import { apiFindings, isDependabotCommit, WEB_FLOW } from './lib/dependabot-exemption.mjs';

const GITHUB_MERGER = WEB_FLOW.email;
/** GitHub account id of dependabot[bot]; a login can be renamed and reused, the id can not. */
export const DEPENDABOT_ID = 49699333;
const ZERO = /^0+$/;
const HEX40 = /^[0-9a-f]{40}$/;
const git = (args) => execFileSync('/usr/bin/git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** Denylist domains (lower case) or null when the secret is empty or missing. */
export function parseDenylist(raw) {
  const list = String(raw ?? '')
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
  return list.length ? list : null;
}

/** True if the e-mail's domain is a listed domain or a subdomain of one. */
export function domainDenied(email, denylist) {
  const domain = String(email).split('@').at(-1).trim().toLowerCase();
  return denylist.some((d) => domain === d || domain.endsWith(`.${d}`));
}

/** rev-list args for the pushed range; a new branch or an unknown old tip checks the head only. */
export function pushRevArgs(before, head, known = knownCommit) {
  if (!before || ZERO.test(before) || !known(before)) return [`${head}^!`];
  return [`${before}..${head}`];
}

const PER_PAGE = 100;
const MAX_PAGES = 3;

/** A whole list of the GitHub API: every page is read; an error or a list that is too long throws. */
async function readList100(path, what, { repo, token, fetchImpl = fetch } = {}) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/${path}?per_page=${PER_PAGE}&page=${page}`, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
      },
    });
    if (!res.ok) throw new Error(`GitHub API ${res.status} for ${what}`);
    const items = await res.json();
    if (!Array.isArray(items)) throw new Error(`GitHub API answer for ${what} is not a list`);
    all.push(...items);
    const more = items.length >= PER_PAGE || /rel="next"/.test(res.headers?.get?.('link') ?? '');
    if (!more) return all;
  }
  throw new Error(`GitHub API list for ${what} is too long to read completely`);
}

/** True if the PR was opened against `repo` (names compared without case); a PR without a base repo throws. */
function isPrOf(pr, repo) {
  const base = pr?.base?.repo?.full_name;
  if (typeof base !== 'string' || !base) throw new Error('a listed PR names no base repo');
  return base.toLowerCase() === String(repo).toLowerCase();
}

/**
 * The merged PRs of `repo` that GitHub names for the commit `sha` (all pages; an API error throws).
 * GitHub's docs do not say whether PRs of other repos (forks) are named too: they are left out. Their
 * creator says nothing about our PRs, and their number is another PR here.
 */
export async function mergedPrsOf(sha, api) {
  if (!HEX40.test(String(sha))) throw new Error('commit sha is not 40-hex');
  const prs = await readList100(`commits/${sha}/pulls`, `commit ${sha.slice(0, 10)}`, api);
  return prs.filter((p) => isPrOf(p, api.repo) && p.merged_at);
}

/** PR number if `sha` is the merge commit of a merged PR of `repo`, else null. */
export async function mergedPrFor(sha, api) {
  const pr = (await mergedPrsOf(sha, api)).find((p) => p.merge_commit_sha === sha);
  return pr ? pr.number : null;
}

/**
 * Why no merged PR of Dependabot brought `sha` in (null = one did). Dependabot = the account id of the
 * PR's creator, never an address.
 *   a) `sha` is the merge commit of merged PRs -> Dependabot opened every one of them; b) is not tried;
 *   b) otherwise (a PR merged by merge commit, then a release merge) -> a merged PR that Dependabot
 *      opened has exactly `sha` in its own commit list.
 */
async function noDependabotPr(sha, api) {
  const prs = await mergedPrsOf(sha, api);
  const byBot = (p) => p.user?.id === DEPENDABOT_ID;
  const mergeOf = prs.filter((p) => p.merge_commit_sha === sha);
  if (mergeOf.length) return mergeOf.every(byBot) ? null : 'the merged PR was not opened by Dependabot';
  for (const { number } of prs.filter(byBot)) {
    if (!Number.isInteger(number)) throw new Error('PR number is not a number');
    const commits = await readList100(`pulls/${number}/commits`, `PR ${number}`, api);
    if (commits.some((c) => c.sha === sha)) return null;
  }
  return 'in no merged PR that Dependabot opened';
}

/**
 * Reasons why GitHub does not confirm `sha` as a Dependabot commit (empty = confirmed): the checks of
 * apiFindings (same sha, signature verified, author login and e-mail, committer web-flow) plus the
 * fixed account id, all from one API answer. `env: {}` pins the API host to api.github.com.
 * The author comes from an address in the commit header, and GitHub's docs do not say whose address a
 * squash merge gets. So the PR lookup must confirm who opened the PR (noDependabotPr).
 */
export async function dependabotFindings(sha, { repo, token, fetchImpl = fetch } = {}) {
  let body;
  const fetchFn = async (url, opts) => {
    const res = await fetchImpl(url, opts);
    return { ok: res.ok, status: res.status, json: async () => (body = await res.json()) };
  };
  const out = await apiFindings(sha, { repo, token, env: {}, fetchFn });
  if (!out.length && body?.author?.id !== DEPENDABOT_ID) {
    out.push(`${sha.slice(0, 10)}: dependabot exemption: author account id is not Dependabot's`);
  }
  if (out.length) return out;
  const no = (why) => [`${sha.slice(0, 10)}: dependabot exemption: ${why}`];
  try {
    const why = await noDependabotPr(sha, { repo, token, fetchImpl });
    return why ? no(why) : [];
  } catch (e) {
    return no(`PR lookup failed (${e.message})`);
  }
}

/** Findings for the commits of a push to the base branch (order: see the header). */
export async function checkCommits(commits, { patterns, denylist, prFor, dependabotFor }) {
  const findings = [];
  for (const c of commits) {
    const id = c.sha.slice(0, 10);
    if (!emailAllowed(c.committer, patterns)) findings.push(`${id}: committer e-mail not on the CHnet allowlist`);
    if (emailAllowed(c.author, patterns)) continue; // 1
    if (isDependabotCommit(c)) {
      findings.push(...(await dependabotFor(c.sha))); // 1b
      continue;
    }
    const pr = c.committer === GITHUB_MERGER ? await prFor(c.sha) : null;
    if (pr === null) {
      findings.push(`${id}: author e-mail not on the CHnet allowlist`); // 3
    } else if (denylist === null) {
      findings.push(`${id}: merged PR ${pr}: denylist secret missing, fail closed`); // 2
    } else if (domainDenied(c.author, denylist)) {
      findings.push(`${id}: merged PR ${pr}: author denylist match`); // 2
    }
  }
  return findings;
}

export async function main(env = process.env, { run = git, prFor, dependabotFor, log = console } = {}) {
  const { BEFORE_SHA, HEAD_SHA, GITHUB_REPOSITORY, GITHUB_TOKEN } = env;
  if (!HEAD_SHA || (!prFor && !(GITHUB_REPOSITORY && GITHUB_TOKEN))) {
    log.error('usage: HEAD_SHA, BEFORE_SHA, GITHUB_REPOSITORY, GITHUB_TOKEN must be set');
    return 2;
  }
  const api = { repo: GITHUB_REPOSITORY, token: GITHUB_TOKEN };
  const commits = commitsOf(
    pushRevArgs(BEFORE_SHA, HEAD_SHA, (sha) => knownCommit(sha, run)),
    run
  );
  let findings;
  try {
    findings = await checkCommits(commits, {
      patterns: readList(emailsFile()),
      denylist: parseDenylist(env.AUTHOR_DOMAIN_DENYLIST),
      prFor: prFor ?? ((sha) => mergedPrFor(sha, api)),
      dependabotFor: dependabotFor ?? ((sha) => dependabotFindings(sha, api)),
    });
  } catch (e) {
    log.error(`CHnet main identity check FAILED: ${e.message}`);
    return 1;
  }
  if (findings.length) {
    log.error(`CHnet main identity check FAILED:\n  - ${findings.join('\n  - ')}`);
    return 1;
  }
  log.log(`CHnet main identity ok (${commits.length} commit(s) checked)`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
