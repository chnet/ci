// main.mjs — entry point of the golive-guard action: inputs from INPUT_* env, the GitHub REST API
// with the job token, outputs to GITHUB_OUTPUT. The token is never printed.
import { appendFileSync } from 'node:fs';
import { guard } from './guard.mjs';

const INPUTS = [
  'mode',
  'commit',
  'gate-workflow',
  'chnet-ci-shas',
  'events',
  'branches',
  'wait-seconds',
  'max-age-days',
  'require-mode',
  'require-sonar',
  'allow-sonar-waiver',
];

/** Inputs from INPUT_* env. An unset variable (local runs, tests) leaves the key out (guard default). */
export function readInputs(env = process.env) {
  const raw = { repository: env.GITHUB_REPOSITORY };
  for (const name of INPUTS) {
    const v = env[`INPUT_${name.toUpperCase()}`];
    if (v !== undefined && v !== '') raw[name] = v;
  }
  return raw;
}

/**
 * Inputs whose INPUT_* variable is set to an empty string. The runner fills
 * every declared input with its action.yml default, and every input of this action has a non-empty
 * default or is required, so an empty value only arrives when the caller wrote it (`mode: ''`). That
 * is a setup error in every mode, never a silent fallback (an empty `mode` would run report-only
 * under enforce).
 */
export function emptyInputs(env = process.env) {
  return INPUTS.filter((name) => env[`INPUT_${name.toUpperCase()}`] === '');
}

export function makeApi(token, base = process.env.GITHUB_API_URL || 'https://api.github.com', fetchFn = fetch) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  async function get(path) {
    const res = await fetchFn(`${base}${path}`, { headers, redirect: 'follow' });
    if (!res.ok) throw new Error(`GET ${path.split('?')[0]} answered ${res.status}`);
    return res;
  }
  return {
    json: async (path) => (await get(path)).json(),
    bytes: async (path) => Buffer.from(await (await get(path)).arrayBuffer()),
  };
}

/**
 * The whole action run: inputs from `env`, the guard, outputs and the log line. Returns the result;
 * the caller sets the exit code. `deps.api` replaces the REST client (tests only).
 */
export async function run(env = process.env, deps = {}) {
  const token = env.INPUT_TOKEN ?? '';
  const raw = readInputs(env);
  const empty = emptyInputs(env);
  const setup = (reason) => ({ status: 'fail', tree: '', runId: 0, reason, exit: 1 });
  let result;
  if (empty.length) result = setup(`setup: empty value for ${empty.join(', ')}`);
  else if (!token) result = setup('setup: no token');
  else {
    result = await guard(raw, {
      api: deps.api ?? makeApi(token, env.GITHUB_API_URL || undefined),
      now: deps.now ?? (() => Date.now()),
      sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    });
  }
  const line = (k, v) => `${k}=${String(v).replace(/[\r\n]/g, ' ')}\n`;
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, line('status', result.status) + line('tree', result.tree) + line('gate-run-id', result.runId) + line('reason', result.reason));
  }
  const tag = result.status === 'pass' ? 'notice' : result.status === 'warn' ? 'warning' : 'error';
  console.log(`::${tag} title=golive-guard ${result.status}::${result.reason}`);
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = (await run()).exit;
