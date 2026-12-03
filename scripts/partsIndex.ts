/**
 * Automatic incremental scanner for all LDraw parts in:
 *   - public/ldraw/parts/             (official library, takes precedence)
 *   - public/ldraw/unofficial/parts/  (unofficial Parts Tracker library)
 *
 * Generates:
 *   - src/ldraw/technicPartsIndex.json  (UTF-8 BOM, official + unofficial Technic parts)
 *   - public/ldraw/allPartsIndex.json   (compact [id, name] tuples for all active parts, lazy-loaded)
 *
 *   npm run index:parts                 incremental scan (uses dir mtime fast-path)
 *   npm run index:parts -- --force      re-stat files and rebuild if any .dat changed
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const LDRAW_OFFICIAL_PARTS_DIR = path.join(projectRoot, 'public', 'ldraw', 'parts');
export const LDRAW_UNOFFICIAL_PARTS_DIR = path.join(projectRoot, 'public', 'ldraw', 'unofficial', 'parts');
export const TECHNIC_INDEX_PATH = path.join(projectRoot, 'src', 'ldraw', 'technicPartsIndex.json');
export const ALL_PARTS_INDEX_PATH = path.join(projectRoot, 'public', 'ldraw', 'allPartsIndex.json');
const DEFAULT_CACHE_PATH = path.join(projectRoot, 'node_modules', '.cache', 'ldraw-parts-index-cache.json');

const CACHE_VERSION = 1;
const HEADER_READ_BYTES = 512;

interface CachedFileEntry {
  mtimeMs: number;
  size: number;
  id: string;
  name: string;
  isTechnic: boolean;
  skip: boolean;
}

interface PartsIndexCache {
  version: number;
  dirMtimes: {
    official: number;
    unofficial: number;
  };
  files: Record<string, CachedFileEntry>;
}

export interface BuildPartsIndexOptions {
  force?: boolean;
  officialDir?: string;
  unofficialDir?: string;
  technicOutPath?: string;
  allOutPath?: string;
  cachePath?: string;
}

export interface BuildPartsIndexResult {
  technicCount: number;
  allCount: number;
  technicWritten: boolean;
  allWritten: boolean;
  scannedFiles: number;
}

/** Classifies an LDraw .dat file header (first 512 bytes). */
export function classifyDatHeader(headerText: string): {
  name: string;
  isTechnic: boolean;
  skip: boolean;
} {
  const firstLine = (headerText.split(/\r?\n/, 1)[0] ?? '').replace(/^0\s*/, '').trim();
  if (
    !firstLine ||
    firstLine.startsWith('~') ||
    firstLine.startsWith('_') ||
    firstLine.startsWith('=') ||
    /^~?Moved to\b|\(obsolete\)/i.test(firstLine)
  ) {
    return { name: firstLine, isTechnic: false, skip: true };
  }
  const isTechnic =
    /technic/i.test(firstLine) || /^0\s+!CATEGORY\s+Technic\b/im.test(headerText);
  return { name: firstLine, isTechnic, skip: false };
}

