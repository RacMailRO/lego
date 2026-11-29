/**
 * Auto-index for the LDraw OMR models dropped into public/ldraw/models/ (any subfolder).
 *
 * Reads the metadata of every .mpd/.ldr (0 FILE / title / Name: / Author: / !THEME / !KEYWORDS),
 * resolves the official set name, year and theme from scripts/data/lego-sets.tsv (Rebrickable dump)
 * and classifies each model by type. Output: src/models/omrCatalog.generated.json, imported
 * statically by src/models/modelLibrary.ts, so the models appear in the "Modele" tab.
 *
 *   npm run index:models                 regenerate the catalog (also runs on `vite` / `vite build`)
 *   npm run index:models -- --verbose    print every model with its resolved metadata
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface OmrCatalogModel {
  /** Path relative to public/ldraw/models, with forward slashes */
  file: string;
  /** LEGO set number, e.g. "42004-1" (null if the filename has none) */
  setNumber: string | null;
  /** Official set name (or best metadata guess) */
  name: string;
  /** Alternate (B) model name, from the filename suffix "42004-1_Telehandler.mpd" */
  alternate: string | null;
  /** Full theme path, e.g. "Technic / Model / Race" */
  theme: string;
  /** Model type (vehicle class), e.g. "Construcții & Utilaje" */
  modelType: string;
  year: number | null;
  author: string | null;
  keywords: string[];
  partCount: number;
}

export interface OmrCatalog {
  version: 1;
  models: OmrCatalogModel[];
}

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OMR_MODELS_DIR = path.join(projectRoot, 'public', 'ldraw', 'models');
export const OMR_CATALOG_PATH = path.join(projectRoot, 'src', 'models', 'omrCatalog.generated.json');
const SETS_TSV = path.join(projectRoot, 'scripts', 'data', 'lego-sets.tsv');
const CACHE_PATH = path.join(projectRoot, 'node_modules', '.cache', 'omr-index-cache.json');

// ---------------------------------------------------------------------------
// Set catalog (Rebrickable)
// ---------------------------------------------------------------------------

interface SetInfo {
  name: string;
  year: number | null;
  theme: string;
}

let setCatalog: Map<string, SetInfo> | null = null;

function getSetCatalog(): Map<string, SetInfo> {
  if (setCatalog) return setCatalog;
  setCatalog = new Map();
  try {
    const lines = fs.readFileSync(SETS_TSV, 'utf8').split(/\r?\n/).slice(1);
    for (const line of lines) {
      const [num, name, year, theme] = line.split('\t');
      if (!num || !name) continue;
      setCatalog.set(num.toLowerCase(), { name, year: Number(year) || null, theme: theme || '' });
    }
  } catch {
    // Catalog missing: fall back to file metadata only
  }
  return setCatalog;
}

// ---------------------------------------------------------------------------
// Model type classification
// ---------------------------------------------------------------------------

