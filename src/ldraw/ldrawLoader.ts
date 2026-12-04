import * as THREE from 'three';
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import hires48 from './hires48.json';
import pFiles from './pFiles.json';

const HIRES_48_SET = new Set<string>(hires48 as string[]);
const P_FILES_SET = new Set<string>(pFiles as string[]);
const LDU_TO_STUD = 0.05; // 1 stud pitch = 20 LDU
const MIRROR_SUFFIX = '__mirror_x';

export interface LDrawColorInfo {
  hex: string;
  opacity: number;
}

interface ParsedSubRef {
  colorCode: string;
  m0: number;
  m1: number;
  m2: number;
  m3: number;
  m4: number;
  m5: number;
  m6: number;
  m7: number;
  m8: number;
  m9: number;
  m10: number;
  m11: number;
  flipWinding: boolean;
  subKey: string;
}

interface ParsedDat {
  /** Local-space LDU triangle coordinates (9 floats per triangle), normalized to CCW winding. */
  tris: Float32Array;
  triColors: string[];
  refs: ParsedSubRef[];
}

interface CompiledLduTris {
  main: Float32Array;
  printed: Float32Array;
  printedRgb: Float32Array;
}

interface CachedDatEntry {
  text: string;
  unofficial: boolean;
}

const ldrawGeometryCache = new Map<string, THREE.BufferGeometry>();
const ldrawPrintedGeometryCache = new Map<string, THREE.BufferGeometry>();
const inFlightLoads = new Map<string, Promise<THREE.BufferGeometry>>();

const embeddedDatCache = new Map<string, string>();
const ldrawDatTextCache = new Map<string, CachedDatEntry | null>();
const inFlightDatFetches = new Map<string, Promise<CachedDatEntry | null>>();
const parsedDatCache = new Map<string, ParsedDat>();
const compiledSubCache = new Map<string, CompiledLduTris>();

const FALLBACK_COLORS: Record<string, LDrawColorInfo> = {
  '0': { hex: '#1b2a34', opacity: 1 },
  '1': { hex: '#1e5aa8', opacity: 1 },
  '2': { hex: '#00852b', opacity: 1 },
  '4': { hex: '#b40000', opacity: 1 },
  '6': { hex: '#543324', opacity: 1 },
  '7': { hex: '#8a928d', opacity: 1 },
  '8': { hex: '#545955', opacity: 1 },
  '10': { hex: '#58ab41', opacity: 1 },
  '14': { hex: '#fac80a', opacity: 1 },
  '15': { hex: '#f4f4f4', opacity: 1 },
  '16': { hex: '#a0a5a9', opacity: 1 },
  '19': { hex: '#d7ba8c', opacity: 1 },
  '24': { hex: '#333333', opacity: 1 },
  '25': { hex: '#d67923', opacity: 1 },
  '27': { hex: '#b5bb05', opacity: 1 },
  '33': { hex: '#0020a0', opacity: 0.502 },
  '36': { hex: '#c91a09', opacity: 0.502 },
  '41': { hex: '#55a5af', opacity: 0.502 },
  '46': { hex: '#f5cd2f', opacity: 0.502 },
  '47': { hex: '#fcfcfc', opacity: 0.502 },
  '70': { hex: '#5f3109', opacity: 1 },
  '71': { hex: '#a0a5a9', opacity: 1 },
  '72': { hex: '#6c6e68', opacity: 1 },
  '85': { hex: '#3e3c39', opacity: 1 },
  '256': { hex: '#212121', opacity: 1 },
  '272': { hex: '#19325a', opacity: 1 },
  '288': { hex: '#184632', opacity: 1 },
  '320': { hex: '#720e0f', opacity: 1 },
  '323': { hex: '#9dc3f7', opacity: 1 },
  '378': { hex: '#8899ab', opacity: 1 },
};

const ldConfigColorMap = new Map<string, LDrawColorInfo>(Object.entries(FALLBACK_COLORS));
const linearRgbCache = new Map<string, [number, number, number]>();
let colorsReadyPromise: Promise<void> | null = null;
let batchEndpointAvailable = true;

function normalizeDatKey(rawName: string): string {
  const cleaned = rawName.trim().replace(/\\/g, '/').toLowerCase();
  const stripped = cleaned.replace(/^(?:(?:parts|p|models)\/)+/, '');
  if (!stripped) return '';
  if (stripped.endsWith('.dat') || stripped.endsWith('.ldr')) return stripped;
  return `${stripped}.dat`;
}

