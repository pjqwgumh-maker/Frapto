// SPDX-License-Identifier: Apache-2.0
// Fails when a built bundle still holds the design gallery (a specimen page, not product).
// Usage: node scripts/check-no-gallery.mjs <dist-dir>
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Text that only a gallery contains: the patch-panel gallery of @frapto/ui (sample data, lede) and the ledger
 * gallery of apps/desktop (GALLERY_MARK in src/ui/Gallery.tsx).
 */
const MARKERS = ['api.example.test', 'Every state of every primitive', 'frapto:ledger-gallery'];

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.(js|mjs|css|html)$/.test(name)) yield p;
  }
}

const dir = process.argv[2];
if (!dir) {
  console.error('usage: check-no-gallery.mjs <dist-dir>');
  process.exit(2);
}
let files = 0;
const hits = [];
for (const f of walk(dir)) {
  files++;
  const text = readFileSync(f, 'utf8');
  for (const m of MARKERS) if (text.includes(m)) hits.push(`${f}: contains "${m}"`);
}
if (files === 0) {
  console.error(`no built files under ${dir}: build first`);
  process.exit(2);
}
if (hits.length > 0) {
  console.error(`the design gallery is in the shipped bundle:\n${hits.join('\n')}`);
  process.exit(1);
}
console.log(`ok: no gallery in ${files} built files`);
