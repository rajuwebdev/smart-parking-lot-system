import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
const html = `<!doctype html><html><head><meta charset="utf-8"><style>@page{size:A4;margin:20mm}h1{break-before:page}</style></head><body>
<div>Contents</div>
<h1>1. Introduction</h1><p>x</p><h2>1.1 Purpose</h2><p>y</p><h3>1.1.1 Detail</h3><p>z</p>
<h1>2. Requirements</h1><h2>2.1 Actors</h2><p>y</p>
<h1>10. Fee <code>Quote</code></h1><h2>10.8 Determinism and <code>quoteHash</code></h2>
<h1>Appendix A — Design Decision Log</h1>
</body></html>`;
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setContent(html, { waitUntil: 'load' });
await page.pdf({ path: '.tmp/test-outline.pdf', format: 'A4', printBackground: true, preferCSSPageSize: true, outline: true, tagged: true });
await browser.close();
const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
const doc = await getDocument({ data: new Uint8Array(fs.readFileSync('.tmp/test-outline.pdf')), useSystemFonts: true }).promise;
const outline = await doc.getOutline();
console.log('pages', doc.numPages);
for (const o of outline || []) {
  console.log('L1', JSON.stringify(o.title), typeof o.dest, JSON.stringify(o.dest).slice(0,80));
  for (const c of o.items || []) {
    console.log('  L2', JSON.stringify(c.title));
    for (const d of c.items || []) console.log('    L3', JSON.stringify(d.title));
  }
}
// resolve first
if (outline?.[0]) {
  let dest = outline[0].dest;
  const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
  console.log('dest resolved', explicit, 'pageIndex', typeof doc.getPageIndex, await doc.getPageIndex(explicit[0]));
}
