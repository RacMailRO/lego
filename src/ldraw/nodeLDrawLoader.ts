import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import type { PartInstance, ProjectData } from '../core/types';
import { getPartDefinition } from '../parts/library';
import {
  ensureConnectorsExtracted,
  hasStoredConnectors,
  registerEmbeddedConnectorSources,
} from './connectorRegistry';
import hires48 from './hires48.json';
import { getCachedLDrawGeometry, setCachedLDrawGeometry } from './ldrawLoader';
import { extractPartScale, finalizeMPDPlacements, parseMPDText, toSceneFlexPaths } from './mpdImporter';
import pFiles from './pFiles.json';

const LDU_TO_STUD = 0.05;
const HIRES_48_SET = new Set<string>(hires48 as string[]);
const P_FILES_SET = new Set<string>(pFiles as string[]);

const diskSourceCache = new Map<string, { key: string; content: string } | null>();
const localTrisCache = new Map<string, Float32Array>();

function getLDrawRootDir(): string {
  return path.resolve(process.cwd(), 'public', 'ldraw');
}

function readDiskEntry(relKey: string, fullPath: string): { key: string; content: string } | null {
  const cached = diskSourceCache.get(fullPath);
  if (cached !== undefined) return cached;
  try {
    if (fs.existsSync(fullPath)) {
      const entry = { key: relKey, content: fs.readFileSync(fullPath, 'utf8') };
      diskSourceCache.set(fullPath, entry);
      return entry;
    }
  } catch {
    // Ignore unreadable files
  }
  diskSourceCache.set(fullPath, null);
  return null;
}

function resolveDatEntry(
  refName: string,
  extraFiles?: Map<string, string>,
  preferUnofficial = false
): { cacheKey: string; content: string; isExtra: boolean; unofficial: boolean } | null {
  const clean = refName.replace(/\\/g, '/').trim().toLowerCase();
  const rel = clean.replace(/^(?:(?:parts|p|models)\/)+/, '');

  if (extraFiles) {
    const direct = extraFiles.get(clean) ?? extraFiles.get(rel);
    if (direct != null) return { cacheKey: `extra:${clean}`, content: direct, isExtra: true, unofficial: false };
    if (!rel.startsWith('s/')) {
      const withS = extraFiles.get(`s/${rel}`);
      if (withS != null) return { cacheKey: `extra:s/${rel}`, content: withS, isExtra: true, unofficial: false };
    } else {
      const withoutS = extraFiles.get(rel.slice(2));
      if (withoutS != null) return { cacheKey: `extra:${rel.slice(2)}`, content: withoutS, isExtra: true, unofficial: false };
    }
    const base = rel.split('/').pop() ?? rel;
    const baseHit = extraFiles.get(base);
    if (baseHit != null) return { cacheKey: `extra:${base}`, content: baseHit, isExtra: true, unofficial: false };
  }

  const root = getLDrawRootDir();
  const officialCandidates: string[] = [];
  if (rel.startsWith('s/')) {
    officialCandidates.push(path.join(root, 'parts', rel));
  } else if (P_FILES_SET.has(rel)) {
    // Prefer standard-res primitives first for fast Node geometry & sub-box checks
    officialCandidates.push(path.join(root, 'p', rel));
    if (!rel.includes('/') && HIRES_48_SET.has(rel)) {
      officialCandidates.push(path.join(root, 'p', '48', rel));
    }
  } else {
    officialCandidates.push(path.join(root, 'parts', rel));
    officialCandidates.push(path.join(root, 'parts', 's', rel));
    officialCandidates.push(path.join(root, 'p', rel));
  }
  const officialTagged = officialCandidates.map((filePath) => ({ filePath, unofficial: false }));
  const unofficialTagged = officialCandidates.map((c) => ({
    filePath: path.join(root, 'unofficial', path.relative(root, c)),
    unofficial: true,
  }));
  // Fallback: the LDraw unofficial library (parts not released officially yet),
  // preferring the same library scope when a parent came from unofficial/.
  const candidates = preferUnofficial
    ? [...unofficialTagged, ...officialTagged]
    : [...officialTagged, ...unofficialTagged];

  for (const { filePath, unofficial } of candidates) {
    const entry = readDiskEntry(filePath, filePath);
    if (entry !== null) return { cacheKey: filePath, content: entry.content, isExtra: false, unofficial };
  }
  return null;
}

/**
 * Returns flattened LDU triangle coordinates (x, y, z per vertex) in the local frame of `datRef`,
 * memoizing standard library files so shared primitives are parsed once.
 */
