/**
 * Builds src/ldraw/connectors.json: the physical connectors of every part listed in
 * technicPartsIndex.json, extracted from the local LDraw library (public/ldraw).
 *
 *   npm run extract:connectors            regenerate the JSON and print a coverage report
 *   npm run extract:connectors -- 32524   print the connectors of one part, write nothing
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnectorExtractor, type PartConnectors } from '../src/ldraw/connectorExtractor.ts';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ldrawRoot = path.join(projectRoot, 'public', 'ldraw');
const indexPath = path.join(projectRoot, 'src', 'ldraw', 'technicPartsIndex.json');
const outPath = path.join(projectRoot, 'src', 'ldraw', 'connectors.json');

/** Resolves an LDraw reference the way the library is laid out: parts/, parts/s/, p/, p/48/, p/8/. */
function readLDrawFile(name: string): string | null {
  const candidates = name.startsWith('s/')
    ? [path.join(ldrawRoot, 'parts', name)]
    : name.startsWith('48/') || name.startsWith('8/')
      ? [path.join(ldrawRoot, 'p', name)]
      : [path.join(ldrawRoot, 'parts', name), path.join(ldrawRoot, 'p', name)];
  // Fallback: the LDraw unofficial library, for parts not released officially yet
  const all = [...candidates, ...candidates.map((c) => path.join(ldrawRoot, 'unofficial', path.relative(rootOrShadow(ldrawRoot), c)))];
  for (const file of all) {
    if (!fs.existsSync(file)) continue;
    const content = fs.readFileSync(file, 'latin1');
    // Append optional LDCad shadow SNAP metas if present
    const shadowFile = path.join(ldrawRoot, 'shadow', path.relative(ldrawRoot, file));
    if (fs.existsSync(shadowFile)) {
      const shadowSnap = fs
        .readFileSync(shadowFile, 'latin1')
        .split(/\r?\n/)
        .filter((l) => /^0\s+!LDCAD\s+SNAP_/i.test(l.trim()))
        .join('\n');
      if (shadowSnap) return `${content}\n${shadowSnap}`;
    }
    return content;
  }
  return null;
}

function rootOrShadow(root: string): string {
  return root;
}

if (!fs.existsSync(path.join(ldrawRoot, 'parts'))) {
  console.error(`LDraw library not found at ${ldrawRoot} (see docs/PROGRESS_AND_ARCHITECTURE.md, section 6).`);
  process.exit(1);
}

const extractor = createConnectorExtractor(readLDrawFile);
const singlePart = process.argv[2];

async function generateAll(): Promise<void> {
  const rawIndex = fs.readFileSync(indexPath, 'utf8');
  // The index is saved with a UTF-8 byte order mark
  const index = JSON.parse(rawIndex.charCodeAt(0) === 0xfeff ? rawIndex.slice(1) : rawIndex) as Array<{
    id: string;
    name: string;
  }>;

  const lines: string[] = [];
  const kindTotals = new Map<string, number>();
  const empty: Array<{ id: string; name: string }> = [];
  let withConnectors = 0;

  for (const entry of index) {
    const result: PartConnectors = await extractor.extract(`${entry.id}.dat`);
    if (result.connectors.length === 0) {
      empty.push(entry);
      continue;
    }
    withConnectors++;
    for (const c of result.connectors) kindTotals.set(c.kind, (kindTotals.get(c.kind) ?? 0) + 1);
    lines.push(
      `${JSON.stringify(entry.id)}:${JSON.stringify({
        description: result.description,
        connectors: result.connectors,
      })}`
    );
  }

  // One part per line keeps the file diffable
  fs.writeFileSync(outPath, `{\n${lines.join(',\n')}\n}\n`);

  const sizeKb = Math.round(fs.statSync(outPath).size / 1024);
  console.log(`Wrote ${path.relative(projectRoot, outPath)} (${sizeKb} kB)`);
  console.log(
    `Parts with connectors: ${withConnectors}/${index.length} (${((withConnectors / index.length) * 100).toFixed(1)}%)`
  );
  console.log(
    'Connectors by kind:',
    Array.from(kindTotals)
      .map(([k, n]) => `${k}=${n}`)
      .join('  ')
  );
  console.log(`Parts without connectors: ${empty.length}`);
  const byFamily = new Map<string, number>();
  for (const e of empty) {
    const family = e.name.split(/\s+/).slice(0, 3).join(' ');
    byFamily.set(family, (byFamily.get(family) ?? 0) + 1);
  }
  console.log(
    Array.from(byFamily)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([k, n]) => `  ${n}  ${k}`)
      .join('\n')
  );
}

if (singlePart) {
  const result = await extractor.extract(`${singlePart.replace(/\.dat$/i, '')}.dat`);
  console.log(result.description);
  for (const c of result.connectors) console.log(JSON.stringify(c));
  if (result.missing.length) console.log('missing:', result.missing.join(', '));
} else {
  await generateAll();
}