function canUseBatchEndpoint(): boolean {
  return (
    batchEndpointAvailable &&
    typeof window !== 'undefined' &&
    typeof window.location?.protocol === 'string' &&
    window.location.protocol.startsWith('http') &&
    typeof fetch === 'function'
  );
}

function parseLDConfigText(text: string): void {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('0 !COLOUR')) continue;
    const codeMatch = line.match(/\bCODE\s+(\d+)\b/i);
    const valMatch = line.match(/\bVALUE\s+(#[0-9a-fA-F]{6})\b/i);
    if (!codeMatch || !valMatch) continue;
    const alphaMatch = line.match(/\bALPHA\s+(\d+)\b/i);
    const alpha = alphaMatch ? Number(alphaMatch[1]) : 255;
    const opacity = alpha < 255 ? Math.min(0.65, alpha / 255 || 0.5) : 1.0;
    ldConfigColorMap.set(codeMatch[1], {
      hex: valMatch[1].toLowerCase(),
      opacity,
    });
  }
  linearRgbCache.clear();
}

async function ensureColorsLoaded(): Promise<void> {
  if (!colorsReadyPromise) {
    colorsReadyPromise = (async () => {
      const cachedCfg = ldrawDatTextCache.get('ldconfig.ldr')?.text;
      if (cachedCfg) {
        parseLDConfigText(cachedCfg);
        return;
      }
      if (typeof fetch !== 'function' || typeof window === 'undefined') return;
      try {
        const res = await fetch('/ldraw/LDConfig.ldr');
        if (res.ok) {
          const text = await res.text();
          ldrawDatTextCache.set('ldconfig.ldr', { text, unofficial: false });
          parseLDConfigText(text);
        }
      } catch {
        // Fallback color map remains active
      }
    })();
  }
  await colorsReadyPromise;
}

function getLinearRgbForColor(colorCode: string): [number, number, number] {
  const cached = linearRgbCache.get(colorCode);
  if (cached) return cached;

  let hex = ldConfigColorMap.get(colorCode)?.hex;
  if (!hex) {
    const directHex = colorCode.match(/^0x2([0-9a-f]{6})$/i);
    hex = directHex ? `#${directHex[1]}` : '#333333';
  }
  const c = new THREE.Color(hex);
  const rgb: [number, number, number] = [c.r, c.g, c.b];
  linearRgbCache.set(colorCode, rgb);
  return rgb;
}

function getEmbeddedDatText(key: string): string | null {
  const direct = embeddedDatCache.get(key);
  if (direct != null) return direct;
  if (!key.startsWith('s/')) {
    const withS = embeddedDatCache.get(`s/${key}`);
    if (withS != null) return withS;
  } else {
    const withoutS = embeddedDatCache.get(key.slice(2));
    if (withoutS != null) return withoutS;
  }
  const baseName = key.split('/').pop() ?? key;
  return embeddedDatCache.get(baseName) ?? null;
}

/** Text of a part file embedded by an imported .mpd (custom / inline geometry), or null. */
export function getEmbeddedLDrawFile(name: string): string | null {
  const raw = name.replace(/\\/g, '/').toLowerCase();
  return getEmbeddedDatText(raw) ?? getEmbeddedDatText(normalizeDatKey(raw));
}

/**
 * Registers embedded .dat subfiles extracted from an .mpd archive so custom/unofficial
 * parts resolve in memory and invalidate any stale caches for overridden names.
 */
export function registerEmbeddedLDrawFiles(files: Map<string, string>): void {
  for (const [name, content] of files.entries()) {
    const rawKey = name.replace(/\\/g, '/').toLowerCase();
    const normKey = normalizeDatKey(rawKey);
    const idNoExt = normKey.replace(/\.dat$/i, '');

    embeddedDatCache.set(rawKey, content);
    if (normKey) embeddedDatCache.set(normKey, content);

    for (const k of [rawKey, normKey]) {
      if (!k) continue;
      parsedDatCache.delete(k);
      parsedDatCache.delete(`u:${k}`);
      compiledSubCache.delete(k);
      compiledSubCache.delete(`u:${k}`);
    }
    for (const geomKey of [idNoExt, `${idNoExt}${MIRROR_SUFFIX}`]) {
      ldrawGeometryCache.delete(geomKey);
      ldrawPrintedGeometryCache.delete(geomKey);
    }
  }
}