function collectDatLocalTriangles(
  datRef: string,
  extraFiles?: Map<string, string>,
  depth = 0,
  preferUnofficial = false
): Float32Array {
  if (depth > 24) return new Float32Array(0);
  const entry = resolveDatEntry(datRef, extraFiles, preferUnofficial);
  if (!entry) return new Float32Array(0);

  if (!entry.isExtra) {
    const cached = localTrisCache.get(entry.cacheKey);
    if (cached) return cached;
  }

  const out: number[] = [];
  const lines = entry.content.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('0')) continue;
    const tokens = line.split(/\s+/);
    const type = tokens[0];

    if (type === '1' && tokens.length >= 15) {
      const x = parseFloat(tokens[2]);
      const y = parseFloat(tokens[3]);
      const z = parseFloat(tokens[4]);
      const a = parseFloat(tokens[5]);
      const b = parseFloat(tokens[6]);
      const c = parseFloat(tokens[7]);
      const d = parseFloat(tokens[8]);
      const e = parseFloat(tokens[9]);
      const f = parseFloat(tokens[10]);
      const g = parseFloat(tokens[11]);
      const h = parseFloat(tokens[12]);
      const i = parseFloat(tokens[13]);
      const subRef = tokens.slice(14).join(' ');
      const subTris = collectDatLocalTriangles(subRef, extraFiles, depth + 1, entry.unofficial);
      for (let k = 0; k < subTris.length; k += 3) {
        const vx = subTris[k];
        const vy = subTris[k + 1];
        const vz = subTris[k + 2];
        out.push(
          a * vx + b * vy + c * vz + x,
          d * vx + e * vy + f * vz + y,
          g * vx + h * vy + i * vz + z
        );
      }
    } else if (type === '3' && tokens.length >= 11) {
      for (let v = 0; v < 3; v++) {
        out.push(
          parseFloat(tokens[2 + v * 3]),
          parseFloat(tokens[3 + v * 3]),
          parseFloat(tokens[4 + v * 3])
        );
      }
    } else if (type === '4' && tokens.length >= 14) {
      const idxOrder = [2, 5, 8, 2, 8, 11];
      for (const off of idxOrder) {
        out.push(
          parseFloat(tokens[off]),
          parseFloat(tokens[off + 1]),
          parseFloat(tokens[off + 2])
        );
      }
    }
  }

  const arr = new Float32Array(out);
  if (!entry.isExtra) {
    localTrisCache.set(entry.cacheKey, arr);
  }
  return arr;
}

/**
 * Loads an LDraw part's triangle geometry synchronously from public/ldraw/ (or MPD embedded files)
 * and caches both normal and optional __mirror_x geometry into ldrawLoader's shared cache.
 */
export function loadNodeLDrawPartGeometry(
  rawId: string,
  extraFiles?: Map<string, string>
): THREE.BufferGeometry | undefined {
  const existing = getCachedLDrawGeometry(rawId);
  if (existing) return existing;

  const mirrorSuffix = '__mirror_x';
  const isMirror = rawId.endsWith(mirrorSuffix);
  const baseId = isMirror ? rawId.slice(0, -mirrorSuffix.length) : rawId;

  let baseGeom = getCachedLDrawGeometry(baseId);
  if (!baseGeom) {
    const ref = baseId.toLowerCase().endsWith('.dat') ? baseId : `${baseId}.dat`;
    const lduTris = collectDatLocalTriangles(ref, extraFiles, 0);
    if (lduTris.length === 0) return undefined;

    // Convert LDU (Y-down) -> Scene Stud (Y-up via RotateX(pi) and LDU_TO_STUD)
    const studTris = new Float32Array(lduTris.length);
    for (let k = 0; k < lduTris.length; k += 3) {
      studTris[k] = lduTris[k] * LDU_TO_STUD;
      studTris[k + 1] = -lduTris[k + 1] * LDU_TO_STUD;
      studTris[k + 2] = -lduTris[k + 2] * LDU_TO_STUD;
    }

    baseGeom = new THREE.BufferGeometry();
    baseGeom.setAttribute('position', new THREE.BufferAttribute(studTris, 3));
    baseGeom.computeVertexNormals();
    baseGeom.computeBoundingBox();
    baseGeom.computeBoundingSphere();
    setCachedLDrawGeometry(baseId, baseGeom);
  }

  if (!isMirror) return baseGeom;

  const mirrored = baseGeom.clone();
  mirrored.scale(-1, 1, 1);
  const pAttr = mirrored.getAttribute('position');
  if (pAttr) {
    const pArr = pAttr.array as Float32Array;
    for (let i = 0; i < pArr.length; i += 9) {
      for (let k = 0; k < 3; k++) {
        const tmp = pArr[i + 3 + k];
        pArr[i + 3 + k] = pArr[i + 6 + k];
        pArr[i + 6 + k] = tmp;
      }
    }
    pAttr.needsUpdate = true;
  }
  mirrored.computeVertexNormals();
  mirrored.computeBoundingBox();
  mirrored.computeBoundingSphere();
  setCachedLDrawGeometry(rawId, mirrored);
  return mirrored;
}

/**
 * Preloads LDraw geometries from disk synchronously for a collection of part IDs.
 */
