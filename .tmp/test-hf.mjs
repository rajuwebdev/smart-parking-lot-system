import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
@page { size: A4; margin: 20mm 16mm 20mm 16mm; }
@page cover { size: A4; margin: 0; }
@page landscape { size: A4 landscape; margin: 16mm 16mm 18mm 16mm; }
.cover { page: cover; width:210mm; height:297mm; background:#0F2A43; color:#fff; box-sizing:border-box; padding:30mm; break-after:page; }
.page { break-before: page; }
.wide { page: landscape; break-before: page; break-after: page; background:#eee; height:150mm; }
</style></head><body>
<div class="cover"><h1>COVER TITLE</h1></div>
<div class="page"><h1>Body page 1</h1><p>Hello</p></div>
<div class="wide"><h1>Landscape figure</h1></div>
<div class="page"><h1>Body page 2</h1><p>World</p></div>
</body></html>`;
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setContent(html, { waitUntil: 'load' });
await page.pdf({ path: '.tmp/test-hf.pdf', format: 'A4', printBackground: true, preferCSSPageSize: true, displayHeaderFooter: true,
  headerTemplate: `<div style="width:100%;font-size:8px;padding:0 16mm;color:#64748B;font-family:Arial;display:flex;justify-content:space-between;"><span>Header Title</span><span>Right</span></div>`,
  footerTemplate: `<div style="width:100%;font-size:8px;padding:0 16mm;color:#64748B;font-family:Arial;display:flex;justify-content:space-between;"><span>Footer</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`,
  margin: undefined });
await browser.close();
const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
const doc = await getDocument({ data: new Uint8Array(fs.readFileSync('.tmp/test-hf.pdf')), useSystemFonts: true }).promise;
for (let i = 1; i <= doc.numPages; i++) {
  const p = await doc.getPage(i); const vp = p.getViewport({ scale: 1 });
  const tc = await p.getTextContent();
  console.log('page', i, vp.width, vp.height, JSON.stringify(tc.items.map(x => x.str).join(' | ').slice(0, 200)));
}
