/**
 * Refreshes scripts/data/lego-sets.tsv — the offline LEGO set catalog (set number, official name,
 * year, theme path) used by scripts/modelIndex.ts to name and classify the OMR models.
 * Source: the public Rebrickable CSV dumps (https://rebrickable.com/downloads/), no API key needed.
 *
 *   npm run update:sets
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outPath = path.join(projectRoot, 'scripts', 'data', 'lego-sets.tsv');
const CDN = 'https://cdn.rebrickable.com/media/downloads';

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  for (const line of text.split(/\r?\n/).slice(1)) {
    if (!line) continue;
    const cells: string[] = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') {
        if (quoted && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = !quoted;
      } else if (c === ',' && !quoted) {
        cells.push(cur);
        cur = '';
      } else cur += c;
    }
    cells.push(cur);
    rows.push(cells);
  }
  return rows;
}

async function download(name: string): Promise<string[][]> {
  const res = await fetch(`${CDN}/${name}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} pentru ${name}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return parseCsv(zlib.gunzipSync(buf).toString('utf8'));
}

const [sets, themes] = await Promise.all([download('sets.csv.gz'), download('themes.csv.gz')]);
const themeById = new Map(themes.map((t) => [t[0], { name: t[1], parent: t[2] }]));
const themePath = (id: string): string => {
  const parts: string[] = [];
  let t = themeById.get(id);
  let guard = 0;
  while (t && guard++ < 10) {
    parts.unshift(t.name);
    t = t.parent ? themeById.get(t.parent) : undefined;
  }
  return parts.join(' / ');
};

const clean = (s: string) => s.replace(/[\t\r\n]+/g, ' ').trim();
const lines = sets
  .filter((s) => s[0] && s[1])
  .map((s) => [s[0], clean(s[1]), s[2], clean(themePath(s[3]))].join('\t'));

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, `set_num\tname\tyear\ttheme\n${lines.join('\n')}\n`);
console.log(`Scris ${lines.length} seturi în ${path.relative(projectRoot, outPath)}`);
