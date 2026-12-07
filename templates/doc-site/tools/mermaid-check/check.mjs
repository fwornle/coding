// tools/mermaid-check/check.mjs — parse every ```mermaid block under docs/.
//
// Mermaid renders in the reader's browser, after `mkdocs build --strict` has
// passed, so a broken diagram publishes green and only shows up as a "Syntax
// error in text" bomb appended to <body>. With Material's instant navigation that
// bomb then survives onto every page visited afterwards, which makes a single
// broken diagram look like a site-wide fault. This runs the same parser the site
// loads (mermaid@11, pinned here to the version it resolves to) and fails on the
// first problem, naming file and block.
//
// Mermaid's parser touches DOMPurify, which needs a window, hence jsdom.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
globalThis.window = window;
globalThis.document = window.document;
globalThis.DOMPurify = undefined;

const { default: mermaid } = await import('mermaid');
mermaid.initialize({ startOnLoad: false });

function* markdownFiles(dir) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) yield* markdownFiles(p);
    else if (name.endsWith('.md')) yield p;
  }
}

// Fences may be indented (Quick tabs are indented four spaces); strip the fence's
// own indentation from every line of its body.
const FENCE = /^([ \t]*)```mermaid[ \t]*\n([\s\S]*?)^\1```/gm;

const root = process.argv[2] || 'docs';
let total = 0;
const failures = [];
for (const file of markdownFiles(root)) {
  const text = readFileSync(file, 'utf8');
  let m;
  let i = 0;
  while ((m = FENCE.exec(text)) !== null) {
    const indent = m[1];
    const body = m[2].split('\n').map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l)).join('\n');
    const line = text.slice(0, m.index).split('\n').length;
    total += 1;
    try {
      await mermaid.parse(body);
    } catch (err) {
      failures.push(`${path.relative(process.cwd(), file)}:${line} (diagram ${i}): ${String(err?.message || err).split('\n').slice(0, 4).join(' ')}`);
    }
    i += 1;
  }
}

if (failures.length) {
  console.error(`${failures.length} of ${total} Mermaid diagrams fail to parse:\n`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`${total} Mermaid diagrams parse cleanly`);
