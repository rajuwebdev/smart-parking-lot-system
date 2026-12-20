#!/usr/bin/env node
/**
 * Build Smart-Parking-Lot-LLD-Design.pdf
 *
 * Pipeline:
 *   docs/src/*.md  →  markdown-it (+ anchor, container, highlight.js)  →  HTML
 *   docs/diagrams/svg/*.svg  →  inlined as responsive SVG
 *   HTML + print.css  →  headless Chrome (puppeteer-core)  →  PDF with outline
 *   PDF  →  two-pass table-of-contents page numbers (pdfjs-dist)
 *        →  running headers/footers + metadata (pdf-lib)  →  final PDF
 *
 * Prerequisites: run `npm run docs:diagrams` first (or `npm run docs:build`, which
 * automatically exports diagrams when any SVG is missing).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import MarkdownIt from 'markdown-it';
import anchor from 'markdown-it-anchor';
import container from 'markdown-it-container';
import hljs from 'highlight.js';
import puppeteer from 'puppeteer-core';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SRC_DIR = path.join(ROOT, 'docs', 'src');
const SVG_DIR = path.join(ROOT, 'docs', 'diagrams', 'svg');
const CSS_PATH = path.join(HERE, 'print.css');
const OUTPUT_PDF = path.join(ROOT, 'Smart-Parking-Lot-LLD-Design.pdf');
const DEBUG_DIR = process.env.DOCS_DEBUG_DIR || null;

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  process.env.PUPPETEER_EXECUTABLE_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
].filter(Boolean);

const log = (msg) => console.log(`[docs] ${msg}`);
const mm = (v) => (v * 72) / 25.4;
const normText = (s) => String(s).replace(/\s+/g, ' ').trim();

/* --------------------------------------------------------------------------
 * 1. Markdown pipeline
 * -------------------------------------------------------------------------- */

const escapeHtml = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const svgCache = new Map();

function loadSvg(name) {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`Invalid diagram name: ${name}`);
  if (svgCache.has(name)) return svgCache.get(name);

  const file = path.join(SVG_DIR, `${name}.svg`);
  if (!fs.existsSync(file)) {
    throw new Error(
      `Missing exported diagram "${name}" (${path.relative(ROOT, file)}). Run "npm run docs:diagrams" first.`,
    );
  }

  let svg = fs.readFileSync(file, 'utf8');
  svg = svg
    .replace(/^\uFEFF/, '')
    .replace(/<\?xml[\s\S]*?\?>\s*/i, '')
    .replace(/<!DOCTYPE[\s\S]*?>\s*/i, '')
    .trim();

  if (!svg.startsWith('<svg')) throw new Error(`Unexpected SVG content in ${file}`);
  // Make the inline SVG responsive; CSS controls its box (width/height 100%).
  svg = svg.replace(/^<svg\b/, '<svg role="img" focusable="false" class="diagram-svg"');
  svgCache.set(name, svg);
  return svg;
}

