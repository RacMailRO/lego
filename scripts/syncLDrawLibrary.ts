/**
 * Keeps the local LDraw parts library (public/ldraw) in sync with the official releases on
 * https://library.ldraw.org/updates (monthly lcadYYMM.zip archives).
 *
 *   npm run ldraw:sync                 apply every official update newer than the local library
 *   npm run ldraw:sync -- --check      only report what is available, change nothing
 *   npm run ldraw:sync -- --dry-run    download and list the files an update would write
 *   npm run ldraw:sync -- --if-stale   (used by `npm run dev`) at most one check per 24 h; network
 *                                      problems are reported but never stop the dev server
 *   npm run ldraw:sync -- --rebuild-derived   regenerate the derived data for the last sync's files
 *
 * After applying updates it regenerates the data derived from the library:
 *   src/ldraw/pFiles.json, src/ldraw/hires48.json      primitive lists used by the loaders
 *   src/ldraw/technicPartsIndex.json                    new/renamed Technic parts
 *   src/ldraw/connectors.json                           via scripts/extractConnectors.ts
 * The release is recorded in public/ldraw/library-version.json and the changed files (to upload
 * to the server next to index.html) in scripts/data/ldraw-last-sync.txt. Files an update overwrites
 * are kept in .ldraw-backup/<release>/ (copy them back into public/ldraw to roll back).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const UPDATES_PAGE = 'https://library.ldraw.org/updates';
const ZIP_BASE = 'https://library.ldraw.org/library/updates';
const USER_AGENT = 'Mozilla/5.0 (compatible; TechnicStudio-LDrawSync/1.0)';
const STALE_MS = 24 * 60 * 60 * 1000;

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ldrawRoot = path.join(projectRoot, 'public', 'ldraw');
const statePath = path.join(ldrawRoot, 'library-version.json');
const reportPath = path.join(projectRoot, 'scripts', 'data', 'ldraw-last-sync.txt');
const srcLdraw = path.join(projectRoot, 'src', 'ldraw');
/** Overwritten library files, per release (outside public/, so never deployed) */
const backupRoot = path.join(projectRoot, '.ldraw-backup');

interface SyncState {
  /** Latest official release contained in the local library, "YYYY-MM" */
  release: string;
  checkedAt?: string;
  history?: Array<{ release: string; appliedAt: string; files: number }>;
}

const args = new Set(process.argv.slice(2));
const CHECK_ONLY = args.has('--check');
const DRY_RUN = args.has('--dry-run');
const IF_STALE = args.has('--if-stale');
const SKIP_CONNECTORS = args.has('--skip-connectors');
const REBUILD_DERIVED = args.has('--rebuild-derived');

const log = (msg: string) => console.log(`[ldraw-sync] ${msg}`);

// ---------------------------------------------------------------------------------------------
// Local release
// ---------------------------------------------------------------------------------------------

function readState(): SyncState | null {
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8')) as SyncState;
  } catch {
    return null;
  }
}

