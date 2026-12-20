import puppeteer from 'puppeteer-core';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--no-sandbox'],
});
const page = await browser.newPage();
await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
@page { size: A4; }
@page landscape { size: A4 landscape; }
.land { page: landscape; }
.pb { break-before: page; }
body { font-family: -apple-system, Helvetica, sans-serif; margin: 0; }
</style></head><body>
<h1>Portrait page one</h1><p>content</p>
<div class="pb land"><h1>Landscape page two</h1><p>content</p></div>
<div class="pb"><h1>Portrait page three</h1><p>content</p></div>
</body></html>`);
const pdf = await page.pdf({
  path: '.tmp/test2.pdf',
  printBackground: true,
  preferCSSPageSize: true,
  displayHeaderFooter: true,
  headerTemplate: '<div style="font-size:8px;width:100%;padding:0 18mm;color:#888;display:flex;justify-content:space-between;"><span>LLD</span><span>v1.0</span></div>',
  footerTemplate: '<div style="font-size:8px;width:100%;padding:0 18mm;color:#888;display:flex;justify-content:space-between;"><span>Smart Parking</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>',
  margin: { top: '20mm', bottom: '18mm', left: '18mm', right: '18mm' },
  outline: true,
});
await browser.close();
const doc = await getDocument({ data: new Uint8Array(pdf), useSystemFonts: true }).promise;
console.log('outline:', JSON.stringify(doc.getOutline(), null, 1).slice(0, 500));
for (let i = 1; i <= doc.numPages; i++) {
  const p = await doc.getPage(i);
  const vp = p.getViewport({ scale: 1 });
  const tc = await p.getTextContent();
  console.log(i, Math.round(vp.width), 'x', Math.round(vp.height), '|', tc.items.slice(0, 6).map(x => x.str).join(' '));
}
