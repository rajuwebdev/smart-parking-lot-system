import fs from 'node:fs';
import path from 'node:path';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';
const [pdfPath, outDir, pagesArg, scaleArg] = process.argv.slice(2);
const scale = Number(scaleArg || 1.5);
fs.mkdirSync(outDir, { recursive: true });
const data = new Uint8Array(fs.readFileSync(pdfPath));
const doc = await getDocument({ data, useSystemFonts: true, verbosity: 0 }).promise;
const pages = pagesArg === 'all' ? Array.from({length: doc.numPages}, (_, i) => i + 1) : pagesArg.split(',').flatMap(s => { const [a,b] = s.split('-').map(Number); return b ? Array.from({length: b - a + 1}, (_, i) => a + i) : [a]; });
for (const n of pages) {
  if (n < 1 || n > doc.numPages) continue;
  const page = await doc.getPage(n);
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport, canvas }).promise;
  const out = path.join(outDir, `p-${String(n).padStart(3, '0')}.png`);
  fs.writeFileSync(out, canvas.toBuffer('image/png'));
}
console.log('rendered', pages.length, 'pages ->', outDir);