function readHeaderText(filePath: string): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(HEADER_READ_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, HEADER_READ_BYTES, 0);
    return buf.toString('latin1', 0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function getDirMtimeMs(dirPath: string): number {
  try {
    return fs.statSync(dirPath).mtimeMs;
  } catch {
    return -1;
  }
}

function readJsonWithoutBom<T>(filePath: string): T | null {
  try {
    let raw = fs.readFileSync(filePath, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeIfChanged(filePath: string, content: string): boolean {
  let prev: string | null = null;
  try {
    prev = fs.readFileSync(filePath, 'utf8');
  } catch {
    // New file
  }
  if (prev === content) return false;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return true;
}

export function buildPartsIndex(options: BuildPartsIndexOptions = {}): BuildPartsIndexResult {
  const officialDir = options.officialDir ?? LDRAW_OFFICIAL_PARTS_DIR;
  const unofficialDir = options.unofficialDir ?? LDRAW_UNOFFICIAL_PARTS_DIR;
  const technicOutPath = options.technicOutPath ?? TECHNIC_INDEX_PATH;
  const allOutPath = options.allOutPath ?? ALL_PARTS_INDEX_PATH;
  const cachePath = options.cachePath ?? DEFAULT_CACHE_PATH;
  const force = Boolean(options.force);

  const officialMtime = getDirMtimeMs(officialDir);
  const unofficialMtime = getDirMtimeMs(unofficialDir);

  let cache: PartsIndexCache | null = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as PartsIndexCache;
    if (parsed && parsed.version === CACHE_VERSION && parsed.files) {
      cache = parsed;
    }
  } catch {
    // No cache yet
  }

  // Warm fast-path: if neither parts directory changed and both outputs already exist, skip scanning
  if (
    !force &&
    cache &&
    cache.dirMtimes.official === officialMtime &&
    cache.dirMtimes.unofficial === unofficialMtime &&
    fs.existsSync(technicOutPath) &&
    fs.existsSync(allOutPath)
  ) {
    const existingTech = readJsonWithoutBom<Array<{ id: string; name: string }>>(technicOutPath);
    const existingAll = readJsonWithoutBom<Array<[string, string]>>(allOutPath);
    if (existingTech && existingAll) {
      return {
        technicCount: existingTech.length,
        allCount: existingAll.length,
        technicWritten: false,
        allWritten: false,
        scannedFiles: 0,
      };
    }
  }

  const nextFilesCache: Record<string, CachedFileEntry> = {};
  const partsById = new Map<string, { id: string; name: string; isTechnic: boolean }>();
  let scannedFiles = 0;

  const scanSource = (dirPath: string, prefix: 'official' | 'unofficial', isFallback: boolean) => {
    if (!fs.existsSync(dirPath)) return;
    for (const fileName of fs.readdirSync(dirPath)) {
      if (!fileName.toLowerCase().endsWith('.dat')) continue;
      const id = fileName.slice(0, -4);
      const idLower = id.toLowerCase();
      const cacheKey = `${prefix}:${idLower}`;
      const fullPath = path.join(dirPath, fileName);

      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;

      const hit = cache?.files[cacheKey];
      let entry: CachedFileEntry;
      if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
        entry = hit;
      } else {
        scannedFiles++;
        const parsed = classifyDatHeader(readHeaderText(fullPath));
        entry = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          id,
          name: parsed.name,
          isTechnic: parsed.isTechnic,
          skip: parsed.skip,
        };
      }

      nextFilesCache[cacheKey] = entry;
      if (entry.skip) continue;
      if (isFallback && partsById.has(idLower)) continue;
      partsById.set(idLower, { id: entry.id, name: entry.name, isTechnic: entry.isTechnic });
    }
  };

  // Official parts/ wins over unofficial/parts/
  scanSource(officialDir, 'official', false);
  scanSource(unofficialDir, 'unofficial', true);

  const sorted = Array.from(partsById.values()).sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  );

  const technicEntries = sorted
    .filter((p) => p.isTechnic)
    .map((p) => ({ id: p.id, name: p.name }));
  const allEntries: Array<[string, string]> = sorted.map((p) => [p.id, p.name]);

  const technicWritten = writeIfChanged(technicOutPath, `\ufeff${JSON.stringify(technicEntries)}`);
  const allWritten = writeIfChanged(allOutPath, JSON.stringify(allEntries));

  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const nextCache: PartsIndexCache = {
      version: CACHE_VERSION,
      dirMtimes: { official: officialMtime, unofficial: unofficialMtime },
      files: nextFilesCache,
    };
    fs.writeFileSync(cachePath, JSON.stringify(nextCache), 'utf8');
  } catch {
    // Cache is optional
  }

  return {
    technicCount: technicEntries.length,
    allCount: allEntries.length,
    technicWritten,
    allWritten,
    scannedFiles,
  };
}

const isCli =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const t0 = Date.now();
  const force = process.argv.includes('--force');
  const res = buildPartsIndex({ force });
  console.log(
    `[parts-index] ${res.technicCount} Technic + ${res.allCount} total piese indexate în ${Date.now() - t0} ms (scanate: ${res.scannedFiles}, actualizate: technic=${res.technicWritten}, all=${res.allWritten})`
  );
}
