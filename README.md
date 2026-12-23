# chnet/ci

The shared CI building blocks of the CHnet repositories: one reusable quality gate, a go-live guard
for deploy jobs, a probe-first Sonar start, the commit identity check, the CVE step, a docs check,
a wiki publisher, and the templates and rulesets every project copies.

This repository holds **no** account ids, ARNs, host names or customer data. Every host, project key
and id is a caller input. Projects pin it by **full commit sha**, never by branch or tag.

No license is granted for this repository.

## Layout

| Path                              | What                                                                                           |
| --------------------------------- | ---------------------------------------------------------------------------------------------- |
| `.github/workflows/gate.yml`      | reusable gate, job `chnet gate`, modes `quick` and `full`                                      |
| `.github/actions/golive-guard/`   | node24 action: a deploy runs only for a tree with a green full gate                            |
| `.github/actions/sonar-ensure-up/` | composite action: probe first, start database + server, no fallback ids                       |
| `sonar/scan.sh`                   | used by the Sonar jobs of gate.yml only: probe, pinned scan, quality-gate wait; starts nothing |
| `.github/actions/wiki-publish/`   | publishes `docs/` to the GitHub wiki of the project                                            |
| `identity/`                       | commit identity check (allowlist of the project, Dependabot exception)                         |
| `cve/npm-audit-gate.mjs`          | CVE step: scans all dirs, then decides; exception list                                         |
| `docs-check/docs-check.mjs`       | docs gate: `docs/.golive.json`, required pages, arc42 chapters, links                          |
| `result/`                         | `record.mjs` (one check file), `assemble.mjs` (`gate-result.json`)                             |
| `tools/`                          | `tools.lock.json` (url + sha256 per tool), `run-tool.mjs`                                      |
| `templates/`, `rulesets/`         | docs skeleton (arc42), lint config, hooks; semgrep, gitleaks, zizmor                           |
| `examples/cve-exceptions.json`    | example of an exceptions file (placeholder ids)                                                |
| `test/`                           | offline tests (`node --test test/*.test.mjs`), `guard-mutants.sh`                              |

## The gate

```yaml
jobs:
  gate:
    permissions: { contents: read, pull-requests: read }
    uses: chnet/ci/.github/workflows/gate.yml@<40-hex sha> # chnet/ci <version>
    with:
      chnet-ci-sha: <the same 40-hex sha>
      mode: quick # PR; `full` for the release candidate
      checks: lint,test,build # npm scripts of the project; each must exist
      # or one command, with non-secret variables (KEY=value per line):
      # checks-command: npm run validate
      # checks-env: |
      #   PUBLIC_SITE_URL=https://example.test
      cve-runtime-dirs: '.,lambda/api'
      cve-tooling-dirs: 'website'
      # full mode with a Sonar project:
      # sonar-project: <key>
      # sonar-host: https://<host>          # literal in the caller file
      # sonar-environment: sonar            # see "Where the Sonar token lives"
    secrets:
      SONAR_TOKEN: ${{ secrets.SONAR_TOKEN }} # pass the NAME even when the value lives in the environment
```

- The check name is `gate / chnet gate`.
- **Report-only first:** `enforce` defaults to `false`. The job is then green unless a setup error
  happens. `gate-result.json` says `pass` when no blocking check failed (in both modes), and
  `report-only` when one failed. With `enforce: true` a blocking fail gives `fail` and makes the job
  red. The guard counts only `pass`, so a report-only run with a red check never allows a deploy.
- **Rights:** the caller job must grant `contents: read` and `pull-requests: read`; without the second,
  GitHub does not start the reusable workflow. No id-token, no AWS. The gate never starts the Sonar
  server (see below).
- **Synth:** `cdk-synth: true` runs `cdk-synth-command` (default `npm run cdk:synth`).
- **Timeout:** `timeout-minutes` (default 30) applies to the gate job and to the Sonar job, each on its
  own; a caller job can not set one on a reusable workflow. There is no npm cache, and the gate has
  steps of its own, so check a caller's value against its first real runs.
- Every input reaches a shell through `env:`, never through an expression inside `run:`.
- chnet/ci is checked out into `.chnet-ci/` (actions/checkout writes only inside the workspace) and
  moved to `$RUNNER_TEMP/chnet-ci` in the next step, before any command of the project. Linters,
  formatters and the Sonar scan of the project never see it; no ignore entry is needed.
- `chnet-ci-sha` must equal the sha in the `uses:` line. The gate checks that its own checkout is that
  sha, and the guard checks that the result sha is the `gate.yml` sha its run really used.