function slugify(str) {
  return (
    String(str)
      .toLowerCase()
      .trim()
      .replace(/[’']/g, '')
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '') || 'section'
  );
}

function createMarkdown() {
  const md = new MarkdownIt({
    html: false,
    linkify: true,
    typographer: false,
    breaks: false,
    highlight(code, lang) {
      const language = (lang || '').trim().toLowerCase();
      let body;
      if (language && hljs.getLanguage(language)) {
        try {
          body = hljs.highlight(code, { language, ignoreIllegals: true }).value;
        } catch {
          body = escapeHtml(code);
        }
      } else {
        body = escapeHtml(code);
      }
      const label = language ? ` data-lang="${escapeHtml(language)}"` : '';
      const isLong = code.split('\n').length >= 55;
      return `<pre class="code-block${isLong ? ' long' : ''}"><code class="hljs"${label}>${body}</code></pre>`;
    },
  });

  md.use(anchor, { level: [1, 2, 3], slugify, permalink: false, tabIndex: false });

  for (const [kind, title] of [
    ['note', 'Note'],
    ['decision', 'Design decision'],
    ['warning', 'Warning'],
  ]) {
    md.use(container, kind, {
      render(tokens, idx) {
        if (tokens[idx].nesting === 1) {
          return `<div class="callout ${kind}"><div class="callout-title">${title}</div>\n`;
        }
        return '</div>\n';
      },
    });
  }

  // [[figure:NAME|Caption text|wide|tall]]  (modifier optional; default = inline)
  md.block.ruler.before('paragraph', 'figure', (state, startLine, endLine, silent) => {
    if (state.sCount[startLine] - state.blkIndent >= 4) return false;
    const start = state.bMarks[startLine] + state.tShift[startLine];
    const end = state.eMarks[startLine];
    const line = state.src.slice(start, end).trim();
    const m = /^\[\[figure:([A-Za-z0-9_-]+)\|(.+?)(?:\|(wide|tall))?\]\]$/.exec(line);
    if (!m) return false;
    if (silent) return true;
    const token = state.push('figure', 'figure', 0);
    token.meta = { name: m[1], caption: m[2].trim(), mode: m[3] || 'inline' };
    token.map = [startLine, startLine + 1];
    state.line = startLine + 1;
    return true;
  });

  md.renderer.rules.figure = (tokens, idx) => {
    const { name, caption, mode } = tokens[idx].meta;
    const svg = loadSvg(name);
    const captionHtml = md.renderInline(caption);
    if (mode === 'wide' || mode === 'tall') {
      return (
        `<figure class="figure-page ${mode}" data-diagram="${name}">` +
        `<div class="figure-frame">${svg}</div>` +
        `<figcaption>${captionHtml}</figcaption></figure>\n`
      );
    }
    return (
      `<figure class="figure-inline" data-diagram="${name}">` +
      `<div class="figure-frame">${svg}</div>` +
      `<figcaption>${captionHtml}</figcaption></figure>\n`
    );
  };

  return md;
}

function inlinePlainText(inline) {
  if (!inline || !Array.isArray(inline.children)) return '';
  return inline.children
    .map((c) => {
      if (c.type === 'text' || c.type === 'code_inline') return c.content;
      if (c.type === 'softbreak' || c.type === 'hardbreak') return ' ';
      if (c.type === 'html_inline') return '';
      return c.content || '';
    })
    .join('');
}

function renderSources(md) {
  const files = fs
    .readdirSync(SRC_DIR)
    .filter((f) => /^\d{2}-.*\.md$/.test(f))
    .sort();
  if (files.length === 0) throw new Error(`No Markdown sources found in ${SRC_DIR}`);

  const headings = [];
  const parts = [];

  for (const file of files) {
    const src = fs.readFileSync(path.join(SRC_DIR, file), 'utf8');
    const env = {};
    const tokens = md.parse(src, env);

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.type === 'heading_open' && (t.tag === 'h1' || t.tag === 'h2')) {
        const inline = tokens[i + 1];
        headings.push({
          level: t.tag === 'h1' ? 1 : 2,
          text: normText(inlinePlainText(inline)),
          id: t.attrGet('id') || '',
          file,
        });
      }
    }

    const html = md.renderer.render(tokens, md.options, env);
    parts.push(`<section class="doc-section" data-source="${file}">\n${html}</section>\n`);
  }

  return { html: parts.join('\n'), headings };
}

/* --------------------------------------------------------------------------
 * 2. Static document chrome: cover, document control, table of contents
 * -------------------------------------------------------------------------- */

