import puppeteer from 'puppeteer-core';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import fs from 'node:fs';

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--no-sandbox'],
});
const page = await browser.newPage();
await page.goto('file:///private/var/folders/4d/y2m515s90mb3v8ypx8rdrpy80000gn/T/opencode/pdf-test/test.html', { waitUntil: 'load' });
const pdf = await page.pdf({ path: '/private/var/folders/4d/y2m515s90mb3v8ypx8rdrpy80000gn/T/opencode/pdf-test/test.pdf', printBackground: true, preferCSSPageSize: true, margin: { top: 0, bottom: 0, left: 0, right: 0 } });
await browser.close();
const doc = await getDocument({ data: new Uint8Array(pdf), useSystemFonts: true }).promise;
console.log('pages:', doc.numPages);
for (let i = 1; i <= doc.numPages; i++) {
  const p = await doc.getPage(i);
  const vp = p.getViewport({ scale: 1 });
  console.log(i, Math.round(vp.width), 'x', Math.round(vp.height));
}