- `checks-env` is for non-secret values only (it is visible in the caller file and the log).
- **Pull requests from forks:** from `npm ci` on, code of the pull request runs in the gate job and can
  write to the check results and to `$CI_DIR`. A green gate on such a pull request is therefore no
  proof; read the diff before the merge. The go-live guard refuses gate runs of forks.
- **Runner:** in a repository that takes pull requests from forks, `runner` must not name a self-hosted
  runner.

| Check            | Mode | Blocking              | Notes                                                                                                                                                    |
| ---------------- | ---- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `identity`       | both | yes                   | see "Identity"                                                                                                                                           |
| `install`        | both | yes                   | `npm ci` when `install: true`                                                                                                                            |
| `npm-<name>`     | both | yes                   | each entry of `checks`; a missing script is a fail                                                                                                       |
| `checks-command` | both | yes                   | `checks-command`, with `checks-env` exported (keys checked, values not evaluated)                                                                        |
| `cve`            | both | yes                   | runtime high/critical with a fix blocks unless excepted; tooling report only; every `package-lock.json` (outside node_modules, .git, cdk.out) must be listed, else a setup error |
| `gitleaks`       | both | yes                   | from `tools.lock.json`; range base..head                                                                                                                 |
| `actionlint`     | both | yes                   | from `tools.lock.json`; the workflows of the project                                                                                                     |
| `zizmor`         | full | yes                   | from `tools.lock.json`                                                                                                                                   |
| `semgrep`        | full | yes                   | from `tools.lock.json`                                                                                                                                   |
| `sonar`          | full | yes                   | from the job `chnet sonar`; no `sonar-project` = skipped, not blocking; `sonar-waiver` = waived                                                          |
| `cdk-synth`      | full | yes                   | `cdk-synth: true`                                                                                                                                        |
| `checkov`        | full | `checkov: block` only | needs `cdk-synth`                                                                                                                                        |
| `knip`           | full | no                    | `knip: report`, the knip of the project                                                                                                                  |
| `docs-check`     | full | yes                   | `docs: true`; `docs-exempt-paths` (caller only) gives `skipped`, and has no effect while `docs: false`                                                   |

A required check without a result file counts as a fail, so a step that did not run can never pass.

**Tools:** every tool comes from `tools/tools.lock.json` and must match its sha256 before it runs.
A tool without a url or a sha256 is not run, and its check fails as `unpinned`.

**Result:** artifact `chnet-gate-<tree>` with `gate-result.json`, schema `chnet-gate/1`:
`repository, run_id, run_attempt, event, commit, tree, mode, enforce, result, chnet_ci_sha, checks[],
sonar{project,status,quality_gate,reason}, docs{status,reviewed_commit}, started, ended`. The tree is
the tree of the checked-out commit; on `pull_request` that is the merge ref, so it is the tree that
`main` gets after a squash merge of an up-to-date branch.

## Where the Sonar token lives

Sonar runs in its own job `chnet sonar` inside gate.yml (full mode, `sonar-project` set, no waiver).
There are two variants, chosen by `sonar-environment`:

- **`sonar-environment: sonar` (recommended):** the Sonar job sets `environment: sonar`. That is the
  environment of the **caller** repository, because the run belongs to the caller. GitHub Docs (reusing
  workflows): "To use an environment secret in a reusable workflow, set `environment` on the job in the
  reusable workflow." and "If an environment secret has the same name as a repository or organization
  secret, the environment secret takes precedence." A caller job can **not** set `environment:` itself
  ("The job that calls the reusable workflow can't use the `environment` keyword.").
- **`sonar-environment` empty:** no environment; `SONAR_TOKEN` is a repo secret of the caller.

In both variants the caller must pass the secret **by name** (`secrets: SONAR_TOKEN: ${{
secrets.SONAR_TOKEN }}`). The docs warn: "If the caller workflow doesn't pass an environment secret,
the secret resolves to an empty string in the reusable workflow. The workflow run doesn't show an
error." The Sonar job therefore fails on an empty token with a named reason.

Only the Sonar job carries the environment, so quick PR gates never touch it. The environment's
protection rules (deployment branches) must allow the branches the full gate runs on.

**Starting the server:** the gate never starts it and has no id-token. The server must be UP before the
gate, for example through a caller job that runs `sonar-ensure-up` first. That action needs, for the
server and for the database, either the id or the path of an SSM parameter that holds it. A
server that is not UP gives `sonar` fail with the reason "start it first".

## The go-live guard

```yaml
jobs:
  golive-guard:
    runs-on: ubuntu-latest
    permissions: { contents: read, actions: read }
    steps:
      - uses: chnet/ci/.github/actions/golive-guard@<40-hex sha>
        with:
          mode: report-only # enforce when the gate is enforced
          commit: ${{ github.sha }}
          chnet-ci-shas: <40-hex>,<40-hex> # the chnet/ci shas whose gate.yml counts
          branches: release/next,hotfix/next
          token: ${{ github.token }}
  deploy:
    needs: golive-guard
```