function collectEmbeddedSubRefs(): string[] {
  const refs: string[] = [];
  for (const content of embeddedDatCache.values()) {
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trimStart();
      if (!trimmed.startsWith('1 ')) continue;
      const tokens = trimmed.split(/\s+/);
      if (tokens.length < 15) continue;
      const key = normalizeDatKey(tokens.slice(14).join(' '));
      if (key && getEmbeddedDatText(key) === null && !ldrawDatTextCache.has(key)) {
        refs.push(key);
      }
    }
  }
  return refs;
}

/**
 * Preloads the full transitive closure of LDraw .dat files (plus LDConfig.ldr)
 * in a single HTTP round trip via Vite's /__api/ldraw-batch endpoint.
 * Gracefully no-ops when the endpoint is unavailable (static hosts or Node tests).
 */
export async function preloadLDrawDatBatch(ldrawIds: string[]): Promise<void> {
  if (!canUseBatchEndpoint()) return;

  const missingSet = new Set<string>();
  for (const raw of ldrawIds) {
    const base = raw.endsWith(MIRROR_SUFFIX) ? raw.slice(0, -MIRROR_SUFFIX.length) : raw;
    const key = normalizeDatKey(base);
    if (!key) continue;
    if (getEmbeddedDatText(key) === null && !ldrawDatTextCache.has(key)) {
      missingSet.add(key);
    }
  }
  for (const sub of collectEmbeddedSubRefs()) {
    missingSet.add(sub);
  }
  if (!ldrawDatTextCache.has('ldconfig.ldr')) {
    missingSet.add('LDConfig.ldr');
  }

  if (missingSet.size === 0) return;

  try {
    const res = await fetch('/__api/ldraw-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: Array.from(missingSet) }),
    });
    if (!res.ok) {
      if (res.status === 404 || res.status === 405) {
        batchEndpointAvailable = false;
      }
      return;
    }
    const data = (await res.json()) as {
      files?: Record<string, string>;
      unofficialKeys?: string[];
      officialFallbackKeys?: string[];
      missing?: string[];
    };
    const unofficialSet = new Set(data.unofficialKeys ?? []);
    if (data.files) {
      for (const [k, text] of Object.entries(data.files)) {
        ldrawDatTextCache.set(k, { text, unofficial: unofficialSet.has(k) });
        if (k === 'ldconfig.ldr') {
          parseLDConfigText(text);
          colorsReadyPromise = Promise.resolve();
        }
      }
    }
    if (data.officialFallbackKeys) {
      for (const k of data.officialFallbackKeys) {
        const officialEntry = ldrawDatTextCache.get(k);
        if (officialEntry) {
          ldrawDatTextCache.set(`u:${k}`, { text: officialEntry.text, unofficial: false });
        }
      }
    }
    if (data.missing) {
      for (const k of data.missing) {
        const rawKey = k.startsWith('u:') ? k.slice(2) : k;
        if (getEmbeddedDatText(rawKey) === null) {
          ldrawDatTextCache.set(k, null);
        }
      }
    }
  } catch {
    // Fallback to individual /ldraw/* fetches
  }
}

let queuedSingleIds = new Set<string>();
let queuedSingleWaiters: Array<() => void> = [];
let queuedFlushScheduled = false;

function scheduleCoalescedBatchPreload(key: string): Promise<void> {
  if (!canUseBatchEndpoint()) return Promise.resolve();
  queuedSingleIds.add(key);
  return new Promise<void>((resolve) => {
    queuedSingleWaiters.push(resolve);
    if (queuedFlushScheduled) return;
    queuedFlushScheduled = true;
    queueMicrotask(async () => {
      const ids = Array.from(queuedSingleIds);
      const waiters = queuedSingleWaiters;
      queuedSingleIds = new Set();
      queuedSingleWaiters = [];
      queuedFlushScheduled = false;
      await preloadLDrawDatBatch(ids);
      for (const w of waiters) w();
    });
  });
}