export function preloadNodeLDrawGeometries(
  ldrawIds: Iterable<string>,
  extraFiles?: Map<string, string>
): void {
  const normalizedExtra = extraFiles
    ? new Map(Array.from(extraFiles.entries(), ([k, v]) => [k.replace(/\\/g, '/').toLowerCase(), v]))
    : undefined;
  for (const id of new Set(ldrawIds)) {
    loadNodeLDrawPartGeometry(id, normalizedExtra);
  }
}

/**
 * Preloads LDraw geometries from public/ldraw/ for all parts in a ProjectData scene.
 */
export function preloadNodeProjectGeometries(parts: PartInstance[]): void {
  const ids: string[] = [];
  for (const p of parts) {
    const def = getPartDefinition(p.partId);
    if (def?.geometrySpec.kind === 'ldraw') {
      ids.push(def.geometrySpec.ldrawId);
    }
  }
  preloadNodeLDrawGeometries(ids);
}

function collectReferencedDatFiles(
  datRef: string,
  extraFiles: Map<string, string> | undefined,
  outMap: Map<string, string>,
  seen: Set<string>,
  depth = 0
): void {
  if (depth > 24) return;
  const clean = datRef.replace(/\\/g, '/').trim().toLowerCase();
  const rel = clean.replace(/^(?:(?:parts|p|models)\/)+/, '');
  if (seen.has(rel)) return;
  seen.add(rel);

  const entry = resolveDatEntry(datRef, extraFiles);
  if (!entry) return;
  outMap.set(rel, entry.content);
  if (clean !== rel) outMap.set(clean, entry.content);

  for (const rawLine of entry.content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('1 ')) continue;
    const tokens = line.split(/\s+/);
    if (tokens.length < 15) continue;
    collectReferencedDatFiles(tokens.slice(14).join(' '), extraFiles, outMap, seen, depth + 1);
  }
}

/**
 * Imports an MPD string in Node/Vitest with real LDraw geometries loaded directly from disk.
 */
export async function importMPDNode(
  mpdText: string,
  fallbackName = 'Model LDraw Node'
): Promise<ProjectData> {
  const { title, placements, embeddedDatFiles, flexPaths } = parseMPDText(mpdText);
  const normalizedExtra = new Map(
    Array.from(embeddedDatFiles.entries(), ([k, v]) => [k.replace(/\\/g, '/').toLowerCase(), v])
  );
  if (normalizedExtra.size > 0) {
    registerEmbeddedConnectorSources(normalizedExtra);
  }

  const uniquePartIds = Array.from(new Set(placements.map((p) => p.ldrawId)));
  preloadNodeLDrawGeometries(uniquePartIds, normalizedExtra);

  // Register disk .dat sources + nested subfiles for any unstored parts so connector extraction never calls fetch()
  const missingConnectorSources = new Map<string, string>();
  const seenRefs = new Set<string>();
  for (const id of uniquePartIds) {
    if (!hasStoredConnectors(id)) {
      const ref = id.toLowerCase().endsWith('.dat') ? id : `${id}.dat`;
      collectReferencedDatFiles(ref, normalizedExtra, missingConnectorSources, seenRefs);
    }
  }
  if (missingConnectorSources.size > 0) {
    registerEmbeddedConnectorSources(missingConnectorSources);
  }
  await ensureConnectorsExtracted(uniquePartIds);

  const RX_180 = new THREE.Matrix4().makeRotationX(Math.PI);
  const mirrorXMat = new THREE.Matrix4().makeScale(-1, 1, 1);

  const resolvedPlacements: Array<{
    ldrawId: string;
    colorCode: string;
    pos: THREE.Vector3;
    quat: THREE.Quaternion;
    scale?: [number, number, number];
    step?: number;
    submodel?: string;
  }> = [];

  for (const pl of placements) {
    const sceneMat = RX_180.clone().multiply(pl.matrix).multiply(RX_180);
    const isMirrored = sceneMat.determinant() < 0;
    const properMat = isMirrored ? sceneMat.clone().multiply(mirrorXMat) : sceneMat;

    let effectiveId = pl.ldrawId;
    if (isMirrored) {
      effectiveId = `${pl.ldrawId}__mirror_x`;
      loadNodeLDrawPartGeometry(effectiveId, normalizedExtra);
    }

    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    properMat.decompose(pos, quat, scale);
    quat.normalize();
    pos.multiplyScalar(LDU_TO_STUD);
    const partScale = extractPartScale(scale);

    resolvedPlacements.push({
      ldrawId: effectiveId,
      colorCode: pl.colorCode,
      pos,
      quat,
      ...(partScale ? { scale: partScale } : {}),
      step: pl.step,
      submodel: pl.submodel,
    });
  }

  return finalizeMPDPlacements(
    resolvedPlacements,
    title || fallbackName,
    undefined,
    undefined,
    toSceneFlexPaths(flexPaths)
  );
}