/** Ordered: the first matching rule wins (e.g. "Fire Plane" → Aeronave, "Crane Truck" → Construcții). */
const TYPE_RULES: Array<[string, RegExp]> = [
  ['Camioane & Transport', /\bsemi[- ]?(tractor|truck)\b/],
  ['Mașini Sport & Curse', /\bracecar\b/],
  ['Roboți & Seturi Universale', /\b(robot\w*|plotter|control cent\w*|starter set|universal|whack|bash|balance|combination|chassis)\b/],
  ['Aeronave', /\b(plane|jet|helicopter|heli|airplane|air plane|aircraft|osprey|autogyro|sky ranger|sky flyer|rotor|whirlwind|flyer)\b/],
  ['Ambarcațiuni & Hovercraft', /\b(boat|powerboat|yacht|catamaran|hovercraft|hydroplane|ocean explorer|ship)\b/],
  ['Motociclete, ATV & Snowmobile', /\b(motorcycle|motorbike|bike|cycle|quad|trike|snowmobile|snow motorcycle|side car|sidecar|ducati|r 1200|night chopper|chopper|cafe racer)\b/],
  ['Agricole & Forestiere', /\b(tractor|harvester|claas|xerion|sower|log|logging|forest|combine|farm|lawn)\b/],
  ['Intervenții & Salvare', /\b(fire|rescue|police|interceptor|first responder|ambulance)\b/],
  ['Construcții & Utilaje', /\b(excavator|crane|loader|bulldozer|dozer|backhoe|telehandler|forklift|grader|roller|compactor|mixer|hauler|dump|tipper|mining|mine|liebherr|ew160e|cherry picker|skid steer|roadwork|construction|container yard|claw|snow groomer|snowplow|demolition|digger|zeux|cat d11)\b/],
  ['Camioane & Transport', /\b(truck|trailer|unimog|mack|arocs|zetros|6x6|semi|cargo|tow|wrecker|container)\b/],
  ['Off-road & 4x4', /\b(off[- ]?road\w*|4 ?x ?4|crawler|jeep|land rover|defender|rover|buggy|rambler|adventure|desert|dune|cruiser|extreme)\b/],
  ['Mașini Sport & Curse', /\b(racer|race|racing|rally|car|f1|formula|kart|go[- ]?cart|hot rod|porsche|bugatti|lamborghini|ferrari|mclaren|corvette|charger|drag\w*|roadster|speedway|record breaker|super car|supercar|sensation|bandit|gt\w*|wasp|6-wheeler)\b/],
];

export function classifyModelType(...texts: Array<string | null | undefined>): string {
  for (const raw of texts) {
    if (!raw) continue;
    const text = raw.toLowerCase();
    for (const [label, re] of TYPE_RULES) {
      if (re.test(text)) return label;
    }
  }
  return 'Diverse';
}

// ---------------------------------------------------------------------------
// MPD parsing
// ---------------------------------------------------------------------------

interface ParsedSection {
  file: string;
  title: string | null;
  name: string | null;
  author: string | null;
  themes: string[];
  keywords: string[];
  refs: string[];
}

const GENERIC_TITLES = /^(main|model|untitled|new model|\d+[-\w]*)(\.ldr|\.mpd)?$/i;

function parseSections(text: string, fallbackName: string): ParsedSection[] {
  const sections: ParsedSection[] = [];
  let cur: ParsedSection | null = null;
  const newSection = (file: string): ParsedSection => ({
    file,
    title: null,
    name: null,
    author: null,
    themes: [],
    keywords: [],
    refs: [],
  });

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('0 FILE ')) {
      cur = newSection(line.slice(7).trim());
      sections.push(cur);
      continue;
    }
    if (!cur) {
      cur = newSection(fallbackName);
      sections.push(cur);
    }
    if (line.startsWith('1 ')) {
      const tokens = line.split(/\s+/);
      if (tokens.length >= 15) cur.refs.push(tokens.slice(14).join(' ').toLowerCase().replace(/\\/g, '/'));
      continue;
    }
    if (!line.startsWith('0 ')) continue;
    const body = line.slice(2).trim();
    let m: RegExpMatchArray | null;
    if ((m = body.match(/^Name:\s*(.+)$/i))) cur.name ??= m[1].trim();
    else if ((m = body.match(/^Author:\s*(.+)$/i))) cur.author ??= m[1].trim();
    else if ((m = body.match(/^!THEME\s+(.+)$/i))) cur.themes.push(m[1].trim());
    else if ((m = body.match(/^!KEYWORDS\s+(.+)$/i)))
      cur.keywords.push(...m[1].split(',').map((k) => k.trim()).filter(Boolean));
    else if (
      cur.title === null &&
      cur.refs.length === 0 &&
      !body.startsWith('!') &&
      !body.startsWith('//') &&
      !/^(STEP|ROTSTEP|BFC|NOFILE|MLCAD|LPUB|PLIST|GHOST|BUFEXCHG|CLEAR|PAUSE|SAVE|WRITE|PRINT)\b/i.test(body)
    ) {
      cur.title = body;
    }
  }
  return sections;
}

