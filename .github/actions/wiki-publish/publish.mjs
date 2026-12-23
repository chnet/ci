// wiki-publish: copy the Markdown pages and images of a docs/ folder into a
// checkout of the repository's GitHub wiki.
//
//   node publish.mjs --docs <dir> --wiki <dir> --commit <sha> [--allow-broken]
//
// Exit codes: 0 = published, 1 = broken links, name conflicts or an error
// (the wiki checkout is not changed), 2 = usage error.
//
// docs/ is the only source. Everything in the wiki checkout except its .git
// is removed before the new pages are written. Node built-ins only.

import fs from 'node:fs';
import path from 'node:path';

const posix = path.posix;

export const USAGE =
  'usage: node publish.mjs --docs <dir> --wiki <dir> --commit <sha> [--allow-broken]';

// '.drawio.svg' is covered by '.svg'.
export const IMAGE_EXTENSIONS = ['.png', '.svg', '.jpg', '.drawio.svg'];

// Sidebar groups, in this order; everything else goes to 'Other'.
export const GROUPS = [
  ['operations', 'Operations'],
  ['development', 'Development'],
  ['product', 'Product'],
  ['architecture', 'Architecture'],
];
export const OTHER_GROUP = 'Other';

export const SIDEBAR_FILE = '_Sidebar.md';
export const FOOTER_FILE = '_Footer.md';
const GENERATED_FILES = [SIDEBAR_FILE, FOOTER_FILE, '_Header.md'];

const COMMIT_RE = /^[0-9a-f]{7,64}$/i;

export class UsageError extends Error {}

// ---------------------------------------------------------------- paths ---