/**
 * Official library paths first, then the same paths in the LDraw unofficial library
 * (public/ldraw/unofficial, the Parts Tracker's ldrawunf.zip): new parts not yet released
 * (e.g. 4368 Technic Engine Crank Disk) render with real geometry instead of a placeholder.
 * When a parent came from unofficial/, prefer unofficial subfiles first so updated
 * unofficial subparts match the unofficial parent instead of mixing with official ones.
 */
function getDatFetchCandidates(key: string, preferUnofficial = false): string[] {
  const official = getOfficialDatFetchCandidates(key);
  const unofficial = official.map((u) => u.replace(/^\/ldraw\//, '/ldraw/unofficial/'));
  return preferUnofficial ? [...unofficial, ...official] : [...official, ...unofficial];
}

function getOfficialDatFetchCandidates(key: string): string[] {
  if (key.startsWith('s/')) return [`/ldraw/parts/${key}`];
  if (key.startsWith('48/') || key.startsWith('8/')) {
    return [`/ldraw/p/${key}`, `/ldraw/p/${key.replace(/^(48|8)\//, '')}`];
  }
  if (P_FILES_SET.has(key)) {
    const out = [`/ldraw/p/${key}`];
    if (!key.includes('/') && HIRES_48_SET.has(key)) {
      out.push(`/ldraw/p/48/${key}`);
    }
    return out;
  }
  return [`/ldraw/parts/${key}`, `/ldraw/parts/s/${key}`, `/ldraw/p/${key}`];
}

async function fetchLDrawDatEntry(
  rawName: string,
  preferUnofficial = false
): Promise<CachedDatEntry | null> {
  const key = normalizeDatKey(rawName);
  if (!key) return null;

  const embedded = getEmbeddedDatText(key);
  if (embedded !== null) return { text: embedded, unofficial: false };

  const cacheKey = preferUnofficial ? `u:${key}` : key;
  const cached = ldrawDatTextCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const inFlight = inFlightDatFetches.get(cacheKey);
  if (inFlight) return inFlight;

  const promise = (async () => {
    if (typeof fetch !== 'function') {
      ldrawDatTextCache.set(cacheKey, null);
      inFlightDatFetches.delete(cacheKey);
      return null;
    }

    for (const url of getDatFetchCandidates(key, preferUnofficial)) {
      try {
        const res = await fetch(encodeURI(url));
        if (res.ok) {
          const text = await res.text();
          const entry: CachedDatEntry = {
            text,
            unofficial: url.startsWith('/ldraw/unofficial/'),
          };
          ldrawDatTextCache.set(cacheKey, entry);
          inFlightDatFetches.delete(cacheKey);
          return entry;
        }
      } catch {
        // Try next candidate
      }
    }

    ldrawDatTextCache.set(cacheKey, null);
    inFlightDatFetches.delete(cacheKey);
    return null;
  })();

  inFlightDatFetches.set(cacheKey, promise);
  return promise;
}

/**
 * Fetches an LDraw .dat file from embedded MPD cache, shared text cache, or /ldraw/*.
 * Shared by both 3D geometry compilation and runtime connector extraction.
 */
export async function fetchLDrawDatText(
  rawName: string,
  preferUnofficial = false
): Promise<string | null> {
  return (await fetchLDrawDatEntry(rawName, preferUnofficial))?.text ?? null;
}

function parseDatText(text: string): ParsedDat {
  const tris: number[] = [];
  const triColors: string[] = [];
  const refs: ParsedSubRef[] = [];

  let bfcCCW = true;
  let bfcInvertNext = false;

  const lines = text.split(/\r?\n/);
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li].trim();
    if (!line) continue;

    if (line.charCodeAt(0) === 48 /* '0' */) {
      if (/^0\s+BFC\b/i.test(line)) {
        const tokens = line.split(/\s+/);
        for (let ti = 2; ti < tokens.length; ti++) {
          const tok = tokens[ti].toUpperCase();
          if (tok === 'CERTIFY' || tok === 'NOCERTIFY') {
            bfcCCW = true;
          } else if (tok === 'CW') {
            bfcCCW = false;
          } else if (tok === 'CCW') {
            bfcCCW = true;
          } else if (tok === 'INVERTNEXT') {
            bfcInvertNext = true;
          }
        }
      }
      continue;
    }

    const tokens = line.split(/\s+/);
    const lineType = tokens[0];

    if (lineType === '1' && tokens.length >= 15) {
      const m3 = parseFloat(tokens[2]);
      const m7 = parseFloat(tokens[3]);
      const m11 = parseFloat(tokens[4]);
      const m0 = parseFloat(tokens[5]);
      const m1 = parseFloat(tokens[6]);
      const m2 = parseFloat(tokens[7]);
      const m4 = parseFloat(tokens[8]);
      const m5 = parseFloat(tokens[9]);
      const m6 = parseFloat(tokens[10]);
      const m8 = parseFloat(tokens[11]);
      const m9 = parseFloat(tokens[12]);
      const m10 = parseFloat(tokens[13]);

      const invert = bfcInvertNext;
      bfcInvertNext = false;

      const subKey = normalizeDatKey(tokens.slice(14).join(' '));
      if (!subKey) continue;

      const det =
        m0 * (m5 * m10 - m6 * m9) -
        m1 * (m4 * m10 - m6 * m8) +
        m2 * (m4 * m9 - m5 * m8);
      if (Math.abs(det) < 1e-12) continue;

      refs.push({
        colorCode: tokens[1],
        m0,
        m1,
        m2,
        m3,
        m4,
        m5,
        m6,
        m7,
        m8,
        m9,
        m10,
        m11,
        flipWinding: (det < 0) !== invert,
        subKey,
      });
    } else if (lineType === '3' && tokens.length >= 11) {
      const colorCode = tokens[1];
      const x0 = parseFloat(tokens[2]);
      const y0 = parseFloat(tokens[3]);
      const z0 = parseFloat(tokens[4]);
      const x1 = parseFloat(tokens[5]);
      const y1 = parseFloat(tokens[6]);
      const z1 = parseFloat(tokens[7]);
      const x2 = parseFloat(tokens[8]);
      const y2 = parseFloat(tokens[9]);
      const z2 = parseFloat(tokens[10]);
      if (bfcCCW) {
        tris.push(x0, y0, z0, x1, y1, z1, x2, y2, z2);
      } else {
        tris.push(x0, y0, z0, x2, y2, z2, x1, y1, z1);
      }
      triColors.push(colorCode);
    } else if (lineType === '4' && tokens.length >= 14) {
      const colorCode = tokens[1];
      const x0 = parseFloat(tokens[2]);
      const y0 = parseFloat(tokens[3]);
      const z0 = parseFloat(tokens[4]);
      const x1 = parseFloat(tokens[5]);
      const y1 = parseFloat(tokens[6]);
      const z1 = parseFloat(tokens[7]);
      const x2 = parseFloat(tokens[8]);
      const y2 = parseFloat(tokens[9]);
      const z2 = parseFloat(tokens[10]);
      const x3 = parseFloat(tokens[11]);
      const y3 = parseFloat(tokens[12]);
      const z3 = parseFloat(tokens[13]);
      if (bfcCCW) {
        tris.push(x0, y0, z0, x1, y1, z1, x2, y2, z2);
        tris.push(x0, y0, z0, x2, y2, z2, x3, y3, z3);
      } else {
        tris.push(x3, y3, z3, x2, y2, z2, x1, y1, z1);
        tris.push(x3, y3, z3, x1, y1, z1, x0, y0, z0);
      }
      triColors.push(colorCode, colorCode);
    }
  }

  return {
    tris: new Float32Array(tris),
    triColors,
    refs,
  };
}

