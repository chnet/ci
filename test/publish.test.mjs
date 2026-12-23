// Offline tests for .github/actions/wiki-publish/publish.mjs (node:test).
// Temp trees live under TMPDIR and are removed in after() through the guard of test/lib/tmp.mjs.

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeTmp, removeTmp } from './lib/tmp.mjs';

import {
  pageName,
  rewriteLinks,
  buildTargets,
  buildSidebar,
  buildFooter,
  plan,
  parseArgs,
  main,
} from '../.github/actions/wiki-publish/publish.mjs';

const SCRIPT = path.join(import.meta.dirname, '..', '.github', 'actions', 'wiki-publish', 'publish.mjs');
const SHA = '0123456789abcdef0123456789abcdef01234567';

let ROOT;

before(() => {
  const tmp = process.env.TMPDIR;
  assert.ok(tmp, 'TMPDIR must be set');
  ROOT = makeTmp('wiki-publish-test-');
  assert.ok(fs.realpathSync(ROOT).startsWith(fs.realpathSync(tmp)), 'temp root must be under TMPDIR');
});

after(() => {
  // guarded: only inside TMPDIR; CHNET_TEST_KEEP_TMP=1 keeps it
  if (ROOT) removeTmp(ROOT);
});

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function listTree(dir, prefix = '') {
  const out = [];
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!prefix && item.name === '.git') continue;
    const rel = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isDirectory()) out.push(...listTree(path.join(dir, item.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

function capture() {
  const out = [];
  const err = [];
  return { io: { out: (s) => out.push(s), err: (s) => err.push(s) }, out, err };
}

function makeWiki(dir) {
  write(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/master\n');
  write(path.join(dir, 'Old-page.md'), '# stale\n');
  write(path.join(dir, 'images', 'old.png'), 'old');
  write(path.join(dir, 'stale', 'deep', 'x.md'), 'stale');
}

const TARGETS = buildTargets([
  'README.md',
  'operations/README.md',
  'operations/runbook.md',
  'development/setup.md',
  'architecture/diagram.drawio.svg',
  'images/flow.png',
  'data.csv',
  '.hidden.md',
]);

describe('pageName', () => {
  test('folder file becomes folder-file', () => {
    assert.equal(pageName('operations/runbook.md'), 'operations-runbook');
  });
  test('README in a folder becomes the folder name', () => {
    assert.equal(pageName('operations/README.md'), 'operations');
    assert.equal(pageName('a/b/readme.md'), 'a-b');
  });
  test('docs/README.md becomes Home', () => {
    assert.equal(pageName('README.md'), 'Home');
  });
  test('top-level and deep files', () => {
    assert.equal(pageName('notes.md'), 'notes');
    assert.equal(pageName('a/b/c.md'), 'a-b-c');
    assert.equal(pageName('./x/My Page.md'), 'x-My-Page');
  });
  test('non-Markdown throws', () => {
    assert.throws(() => pageName('img.png'), /not a Markdown file/);
  });
});

describe('rewriteLinks', () => {
  test('link to another docs page becomes the page name', () => {
    const r = rewriteLinks('See [setup](../development/setup.md).', 'operations/runbook.md', TARGETS);
    assert.equal(r.text, 'See [setup](development-setup).');
    assert.deepEqual(r.broken, []);
  });
  test('anchor is kept', () => {
    const r = rewriteLinks('[x](operations/runbook.md#restart-steps)', 'README.md', TARGETS);
    assert.equal(r.text, '[x](operations-runbook#restart-steps)');
  });
  test('README and folder links', () => {
    const r = rewriteLinks('[h](../README.md) [o](./) [o2](../operations/)', 'operations/runbook.md', TARGETS);
    assert.equal(r.text, '[h](Home) [o](operations) [o2](operations)');
  });
  test('image link becomes images/...', () => {
    const r = rewriteLinks('![f](../images/flow.png "Flow")', 'operations/runbook.md', TARGETS);
    assert.equal(r.text, '![f](images/images/flow.png "Flow")');
    const d = rewriteLinks('<img src="diagram.drawio.svg" width="400">', 'architecture/x.md', TARGETS);
    assert.equal(d.text, '<img src="images/architecture/diagram.drawio.svg" width="400">');
  });
  test('external URLs and anchor-only links stay', () => {
    const md = '[a](https://example.org/x.md) [m](mailto:someone) [s](#section) [p](//example.org/y)';
    const r = rewriteLinks(md, 'README.md', TARGETS);
    assert.equal(r.text, md);
    assert.deepEqual(r.broken, []);
  });
  test('missing file is reported and left unchanged', () => {
    const r = rewriteLinks('[m](missing.md) [c](data.csv) [h](.hidden.md)', 'README.md', TARGETS);
    assert.equal(r.text, '[m](missing.md) [c](data.csv) [h](.hidden.md)');
    assert.equal(r.broken.length, 3);
    assert.ok(r.broken.every((b) => b.reason === 'no such Markdown page or image in docs/'));
  });
  test('link leaving docs/ is reported', () => {
    const r = rewriteLinks('[s](../../src/app.ts) [t](../lib/x.md)', 'operations/runbook.md', TARGETS);
    assert.deepEqual(r.broken.map((b) => [b.target, b.reason]), [
      ['../../src/app.ts', 'leaves docs/'],
      ['../lib/x.md', 'no such Markdown page or image in docs/'],
    ]);
    const top = rewriteLinks('[up](../x.md) [abs](/etc/x.md)', 'README.md', TARGETS);
    assert.deepEqual(top.broken.map((b) => b.reason), ['leaves docs/', 'absolute path; use a path relative to the file']);
  });
  test('reference definitions are rewritten, footnotes are not', () => {
    const md = '[r]: operations/runbook.md#a "T"\n[^1]: some note\n';
    const r = rewriteLinks(md, 'README.md', TARGETS);
    assert.equal(r.text, '[r]: operations-runbook#a "T"\n[^1]: some note\n');
    assert.deepEqual(r.broken, []);
  });
  test('code blocks and inline code are not touched', () => {
    const md = '```\n[x](missing.md)\n```\n`[y](missing.md)` and [z](development/setup.md)\n~~~md\n![i](nope.png)\n~~~\n';
    const r = rewriteLinks(md, 'README.md', TARGETS);
    assert.equal(r.text, md.replace('(development/setup.md)', '(development-setup)'));
    assert.deepEqual(r.broken, []);
  });
});

describe('buildSidebar', () => {
  test('groups in fixed order, sorted by path, Other last', () => {
    const pages = [
      { rel: 'zeta.md', name: 'zeta', title: 'Zeta' },
      { rel: 'architecture/overview.md', name: 'architecture-overview', title: 'Overview' },
      { rel: 'product/roadmap.md', name: 'product-roadmap', title: 'Roadmap' },
      { rel: 'operations/runbook.md', name: 'operations-runbook', title: 'Runbook' },
      { rel: 'development/setup.md', name: 'development-setup', title: 'Setup' },
      { rel: 'operations/alerts.md', name: 'operations-alerts', title: 'Alerts' },
      { rel: 'README.md', name: 'Home', title: 'Docs' },
      { rel: 'misc/a.md', name: 'misc-a' },
    ];
    const s = buildSidebar(pages);
    const order = ['**[Home](Home)**', '### Operations', '### Development', '### Product', '### Architecture', '### Other'];
    const idx = order.map((h) => s.indexOf(h));
    assert.ok(idx.every((i) => i >= 0), s);
    assert.deepEqual([...idx].sort((a, b) => a - b), idx);
    assert.ok(s.indexOf('(operations-alerts)') < s.indexOf('(operations-runbook)'));
    assert.ok(s.indexOf('(misc-a)') < s.indexOf('(zeta)'));
    assert.ok(s.includes('- [Alerts](operations-alerts)'));
    assert.ok(s.includes('- [misc-a](misc-a)'));
  });
  test('empty groups are left out', () => {
    const s = buildSidebar([{ rel: 'product/x.md', name: 'product-x', title: 'X' }]);
    assert.equal(s, '### Product\n\n- [X](product-x)\n');
  });
});

describe('plan', () => {
  test('pure plan: writes, copies, skipped', () => {
    const p = plan(
      [
        { rel: 'README.md', content: '# Home\n[r](operations/runbook.md)\n' },
        { rel: 'operations/runbook.md', content: '# Runbook\n' },
        { rel: 'images/a.png' },
        { rel: '.golive.json' },
        { rel: 'notes.txt' },
      ],
      SHA,
    );
    assert.deepEqual(p.writes.map((w) => w.path), ['Home.md', 'operations-runbook.md', '_Sidebar.md', '_Footer.md']);
    assert.equal(p.writes[0].content, '# Home\n[r](operations-runbook)\n');
    assert.deepEqual(p.copies, [{ from: 'images/a.png', to: 'images/images/a.png' }]);
    assert.deepEqual(p.skipped.map((s) => s.rel), ['.golive.json', 'notes.txt']);
    assert.deepEqual(p.conflicts, []);
  });
  test('name conflicts are reported', () => {
    const p = plan(
      [
        { rel: 'operations.md', content: 'a' },
        { rel: 'operations/README.md', content: 'b' },
        { rel: 'Home.md', content: 'c' },
        { rel: 'README.md', content: 'd' },
        { rel: '_Sidebar.md', content: 'e' },
      ],
      SHA,
    );
    assert.equal(p.conflicts.length, 3);
  });
});

describe('parseArgs', () => {
  test('valid and invalid arguments', () => {
    const a = parseArgs(['--docs', 'd', '--wiki', 'w', '--commit', SHA, '--allow-broken']);
    assert.equal(a.allowBroken, true);
    assert.throws(() => parseArgs(['--docs', 'd', '--wiki', 'w']), /--commit is required/);
    assert.throws(() => parseArgs(['--docs', 'd', '--wiki', 'w', '--commit', 'main; rm']), /commit sha/);
    assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
  });
});

describe('CLI on a temp tree', () => {
  let docs;
  let wiki;
  let run;

  before(() => {
    const base = path.join(ROOT, 'full');
    docs = path.join(base, 'docs');
    wiki = path.join(base, 'wiki');
    write(path.join(docs, 'README.md'),
      '# Docs\n\nSee [runbook](operations/runbook.md#restart) and [setup](development/setup.md).\n\n![arch](architecture/diagram.drawio.svg)\n');
    write(path.join(docs, 'operations', 'README.md'), '# Operations\n\nBack to [home](../README.md). [Runbook](runbook.md).\n');
    write(path.join(docs, 'operations', 'runbook.md'),
      '# Runbook\n\n## Restart\n\nSee [the guide](https://example.org/guide) and [above](#restart).\n\n![flow](../images/flow.png)\n');
    write(path.join(docs, 'development', 'setup.md'), '# Setup\n\n[Ops](../operations/)\n\n```\n[not a link](missing.md)\n```\n');
    write(path.join(docs, 'product', 'roadmap.md'), '# Roadmap\n');
    write(path.join(docs, 'architecture', 'overview.md'), '# Overview\n\n<img src="diagram.drawio.svg" width="400">\n');
    write(path.join(docs, 'architecture', 'diagram.drawio.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    write(path.join(docs, 'images', 'flow.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    write(path.join(docs, 'images', 'photo.jpg'), Buffer.from([0xff, 0xd8]));
    write(path.join(docs, 'notes.md'), '# Notes\n');
    write(path.join(docs, '.golive.json'), '{"x":1}');
    write(path.join(docs, '.hidden.md'), '# hidden\n');
    write(path.join(docs, '.drafts', 'draft.md'), '# draft\n');
    write(path.join(docs, 'data.csv'), 'a,b\n');
    write(path.join(base, 'outside.md'), '# outside docs\n');
    fs.symlinkSync(path.join(base, 'outside.md'), path.join(docs, 'linked.md'));
    makeWiki(wiki);
    run = capture();
    run.code = main(['--docs', docs, '--wiki', wiki, '--commit', SHA], run.io);
  });

  test('exit 0', () => {
    assert.equal(run.code, 0, run.err.join('\n'));
  });

  test('exact wiki file list; stale pages removed; .git kept', () => {
    assert.deepEqual(listTree(wiki), [
      'Home.md',
      '_Footer.md',
      '_Sidebar.md',
      'architecture-overview.md',
      'development-setup.md',
      'images/architecture/diagram.drawio.svg',
      'images/images/flow.png',
      'images/images/photo.jpg',
      'notes.md',
      'operations-runbook.md',
      'operations.md',
      'product-roadmap.md',
    ]);
    assert.ok(fs.existsSync(path.join(wiki, '.git', 'HEAD')));
    assert.ok(!fs.existsSync(path.join(wiki, 'Old-page.md')));
    assert.ok(!fs.existsSync(path.join(wiki, 'stale')));
  });

  test('hidden files, .golive.json and symlinks are skipped', () => {
    const outText = run.out.join('\n');
    assert.match(outText, /skipped: \.golive\.json \(hidden file\)/);
    assert.match(outText, /skipped: \.hidden\.md \(hidden file\)/);
    assert.match(outText, /skipped: \.drafts \(hidden file\)/);
    assert.match(outText, /skipped: linked\.md \(symbolic link\)/);
    assert.match(outText, /skipped: data\.csv \(not Markdown or a supported image\)/);
  });

  test('links rewritten in the pages', () => {
    const read = (f) => fs.readFileSync(path.join(wiki, f), 'utf8');
    const home = read('Home.md');
    assert.match(home, /\[runbook\]\(operations-runbook#restart\)/);
    assert.match(home, /\[setup\]\(development-setup\)/);
    assert.match(home, /!\[arch\]\(images\/architecture\/diagram\.drawio\.svg\)/);
    assert.match(read('operations.md'), /\[home\]\(Home\)\. \[Runbook\]\(operations-runbook\)/);
    const runbook = read('operations-runbook.md');
    assert.match(runbook, /\[the guide\]\(https:\/\/example\.org\/guide\)/);
    assert.match(runbook, /\[above\]\(#restart\)/);
    assert.match(runbook, /!\[flow\]\(images\/images\/flow\.png\)/);
    assert.match(read('development-setup.md'), /\[Ops\]\(operations\)\n\n```\n\[not a link\]\(missing\.md\)\n```/);
    assert.match(read('architecture-overview.md'), /<img src="images\/architecture\/diagram\.drawio\.svg"/);
    assert.deepEqual(fs.readFileSync(path.join(wiki, 'images', 'images', 'flow.png')), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  test('sidebar and footer', () => {
    const sidebar = fs.readFileSync(path.join(wiki, '_Sidebar.md'), 'utf8');
    const heads = ['### Operations', '### Development', '### Product', '### Architecture', '### Other'].map((h) => sidebar.indexOf(h));
    assert.ok(heads.every((i) => i >= 0), sidebar);
    assert.deepEqual([...heads].sort((a, b) => a - b), heads);
    assert.ok(sidebar.indexOf('(operations)') < sidebar.indexOf('(operations-runbook)'));
    assert.ok(sidebar.includes('- [Notes](notes)'));
    assert.equal(fs.readFileSync(path.join(wiki, '_Footer.md'), 'utf8'), buildFooter(SHA));
    assert.equal(buildFooter(SHA), `Generated from docs/ at ${SHA}. Edits in the wiki are overwritten.\n`);
  });

  test('second run with an unchanged tree gives the same files', () => {
    const again = capture();
    assert.equal(main(['--docs', docs, '--wiki', wiki, '--commit', SHA], again.io), 0);
    assert.equal(listTree(wiki).length, 12);
  });
});

describe('CLI broken links and usage', () => {
  let docs;
  let wiki;

  before(() => {
    const base = path.join(ROOT, 'broken');
    docs = path.join(base, 'docs');
    wiki = path.join(base, 'wiki');
    write(path.join(docs, 'README.md'), '# Home\n\n[out](../secret.md) [gone](missing.md)\n');
    makeWiki(wiki);
  });

  test('broken links: exit 1 and the wiki is not changed', () => {
    const run = capture();
    assert.equal(main(['--docs', docs, '--wiki', wiki, '--commit', SHA], run.io), 1);
    const errText = run.err.join('\n');
    assert.match(errText, /broken link: README\.md -> \.\.\/secret\.md \(leaves docs\/\)/);
    assert.match(errText, /broken link: README\.md -> missing\.md \(no such Markdown page or image in docs\/\)/);
    assert.ok(fs.existsSync(path.join(wiki, 'Old-page.md')));
    assert.ok(!fs.existsSync(path.join(wiki, 'Home.md')));
  });

  test('--allow-broken publishes and keeps the broken links as they are', () => {
    const run = capture();
    assert.equal(main(['--docs', docs, '--wiki', wiki, '--commit', SHA, '--allow-broken'], run.io), 0);
    assert.equal(fs.readFileSync(path.join(wiki, 'Home.md'), 'utf8'), '# Home\n\n[out](../secret.md) [gone](missing.md)\n');
    assert.ok(!fs.existsSync(path.join(wiki, 'Old-page.md')));
  });

  test('no Markdown in docs: exit 1, wiki not changed', () => {
    const base = path.join(ROOT, 'empty');
    write(path.join(base, 'docs', 'a.png'), 'x');
    makeWiki(path.join(base, 'wiki'));
    const run = capture();
    assert.equal(main(['--docs', path.join(base, 'docs'), '--wiki', path.join(base, 'wiki'), '--commit', SHA], run.io), 1);
    assert.ok(fs.existsSync(path.join(base, 'wiki', 'Old-page.md')));
  });

  test('usage errors give exit 2', () => {
    const noGit = path.join(ROOT, 'nogit');
    fs.mkdirSync(noGit, { recursive: true });
    const cases = [
      [],
      ['--docs', docs, '--wiki', wiki],
      ['--docs', docs, '--wiki', wiki, '--commit', 'HEAD'],
      ['--docs', path.join(ROOT, 'does-not-exist'), '--wiki', wiki, '--commit', SHA],
      ['--docs', docs, '--wiki', noGit, '--commit', SHA],
      ['--docs', docs, '--wiki', docs, '--commit', SHA],
    ];
    for (const argv of cases) {
      const run = capture();
      assert.equal(main(argv, run.io), 2, argv.join(' '));
    }
  });

  test('real process exit codes', () => {
    const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
    const usage = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8' });
    assert.equal(usage.status, 2, usage.stderr);
    assert.match(usage.stderr, /usage: node publish\.mjs/);
    const ok = spawnSync(process.execPath, [SCRIPT, '--docs', docs, '--wiki', wiki, '--commit', SHA, '--allow-broken'], { env, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    const bad = spawnSync(process.execPath, [SCRIPT, '--docs', docs, '--wiki', wiki, '--commit', SHA], { env, encoding: 'utf8' });
    assert.equal(bad.status, 1, bad.stderr);
  });
});
