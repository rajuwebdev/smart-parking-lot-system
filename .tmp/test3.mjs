import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import fs from 'node:fs';
const data = new Uint8Array(fs.readFileSync('.tmp/test2.pdf'));
const doc = await getDocument({ data, useSystemFonts: true }).promise;
for (let i = 1; i <= doc.numPages; i++) {
  const tc = await (await doc.getPage(i)).getTextContent();
  console.log('PAGE', i, '::', tc.items.map(x => x.str).join(' | '));
}
console.log('outline raw:', doc.getOutline());
console.log('meta:', await doc.getMetadata().then(m => m.info).catch(e => String(e)));