function appendTransformedTris(
  src: Float32Array,
  dst: number[],
  r: ParsedSubRef,
  srcRgb?: Float32Array,
  dstRgb?: number[]
): void {
  const { m0, m1, m2, m3, m4, m5, m6, m7, m8, m9, m10, m11, flipWinding } = r;
  for (let i = 0; i < src.length; i += 9) {
    const ax = src[i];
    const ay = src[i + 1];
    const az = src[i + 2];
    const bx = src[i + 3];
    const by = src[i + 4];
    const bz = src[i + 5];
    const cx = src[i + 6];
    const cy = src[i + 7];
    const cz = src[i + 8];

    const tax = m0 * ax + m1 * ay + m2 * az + m3;
    const tay = m4 * ax + m5 * ay + m6 * az + m7;
    const taz = m8 * ax + m9 * ay + m10 * az + m11;
    const tbx = m0 * bx + m1 * by + m2 * bz + m3;
    const tby = m4 * bx + m5 * by + m6 * bz + m7;
    const tbz = m8 * bx + m9 * by + m10 * bz + m11;
    const tcx = m0 * cx + m1 * cy + m2 * cz + m3;
    const tcy = m4 * cx + m5 * cy + m6 * cz + m7;
    const tcz = m8 * cx + m9 * cy + m10 * cz + m11;

    if (flipWinding) {
      dst.push(tax, tay, taz, tcx, tcy, tcz, tbx, tby, tbz);
      if (srcRgb && dstRgb) {
        dstRgb.push(
          srcRgb[i], srcRgb[i + 1], srcRgb[i + 2],
          srcRgb[i + 6], srcRgb[i + 7], srcRgb[i + 8],
          srcRgb[i + 3], srcRgb[i + 4], srcRgb[i + 5]
        );
      }
    } else {
      dst.push(tax, tay, taz, tbx, tby, tbz, tcx, tcy, tcz);
      if (srcRgb && dstRgb) {
        for (let k = 0; k < 9; k++) dstRgb.push(srcRgb[i + k]);
      }
    }
  }
}

