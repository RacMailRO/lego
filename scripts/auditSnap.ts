/**
 * Lists the parts used by PDF set inventories and OMR models that get no snap point at all:
 * no connector from the LDraw geometry and no System anti-stud from the description.
 * Usage: node scripts/auditSnap.ts [--json out.json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createConnectorExtractor } from '../src/ldraw/connectorExtractor.ts';

const root = path.resolve('public', 'ldraw');
const SYSTEM_RE = /^~?(Plate|Tile|Brick)\b[^\d]*?(\d+)\s*x\s*(\d+)/;

function readLDrawFile(name: string): string | null {
  const c = name.startsWith('s/')
    ? [path.join(root, 'parts', name)]
    : name.startsWith('48/') || name.startsWith('8/')
      ? [path.join(root, 'p', name)]
      : [path.join(root, 'parts', name), path.join(root, 'p', name)];
  for (const f of [...c, ...c.map((x) => path.join(root, 'unofficial', path.relative(root, x)))]) {
    if (fs.existsSync(f)) return fs.readFileSync(f, 'latin1');
  }
  return null;
}

const uses = new Map<string, Set<string>>();
const note = (id: string, src: string) => {
  const k = id.toLowerCase().replace(/\.dat$/, '');
  if (!uses.has(k)) uses.set(k, new Set());
  uses.get(k)!.add(src);
};

const ws = path.resolve('pdf_service', 'workspace');
for (const d of fs.readdirSync(ws)) {
  const f = path.join(ws, d, 'set_inventory.json');
  if (!fs.existsSync(f)) continue;
  const inv = JSON.parse(fs.readFileSync(f, 'utf8')) as { rows?: Array<{ ldraw_part?: string }> };
  for (const r of inv.rows ?? []) if (r.ldraw_part) note(r.ldraw_part, d.replace(/^project_(set_)?/, ''));
}
const models = path.join(root, 'models');
const inModel = new Set<string>();
for (const f of fs.readdirSync(models).filter((x) => /\.(mpd|ldr)$/i.test(x))) {
  const text = fs.readFileSync(path.join(models, f), 'latin1');
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim().split(/\s+/);
    if (t[0] !== '1' || t.length < 15) continue;
    const name = t.slice(14).join(' ').split(String.fromCharCode(92)).join('/').toLowerCase();
    if (!name.endsWith('.dat') || name.startsWith('s/')) continue;
    const id = name.replace(/\.dat$/, '');
    if (!readLDrawFile(`${id}.dat`)?.match(/^0 !LDRAW_ORG\s+(Unofficial_)?(Part|Shortcut)/m)) continue;
    inModel.add(id);
    note(id, f.replace(/\.(mpd|ldr)$/i, ''));
  }
}

const extractor = createConnectorExtractor(readLDrawFile);
const rows: Array<{ id: string; description: string; missing: boolean; uses: number; sources: string[] }> = [];
for (const [id, src] of uses) {
  const text = readLDrawFile(`${id}.dat`);
  if (text === null) {
    rows.push({ id, description: '(nu există în bibliotecă)', missing: true, uses: src.size, sources: [...src] });
    continue;
  }
  let res;
  try {
    res = await extractor.extract(`${id}.dat`);
  } catch {
    res = { description: '', connectors: [] };
  }
  const description = res.description || (text.split(/\r?\n/)[0] ?? '').replace(/^0\s+/, '');
  if (res.connectors.length || SYSTEM_RE.test(description)) continue;
  rows.push({ id, description, missing: false, uses: src.size, sources: [...src].slice(0, 6) });
}
rows.sort((a, b) => b.uses - a.uses);
console.log(`${uses.size} piese verificate, ${rows.length} fără niciun punct de snap\n`);
for (const r of rows) console.log(`${r.uses.toString().padStart(3)}  ${r.id.padEnd(14)} ${r.description}  [${r.sources.join(', ')}]`);
const out = process.argv.indexOf('--json');
if (out > 0) fs.writeFileSync(process.argv[out + 1], JSON.stringify(rows, null, 1));
