#!/usr/bin/env node
/**
 * Export every draw.io diagram in docs/diagrams/*.drawio to
 * docs/diagrams/svg/<name>.svg using the draw.io Desktop CLI.
 *
 * Usage: npm run docs:diagrams
 * Override the binary with DRAWIO_BIN=/path/to/drawio.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC_DIR = path.join(ROOT, 'docs', 'diagrams');
const OUT_DIR = path.join(SRC_DIR, 'svg');
const DRAWIO = process.env.DRAWIO_BIN || 'drawio';

function fail(message) {
  console.error(`\n[diagrams] ${message}\n`);
  process.exit(1);
}

if (!fs.existsSync(SRC_DIR)) fail(`Source directory not found: ${SRC_DIR}`);

const probe = spawnSync(DRAWIO, ['--version'], { encoding: 'utf8' });
if (probe.error || probe.status !== 0) {
  fail(
    `draw.io Desktop CLI not found ("${DRAWIO}"). Install draw.io Desktop 32.x and make sure ` +
      `"${DRAWIO}" is on PATH, or set DRAWIO_BIN to its full path.`,
  );
}

fs.mkdirSync(OUT_DIR, { recursive: true });

const diagrams = fs
  .readdirSync(SRC_DIR)
  .filter((f) => f.endsWith('.drawio'))
  .sort();

if (diagrams.length === 0) fail(`No .drawio files found in ${SRC_DIR}`);

const started = Date.now();
let failed = 0;

for (const file of diagrams) {
  const input = path.join(SRC_DIR, file);
  const output = path.join(OUT_DIR, file.replace(/\.drawio$/, '.svg'));
  const result = spawnSync(
    DRAWIO,
    [
      '--export',
      '--format',
      'svg',
      '--scale',
      '1',
      '--theme',
      'light',
      '--border',
      '8',
      // Keep the SVG small: labels stay as live text in foreignObject, fonts resolve from the system.
      '--embed-svg-fonts',
      'false',
      '--output',
      output,
      input,
    ],
    { encoding: 'utf8' },
  );

  if (result.status !== 0 || !fs.existsSync(output)) {
    failed += 1;
    console.error(`[diagrams] FAILED ${file}`);
    if (result.stderr) console.error(result.stderr.trim());
    if (result.stdout) console.error(result.stdout.trim());
    continue;
  }

  const { size } = fs.statSync(output);
  console.log(`[diagrams] ${file} -> svg/${path.basename(output)} (${(size / 1024).toFixed(1)} KB)`);
}

if (failed > 0) fail(`${failed} of ${diagrams.length} diagram(s) failed to export.`);

console.log(
  `[diagrams] Exported ${diagrams.length} diagrams in ${((Date.now() - started) / 1000).toFixed(1)} s.`,
);