async function compileDatLdu(
  datKey: string,
  inheritedFixedColor: string,
  depth = 0,
  preferUnofficial = false
): Promise<{ compiled: CompiledLduTris; touchesEmbedded: boolean }> {
  const empty: CompiledLduTris = {
    main: new Float32Array(0),
    printed: new Float32Array(0),
    printedRgb: new Float32Array(0),
  };
  if (depth > 24) return { compiled: empty, touchesEmbedded: false };

  const cacheBase = preferUnofficial ? `u:${datKey}` : datKey;
  const subCacheKey = inheritedFixedColor ? `${cacheBase}|${inheritedFixedColor}` : cacheBase;
  const cachedSub = compiledSubCache.get(subCacheKey);
  if (cachedSub) {
    return { compiled: cachedSub, touchesEmbedded: false };
  }

  const embeddedText = getEmbeddedDatText(datKey);
  const fromEmbedded = embeddedText !== null;
  let text: string | null = embeddedText;
  let fromUnofficial = false;
  if (!fromEmbedded) {
    const entry = await fetchLDrawDatEntry(datKey, preferUnofficial);
    if (entry) {
      text = entry.text;
      fromUnofficial = entry.unofficial;
    }
  }
  if (!text) return { compiled: empty, touchesEmbedded: fromEmbedded };

  const parseKey = fromUnofficial ? `u:${datKey}` : datKey;
  let parsed = !fromEmbedded ? parsedDatCache.get(parseKey) : undefined;
  if (!parsed) {
    parsed = parseDatText(text);
    if (!fromEmbedded) parsedDatCache.set(parseKey, parsed);
  }

  const childResults =
    parsed.refs.length > 0
      ? await Promise.all(
          parsed.refs.map((r) => {
            const childFixed =
              r.colorCode !== '16' && r.colorCode !== '24' ? r.colorCode : inheritedFixedColor;
            return compileDatLdu(r.subKey, childFixed, depth + 1, fromUnofficial);
          })
        )
      : [];

  let touchesEmbedded = fromEmbedded;
  const mainOut: number[] = [];
  const printedOut: number[] = [];
  const printedRgbOut: number[] = [];

  for (let ti = 0; ti < parsed.triColors.length; ti++) {
    const rawColor = parsed.triColors[ti];
    const effColor = rawColor === '16' || rawColor === '24' ? inheritedFixedColor : rawColor;
    const base = ti * 9;
    if (!effColor || effColor === '16' || effColor === '24') {
      for (let k = 0; k < 9; k++) mainOut.push(parsed.tris[base + k]);
    } else {
      const [r, g, b] = getLinearRgbForColor(effColor);
      for (let k = 0; k < 9; k++) printedOut.push(parsed.tris[base + k]);
      printedRgbOut.push(r, g, b, r, g, b, r, g, b);
    }
  }

  for (let ri = 0; ri < parsed.refs.length; ri++) {
    const ref = parsed.refs[ri];
    const child = childResults[ri];
    if (child.touchesEmbedded) touchesEmbedded = true;

    if (child.compiled.main.length > 0) {
      appendTransformedTris(child.compiled.main, mainOut, ref);
    }
    if (child.compiled.printed.length > 0) {
      appendTransformedTris(
        child.compiled.printed,
        printedOut,
        ref,
        child.compiled.printedRgb,
        printedRgbOut
      );
    }
  }

  const compiled: CompiledLduTris = {
    main: new Float32Array(mainOut),
    printed: new Float32Array(printedOut),
    printedRgb: new Float32Array(printedRgbOut),
  };

  if (!touchesEmbedded) {
    compiledSubCache.set(subCacheKey, compiled);
  }
  return { compiled, touchesEmbedded };
}