const COVER_ART = `
<svg class="cover-art" viewBox="0 0 595 842" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
  <defs>
    <radialGradient id="covGlowA" cx="82%" cy="12%" r="62%">
      <stop offset="0%" stop-color="#2dd4bf" stop-opacity="0.26"/>
      <stop offset="55%" stop-color="#2dd4bf" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="#2dd4bf" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="covGlowB" cx="6%" cy="92%" r="55%">
      <stop offset="0%" stop-color="#3b82f6" stop-opacity="0.20"/>
      <stop offset="100%" stop-color="#3b82f6" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="covBayFill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#2dd4bf" stop-opacity="0.28"/>
      <stop offset="100%" stop-color="#2dd4bf" stop-opacity="0.04"/>
    </linearGradient>
    <pattern id="covGrid" width="26" height="26" patternUnits="userSpaceOnUse">
      <path d="M 26 0 L 0 0 0 26" fill="none" stroke="#ffffff" stroke-opacity="0.055" stroke-width="0.8"/>
    </pattern>
    <pattern id="covBays" width="66" height="118" patternUnits="userSpaceOnUse">
      <rect x="4" y="4" width="58" height="110" rx="5" fill="none" stroke="#ffffff" stroke-opacity="0.17" stroke-width="1.2"/>
    </pattern>
  </defs>
  <rect width="595" height="842" fill="url(#covGrid)"/>
  <rect width="595" height="842" fill="url(#covGlowA)"/>
  <rect width="595" height="842" fill="url(#covGlowB)"/>
  <circle cx="520" cy="118" r="148" fill="none" stroke="#2dd4bf" stroke-opacity="0.16" stroke-width="1.2"/>
  <circle cx="520" cy="118" r="194" fill="none" stroke="#2dd4bf" stroke-opacity="0.08" stroke-width="1"/>
  <circle cx="548" cy="86" r="4" fill="#2dd4bf" fill-opacity="0.75"/>
  <g transform="translate(292 548) rotate(-7)">
    <rect x="-4" y="-2" width="330" height="132" fill="url(#covBays)" opacity="0.9"/>
    <rect x="70" y="-2" width="58" height="110" rx="5" fill="url(#covBayFill)" stroke="#2dd4bf" stroke-opacity="0.7" stroke-width="1.4"/>
    <g transform="translate(99 53)" fill="none" stroke="#8cebe0" stroke-opacity="0.92" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
      <rect x="-14" y="-23" width="28" height="46" rx="8"/>
      <path d="M -9 -8 H 9 M -9 9 H 9"/>
    </g>
    <circle cx="202" cy="53" r="25" fill="none" stroke="#2dd4bf" stroke-opacity="0.38" stroke-width="1.4" stroke-dasharray="4 5"/>
    <circle cx="202" cy="53" r="6" fill="#2dd4bf" fill-opacity="0.6"/>
  </g>
  <path d="M -10 704 C 110 650, 140 764, 286 748" fill="none" stroke="#7de3d8" stroke-opacity="0.2" stroke-width="1.6" stroke-dasharray="2 7" stroke-linecap="round"/>
</svg>`;

const COVER_HTML = `
<section class="cover" aria-label="Cover">
  ${COVER_ART}
  <div class="cover-inner">
    <div class="cover-top">
      <div class="cover-brand"><span class="cover-mark">P</span><span>Smart Parking Lot System</span></div>
      <div class="cover-top-right">LLD · Version 1.0</div>
    </div>
    <div class="cover-main">
      <div class="cover-eyebrow">System Design Document · Phase 1</div>
      <div class="cover-title">Smart Parking<br/>Lot System</div>
      <div class="cover-rule"></div>
      <div class="cover-sub">Low-Level Design</div>
      <p class="cover-desc">Requirements, use cases, architecture, class and data models, REST API contract, allocation and fee algorithms, sequence flows, and concurrency controls for a production-grade, multi-floor parking platform.</p>
      <div class="cover-chips">
        <span>Node.js 22</span><span>TypeScript 5</span><span>Express 5</span><span>PostgreSQL 16</span><span>Zod</span><span>Vitest</span><span>Docker Compose</span>
      </div>
    </div>
    <div class="cover-bottom">
      <div class="cover-meta">
        <div><span>Version</span><b>1.0</b></div>
        <div><span>Date</span><b>20 December 2026</b></div>
        <div><span>Author</span><b>Raju Yadav</b></div>
        <div><span>Status</span><b>Draft for review</b></div>
      </div>
      <div class="cover-foot">
        <span>12 sections · 8 draw.io diagrams · OpenAPI 3.1 contract</span>
        <span>Public · MIT License</span>
      </div>
    </div>
  </div>
</section>`;