function countParts(sections: ParsedSection[]): number {
  const byName = new Map<string, ParsedSection>();
  for (const s of sections) byName.set(s.file.toLowerCase().replace(/\\/g, '/'), s);
  const memo = new Map<string, number>();
  const visit = (s: ParsedSection, depth: number): number => {
    const key = s.file.toLowerCase();
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    if (depth > 32) return 0;
    let total = 0;
    for (const ref of s.refs) {
      const sub = byName.get(ref);
      total += sub ? visit(sub, depth + 1) : 1;
    }
    memo.set(key, total);
    return total;
  };
  return sections.length ? visit(sections[0], 0) : 0;
}

function cleanAlternate(raw: string): string {
  return raw
    .replace(/[-_]+/g, ' ')
    .replace(/^\s*\d{4,}\s+/, '') // "120270---Racer" → "Racer"
    .replace(/\bB Model\b/i, 'Model B')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripExt(s: string): string {
  return s.replace(/\.(ldr|mpd|dat)$/i, '').trim();
}

/** "42004 - Mini Backhoe Loader - Telehandler.ldr" → "Mini Backhoe Loader - Telehandler" */
function stripSetPrefix(s: string): string {
  return stripExt(s).replace(/^\d+(-\d+)?\s*-\s*/, '').trim();
}

function pickMetadataName(sections: ParsedSection[], baseName: string): string {
  const main = sections[0];
  const candidates = [
    main?.title,
    main?.name ? stripSetPrefix(main.name) : null,
    main ? stripSetPrefix(main.file) : null,
    ...sections.slice(1, 3).map((s) => s.title),
  ];
  for (const c of candidates) {
    if (c && !GENERIC_TITLES.test(c.trim()) && !/^name:/i.test(c)) return c.trim();
  }
  return baseName;
}

function mostSpecificTheme(...themes: Array<string | null | undefined>): string {
  let best = '';
  for (const t of themes) {
    if (!t) continue;
    if (t.split('/').length > best.split('/').length || (!best && t)) best = t;
  }
  return best.replace(/\s*\/\s*/g, ' / ') || 'Necunoscută';
}

/** Expensive part (file parsing) — cached per file size/mtime. */
interface RawModelMeta {
  metaName: string;
  author: string | null;
  themes: string[];
  keywords: string[];
  partCount: number;
}

function extractRawMeta(relFile: string, text: string): RawModelMeta {
  const baseName = path.basename(relFile).replace(/\.(mpd|ldr)$/i, '');
  const sections = parseSections(text, path.basename(relFile));
  const main = sections[0];
  return {
    metaName: pickMetadataName(sections, baseName),
    author: main?.author ?? null,
    themes: main?.themes ?? [],
    keywords: Array.from(new Set(main?.keywords ?? [])),
    partCount: countParts(sections),
  };
}

/** Cheap part — always recomputed so catalog/classification changes apply immediately. */
function finalizeModel(relFile: string, raw: RawModelMeta): OmrCatalogModel {
  const baseName = path.basename(relFile).replace(/\.(mpd|ldr)$/i, '');
  const fileMatch = baseName.match(/^(\d+-\d+)(?:_(.+))?$/);
  const setNumber = fileMatch ? fileMatch[1] : null;
  const alternate = fileMatch?.[2] ? cleanAlternate(fileMatch[2]) : null;
  const info = setNumber ? getSetCatalog().get(setNumber.toLowerCase()) : undefined;
  const name = info?.name ?? raw.metaName;

  return {
    file: relFile,
    setNumber,
    name,
    alternate: alternate || null,
    theme: mostSpecificTheme(info?.theme, ...raw.themes),
    modelType: classifyModelType(alternate, name, raw.metaName, raw.keywords.join(' ')),
    year: info?.year ?? null,
    author: raw.author,
    keywords: raw.keywords,
    partCount: raw.partCount,
  };
}

export function describeModel(relFile: string, text: string): OmrCatalogModel {
  return finalizeModel(relFile, extractRawMeta(relFile, text));
}

// ---------------------------------------------------------------------------
// Index build
// ---------------------------------------------------------------------------

function listModelFiles(dir: string, rel = ''): string[] {
  let out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out = out.concat(listModelFiles(dir, r));
    // Any .mpd; .ldr only when named after a set ("42004-1.ldr"), so LDraw samples (car.ldr) are skipped
    else if (/\.mpd$/i.test(e.name) || /^\d+-\d+.*\.ldr$/i.test(e.name)) out.push(r);
  }
  return out;
}