function lduToStudArray(ldu: Float32Array): Float32Array {
  // LDraw uses -Y up; rotateX(PI) + scale(LDU_TO_STUD) preserves determinant +1 and outward winding
  const out = new Float32Array(ldu.length);
  for (let i = 0; i < ldu.length; i += 3) {
    out[i] = ldu[i] * LDU_TO_STUD;
    out[i + 1] = -ldu[i + 1] * LDU_TO_STUD;
    out[i + 2] = -ldu[i + 2] * LDU_TO_STUD;
  }
  return out;
}

function swapNonIndexedTriPairs(arr: Float32Array): void {
  for (let i = 0; i < arr.length; i += 9) {
    for (let k = 0; k < 3; k++) {
      const tmp = arr[i + 3 + k];
      arr[i + 3 + k] = arr[i + 6 + k];
      arr[i + 6 + k] = tmp;
    }
  }
}

function mirrorBufferGeometryX(src: THREE.BufferGeometry): THREE.BufferGeometry {
  const mirrored = src.clone();
  const posAttr = mirrored.getAttribute('position');
  const normAttr = mirrored.getAttribute('normal');
  const colAttr = mirrored.getAttribute('color');
  const index = mirrored.getIndex();

  if (posAttr) {
    const pArr = posAttr.array as Float32Array;
    for (let i = 0; i < pArr.length; i += 3) pArr[i] = -pArr[i];
    if (!index) swapNonIndexedTriPairs(pArr);
    posAttr.needsUpdate = true;
  }

  if (normAttr) {
    const nArr = normAttr.array as Float32Array;
    for (let i = 0; i < nArr.length; i += 3) nArr[i] = -nArr[i];
    if (!index) swapNonIndexedTriPairs(nArr);
    normAttr.needsUpdate = true;
  } else {
    mirrored.computeVertexNormals();
  }

  if (colAttr && !index) {
    swapNonIndexedTriPairs(colAttr.array as Float32Array);
    colAttr.needsUpdate = true;
  }

  if (index) {
    const idxArr = index.array as Uint16Array | Uint32Array;
    for (let i = 0; i < idxArr.length; i += 3) {
      const tmp = idxArr[i + 1];
      idxArr[i + 1] = idxArr[i + 2];
      idxArr[i + 2] = tmp;
    }
    index.needsUpdate = true;
  }

  mirrored.computeBoundingBox();
  mirrored.computeBoundingSphere();
  return mirrored;
}

export function getCachedLDrawGeometry(ldrawId: string): THREE.BufferGeometry | undefined {
  return ldrawGeometryCache.get(ldrawId);
}

export function setCachedLDrawGeometry(ldrawId: string, geom: THREE.BufferGeometry): void {
  ldrawGeometryCache.set(ldrawId, geom);
}

export function getCachedLDrawPrintedGeometry(ldrawId: string): THREE.BufferGeometry | undefined {
  return ldrawPrintedGeometryCache.get(ldrawId);
}

export async function getLDrawColorInfo(colorCode: string): Promise<LDrawColorInfo> {
  await ensureColorsLoaded();
  const entry = ldConfigColorMap.get(colorCode);
  if (entry) return entry;
  const directHex = colorCode.match(/^0x2([0-9a-f]{6})$/i);
  if (directHex) return { hex: `#${directHex[1].toLowerCase()}`, opacity: 1.0 };
  return { hex: '#a0a5a9', opacity: 1.0 };
}

/**
 * Reverse colour lookup for exporters: the LDraw code whose LDConfig VALUE equals `hex`,
 * or a direct colour ("0x2RRGGBB") when none matches.
 */