const DOC_CONTROL_HTML = `
<section class="front doc-control" aria-label="Document control">
  <h1 class="front-title">Document Control</h1>
  <p class="front-lede">This document is the complete low-level design (LLD) for the Smart Parking Lot System. It is the design of record for the Phase 2 TypeScript, Express and PostgreSQL implementation, and every diagram, schema, algorithm and API example is version-controlled alongside the code.</p>

  <div class="front-cols">
    <div>
      <div class="front-h">Document identification</div>
      <table class="kv">
        <tbody>
          <tr><td>Document title</td><td>Smart Parking Lot System — Low-Level Design</td></tr>
          <tr><td>Identifier / version</td><td>SPLS-LLD-001 · Version 1.0</td></tr>
          <tr><td>Status</td><td>Draft for review (Phase 1 deliverable)</td></tr>
          <tr><td>Date</td><td>20 December 2026</td></tr>
          <tr><td>Author / owner</td><td>Raju Yadav</td></tr>
          <tr><td>Classification</td><td>Public (MIT-licensed project documentation)</td></tr>
          <tr><td>Coverage</td><td>12 sections · 6 appendices · 8 diagrams · 23 API operations</td></tr>
        </tbody>
      </table>
    </div>
    <div>
      <div class="front-h">Artefacts and sources</div>
      <table class="kv">
        <tbody>
          <tr><td>Markdown sources</td><td><code>docs/src/*.md</code> (13 sections)</td></tr>
          <tr><td>Diagrams</td><td><code>docs/diagrams/*.drawio</code> → <code>docs/diagrams/svg/</code></td></tr>
          <tr><td>API contract</td><td><code>docs/api/openapi.yaml</code> (OpenAPI 3.1.0)</td></tr>
          <tr><td>Build</td><td><code>npm run docs:build</code> (auto-exports diagrams)</td></tr>
          <tr><td>Repository</td><td><code>github.com/rajuwebdev/smart-parking-lot-system</code></td></tr>
          <tr><td>Target stack</td><td>Node.js 22 · TypeScript 5 · Express 5 · PostgreSQL 16 · Zod · Vitest · Docker Compose</td></tr>
          <tr><td>Review gate</td><td>Phase 2 implementation begins after this pull request is reviewed and merged</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <div class="front-h">Revision history</div>
  <table>
    <thead><tr><th style="width:10%">Version</th><th style="width:13%">Date</th><th style="width:15%">Author</th><th>Change</th></tr></thead>
    <tbody>
      <tr><td>0.1</td><td>20 Dec 2026</td><td>Raju Yadav</td><td>Initial outline, scope and technology selection.</td></tr>
      <tr><td>0.9</td><td>20 Dec 2026</td><td>Raju Yadav</td><td>All 12 sections and appendices drafted; 8 draw.io diagrams; OpenAPI 3.1 contract; consistency review of tariff weights, lock order and error codes.</td></tr>
      <tr><td>1.0</td><td>20 Dec 2026</td><td>Raju Yadav</td><td>First complete PDF release for review: ER diagram refined (zone distance, tariff caps/surcharges, lost-ticket flag), fee-flow labels clarified, payment sequence split into a lock-free PSP call plus capture transaction, and all worked examples reconciled with integer arithmetic.</td></tr>
    </tbody>
  </table>

  <div class="front-cols read-guide-cols">
    <div>
      <div class="front-h">How to read this document</div>
      <table class="reading-guide">
        <thead><tr><th>Sections</th><th>Focus</th></tr></thead>
        <tbody>
          <tr><td>1–2</td><td>Problem, goals, scope, assumptions and design principles; 30 functional and 29 non-functional requirements with acceptance criteria.</td></tr>
          <tr><td>3–5</td><td>Use case model (19 use cases), high-level architecture, UML class model and the allocation strategy pattern.</td></tr>
          <tr><td>6–7</td><td>Class attributes, methods, value objects and invariants; ER diagram, DDL, indexes, integrity and concurrency controls.</td></tr>
          <tr><td>8</td><td>REST API: conventions, authorisation matrix, 23 operations, request/response examples, RFC 9457 errors, idempotency, versioning, OpenAPI 3.1.</td></tr>
          <tr><td>9–10</td><td>Allocation (filtering, scoring, <code>SKIP LOCKED</code> retry loop) and fees (grace, day split, blocks, caps, surcharges, minimum charge, GST, <code>quoteHash</code>) with worked examples.</td></tr>
          <tr><td>11–12</td><td>Entry and exit sequence diagrams, two-phase payment, concurrency invariants, lock ordering, transactional outbox, race walkthroughs and concurrency test plan.</td></tr>
          <tr><td>13</td><td>Design decision log (D-01…D-23), error code catalogue, glossary, requirements traceability, references and document control.</td></tr>
        </tbody>
      </table>
    </div>
    <div>
      <div class="front-h">Diagrams</div>
      <table class="diagrams compact">
        <thead><tr><th>Fig.</th><th>Diagram</th><th>Source file</th></tr></thead>
        <tbody>
          <tr><td>3.1</td><td>Use case</td><td><code>01-use-case.drawio</code></td></tr>
          <tr><td>4.1</td><td>Architecture</td><td><code>02-architecture.drawio</code></td></tr>
          <tr><td>5.1</td><td>Class diagram</td><td><code>03-class-diagram.drawio</code></td></tr>
          <tr><td>7.1</td><td>ER diagram</td><td><code>04-er-diagram.drawio</code></td></tr>
          <tr><td>9.1</td><td>Allocation flow</td><td><code>07-allocation-flow.drawio</code></td></tr>
          <tr><td>10.1</td><td>Fee flow</td><td><code>08-fee-calculation.drawio</code></td></tr>
          <tr><td>11.1</td><td>Entry sequence</td><td><code>05-sequence-entry.drawio</code></td></tr>
          <tr><td>11.2</td><td>Exit sequence</td><td><code>06-sequence-exit.drawio</code></td></tr>
        </tbody>
      </table>
    </div>
  </div>
</section>`;

