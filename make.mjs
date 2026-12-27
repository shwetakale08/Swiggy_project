import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const parts = readFileSync('all.txt', 'utf8').replace(/\r\n/g, '\n').split(/^@@@ FILE /m).slice(1);
for (const p of parts) {
  const cut = p.indexOf('\n');
  const out = join('twiggy-genie', p.slice(0, cut).trim());
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, p.slice(cut + 1).trimEnd() + '\n');
}
mkdirSync('twiggy-genie/data', { recursive: true });
console.log(parts.length === 18 ? 'All 18 files created' : `Expected 18 files, got ${parts.length}`);