export async function findLDrawColorCodeByHex(hex: string): Promise<string> {
  await ensureColorsLoaded();
  const want = hex.trim().toLowerCase();
  for (const [code, info] of ldConfigColorMap) {
    if (info.hex === want) return code;
  }
  const m = want.match(/^#([0-9a-f]{6})$/);
  return m ? `0x2${m[1].toUpperCase()}` : '16';
}

/**
 * Compiles an LDraw part from cached/batched .dat files, welds smooth curved surfaces
 * via toCreasedNormals(36°), normalizes to 1 stud pitch = 1.0 unit (Y-up, LDraw origin), and caches it.
 */
/**
 * A printed variant ("3069bpr9905", "2457pr0001") that LDraw does not have falls back to its
 * plain base part, which has the same shape. Returns null when the id is not such a variant.
 */
export function printedVariantBase(ldrawId: string): string | null {
  const base = ldrawId.replace(/\.dat$/i, '').replace(/pr\d+[a-z]?$/i, '');
  return base && base !== ldrawId.replace(/\.dat$/i, '') ? base : null;
}

export function loadLDrawPartGeometry(ldrawId: string): Promise<THREE.BufferGeometry> {
  if (ldrawId.endsWith(MIRROR_SUFFIX)) {
    return getMirroredLDrawPartGeometry(ldrawId.slice(0, -MIRROR_SUFFIX.length));
  }

  const cached = ldrawGeometryCache.get(ldrawId);
  if (cached) return Promise.resolve(cached);

  const existing = inFlightLoads.get(ldrawId);
  if (existing) return existing;

  const promise = (async () => {
    try {
      const partKey = normalizeDatKey(ldrawId);
      if (getEmbeddedDatText(partKey) === null && !ldrawDatTextCache.has(partKey)) {
        await scheduleCoalescedBatchPreload(partKey);
      }
      await ensureColorsLoaded();

      const { compiled } = await compileDatLdu(partKey, '', 0);
      if (compiled.main.length === 0 && compiled.printed.length === 0) {
        const base = printedVariantBase(ldrawId);
        if (base) {
          const geom = await loadLDrawPartGeometry(base);
          ldrawGeometryCache.set(ldrawId, geom);
          return geom;
        }
        const fallback = new THREE.BoxGeometry(0.8, 0.8, 0.8);
        ldrawGeometryCache.set(ldrawId, fallback);
        return fallback;
      }

      let weldedMain: THREE.BufferGeometry;
      if (compiled.main.length > 0) {
        const rawMain = new THREE.BufferGeometry();
        rawMain.setAttribute('position', new THREE.BufferAttribute(lduToStudArray(compiled.main), 3));
        weldedMain = toCreasedNormals(rawMain, THREE.MathUtils.degToRad(36));
        if (weldedMain !== rawMain) rawMain.dispose();
      } else {
        weldedMain = new THREE.BufferGeometry();
      }

      if (compiled.printed.length > 0) {
        const printedGeom = new THREE.BufferGeometry();
        printedGeom.setAttribute(
          'position',
          new THREE.BufferAttribute(lduToStudArray(compiled.printed), 3)
        );
        printedGeom.setAttribute('color', new THREE.BufferAttribute(compiled.printedRgb, 3));
        printedGeom.computeVertexNormals();
        printedGeom.computeBoundingBox();
        printedGeom.computeBoundingSphere();
        ldrawPrintedGeometryCache.set(ldrawId, printedGeom);
      }

      weldedMain.computeBoundingBox();
      weldedMain.computeBoundingSphere();
      ldrawGeometryCache.set(ldrawId, weldedMain);
      return weldedMain;
    } finally {
      inFlightLoads.delete(ldrawId);
    }
  })();

  inFlightLoads.set(ldrawId, promise);
  return promise;
}

/**
 * Returns a geometrically X-mirrored variant of an LDraw part with outward-facing normals
 * without re-running toCreasedNormals.
 */
export async function getMirroredLDrawPartGeometry(
  ldrawId: string
): Promise<THREE.BufferGeometry> {
  const mirrorKey = `${ldrawId}${MIRROR_SUFFIX}`;
  const cached = ldrawGeometryCache.get(mirrorKey);
  if (cached) return cached;

  const base = await loadLDrawPartGeometry(ldrawId);
  const mirrored = mirrorBufferGeometryX(base);
  ldrawGeometryCache.set(mirrorKey, mirrored);

  const basePrinted = ldrawPrintedGeometryCache.get(ldrawId);
  if (basePrinted) {
    ldrawPrintedGeometryCache.set(mirrorKey, mirrorBufferGeometryX(basePrinted));
  }

  return mirrored;
}