function buildTocHtml(headings, pages) {
  const rows = headings.map((h, i) => {
    const page = pages && pages[i] != null ? String(pages[i]) : '00';
    return (
      `<a class="toc-row lvl${h.level}" href="#${escapeHtml(h.id)}">` +
      `<span class="toc-text">${escapeHtml(h.text)}</span>` +
      `<span class="toc-dots"></span>` +
      `<span class="toc-page">${page}</span></a>`
    );
  });
  return `
<section class="front toc" aria-label="Contents">
  <h1 class="front-title">Contents</h1>
  <div class="toc-grid">${rows.join('\n')}</div>
</section>`;
}

function buildHtml({ css, headings, sectionsHtml, pages }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>Smart Parking Lot System — Low-Level Design</title>
<meta name="author" content="Raju Yadav"/>
<meta name="description" content="Low-level design for the Smart Parking Lot System: requirements, use cases, architecture, class and data models, REST API, allocation and fee algorithms, sequence diagrams and concurrency handling."/>
<style>${css}</style>
</head>
<body>
${COVER_HTML}
${DOC_CONTROL_HTML}
${buildTocHtml(headings, pages)}
<main>
${sectionsHtml}
</main>
</body>
</html>`;
}

/* --------------------------------------------------------------------------
 * 3. Chrome rendering and PDF analysis
 * -------------------------------------------------------------------------- */

function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    'No Chrome/Chromium executable found. Set CHROME_PATH to a Chrome binary (checked: ' +
      CHROME_CANDIDATES.join(', ') +
      ').',
  );
}

async function renderPdf(browser, html) {
  const page = await browser.newPage();
  try {
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => (document.fonts ? document.fonts.ready : true));
    const bytes = await page.pdf({
      preferCSSPageSize: true,
      printBackground: true,
      outline: true,
      tagged: true,
    });
    return Buffer.from(bytes);
  } finally {
    await page.close();
  }
}

async function resolveOutlinePage(doc, item) {
  let dest = item.dest;
  if (typeof dest === 'string') dest = await doc.getDestination(dest);
  if (!Array.isArray(dest) || dest.length === 0) return null;
  const ref = dest[0];
  try {
    if (typeof ref === 'number') return ref + 1;
    const idx = await doc.getPageIndex(ref);
    return Number.isInteger(idx) ? idx + 1 : null;
  } catch {
    return null;
  }
}

async function flattenOutline(doc, items, out = []) {
  for (const item of items || []) {
    out.push({ title: item.title, page: await resolveOutlinePage(doc, item) });
    await flattenOutline(doc, item.items, out);
  }
  return out;
}

async function analysePdf(bytes) {
  const task = getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: true,
    isEvalSupported: false,
    verbosity: 0,
  });
  const doc = await task.promise;
  try {
    const outline = (await doc.getOutline()) || [];
    const flat = await flattenOutline(doc, outline);
    const top = [];
    for (const item of outline) {
      top.push({ title: item.title, page: await resolveOutlinePage(doc, item) });
    }

    const numPages = doc.numPages;
    const sizes = { portrait: 0, landscape: 0 };
    const blankPages = [];
    for (let p = 1; p <= numPages; p++) {
      const pg = await doc.getPage(p);
      const { width, height } = pg.getViewport({ scale: 1 });
      if (width > height) sizes.landscape += 1;
      else sizes.portrait += 1;
      const tc = await pg.getTextContent();
      const text = tc.items.map((it) => it.str || '').join('').trim();
      if (text.length === 0) blankPages.push(p);
    }
    return { numPages, outline, flat, top, sizes, blankPages };
  } finally {
    await task.destroy();
  }
}

function alignHeadings(flatOutline, headings) {
  const pages = new Array(headings.length).fill(null);
  let hi = 0;
  for (const item of flatOutline) {
    if (hi >= headings.length) break;
    if (normText(item.title) === normText(headings[hi].text)) {
      pages[hi] = item.page;
      hi += 1;
    }
  }
  if (hi !== headings.length || pages.some((p) => p == null)) {
    const next = headings.find((h, i) => pages[i] == null);
    throw new Error(
      `Could not align ${headings.length - hi} heading(s) with the PDF outline. ` +
        `First unmatched: ${JSON.stringify(next && next.text)}. ` +
        `Outline sample: ${flatOutline.slice(0, 6).map((o) => JSON.stringify(o.title)).join(', ')}`,
    );
  }
  return pages;
}

const samePages = (a, b) =>
  Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);

/* --------------------------------------------------------------------------
 * 4. Page labels, headers, footers and metadata (pdf-lib)
 * -------------------------------------------------------------------------- */

const pdfSafe = (value) =>
  String(value)
    .replace(/\u00a0/g, ' ')
    .replace(/[^\x20-\x7e\xa0-\xff\u2013\u2014\u2018\u2019\u201c\u201d\u2026\u2022]/g, '?');

function buildPageLabels(top, numPages) {
  const frontTitles = new Set(['Document Control', 'Contents']);
  const withPages = top.filter((t) => t.page != null);
  const contents = withPages.find((t) => normText(t.title) === 'Contents');
  const sections = withPages.filter((t) => !frontTitles.has(normText(t.title)));
  const contentsPage = contents ? contents.page : 2;
  const firstSectionPage = sections.length ? sections[0].page : contentsPage + 1;

  const labels = new Array(numPages + 1).fill('');
  for (let p = 2; p <= numPages; p++) {
    if (p >= firstSectionPage) {
      let current = sections[0] ? sections[0].title : '';
      for (const s of sections) {
        if (s.page <= p) current = s.title;
      }
      labels[p] = current;
    } else if (p >= contentsPage) {
      labels[p] = 'Contents';
    } else {
      labels[p] = 'Document Control';
    }
  }
  return labels;
}

async function stampPdf(pdfBytes, info) {
  const doc = await PDFDocument.load(pdfBytes);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const MUTED = rgb(0.39, 0.45, 0.54);
  const NAVY = rgb(0.059, 0.165, 0.263);
  const RULE = rgb(0.82, 0.86, 0.89);
  const FOOT_COLOR = rgb(0.42, 0.48, 0.56);

  const labels = buildPageLabels(info.top, doc.getPageCount());
  const pages = doc.getPages();
  const total = pages.length;

  const leftBold = 'Smart Parking Lot System';
  const leftRest = '  ·  Low-Level Design';
  const headerSize = 7.1;
  const footerLeft = pdfSafe('v1.0  ·  Draft for review  ·  20 December 2026  ·  Public (MIT)');

  for (let i = 1; i < total; i++) {
    const page = pages[i];
    const { width, height } = page.getSize();
    const landscape = width > height;
    const marginX = mm(landscape ? 12 : 17);

    /* Running header */
    const headerY = height - mm(8.35);
    const ruleY = height - mm(11.2);
    page.drawLine({
      start: { x: marginX, y: ruleY },
      end: { x: width - marginX, y: ruleY },
      thickness: 0.5,
      color: RULE,
    });
    page.drawText(leftBold, { x: marginX, y: headerY, size: headerSize, font: bold, color: NAVY });
    const boldW = bold.widthOfTextAtSize(leftBold, headerSize);
    page.drawText(leftRest, { x: marginX + boldW, y: headerY, size: headerSize, font, color: MUTED });
    const leftW = boldW + font.widthOfTextAtSize(leftRest, headerSize);

    let label = pdfSafe(labels[i + 1] || '');
    const avail = width - 2 * marginX - leftW - mm(10);
    if (font.widthOfTextAtSize(label, headerSize) > avail) {
      let cut = label;
      while (cut.length > 4 && font.widthOfTextAtSize(`${cut}…`, headerSize) > avail) {
        cut = cut.slice(0, -1);
      }
      label = `${cut.trimEnd()}…`;
    }
    if (label) {
      const labelW = font.widthOfTextAtSize(label, headerSize);
      page.drawText(label, {
        x: width - marginX - labelW,
        y: headerY,
        size: headerSize,
        font,
        color: MUTED,
      });
    }

    /* Running footer */
    const footerY = mm(7.2);
    page.drawText(footerLeft, { x: marginX, y: footerY, size: 6.9, font, color: FOOT_COLOR });
    const pageLabel = `Page ${i + 1} of ${total}`;
    const pageLabelW = font.widthOfTextAtSize(pageLabel, 7.1);
    page.drawText(pageLabel, {
      x: width - marginX - pageLabelW,
      y: footerY,
      size: 7.1,
      font,
      color: NAVY,
    });
  }

  doc.setTitle('Smart Parking Lot System — Low-Level Design');
  doc.setAuthor('Raju Yadav');
  doc.setSubject(
    'Low-level design: requirements, use cases, architecture, class and database models, REST API, allocation and fee algorithms, sequence diagrams and concurrency handling',
  );
  doc.setKeywords([
    'smart parking',
    'low-level design',
    'TypeScript',
    'Express',
    'PostgreSQL',
    'REST API',
    'allocation algorithm',
    'fee calculation',
    'sequence diagrams',
    'concurrency',
    'transactional outbox',
  ]);
  doc.setCreator('Smart Parking Lot System docs pipeline (markdown-it, draw.io, Puppeteer)');
  doc.setProducer('Puppeteer (Chrome) + pdf-lib');
  const stampDate = new Date('2026-12-20T12:00:00Z');
  doc.setCreationDate(stampDate);
  doc.setModificationDate(stampDate);

  return Buffer.from(await doc.save({ useObjectStreams: true }));
}

/* --------------------------------------------------------------------------
 * 5. Main build
 * -------------------------------------------------------------------------- */

function ensureDiagrams() {
  if (!fs.existsSync(SVG_DIR)) {
    fs.mkdirSync(SVG_DIR, { recursive: true });
  }
  const sources = fs.readdirSync(path.join(ROOT, 'docs', 'diagrams')).filter((f) => f.endsWith('.drawio')).sort();
  const missing = sources.some((f) => !fs.existsSync(path.join(SVG_DIR, f.replace(/\.drawio$/, '.svg'))));
  if (!missing) return;
  log('Some exported SVG diagrams are missing — running draw.io export first…');
  const result = spawnSync(process.execPath, [path.join(HERE, 'export-diagrams.mjs')], {
    stdio: 'inherit',
    cwd: ROOT,
  });
  if (result.status !== 0) throw new Error('Diagram export failed. Fix draw.io export before building the PDF.');
}

async function main() {
  const started = Date.now();
  ensureDiagrams();

  const css = fs.readFileSync(CSS_PATH, 'utf8');
  const md = createMarkdown();
  const { html: sectionsHtml, headings } = renderSources(md);
  log(`Rendered ${headings.length} TOC entries (H1 + H2) from docs/src`);

  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
  });

  let finalPdf = null;
  let finalInfo = null;
  let finalPages = null;
  let passes = 0;

  try {
    let tocPages = null;
    for (let pass = 1; pass <= 4; pass += 1) {
      passes = pass;
      const html = buildHtml({ css, headings, sectionsHtml, pages: tocPages });
      if (DEBUG_DIR) {
        fs.mkdirSync(DEBUG_DIR, { recursive: true });
        fs.writeFileSync(path.join(DEBUG_DIR, `pass-${pass}.html`), html);
      }
      const bytes = await renderPdf(browser, html);
      const info = await analysePdf(bytes);
      if (!info.outline || info.outline.length === 0) {
        throw new Error('Chrome did not emit a PDF outline. Check the "outline: true" option and heading markup.');
      }
      const pages = alignHeadings(info.flat, headings);
      const stable = tocPages && samePages(tocPages, pages);

      if (DEBUG_DIR) {
        fs.writeFileSync(path.join(DEBUG_DIR, `pass-${pass}.pdf`), bytes);
        fs.writeFileSync(path.join(DEBUG_DIR, `pass-${pass}.pages.json`), JSON.stringify({ pages, top: info.top }, null, 2));
      }

      if (stable) {
        finalPdf = bytes;
        finalInfo = info;
        finalPages = pages;
        log(`Page numbers stabilised after ${pass} render pass(es)`);
        break;
      }
      if (pass === 4) {
        throw new Error('TOC page numbers did not stabilise after 4 passes.');
      }
      tocPages = pages;
      log(`Pass ${pass}: rendered ${info.numPages} pages; TOC numbers will be applied in pass ${pass + 1}`);
    }
  } finally {
    await browser.close();
  }

  const stamped = await stampPdf(finalPdf, finalInfo);
  const verified = await analysePdf(stamped);

  if (verified.numPages !== finalInfo.numPages) {
    throw new Error(`Page count changed during stamping (${finalInfo.numPages} → ${verified.numPages})`);
  }
  if (!verified.outline || verified.outline.length === 0) {
    throw new Error('PDF outline was lost during stamping.');
  }
  const verifiedPages = alignHeadings(verified.flat, headings);
  if (!samePages(verifiedPages, finalPages)) {
    throw new Error('TOC page numbers no longer match the final PDF outline after stamping.');
  }
  if (verified.blankPages.length > 0) {
    log(`WARNING: pages with no extractable text: ${verified.blankPages.join(', ')}`);
  }

  fs.writeFileSync(OUTPUT_PDF, stamped);

  const contentsEntry = verified.top.find((t) => normText(t.title) === 'Contents');
  const firstSection = verified.top.find((t) => /^1\.\s/.test(t.title));
  const tocPageCount =
    contentsEntry && firstSection ? Math.max(1, firstSection.page - contentsEntry.page) : null;

  log(`Wrote ${path.relative(ROOT, OUTPUT_PDF)}`);
  log(
    `  pages: ${verified.numPages} (${verified.sizes.portrait} portrait, ${verified.sizes.landscape} landscape)` +
      (tocPageCount ? ` · contents: pp. ${contentsEntry.page}–${firstSection.page - 1}` : ''),
  );
  log(
    `  outline: ${verified.top.length} top-level sections; ` +
      `${verified.flat.length} bookmarks total · TOC entries verified: ${headings.length}`,
  );
  log(
    `  figures: ${(finalPdf ? buildHtml({ css, headings, sectionsHtml, pages: finalPages }) : '').match(/class="figure-frame"/g)?.length || 0} embedded diagrams`,
  );
  log(`  size: ${(stamped.length / 1024 / 1024).toFixed(2)} MB · passes: ${passes} · ${((Date.now() - started) / 1000).toFixed(1)} s`);
}

main().catch((err) => {
  console.error(`\n[docs] BUILD FAILED\n${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