const CACHE_VERSION = 1;
type Cache = Record<string, { v: number; size: number; mtimeMs: number; raw: RawModelMeta }>;

function readCache(): Cache {
  try {
    return JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) as Cache;
  } catch {
    return {};
  }
}

export interface BuildResult {
  written: boolean;
  count: number;
  skipped: boolean;
  catalog?: OmrCatalog;
}

/**
 * Rebuilds the catalog from public/ldraw/models. If the folder does not exist (e.g. CI without
 * the LDraw library) the committed catalog is left untouched.
 */
export function buildOmrCatalog(opts: { modelsDir?: string; outPath?: string } = {}): BuildResult {
  const modelsDir = opts.modelsDir ?? OMR_MODELS_DIR;
  const outPath = opts.outPath ?? OMR_CATALOG_PATH;
  if (!fs.existsSync(modelsDir)) return { written: false, count: 0, skipped: true };

  const cache = readCache();
  const nextCache: Cache = {};
  const models: OmrCatalogModel[] = [];

  for (const rel of listModelFiles(modelsDir).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
    const abs = path.join(modelsDir, rel);
    const stat = fs.statSync(abs);
    const hit = cache[rel];
    const raw =
      hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs && hit.v === CACHE_VERSION
        ? hit.raw
        : extractRawMeta(rel, fs.readFileSync(abs, 'utf8'));
    if (raw.partCount === 0) continue; // empty / broken file
    nextCache[rel] = { v: CACHE_VERSION, size: stat.size, mtimeMs: stat.mtimeMs, raw };
    models.push(finalizeModel(rel, raw));
  }

  try {
    fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
    fs.writeFileSync(CACHE_PATH, JSON.stringify(nextCache));
  } catch {
    // Cache is optional
  }

  const catalog: OmrCatalog = { version: 1, models };
  const json = `${JSON.stringify(catalog, null, 2)}\n`;
  let previous = '';
  try {
    previous = fs.readFileSync(outPath, 'utf8');
  } catch {
    // First run
  }
  if (previous.replace(/\r\n/g, '\n') === json) return { written: false, count: models.length, skipped: false, catalog };
  fs.writeFileSync(outPath, json);
  return { written: true, count: models.length, skipped: false, catalog };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const t0 = Date.now();
  const res = buildOmrCatalog();
  if (res.skipped) {
    console.log(`Folderul ${path.relative(projectRoot, OMR_MODELS_DIR)} nu există — catalogul rămâne neschimbat.`);
  } else {
    console.log(
      `${res.count} modele indexate în ${Date.now() - t0} ms → ${path.relative(projectRoot, OMR_CATALOG_PATH)}` +
        (res.written ? '' : ' (fără modificări)')
    );
    if (process.argv.includes('--verbose') && res.catalog) {
      for (const m of res.catalog.models) {
        console.log(
          `${m.file.padEnd(44)} ${(m.name + (m.alternate ? ` [${m.alternate}]` : '')).padEnd(48)} ${String(m.year ?? '?').padEnd(5)} ${m.modelType.padEnd(30)} ${m.theme}`
        );
      }
    }
  }
}
