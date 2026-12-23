// Offline tests of the docs check: a temp tree on disk, git is a fake runner.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { check, globRe, links, ARC42, REQUIRED } from '../docs-check/docs-check.mjs';
import { makeTmp, removeTmp } from './lib/tmp.mjs';

const REV = 'a'.repeat(40);
let base;
let n = 0;

before(() => {
  base = makeTmp('chnet-ci-docs-');
});
after(() => {
  // guarded: only inside TMPDIR; CHNET_TEST_KEEP_TMP=1 keeps it
  removeTmp(base);
});

function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

/** A complete docs tree; `over` maps path to text (null = leave the file out). */
function tree(over = {}) {
  const root = join(base, `t${++n}`);
  const files = {
    'docs/.golive.json': JSON.stringify({ schema: 'chnet-golive/1', reviewed_commit: REV, pages: [], no_change_reason: '' }),
    ...Object.fromEntries(REQUIRED.map((p) => [p, '# page\n\nSee [ops](../operations/README.md).\n'])),
    ...Object.fromEntries(ARC42.map((c) => [`docs/architecture/${c}-chapter.md`, `# ${c}\n`])),
    ...over,
  };
  for (const [p, t] of Object.entries(files)) if (t !== null) put(root, p, t);
  return root;
}

const fakeGit = (changed, { ancestor = true } = {}) => (args) => {
  if (args[0] === 'merge-base') {
    if (!ancestor) throw new Error('not an ancestor');
    return '';
  }
  if (args[0] === 'diff') return changed.join('\n');
  throw new Error(`unexpected git ${args.join(' ')}`);
};

test('a reviewed candidate with only docs changes passes', () => {
  const r = check({ root: tree(), run: fakeGit(['docs/operations/README.md']) });
  assert.equal(r.status, 'pass', r.reason);
});

test('code changed after the review fails', () => {
  const r = check({ root: tree(), run: fakeGit(['docs/x.md', 'lib/stack.ts']) });
  assert.equal(r.status, 'fail');
  assert.match(r.reason, /code changed after the docs review: 1 path\(s\), first lib\/stack.ts/);
});

test('docs-exempt-paths: only exempt changes give skipped; exempt paths never count as late', () => {
  const root = tree();
  assert.equal(check({ root, exempt: ['data/**'], run: fakeGit(['data/2026/prices.json']) }).status, 'skipped');
  assert.equal(check({ root, exempt: ['data/**'], run: fakeGit(['data/a.json', 'docs/x.md']) }).status, 'pass');
  assert.equal(check({ root, exempt: ['data/**'], run: fakeGit(['data/a.json', 'src/x.mjs']) }).status, 'fail');
  assert.equal(check({ root, run: fakeGit(['data/a.json']) }).status, 'fail', 'no exempt list, no skip');
});

test('golive file: missing, not JSON, wrong schema, bad sha, not an ancestor', () => {
  assert.match(check({ root: tree({ 'docs/.golive.json': null }), run: fakeGit([]) }).reason, /missing/);
  assert.match(check({ root: tree({ 'docs/.golive.json': '{' }), run: fakeGit([]) }).reason, /not JSON/);
  assert.match(check({ root: tree({ 'docs/.golive.json': JSON.stringify({ schema: 'x', reviewed_commit: REV }) }), run: fakeGit([]) }).reason, /schema must be/);
  assert.match(check({ root: tree({ 'docs/.golive.json': JSON.stringify({ schema: 'chnet-golive/1', reviewed_commit: 'HEAD' }) }), run: fakeGit([]) }).reason, /40-hex/);
  assert.match(check({ root: tree(), run: fakeGit([], { ancestor: false }) }).reason, /not an ancestor/);
});

test('required pages and every arc42 chapter must exist', () => {
  const r = check({ root: tree({ 'docs/product/README.md': null, 'docs/architecture/07-chapter.md': null }), run: fakeGit([]) });
  assert.equal(r.status, 'fail');
  assert.ok(r.problems.includes('required page missing: docs/product/README.md'));
  assert.ok(r.problems.includes('arc42 chapter 07 missing in docs/architecture/'));
});

test('broken relative links fail; external, anchors and code are ignored', () => {
  const page = '[a](missing.md) [b](https://example.test/x) [c](#top) `[d](nope.md)`\n```\n[e](nope2.md)\n```\n[ref]: ../../outside.md\n';
  const r = check({ root: tree({ 'docs/development/README.md': page }), run: fakeGit([]) });
  assert.deepEqual(r.problems.sort(), ['broken link in docs/development/README.md: ../../outside.md', 'broken link in docs/development/README.md: missing.md']);
});

test('CDK stacks from cdk.out must be named in the architecture', () => {
  const manifest = JSON.stringify({
    artifacts: {
      'x-Site': { type: 'aws:cloudformation:stack', properties: { stackName: 'x-Site' } },
      'x-Api': { type: 'aws:cloudformation:stack' },
      tree: { type: 'cdk:tree' },
    },
  });
  const root = tree({ 'cdk.out/manifest.json': manifest, 'docs/architecture/05-chapter.md': '# 05\n\nx-Site serves the page.\n' });
  const r = check({ root, cdkOut: 'cdk.out', run: fakeGit([]) });
  assert.deepEqual(r.problems, ['stack x-Api not named in docs/architecture/']);
  assert.match(check({ root: tree(), cdkOut: 'cdk.out', run: fakeGit([]) }).reason, /manifest.json missing/);
});

test('globRe and links helpers', () => {
  assert.equal(globRe('data/**').test('data/a/b.json'), true);
  assert.equal(globRe('data/*.json').test('data/a/b.json'), false);
  assert.equal(globRe('**/x.md').test('x.md'), true);
  assert.deepEqual(links('[a](b.md "t") ![i](img/p.png) [m](mailto:x)'), ['b.md', 'img/p.png']);
});