function normalizeRel(rel) {
  return String(rel).replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

export function isMarkdown(rel) {
  return normalizeRel(rel).toLowerCase().endsWith('.md');
}

export function isImage(rel) {
  const lower = normalizeRel(rel).toLowerCase();
  return IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

// Hidden = any path segment starts with a dot. docs/.golive.json is hidden
// and is also named here so the rule stays explicit.
export function isExcluded(rel) {
  const r = normalizeRel(rel);
  if (r === '.golive.json') return true;
  return r.split('/').some((segment) => segment.startsWith('.'));
}

function isReadme(fileName) {
  return fileName.toLowerCase() === 'readme.md';
}

// Wiki page name (without '.md') for a Markdown path relative to docs/.
//   operations/runbook.md -> operations-runbook
//   operations/README.md  -> operations
//   README.md             -> Home
export function pageName(rel) {
  const r = normalizeRel(rel);
  if (!isMarkdown(r)) throw new Error(`not a Markdown file: ${r}`);
  const parts = r.split('/');
  const last = parts.pop();
  if (!isReadme(last)) parts.push(last.slice(0, -'.md'.length));
  if (parts.length === 0) return 'Home';
  return parts.join('-').replace(/\s+/g, '-');
}

export function imagePath(rel) {
  return `images/${normalizeRel(rel)}`;
}

function encodePath(p) {
  return encodeURI(p);
}

// Map of docs-relative path -> { kind: 'page' | 'image', link }.
export function buildTargets(rels) {
  const targets = new Map();
  for (const raw of rels) {
    const rel = normalizeRel(raw);
    if (isExcluded(rel)) continue;
    if (isMarkdown(rel)) targets.set(rel, { kind: 'page', link: pageName(rel) });
    else if (isImage(rel)) targets.set(rel, { kind: 'image', link: imagePath(rel) });
  }
  return targets;
}

function findFolderReadme(dir, targets) {
  const wanted = (dir ? `${dir}/` : '') + 'readme.md';
  for (const [rel, target] of targets) {
    if (rel.toLowerCase() === wanted && target.kind === 'page') return target;
  }
  return undefined;
}

// Decide what a link target in docs/<fromRel> becomes in the wiki.
// Returns { keep: true } | { target: string } | { broken: reason }.
export function resolveTarget(raw, fromRel, targets) {
  if (raw === '' || raw.startsWith('#')) return { keep: true };
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) return { keep: true };

  const cut = raw.search(/[?#]/);
  const pathPart = cut === -1 ? raw : raw.slice(0, cut);
  const suffix = cut === -1 ? '' : raw.slice(cut);

  if (pathPart.startsWith('/')) {
    return { broken: 'absolute path; use a path relative to the file' };
  }
  let decoded;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return { broken: 'bad URL encoding' };
  }

  const from = normalizeRel(fromRel);
  const joined = posix.normalize(posix.join(posix.dirname(from), decoded));
  if (joined === '..' || joined.startsWith('../')) return { broken: 'leaves docs/' };

  let rel = joined.replace(/\/+$/, '');
  if (rel === '.') rel = '';

  const target = (rel && targets.get(rel)) || findFolderReadme(rel, targets);
  if (!target) return { broken: 'no such Markdown page or image in docs/' };
  return { target: encodePath(target.link) + suffix };
}

// -------------------------------------------------------- link rewriting ---

// ](target "title")  -- one level of parentheses inside the target is allowed.
const INLINE_LINK =
  /\]\((\s*)(<[^<>\n]*>|(?:[^\s()<>]|\([^\s()]*\))+)((?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*)\)/g;
// [label]: target "title"   (footnotes [^1]: are left alone)
const REFERENCE_DEF = /^( {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*)(<[^<>\n]*>|\S+)(.*)$/;
// <img src="..."> / <a href="..."> / <source src="...">
const HTML_ATTR = /(<(?:img|a|source)\b[^>]*?\s(?:src|href)\s*=\s*)(["'])([^"'\n]*)\2/gi;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const INLINE_CODE = /(`+)[^\n]*?\1/g;

function rewriteLine(line, fix) {
  const codes = [];
  let s = line.replace(INLINE_CODE, (m) => {
    codes.push(m);
    return `\u0000${codes.length - 1}\u0000`;
  });

  const ref = REFERENCE_DEF.exec(s);
  if (ref) {
    const [, head, target, rest] = ref;
    const angle = target.startsWith('<');
    const fixed = fix(angle ? target.slice(1, -1) : target);
    s = head + (angle ? `<${fixed}>` : fixed) + rest;
  } else {
    s = s.replace(INLINE_LINK, (_m, ws, target, rest) => {
      const angle = target.startsWith('<');
      const fixed = fix(angle ? target.slice(1, -1) : target);
      return `](${ws}${angle ? `<${fixed}>` : fixed}${rest})`;
    });
    s = s.replace(HTML_ATTR, (_m, head, quote, value) => `${head}${quote}${fix(value)}${quote}`);
  }

  return s.replace(/\u0000(\d+)\u0000/g, (_m, i) => codes[Number(i)]);
}

// Rewrite the relative links of one page. Code blocks and inline code stay.
// Broken links are left unchanged and returned in `broken`.
export function rewriteLinks(markdown, fromRel, targets) {
  const broken = [];
  const from = normalizeRel(fromRel);
  const fix = (raw) => {
    const r = resolveTarget(raw, from, targets);
    if (r.broken) {
      broken.push({ from, target: raw, reason: r.broken });
      return raw;
    }
    return r.keep ? raw : r.target;
  };

  const lines = String(markdown).split('\n');
  let fence = null;
  for (let i = 0; i < lines.length; i += 1) {
    const cr = lines[i].endsWith('\r') ? '\r' : '';
    const line = cr ? lines[i].slice(0, -1) : lines[i];
    const m = FENCE.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) {
        fence = null;
      }
      continue;
    }
    if (m) {
      fence = m[1];
      continue;
    }
    lines[i] = rewriteLine(line, fix) + cr;
  }
  return { text: lines.join('\n'), broken };
}

// First '# Heading' outside code blocks, or undefined.
export function firstHeading(markdown) {
  let fence = null;
  for (const raw of String(markdown).split('\n')) {
    const line = raw.replace(/\r$/, '');
    const m = FENCE.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
      continue;
    }
    if (m) {
      fence = m[1];
      continue;
    }
    const h = /^ {0,3}#[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(line);
    if (h && h[1]) return h[1];
  }
  return undefined;
}

// --------------------------------------------------------------- sidebar ---

export function groupOf(rel) {
  const r = normalizeRel(rel);
  if (!r.includes('/')) return OTHER_GROUP;
  const first = r.split('/')[0];
  const group = GROUPS.find(([dir]) => dir === first);
  return group ? group[1] : OTHER_GROUP;
}

function escapeLinkText(text) {
  return String(text).replace(/([\\[\]])/g, '\\$1');
}

function byPath(a, b) {
  if (a.rel < b.rel) return -1;
  if (a.rel > b.rel) return 1;
  return 0;
}

// pages: [{ rel, name, title? }]. Home first, then the groups in GROUPS
// order and 'Other' last; within a group sorted by path. Empty groups are left out.
export function buildSidebar(pages) {
  const order = [...GROUPS.map(([, label]) => label), OTHER_GROUP];
  const groups = new Map(order.map((label) => [label, []]));
  let hasHome = false;
  for (const page of pages) {
    if (page.name === 'Home') {
      hasHome = true;
      continue;
    }
    groups.get(groupOf(page.rel)).push(page);
  }

  const lines = [];
  if (hasHome) lines.push('**[Home](Home)**', '');
  for (const label of order) {
    const list = groups.get(label);
    if (list.length === 0) continue;
    list.sort(byPath);
    lines.push(`### ${label}`, '');
    for (const page of list) {
      lines.push(`- [${escapeLinkText(page.title || page.name)}](${encodePath(page.name)})`);
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd() + '\n';
}

export function buildFooter(commit) {
  return `Generated from docs/ at ${commit}. Edits in the wiki are overwritten.\n`;
}

// ------------------------------------------------------------------ plan ---

// Pure: entries = [{ rel, content? }] (content as a string for every .md file).
// Returns what to write and copy, plus skipped files, broken links and
// wiki name conflicts. Touches no file.
export function plan(entries, commit) {
  const sorted = entries
    .map((e) => ({ rel: normalizeRel(e.rel), content: e.content }))
    .sort(byPath);

  const skipped = [];
  const pageEntries = [];
  const images = [];
  for (const e of sorted) {
    if (isExcluded(e.rel)) skipped.push({ rel: e.rel, reason: 'hidden file' });
    else if (isMarkdown(e.rel)) pageEntries.push(e);
    else if (isImage(e.rel)) images.push({ rel: e.rel, dest: imagePath(e.rel) });
    else skipped.push({ rel: e.rel, reason: 'not Markdown or a supported image' });
  }

  const conflicts = [];
  const taken = new Map(); // lower-case wiki path -> source
  for (const generated of GENERATED_FILES) taken.set(generated.toLowerCase(), '(generated)');
  const claim = (wikiPath, rel) => {
    const key = wikiPath.toLowerCase();
    if (taken.has(key)) {
      conflicts.push({ wikiPath, rel, other: taken.get(key) });
      return false;
    }
    taken.set(key, rel);
    return true;
  };

  const targets = buildTargets([...pageEntries.map((e) => e.rel), ...images.map((i) => i.rel)]);
  const broken = [];
  const pages = [];
  for (const e of pageEntries) {
    if (typeof e.content !== 'string') throw new Error(`no content for ${e.rel}`);
    const name = pageName(e.rel);
    const file = `${name}.md`;
    if (!claim(file, e.rel)) continue;
    const result = rewriteLinks(e.content, e.rel, targets);
    broken.push(...result.broken);
    pages.push({ rel: e.rel, name, file, title: firstHeading(e.content), content: result.text });
  }
  for (const image of images) claim(image.dest, image.rel);

  const writes = [
    ...pages.map((p) => ({ path: p.file, content: p.content })),
    { path: SIDEBAR_FILE, content: buildSidebar(pages) },
    { path: FOOTER_FILE, content: buildFooter(commit) },
  ];
  const copies = images.map((i) => ({ from: i.rel, to: i.dest }));
  return { pages, images, skipped, broken, conflicts, writes, copies };
}

// -------------------------------------------------------------------- CLI ---

export function parseArgs(argv) {
  const args = { allowBroken: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--allow-broken') args.allowBroken = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--docs' || a === '--wiki' || a === '--commit') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${a} needs a value`);
      args[a.slice(2)] = value;
      i += 1;
    } else throw new UsageError(`unknown argument: ${a}`);
  }
  if (args.help) return args;
  for (const name of ['docs', 'wiki', 'commit']) {
    if (!args[name]) throw new UsageError(`--${name} is required`);
  }
  if (!COMMIT_RE.test(args.commit)) {
    throw new UsageError('--commit must be a commit sha (7 to 64 hex characters)');
  }
  return args;
}

// Walk docs/ without following symbolic links and without reading hidden files.
export function listDocs(docsDir) {
  const entries = [];
  const skipped = [];
  const walk = (dir, prefix) => {
    const items = fs.readdirSync(dir, { withFileTypes: true });
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      const full = path.join(dir, item.name);
      if (item.name.startsWith('.')) skipped.push({ rel, reason: 'hidden file' });
      else if (item.isSymbolicLink()) skipped.push({ rel, reason: 'symbolic link' });
      else if (item.isDirectory()) walk(full, rel);
      else if (item.isFile()) {
        entries.push({ rel, content: isMarkdown(rel) ? fs.readFileSync(full, 'utf8') : undefined });
      } else skipped.push({ rel, reason: 'not a regular file' });
    }
  };
  walk(docsDir, '');
  return { entries, skipped };
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function inside(child, parent) {
  const r = path.relative(parent, child);
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
}

function insideWiki(wiki, rel) {
  const target = path.resolve(wiki, rel);
  if (!inside(target, wiki) || target === wiki) throw new Error(`refusing to write outside the wiki: ${rel}`);
  const first = path.relative(wiki, target).split(path.sep)[0];
  if (first === '.git') throw new Error(`refusing to write into .git: ${rel}`);
  return target;
}

function defaultIo() {
  return {
    out: (s) => process.stdout.write(`${s}\n`),
    err: (s) => process.stderr.write(`${s}\n`),
  };
}

export function main(argv, io = defaultIo()) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    io.err(`error: ${e.message}`);
    io.err(USAGE);
    return 2;
  }
  if (args.help) {
    io.out(USAGE);
    return 0;
  }

  const usage = (msg) => {
    io.err(`error: ${msg}`);
    io.err(USAGE);
    return 2;
  };
  if (!isDir(args.docs)) return usage(`--docs is not a folder: ${args.docs}`);
  if (!isDir(args.wiki)) return usage(`--wiki is not a folder: ${args.wiki}`);
  const docs = fs.realpathSync(args.docs);
  const wiki = fs.realpathSync(args.wiki);
  if (!fs.existsSync(path.join(wiki, '.git'))) {
    return usage(`--wiki is not a git checkout (no .git): ${args.wiki}`);
  }
  if (inside(docs, wiki) || inside(wiki, docs)) {
    return usage('--docs and --wiki must not contain each other');
  }

  try {
    const listed = listDocs(docs);
    const result = plan(listed.entries, args.commit);
    const skipped = [...listed.skipped, ...result.skipped];
    for (const s of skipped) io.out(`skipped: ${s.rel} (${s.reason})`);

    if (result.conflicts.length > 0) {
      for (const c of result.conflicts) {
        io.err(`name conflict: ${c.rel} and ${c.other} both give ${c.wikiPath}`);
      }
      io.err('error: wiki name conflicts; the wiki was not changed');
      return 1;
    }
    for (const b of result.broken) io.err(`broken link: ${b.from} -> ${b.target} (${b.reason})`);
    if (result.broken.length > 0 && !args.allowBroken) {
      io.err(`error: ${result.broken.length} broken link(s); the wiki was not changed (use --allow-broken to publish anyway)`);
      return 1;
    }
    if (result.pages.length === 0) {
      io.err('error: no Markdown files found in --docs; the wiki was not changed');
      return 1;
    }

    // Replace the wiki: remove everything except .git, then write.
    for (const name of fs.readdirSync(wiki)) {
      if (name === '.git') continue;
      fs.rmSync(path.join(wiki, name), { recursive: true, force: true });
    }
    for (const w of result.writes) {
      const target = insideWiki(wiki, w.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, w.content);
    }
    for (const c of result.copies) {
      const target = insideWiki(wiki, c.to);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(docs, c.from), target);
    }

    io.out(
      `published ${result.pages.length} page(s) and ${result.images.length} image(s); ` +
        `${skipped.length} skipped, ${result.broken.length} broken link(s)`,
    );
    return 0;
  } catch (e) {
    io.err(`error: ${e.message}`);
    return 1;
  }
}

function isCli() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(import.meta.filename);
  } catch {
    return false;
  }
}

if (isCli()) process.exitCode = main(process.argv.slice(2));