The guard needs no checkout. It finds the artifact of the deploy tree and refuses it unless every check
holds. Each check is one line tagged `// G:<id>` in `guard.mjs`, and `test/guard-mutants.sh` proves that
removing any one of them makes the tests fail.

- the run is green, came from `gate-workflow` in the same repo (no fork), and used an allowed event
  (`schedule` never counts);
- the head branch is in `branches`; a `pull_request` run also needs base `main`;
- the run is not older than `max-age-days`;
- the run used a pinned chnet/ci `gate.yml`, and the result names the same chnet/ci sha;
- the caller gate file at the run head equals the one at the deploy commit;
- the result has the right schema, repo, tree, run id and mode, says `pass`, and its Sonar status is
  `pass`. A waived Sonar counts only with `allow-sonar-waiver: true`, a skipped one (no Sonar project)
  only with `require-sonar: false`.

An API error, a broken zip or a setup error never passes. `wait-seconds` polls every 30 s.

## CVE step and exceptions

`cve/npm-audit-gate.mjs` runs `npm audit --json` in **every** listed directory first and decides only
at the end, so a failing directory never hides the next one. Runtime dirs use `--omit=dev`. A
high/critical finding with an available fix blocks, unless a valid exception covers every advisory of
that package. A runtime directory whose scan fails blocks too. Tooling dirs are reported and never block.

`.github/cve-exceptions.json` in the project:

```json
{
  "schema": "chnet-cve-exceptions/1",
  "exceptions": [
    { "id": "GHSA-....-....-....", "reason": "why it is acceptable for now", "expires": "YYYY-MM-DD", "dirs": ["lambda/api"] }
  ]
}
```

- `reason` (at least 10 characters) and `expires` are required.
- `expires` may be at most 366 days ahead.
- An expired exception covers nothing and is reported.
- `dirs` is optional and defaults to all dirs.
- A malformed file is a setup error.
- Every new entry goes through a PR.

## Identity

`identity/check-commit-identity.mjs` takes these forms:

- `--range <base>..<head> [--branch <name> --actor <login>]` in CI;
- `--range <base>..<head> --tag <object>` for a tag push;
- `--pre-push <remote> <url>` in the hook.

The allowlist is a file of the project (`CHNET_EMAILS_FILE`, default
`config/chnet-commit-emails.txt`). A `*` in the allowlist never spans `@` or whitespace.

The Dependabot exception applies only with `--branch` and `--actor`, and it needs `GITHUB_REPOSITORY`
and `GITHUB_TOKEN`, because the GitHub API confirms each commit. Standalone lockfile dirs come from
`CHNET_STANDALONE_LOCK_DIRS`.

In the gate:

- a pull request of a fork is `skipped`; its merge is checked on the push to `base-ref`;
- a push to `base-ref` runs `identity/check-main-identity.mjs`. A Dependabot commit passes when the API
  confirms its signature, web-flow and a merged PR of the same repo that Dependabot opened. Any other
  outside author passes only as the GitHub squash merge of a merged PR, and only when the caller sets
  `AUTHOR_DOMAIN_DENYLIST` (comma list of author domains that the project does not accept) and the
  author's domain is not in it. Merge fork PRs by squash only;
- on a tag push the tagger is checked too;
- lists of the API are read to their end; an empty list, a list that is too long or an API error fails.
  If GitHub has not listed a PR yet right after its merge, a rerun is needed.

## Docs check

`docs/.golive.json` = `{ "schema": "chnet-golive/1", "reviewed_commit": "<40-hex>", "pages": [],
"no_change_reason": "" }`, written by whoever reviewed the docs. The check fails when:

- code changed after `reviewed_commit` outside `docs/` and outside `docs-exempt-paths`;
- `docs/operations/README.md`, `docs/development/README.md` or `docs/product/README.md` is missing;
- an arc42 chapter `docs/architecture/NN-*.md` is missing;
- a relative link is broken;
- a CDK stack from `cdk.out` is not named in `docs/architecture/`.

A candidate that changes only exempt paths gives `skipped`, which counts as a pass. `docs` defaults to
`false`: callers turn it on once the pages exist.

## Tests

All tests run offline (no network, no AWS, no GitHub):

```bash
node --test test/*.test.mjs
bash test/guard-mutants.sh <new empty folder> [node]
```

`CHNET_TEST_KEEP_TMP=1` keeps the temp trees of the tests, so that they can be removed by hand.