function writeState(state: SyncState): void {
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

/** Newest "!LDRAW_ORG ... UPDATE YYYY-MM" found in the library headers (first run only). */
function detectLocalRelease(): string {
  let best = '0000-00';
  const re = /^0\s+!LDRAW_ORG\b.*\bUPDATE\s+(\d{4})-(\d{2})/im;
  for (const dir of ['parts', path.join('parts', 's'), 'p']) {
    const full = path.join(ldrawRoot, dir);
    if (!fs.existsSync(full)) continue;
    for (const f of fs.readdirSync(full)) {
      if (!f.toLowerCase().endsWith('.dat')) continue;
      const fd = fs.openSync(path.join(full, f), 'r');
      const buf = Buffer.alloc(1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const m = buf.toString('latin1', 0, n).match(re);
      if (m) {
        const rel = `${m[1]}-${m[2]}`;
        if (rel > best) best = rel;
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Remote releases
// ---------------------------------------------------------------------------------------------

async function fetchWithTimeout(url: string, ms: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

/** Official update archives listed on the updates page, oldest first: [{release, url}] */
async function listRemoteReleases(): Promise<Array<{ release: string; url: string }>> {
  const html = await (await fetchWithTimeout(UPDATES_PAGE, 15000)).text();
  const found = new Map<string, string>();
  for (const m of html.matchAll(/lcad(\d{2})(\d{2})\.zip/gi)) {
    const yy = Number(m[1]);
    const release = `${yy >= 90 ? 1900 + yy : 2000 + yy}-${m[2]}`;
    found.set(release, `${ZIP_BASE}/lcad${m[1]}${m[2]}.zip`);
  }
  return [...found].map(([release, url]) => ({ release, url })).sort((a, b) => a.release.localeCompare(b.release));
}

// ---------------------------------------------------------------------------------------------
// Minimal ZIP reader (stored + deflate), no dependencies
// ---------------------------------------------------------------------------------------------

function readZip(buf: Buffer): Array<{ name: string; data: Buffer }> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Arhivă ZIP invalidă (lipsește directorul central)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: Array<{ name: string; data: Buffer }> = [];
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Intrare ZIP coruptă');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('latin1', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    const data = method === 0 ? Buffer.from(raw) : method === 8 ? zlib.inflateRawSync(raw) : null;
    if (!data) throw new Error(`Metodă de compresie nesuportată (${method}) pentru ${name}`);
    out.push({ name, data });
  }
  return out;
}

/** Library-relative target path for a zip entry, or null for files we do not keep. */
function targetPath(entryName: string): string | null {
  let rel = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
  rel = rel.replace(/^ldraw\//i, '');
  const lower = rel.toLowerCase();
  if (lower.startsWith('parts/') || lower.startsWith('p/')) return lower;
  if (lower.startsWith('models/')) return rel;
  if (/^ldc(onfig|fgalt)[^/]*\.ldr$/i.test(rel)) return rel;
  return null;
}

// ---------------------------------------------------------------------------------------------
// Derived data
// ---------------------------------------------------------------------------------------------

function readJsonWithBom<T>(file: string): T {
  let text = fs.readFileSync(file, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return JSON.parse(text) as T;
}

function writeJsonWithBom(file: string, value: unknown): void {
  fs.writeFileSync(file, `﻿${JSON.stringify(value)}`);
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** pFiles.json = p/*.dat + 8/* + 48/*; hires48.json = p/48/*.dat (lower case, sorted). */
function regeneratePrimitiveLists(): string[] {
  const changed: string[] = [];
  const list = (dir: string) =>
    fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.dat')).map((f) => f.toLowerCase()) : [];
  const pDir = path.join(ldrawRoot, 'p');
  const hires = list(path.join(pDir, '48')).sort();
  const pFiles = [
    ...list(pDir),
    ...list(path.join(pDir, '8')).map((f) => `8/${f}`),
    ...hires.map((f) => `48/${f}`),
  ].sort();
  for (const [file, next] of [
    ['pFiles.json', pFiles],
    ['hires48.json', hires],
  ] as const) {
    const full = path.join(srcLdraw, file);
    const prev = readJsonWithBom<string[]>(full);
    if (!sameList([...prev].sort(), next)) {
      writeJsonWithBom(full, next);
      changed.push(file);
    }
  }
  return changed;
}

/** Adds new Technic parts from the update and refreshes renamed ones. Returns the number of changes. */
function updateTechnicIndex(changedPartFiles: string[]): number {
  const indexPath = path.join(srcLdraw, 'technicPartsIndex.json');
  let index = readJsonWithBom<Array<{ id: string; name: string }>>(indexPath);
  const byId = new Map(index.map((e) => [e.id.toLowerCase(), e]));
  const removed = new Set<string>();
  let changes = 0;
  const describe = (id: string) => {
    const file = path.join(ldrawRoot, 'parts', `${id}.dat`);
    if (!fs.existsSync(file)) return null;
    return (fs.readFileSync(file, 'latin1').split(/\r?\n/, 1)[0] ?? '').replace(/^0\s+/, '').trim();
  };
  const add = (id: string, name: string) => {
    const entry = { id, name };
    index.push(entry);
    byId.set(id, entry);
    changes++;
  };
  for (const rel of changedPartFiles) {
    const m = rel.match(/^parts\/([^/]+)\.dat$/);
    if (!m) continue;
    const id = m[1];
    const name = describe(id) ?? '';
    const existing = byId.get(id);
    const moved = name.match(/^~Moved to\s+(\S+)/i);
    if (existing) {
      if (moved || /^~|\(obsolete\)/i.test(name)) {
        // Renumbered or retired: drop the old id, keep the part under its new number
        removed.add(id);
        byId.delete(id);
        changes++;
        const target = moved?.[1].replace(/\.dat$/i, '').toLowerCase();
        const targetName = target ? describe(target) : null;
        if (target && targetName && !byId.has(target)) add(target, targetName);
      } else if (existing.name !== name) {
        existing.name = name;
        changes++;
      }
      continue;
    }
    if (!/technic/i.test(name) || /^[~_=]|moved to|\(obsolete\)/i.test(name)) continue;
    add(id, name);
  }
  if (changes > 0) {
    index = index.filter((e) => !removed.has(e.id.toLowerCase()));
    index.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    writeJsonWithBom(indexPath, index);
  }
  return changes;
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  if (!fs.existsSync(path.join(ldrawRoot, 'parts'))) {
    log(`Biblioteca LDraw lipsește din ${ldrawRoot} (vezi docs/PROGRESS_AND_ARCHITECTURE.md, secțiunea 6).`);
    if (IF_STALE) return;
    process.exit(1);
  }

  let state = readState();
  if (REBUILD_DERIVED) {
    // Re-run the derived-data step for the files of the last sync (e.g. after a manual install)
    const files = fs.existsSync(reportPath)
      ? fs
          .readFileSync(reportPath, 'utf8')
          .split(/\r?\n/)
          .filter((l) => l.startsWith('ldraw/') && l !== 'ldraw/library-version.json')
          .map((l) => l.slice('ldraw/'.length))
      : [];
    rebuildDerived(files, state?.release ?? detectLocalRelease());
    return;
  }
  if (!state) {
    log('Prima rulare: detectez versiunea bibliotecii locale din antetele pieselor…');
    state = { release: detectLocalRelease(), history: [] };
    if (!DRY_RUN && !CHECK_ONLY) writeState(state);
  }

  if (IF_STALE && state.checkedAt && Date.now() - Date.parse(state.checkedAt) < STALE_MS) return;

  let remote: Array<{ release: string; url: string }>;
  try {
    remote = await listRemoteReleases();
  } catch (err) {
    log(`Nu am putut verifica actualizările (${(err as Error).message}). Biblioteca rămâne la ${state.release}.`);
    if (IF_STALE) return;
    process.exit(1);
  }
  if (remote.length === 0) {
    log('Pagina de actualizări nu conține nicio arhivă lcadYYMM.zip; formatul s-a schimbat?');
    if (IF_STALE) return;
    process.exit(1);
  }

  const pending = remote.filter((r) => r.release > state!.release);
  const latest = remote[remote.length - 1].release;
  if (pending.length === 0) {
    log(`Biblioteca LDraw e la zi (${state.release}).`);
    if (!DRY_RUN && !CHECK_ONLY) writeState({ ...state, checkedAt: new Date().toISOString() });
    return;
  }
  log(`Local: ${state.release} · disponibil: ${latest} · de aplicat: ${pending.map((p) => p.release).join(', ')}`);
  if (pending.length > 24) {
    log('Biblioteca e cu peste 2 ani în urmă; mai simplu: descarcă complete.zip (vezi docs) și rulează din nou.');
  }
  if (CHECK_ONLY) return;

  const written = new Set<string>();
  for (const upd of pending) {
    log(`Descarc ${upd.url}…`);
    const buf = Buffer.from(await (await fetchWithTimeout(upd.url, 120000)).arrayBuffer());
    const entries = readZip(buf);
    let count = 0;
    for (const e of entries) {
      const rel = targetPath(e.name);
      if (!rel) continue;
      count++;
      written.add(rel);
      if (DRY_RUN) continue;
      const out = path.join(ldrawRoot, rel);
      if (fs.existsSync(out)) {
        // Keep the overwritten version so an update can be rolled back
        const backup = path.join(backupRoot, upd.release, rel);
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        fs.copyFileSync(out, backup);
      }
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, e.data);
    }
    log(`${upd.release}: ${count} fișiere${DRY_RUN ? ' (dry-run, nimic scris)' : ' aplicate'}`);
    if (!DRY_RUN) {
      state = {
        release: upd.release,
        checkedAt: new Date().toISOString(),
        history: [...(state.history ?? []), { release: upd.release, appliedAt: new Date().toISOString(), files: count }],
      };
      writeState(state);
    }
  }

  const files = [...written].sort();
  if (DRY_RUN) {
    for (const f of files.slice(0, 40)) log(`  ${f}`);
    if (files.length > 40) log(`  … și încă ${files.length - 40}`);
    return;
  }
  rebuildDerived(files, state.release);
}

/** Regenerates the data derived from the library for the given changed files and writes the report. */
function rebuildDerived(files: string[], release: string): void {
  const derived = regeneratePrimitiveLists();
  const indexChanges = updateTechnicIndex(files);
  if (indexChanges > 0) derived.push(`technicPartsIndex.json (${indexChanges} piese noi/redenumite)`);

  if (!SKIP_CONNECTORS) {
    log('Regenerez conectorii (scripts/extractConnectors.ts)…');
    execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join('scripts', 'extractConnectors.ts')], {
      cwd: projectRoot,
      stdio: 'inherit',
    });
    derived.push('connectors.json');
  }

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(
    reportPath,
    [
      `# Sincronizare LDraw ${new Date().toISOString()} → ${release}`,
      '# Fișiere de urcat pe server (relativ la folderul cu index.html):',
      ...files.map((f) => `ldraw/${f}`),
      'ldraw/library-version.json',
      '',
    ].join('\n')
  );
  log(`Gata: biblioteca e la ${release}. ${files.length} fișiere actualizate; date regenerate: ${derived.join(', ') || 'niciuna'}.`);
  log(`Lista fișierelor pentru server: ${path.relative(projectRoot, reportPath)} (aplicația trebuie reconstruită: npm run build).`);
}

main().catch((err) => {
  log(`Eroare: ${(err as Error).message}`);
  process.exit(IF_STALE ? 0 : 1);
});
