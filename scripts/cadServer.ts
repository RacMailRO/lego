/**
 * Persistent headless CAD JSON-RPC server (NDJSON over stdin/stdout) exposing
 * Technic Studio 3D's LDraw loader, connector registry, snap engine, collision
 * checker, mate detector, and SVD mobility solver to Python.
 *
 * Usage (from c:\temp\ai\lego):
 *   NODE_OPTIONS="--max-old-space-size=4096" .\node_modules\.bin\vite-node.cmd scripts/cadServer.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import * as THREE from 'three';
import type { PartInstance, Quat, Vec3 } from '../src/core/types';
import {
  ensureConnectorsExtracted,
  getPartConnectors,
  hasStoredConnectors,
  registerEmbeddedConnectorSources,
} from '../src/ldraw/connectorRegistry';
import { getCachedLDrawGeometry } from '../src/ldraw/ldrawLoader';
import { preloadNodeLDrawGeometries } from '../src/ldraw/nodeLDrawLoader';
import { ensureLDrawPartRegistered } from '../src/parts/library';
import { buildCollisionContext, detectPoseCollisions } from '../src/simulation/collision';
import {
  MATE_TOLERANCE,
  matchConnectors,
  matchGears,
  rotateByQuaternion,
  toWorldConnectors,
  type Mate,
  type WorldConnector,
} from '../src/simulation/mateDetector';
import { detectSceneMatesCached, getPartLocalConnectors } from '../src/simulation/sceneMates';
import { analyzeSceneMobility } from '../src/simulation/sceneMobility';
import {
  areConnectorsCompatible,
  computeSnapForSpecificPoints,
  getWorldConnectionPoints,
  type WorldConnectionPoint,
} from '../src/snap/snapEngine';

// Keep stdout strictly reserved for NDJSON responses.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
console.log = (...args: unknown[]) => {
  console.error(...args);
};

const STUD_TO_LDU = 20;
const RX_180 = new THREE.Matrix4().makeRotationX(Math.PI);
const CAND_ID = '__candidate__';
const CAND_TIRE_ID = '__candidate_tire__';

interface ScenePartInput {
  id: string;
  ldrawId: string;
  position: Vec3;
  quaternion: Quat;
  color?: string;
}

const cleanId = (raw: string): string =>
  raw.trim().replace(/\\/g, '/').replace(/^.*\//, '').replace(/\.dat$/i, '').toLowerCase();

const baseConnId = (ptId: string): string => ptId.replace(/@\d+$/, '');

const round4 = (n: number): number => {
  const v = Math.round(n * 10000) / 10000;
  return v === 0 ? 0 : v;
};

const round6 = (n: number): number => {
  const v = Math.round(n * 1000000) / 1000000;
  return v === 0 ? 0 : v;
};

function studioToLDrawPose(pos: Vec3, quat: Quat): { pos: [number, number, number]; rot: number[] } {
  const q = new THREE.Quaternion(quat[0], quat[1], quat[2], quat[3]).normalize();
  const sceneMat = new THREE.Matrix4().compose(
    new THREE.Vector3(pos[0] * STUD_TO_LDU, pos[1] * STUD_TO_LDU, pos[2] * STUD_TO_LDU),
    q,
    new THREE.Vector3(1, 1, 1)
  );
  const ldrawMat = RX_180.clone().multiply(sceneMat).multiply(RX_180);
  const e = ldrawMat.elements;
  return {
    pos: [round4(e[12]), round4(e[13]), round4(e[14])],
    rot: [
      round6(e[0]), round6(e[4]), round6(e[8]),
      round6(e[1]), round6(e[5]), round6(e[9]),
      round6(e[2]), round6(e[6]), round6(e[10]),
    ],
  };
}

// Disk source resolution for runtime connector extraction without fetch().
const diskTextCache = new Map<string, string | null>();
const collectedRefSeen = new Set<string>();

function readDatFromDisk(refName: string): { rel: string; clean: string; content: string } | null {
  const clean = refName.replace(/\\/g, '/').trim().toLowerCase();
  const rel = clean.replace(/^(?:(?:parts|p|models)\/)+/, '');
  const root = path.resolve(process.cwd(), 'public', 'ldraw');
  const candidates = rel.startsWith('s/')
    ? [path.join(root, 'parts', rel)]
    : [path.join(root, 'parts', rel), path.join(root, 'parts', 's', rel), path.join(root, 'p', rel)];

  for (const fullPath of candidates) {
    let text = diskTextCache.get(fullPath);
    if (text === undefined) {
      try {
        text = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : null;
      } catch {
        text = null;
      }
      diskTextCache.set(fullPath, text);
    }
    if (text !== null) return { rel, clean, content: text };
  }
  return null;
}

function collectDiskDatTree(refName: string, outMap: Map<string, string>, depth = 0): void {
  if (depth > 24) return;
  const clean = refName.replace(/\\/g, '/').trim().toLowerCase();
  const rel = clean.replace(/^(?:(?:parts|p|models)\/)+/, '');
  if (collectedRefSeen.has(rel)) return;

  const found = readDatFromDisk(refName);
  if (!found) {
    collectedRefSeen.add(rel);
    return;
  }
  collectedRefSeen.add(rel);
  outMap.set(found.rel, found.content);
  if (found.clean !== found.rel) outMap.set(found.clean, found.content);

  for (const rawLine of found.content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('1 ')) continue;
    const tokens = line.split(/\s+/);
    if (tokens.length < 15) continue;
    collectDiskDatTree(tokens.slice(14).join(' '), outMap, depth + 1);
  }
}

async function initParts(rawIds: string[]): Promise<{
  loaded: string[];
  connectorCounts: Record<string, number>;
}> {
  const uniqueIds = Array.from(new Set(rawIds.map(cleanId).filter(Boolean)));
  for (const id of uniqueIds) {
    ensureLDrawPartRegistered(id);
  }
  if (uniqueIds.length > 0) {
    preloadNodeLDrawGeometries(uniqueIds);
    const missingSources = new Map<string, string>();
    for (const id of uniqueIds) {
      if (!hasStoredConnectors(id)) {
        collectDiskDatTree(`${id}.dat`, missingSources);
      }
    }
    if (missingSources.size > 0) {
      registerEmbeddedConnectorSources(missingSources);
    }
    await ensureConnectorsExtracted(uniqueIds);
  }
  const connectorCounts: Record<string, number> = {};
  for (const id of uniqueIds) {
    connectorCounts[id] = getPartConnectors(id).length;
  }
  return { loaded: uniqueIds, connectorCounts };
}

function toPartInstance(sp: ScenePartInput): PartInstance {
  const idClean = cleanId(sp.ldrawId);
  const def = ensureLDrawPartRegistered(idClean);
  return {
    id: sp.id,
    partId: def.id,
    name: def.name,
    position: [Number(sp.position[0]), Number(sp.position[1]), Number(sp.position[2])],
    quaternion: [
      Number(sp.quaternion[0]),
      Number(sp.quaternion[1]),
      Number(sp.quaternion[2]),
      Number(sp.quaternion[3]),
    ],
    color: '#a0a5a9',
    groupId: null,
    lockedAxes: { x: false, y: false, z: false },
  };
}

function compareScored(
  a: { overlaps: number; score: number },
  b: { overlaps: number; score: number }
): number {
  if (a.overlaps !== b.overlaps) return a.overlaps - b.overlaps;
  return b.score - a.score;
}

function makePoseKey(pos: Vec3, quat: Quat): string {
  // Canonicalize quaternion sign because q and -q encode the same 3D rotation
  let [qx, qy, qz, qw] = quat;
  const norm = Math.hypot(qx, qy, qz, qw) || 1;
  qx /= norm;
  qy /= norm;
  qz /= norm;
  qw /= norm;
  const firstNonZero = [qw, qx, qy, qz].find((v) => Math.abs(v) > 1e-4) ?? 1;
  if (firstNonZero < 0) {
    qx = -qx;
    qy = -qy;
    qz = -qz;
    qw = -qw;
  }
  const qPos = (v: number) => Math.round(v * 100);
  const qRot = (v: number) => Math.round(v * 1000);
  return `${qPos(pos[0])},${qPos(pos[1])},${qPos(pos[2])}|${qRot(qx)},${qRot(qy)},${qRot(qz)},${qRot(qw)}`;
}

function isPartCollinear(ldrawId: string): boolean {
  const conns = getPartConnectors(ldrawId).filter((c) => c.kind !== 'stud');
  if (conns.length <= 1) return true;
  const ref = conns[0];
  return conns.every((c, idx) => {
    if (idx === 0) return true;
    const dot = c.axis[0] * ref.axis[0] + c.axis[1] * ref.axis[1] + c.axis[2] * ref.axis[2];
    if (Math.abs(dot) < 0.995) return false;
    const dx = c.origin[0] - ref.origin[0];
    const dy = c.origin[1] - ref.origin[1];
    const dz = c.origin[2] - ref.origin[2];
    const proj = dx * ref.axis[0] + dy * ref.axis[1] + dz * ref.axis[2];
    const perpSq = dx * dx + dy * dy + dz * dz - proj * proj;
    return perpSq < 0.005;
  });
}

function lookupPriorWeight(
  priorWeights: Record<string, number>,
  partA: string,
  kindA: string,
  partB: string,
  kindB: string
): number {
  const k1 = `${partA}|${kindA}|${partB}|${kindB}`;
  const k2 = `${partB}|${kindB}|${partA}|${kindA}`;
  return Math.max(priorWeights[k1] ?? 0, priorWeights[k2] ?? 0);
}

type PartRole = 'wheel' | 'panel' | 'chassis' | 'pin' | 'gear' | 'default';

interface VisualGuide {
  azimuthDeg: number;
  elevationDeg: number;
  heatmap32: number[];
  diagFg32?: number[];
  padFrac?: number;
}

interface EnumerateParams {
  sceneParts: ScenePartInput[];
  newLdrawId: string;
  maxCandidates?: number;
  maxTargetParts?: number;
  priorWeights?: Record<string, number>;
  preferredTargetIds?: string[];
  targetWeights?: Record<string, number>;
  visualGuide?: VisualGuide;
  maxEval?: number;
  partRole?: PartRole;
  pairedTireLdrawId?: string | null;
}

const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

const MALE_KINDS = new Set(['pin_male', 'axle_shaft', 'ball_stud', 'slider', 'clutch_male']);
const FEMALE_KINDS = new Set(['pin_hole', 'axle_bore', 'ball_socket', 'slider_bore', 'clutch_female']);

interface CandidateMateHit {
  candId: string;
  partnerId: string;
  partnerConnectorId: string;
  joint: string;
  point: Vec3;
  axis: Vec3;
}

interface HostMateSibling {
  partner: string;
  connectorId: string;
  joint: string;
  point: Vec3;
  axis: Vec3;
}

interface StaticMateIndex {
  males: WorldConnector[];
  females: WorldConnector[];
  gears: WorldConnector[];
  maleGrid: Map<string, number[]>;
  femaleGrid: Map<string, number[]>;
  baseMatesByHost: Map<string, HostMateSibling[]>;
  tiresByHost: Map<string, string[]>;
}

function sampleConnPoints(c: WorldConnector): Vec3[] {
  const half = c.connector.length / 2;
  const steps = Math.max(1, Math.ceil(c.connector.length / 0.5));
  const out: Vec3[] = [];
  for (let i = 0; i <= steps; i++) {
    const s = -half + (2 * half * i) / steps;
    out.push([c.o[0] + c.a[0] * s, c.o[1] + c.a[1] * s, c.o[2] + c.a[2] * s]);
  }
  return out;
}

function insertIntoConnGrid(grid: Map<string, number[]>, wc: WorldConnector, index: number): void {
  const seen = new Set<string>();
  for (const p of sampleConnPoints(wc)) {
    const key = `${Math.floor(p[0])},${Math.floor(p[1])},${Math.floor(p[2])}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let bucket = grid.get(key);
    if (!bucket) {
      bucket = [];
      grid.set(key, bucket);
    }
    bucket.push(index);
  }
}

function buildStaticMateIndex(parts: PartInstance[], baseMates: Mate[]): StaticMateIndex {
  const males: WorldConnector[] = [];
  const females: WorldConnector[] = [];
  const gears: WorldConnector[] = [];
  const maleGrid = new Map<string, number[]>();
  const femaleGrid = new Map<string, number[]>();

  for (const p of parts) {
    const wcs = toWorldConnectors({
      id: p.id,
      position: p.position,
      quaternion: p.quaternion,
      connectors: getPartLocalConnectors(p),
    });
    for (const wc of wcs) {
      if (MALE_KINDS.has(wc.connector.kind)) {
        const idx = males.length;
        males.push(wc);
        insertIntoConnGrid(maleGrid, wc, idx);
      } else if (FEMALE_KINDS.has(wc.connector.kind)) {
        const idx = females.length;
        females.push(wc);
        insertIntoConnGrid(femaleGrid, wc, idx);
      } else if (wc.connector.kind === 'gear') {
        gears.push(wc);
      }
    }
  }

  const baseMatesByHost = new Map<string, HostMateSibling[]>();
  const hasMate = new Set<string>();
  for (const m of baseMates) {
    hasMate.add(m.partAId);
    hasMate.add(m.partBId);
    if (
      m.joint !== 'revolute' &&
      m.joint !== 'prismatic' &&
      m.joint !== 'cylindrical' &&
      m.joint !== 'spherical'
    ) {
      continue;
    }
    if (!m.point || !m.axis) continue;
    let lA = baseMatesByHost.get(m.partAId);
    if (!lA) {
      lA = [];
      baseMatesByHost.set(m.partAId, lA);
    }
    lA.push({
      partner: m.partBId,
      connectorId: m.connectorAId,
      joint: m.joint,
      point: m.point,
      axis: m.axis,
    });
    let lB = baseMatesByHost.get(m.partBId);
    if (!lB) {
      lB = [];
      baseMatesByHost.set(m.partBId, lB);
    }
    lB.push({
      partner: m.partAId,
      connectorId: m.connectorBId,
      joint: m.joint,
      point: m.point,
      axis: m.axis,
    });
  }

  // Track connectorless riders (e.g. rubber tyres mounted concentrically on a wheel rim)
  // so candidate wheels/axles/hubs hitting a static tyre mounted on their mating rim get cleared.
  const tiresByHost = new Map<string, string[]>();
  for (const p of parts) {
    if (hasMate.has(p.id) || getPartLocalConnectors(p).length > 0) continue;
    let nearestHostId: string | null = null;
    let nearestDist = 0.75;
    for (const host of parts) {
      if (host.id === p.id || !hasMate.has(host.id)) continue;
      const d = Math.hypot(
        host.position[0] - p.position[0],
        host.position[1] - p.position[1],
        host.position[2] - p.position[2]
      );
      if (d < nearestDist) {
        nearestDist = d;
        nearestHostId = host.id;
      }
    }
    if (nearestHostId) {
      let arr = tiresByHost.get(nearestHostId);
      if (!arr) {
        arr = [];
        tiresByHost.set(nearestHostId, arr);
      }
      arr.push(p.id);
    }
  }

  return { males, females, gears, maleGrid, femaleGrid, baseMatesByHost, tiresByHost };
}

function queryConnGrid(grid: Map<string, number[]>, wc: WorldConnector): number[] {
  const cands = new Set<number>();
  for (const p of sampleConnPoints(wc)) {
    const cx = Math.floor(p[0]);
    const cy = Math.floor(p[1]);
    const cz = Math.floor(p[2]);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = grid.get(`${cx + dx},${cy + dy},${cz + dz}`);
          if (bucket) {
            for (let k = 0; k < bucket.length; k++) cands.add(bucket[k]);
          }
        }
      }
    }
  }
  return Array.from(cands);
}

function detectCandidateMates(candParts: PartInstance[], idx: StaticMateIndex): CandidateMateHit[] {
  const hits: CandidateMateHit[] = [];
  for (const cp of candParts) {
    const wcs = toWorldConnectors({
      id: cp.id,
      position: cp.position,
      quaternion: cp.quaternion,
      connectors: getPartLocalConnectors(cp),
    });
    for (const wc of wcs) {
      if (MALE_KINDS.has(wc.connector.kind)) {
        for (const fi of queryConnGrid(idx.femaleGrid, wc)) {
          const female = idx.females[fi];
          const match = matchConnectors(wc, female);
          if (match) {
            hits.push({
              candId: cp.id,
              partnerId: female.partId,
              partnerConnectorId: female.connector.id,
              joint: match.joint,
              point: match.point,
              axis: match.axis,
            });
          }
        }
      } else if (FEMALE_KINDS.has(wc.connector.kind)) {
        for (const mi of queryConnGrid(idx.maleGrid, wc)) {
          const male = idx.males[mi];
          const match = matchConnectors(male, wc);
          if (match) {
            hits.push({
              candId: cp.id,
              partnerId: male.partId,
              partnerConnectorId: male.connector.id,
              joint: match.joint,
              point: match.point,
              axis: match.axis,
            });
          }
        }
      } else if (wc.connector.kind === 'gear') {
        for (const sg of idx.gears) {
          const match = matchGears(wc, sg);
          if (match && match.error <= MATE_TOLERANCE.gearDistance) {
            hits.push({
              candId: cp.id,
              partnerId: sg.partId,
              partnerConnectorId: sg.connector.id,
              joint: 'gear',
              point: match.point,
              axis: wc.a,
            });
          }
        }
      }
    }
  }
  return hits;
}

function analyzeCandidateClearance(
  candMates: CandidateMateHit[],
  idx: StaticMateIndex,
  pairedCandTire: { candId: string; tireId: string } | null = null
): { ignored: Set<string>; slotConflicts: number } {
  const ignored = new Set<string>();
  const conflictKeys = new Set<string>();

  for (const m of candMates) {
    ignored.add(pairKey(m.candId, m.partnerId));
    if (m.joint !== 'gear') {
      for (const sib of idx.baseMatesByHost.get(m.partnerId) ?? []) {
        const dx = sib.point[0] - m.point[0];
        const dy = sib.point[1] - m.point[1];
        const dz = sib.point[2] - m.point[2];
        const distSq = dx * dx + dy * dy + dz * dz;
        if (sib.connectorId === m.partnerConnectorId && distSq < 0.45 * 0.45) {
          conflictKeys.add(`${m.candId}|${m.partnerId}|${m.partnerConnectorId}|${sib.partner}`);
          continue;
        }
        if (m.joint !== 'spherical' && sib.joint !== 'spherical') {
          const dot = m.axis[0] * sib.axis[0] + m.axis[1] * sib.axis[1] + m.axis[2] * sib.axis[2];
          if (Math.abs(dot) <= 0.98) continue;
          const axial = dx * m.axis[0] + dy * m.axis[1] + dz * m.axis[2];
          const radialSq = Math.max(0, distSq - axial * axial);
          if (Math.sqrt(radialSq) < 0.25 && Math.abs(axial) >= 0.45 && Math.abs(axial) < 2.5) {
            ignored.add(pairKey(m.candId, sib.partner));
          }
        }
      }
    }
    for (const staticTireId of idx.tiresByHost.get(m.partnerId) ?? []) {
      ignored.add(pairKey(m.candId, staticTireId));
      if (pairedCandTire && pairedCandTire.candId === m.candId) {
        ignored.add(pairKey(pairedCandTire.tireId, staticTireId));
      }
    }
    if (pairedCandTire && pairedCandTire.candId === m.candId) {
      ignored.add(pairKey(pairedCandTire.tireId, m.partnerId));
    }
  }
  if (pairedCandTire) {
    ignored.add(pairKey(pairedCandTire.candId, pairedCandTire.tireId));
  }
  return { ignored, slotConflicts: conflictKeys.size };
}

function buildRoundRobinQueue<T extends { targetPartId: string; targetConnectorId: string; pairKey: string }>(
  allPre: T[],
  maxItems: number,
  maxPerPair = 2
): T[] {
  const buckets = new Map<string, T[]>();
  const targetOrder: string[] = [];
  const pairCounts = new Map<string, number>();

  for (const c of allPre) {
    const cnt = pairCounts.get(c.pairKey) ?? 0;
    if (cnt >= maxPerPair) continue;
    pairCounts.set(c.pairKey, cnt + 1);
    let arr = buckets.get(c.targetPartId);
    if (!arr) {
      arr = [];
      buckets.set(c.targetPartId, arr);
      targetOrder.push(c.targetPartId);
    }
    arr.push(c);
  }

  const queue: T[] = [];
  const used = new Set<T>();
  const offsets = new Map<string, number>();
  let added = true;
  while (queue.length < maxItems && added) {
    added = false;
    for (const tid of targetOrder) {
      const arr = buckets.get(tid)!;
      const off = offsets.get(tid) ?? 0;
      if (off < arr.length) {
        const item = arr[off];
        offsets.set(tid, off + 1);
        queue.push(item);
        used.add(item);
        added = true;
        if (queue.length >= maxItems) break;
      }
    }
  }
  if (queue.length < maxItems) {
    for (const c of allPre) {
      if (used.has(c)) continue;
      queue.push(c);
      if (queue.length >= maxItems) break;
    }
  }
  return queue;
}

function buildVisualGuidedQueue<T extends { pairKey: string }>(
  allPreSorted: T[],
  maxItems: number,
  maxPerPair = 8
): T[] {
  const queue: T[] = [];
  const used = new Set<T>();
  const pairCounts = new Map<string, number>();
  for (const c of allPreSorted) {
    if (queue.length >= maxItems) break;
    const cnt = pairCounts.get(c.pairKey) ?? 0;
    if (cnt >= maxPerPair) continue;
    pairCounts.set(c.pairKey, cnt + 1);
    queue.push(c);
    used.add(c);
  }
  if (queue.length < maxItems) {
    for (const c of allPreSorted) {
      if (used.has(c)) continue;
      queue.push(c);
      if (queue.length >= maxItems) break;
    }
  }
  return queue;
}

interface VisualProjector {
  scorePoints: (pts: Vec3[]) => { hmMean: number; hmMax: number; outFrac: number };
  scorePartBbox: (ldrawId: string, pos: Vec3, quat: Quat) => { hmMean: number; hmMax: number; outFrac: number };
}

function buildVisualProjector(sceneParts: ScenePartInput[], guide?: VisualGuide | null): VisualProjector | null {
  if (!guide || !Array.isArray(guide.heatmap32) || guide.heatmap32.length !== 1024) {
    return null;
  }
  const az = (Number(guide.azimuthDeg) * Math.PI) / 180;
  const el = (Number(guide.elevationDeg) * Math.PI) / 180;
  const dir = new THREE.Vector3(
    Math.cos(el) * Math.sin(az),
    Math.sin(el),
    Math.cos(el) * Math.cos(az)
  ).normalize();
  const worldUp = new THREE.Vector3(0, 1, 0);
  const right = new THREE.Vector3().crossVectors(worldUp, dir);
  if (right.lengthSq() < 1e-6) {
    right.set(1, 0, 0);
  } else {
    right.normalize();
  }
  const up = new THREE.Vector3().crossVectors(dir, right).normalize();

  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  const mat = new THREE.Matrix4();
  const corner = new THREE.Vector3();
  const fallbackMin = new THREE.Vector3(-0.5, -0.5, -0.5);
  const fallbackMax = new THREE.Vector3(0.5, 0.5, 0.5);

  for (const sp of sceneParts) {
    const geom = getCachedLDrawGeometry(cleanId(sp.ldrawId));
    if (geom && !geom.boundingBox) geom.computeBoundingBox();
    const bb = geom?.boundingBox;
    const bMin = bb ? bb.min : fallbackMin;
    const bMax = bb ? bb.max : fallbackMax;
    mat.compose(
      new THREE.Vector3(sp.position[0], sp.position[1], sp.position[2]),
      new THREE.Quaternion(sp.quaternion[0], sp.quaternion[1], sp.quaternion[2], sp.quaternion[3]).normalize(),
      new THREE.Vector3(1, 1, 1)
    );
    for (let ix = 0; ix < 2; ix++) {
      for (let iy = 0; iy < 2; iy++) {
        for (let iz = 0; iz < 2; iz++) {
          corner.set(ix ? bMax.x : bMin.x, iy ? bMax.y : bMin.y, iz ? bMax.z : bMin.z);
          corner.applyMatrix4(mat);
          const px = corner.dot(right);
          const py = corner.dot(up);
          if (px < minX) minX = px;
          if (px > maxX) maxX = px;
          if (py < minY) minY = py;
          if (py > maxY) maxY = py;
        }
      }
    }
  }
  if (!Number.isFinite(minX)) {
    minX = -1; maxX = 1; minY = -1; maxY = 1;
  }
  const padFrac = Number.isFinite(guide.padFrac) ? Number(guide.padFrac) : 0.06;
  const side = Math.max(maxX - minX, maxY - minY, 1.0);
  const canvasS = side * (1 + 2 * padFrac);
  const cx2 = 0.5 * (minX + maxX);
  const cy2 = 0.5 * (minY + maxY);
  const rx = right.x, ry = right.y, rz = right.z;
  const ux = up.x, uy = up.y, uz = up.z;
  const hm = guide.heatmap32;
  const fg = Array.isArray(guide.diagFg32) && guide.diagFg32.length === 1024 ? guide.diagFg32 : null;

  const scorePoints = (pts: Vec3[]) => {
    if (pts.length === 0) return { hmMean: 0, hmMax: 0, outFrac: 0 };
    let sumHm = 0;
    let maxHm = 0;
    let outCount = 0;
    for (const p of pts) {
      const u = Math.max(0, Math.min(0.9999, 0.5 + (p[0] * rx + p[1] * ry + p[2] * rz - cx2) / canvasS));
      const v = Math.max(0, Math.min(0.9999, 0.5 - (p[0] * ux + p[1] * uy + p[2] * uz - cy2) / canvasS));
      const gx = Math.floor(u * 32);
      const gy = Math.floor(v * 32);
      let bestH = 0;
      let maxFg = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = gy + dy;
        if (ny < 0 || ny >= 32) continue;
        const row = ny * 32;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = gx + dx;
          if (nx < 0 || nx >= 32) continue;
          const hv = hm[row + nx];
          if (hv > bestH) bestH = hv;
          if (fg && fg[row + nx] > maxFg) maxFg = fg[row + nx];
        }
      }
      sumHm += bestH;
      if (bestH > maxHm) maxHm = bestH;
      if (fg && maxFg < 0.1) outCount++;
    }
    return {
      hmMean: sumHm / pts.length,
      hmMax: maxHm,
      outFrac: fg ? outCount / pts.length : 0,
    };
  };

  const pMat = new THREE.Matrix4();
  const ptV = new THREE.Vector3();
  const scorePartBbox = (ldrawId: string, pos: Vec3, quat: Quat) => {
    const geom = getCachedLDrawGeometry(cleanId(ldrawId));
    if (geom && !geom.boundingBox) geom.computeBoundingBox();
    const bb = geom?.boundingBox;
    const bMin = bb ? bb.min : fallbackMin;
    const bMax = bb ? bb.max : fallbackMax;
    pMat.compose(
      new THREE.Vector3(pos[0], pos[1], pos[2]),
      new THREE.Quaternion(quat[0], quat[1], quat[2], quat[3]).normalize(),
      new THREE.Vector3(1, 1, 1)
    );
    const pts: Vec3[] = [];
    ptV.set(
      0.5 * (bMin.x + bMax.x),
      0.5 * (bMin.y + bMax.y),
      0.5 * (bMin.z + bMax.z)
    ).applyMatrix4(pMat);
    pts.push([ptV.x, ptV.y, ptV.z]);
    for (let ix = 0; ix < 2; ix++) {
      for (let iy = 0; iy < 2; iy++) {
        for (let iz = 0; iz < 2; iz++) {
          ptV.set(ix ? bMax.x : bMin.x, iy ? bMax.y : bMin.y, iz ? bMax.z : bMin.z).applyMatrix4(pMat);
          pts.push([ptV.x, ptV.y, ptV.z]);
        }
      }
    }
    return scorePoints(pts);
  };

  return { scorePoints, scorePartBbox };
}

function selectSpatiallyDiverse<
  T extends { position: number[]; quaternion: number[]; targetPartId: string; overlaps: number }
>(sorted: T[], maxCandidates: number): T[] {
  const chosen: T[] = [];
  const leftovers: T[] = [];
  for (const c of sorted) {
    if (chosen.length >= maxCandidates) break;
    const isNearDup = chosen.some((k) => {
      if (k.targetPartId !== c.targetPartId) return false;
      const dx = k.position[0] - c.position[0];
      const dy = k.position[1] - c.position[1];
      const dz = k.position[2] - c.position[2];
      if (dx * dx + dy * dy + dz * dz > 0.35 * 0.35) return false;
      const dot = Math.abs(
        k.quaternion[0] * c.quaternion[0] +
          k.quaternion[1] * c.quaternion[1] +
          k.quaternion[2] * c.quaternion[2] +
          k.quaternion[3] * c.quaternion[3]
      );
      return dot > 0.99;
    });
    if (!isNearDup) {
      chosen.push(c);
    } else {
      leftovers.push(c);
    }
  }
  for (const c of leftovers) {
    if (chosen.length >= maxCandidates) break;
    chosen.push(c);
  }
  return chosen;
}

interface AttachSubmodelParams {
  mainParts: ScenePartInput[];
  submodelParts: ScenePartInput[];
  preferredTargetIds?: string[];
  targetWeights?: Record<string, number>;
  visualGuide?: VisualGuide;
  maxCandidates?: number;
  maxTargetParts?: number;
}

function buildPointOccupancyChecker(
  parts: PartInstance[],
  mates: Mate[]
): (partId: string, ldrawId: string, pt: WorldConnectionPoint) => boolean {
  const matesByPartConn = new Map<string, Mate[]>();
  for (const m of mates) {
    const kA = `${m.partAId}/${m.connectorAId}`;
    const kB = `${m.partBId}/${m.connectorBId}`;
    (matesByPartConn.get(kA) ?? (matesByPartConn.set(kA, []), matesByPartConn.get(kA)!)).push(m);
    (matesByPartConn.get(kB) ?? (matesByPartConn.set(kB, []), matesByPartConn.get(kB)!)).push(m);
  }
  const connLengthMap = new Map<string, number>();
  const getConnLen = (ldrawId: string, connId: string): number => {
    const k = `${ldrawId}/${connId}`;
    let len = connLengthMap.get(k);
    if (len === undefined) {
      const found = getPartConnectors(ldrawId).find((c) => c.id === connId);
      len = found?.length ?? 1;
      connLengthMap.set(k, len);
    }
    return len;
  };
  return (partId: string, ldrawId: string, pt: WorldConnectionPoint): boolean => {
    const cid = baseConnId(pt.point.id);
    const ms = matesByPartConn.get(`${partId}/${cid}`);
    if (!ms || ms.length === 0) return false;
    const len = getConnLen(ldrawId, cid);
    if (len <= 1.2) return true;
    return ms.some((m) => {
      const dx = m.point[0] - pt.worldPos.x;
      const dy = m.point[1] - pt.worldPos.y;
      const dz = m.point[2] - pt.worldPos.z;
      return dx * dx + dy * dy + dz * dz < 0.55 * 0.55;
    });
  };
}

async function enumeratePlacements(params: EnumerateParams) {
  const {
    sceneParts,
    newLdrawId,
    maxCandidates = 8,
    maxTargetParts = 48,
    priorWeights = {},
    preferredTargetIds = [],
    targetWeights = {},
    visualGuide = null,
    maxEval,
    partRole = 'default',
    pairedTireLdrawId = null,
  } = params;

  const cleanNewId = cleanId(newLdrawId);
  if (!cleanNewId) return [];
  const cleanTireId = pairedTireLdrawId ? cleanId(pairedTireLdrawId) : '';

  // Lazy safety check: make sure new part, paired tire, and all scene parts have geometries/connectors initialized
  const allNeeded = [cleanNewId, ...(cleanTireId ? [cleanTireId] : []), ...sceneParts.map((sp) => cleanId(sp.ldrawId))];
  const uncached = allNeeded.filter((id) => !hasStoredConnectors(id));
  if (uncached.length > 0 || !getPartConnectors(cleanNewId).length) {
    await initParts(allNeeded);
  }

  const newConns = getPartConnectors(cleanNewId);
  if (newConns.length === 0) {
    return [];
  }

  const parts = sceneParts.map(toPartInstance);
  if (parts.length === 0) return [];

  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  for (const pt of parts) {
    if (pt.position[0] < minX) minX = pt.position[0];
    if (pt.position[0] > maxX) maxX = pt.position[0];
    if (pt.position[1] < minY) minY = pt.position[1];
    if (pt.position[1] > maxY) maxY = pt.position[1];
    if (pt.position[2] < minZ) minZ = pt.position[2];
    if (pt.position[2] > maxZ) maxZ = pt.position[2];
  }
  const cx = 0.5 * (minX + maxX);
  const cy = 0.5 * (minY + maxY);
  const cz = 0.5 * (minZ + maxZ);
  const sceneRadius = Math.max(0.5 * Math.hypot(maxX - minX, maxY - minY, maxZ - minZ), 2.0);

  const partLdrawById = new Map<string, string>();
  for (let i = 0; i < sceneParts.length; i++) {
    partLdrawById.set(sceneParts[i].id, cleanId(sceneParts[i].ldrawId));
  }

  const { mates: baseMates } = detectSceneMatesCached(parts);
  const isTargetPointOccupied = buildPointOccupancyChecker(parts, baseMates);
  const prefSet = new Set(preferredTargetIds);
  const projector = buildVisualProjector(sceneParts, visualGuide);

  const newDef = ensureLDrawPartRegistered(cleanNewId);
  const newPart: PartInstance = {
    id: CAND_ID,
    partId: newDef.id,
    name: newDef.name,
    position: [0, 0, 0],
    quaternion: [0, 0, 0, 1],
    color: '#a0a5a9',
    groupId: null,
    lockedAxes: { x: false, y: false, z: false },
  };
  const movingPoints = getWorldConnectionPoints(newPart);
  if (movingPoints.length === 0) return [];

  const collinearMoving = isPartCollinear(cleanNewId);

  // Rank target parts universally by free compatible connectors, empirical priors, hints, and recency
  const targetEntries: Array<{
    part: PartInstance;
    ldrawId: string;
    points: WorldConnectionPoint[];
    occupiedFlags: boolean[];
    recencyBonus: number;
    prefBonus: number;
    rankScore: number;
  }> = [];

  for (let idx = 0; idx < parts.length; idx++) {
    const tPart = parts[idx];
    const tLdrawId = partLdrawById.get(tPart.id) ?? cleanNewId;
    if (getPartConnectors(tLdrawId).length === 0) continue;
    const tPoints = getWorldConnectionPoints(tPart);
    if (tPoints.length === 0) continue;

    let freeCompat = 0;
    let totalCompat = 0;
    let maxPrior = 0;
    const occupiedFlags: boolean[] = new Array(tPoints.length);
    for (let j = 0; j < tPoints.length; j++) {
      const tPt = tPoints[j];
      const occ = isTargetPointOccupied(tPart.id, tLdrawId, tPt);
      occupiedFlags[j] = occ;
      let hasCompat = false;
      for (const mPt of movingPoints) {
        if (areConnectorsCompatible(mPt.point.kind, tPt.point.kind)) {
          hasCompat = true;
          const pw = lookupPriorWeight(
            priorWeights,
            cleanNewId,
            mPt.point.kind,
            tLdrawId,
            tPt.point.kind
          );
          if (pw > maxPrior) maxPrior = pw;
        }
      }
      if (hasCompat) {
        totalCompat++;
        if (!occ) freeCompat++;
      }
    }
    if (totalCompat === 0) continue;

    const recencyBonus = ((idx + 1) / parts.length) * 8;
    const isPref = prefSet.has(tPart.id);
    const bboxVisW = projector
      ? (() => {
          const vg = projector.scorePartBbox(tLdrawId, tPart.position, tPart.quaternion);
          return 0.65 * vg.hmMax + 0.35 * vg.hmMean;
        })()
      : 0;
    const visWeight = Math.max(Math.max(0, Number(targetWeights[tPart.id] ?? 0)), bboxVisW);
    const prefBonus = (isPref ? 35 : 0) + visWeight * 40;
    const rankScore =
      (isPref ? 60 : 0) +
      visWeight * 80 +
      (freeCompat > 0 ? 50 : 0) +
      maxPrior * 6 +
      recencyBonus +
      Math.min(freeCompat, 6);
    targetEntries.push({
      part: tPart,
      ldrawId: tLdrawId,
      points: tPoints,
      occupiedFlags,
      recencyBonus,
      prefBonus,
      rankScore,
    });
  }

  targetEntries.sort((a, b) => b.rankScore - a.rankScore);
  const selectedTargets = targetEntries.slice(0, maxTargetParts);

  interface PreCandidate {
    position: Vec3;
    quaternion: Quat;
    targetPartId: string;
    targetConnectorId: string;
    movingConnectorId: string;
    movingKind: string;
    targetKind: string;
    connectionType: string;
    targetOccupied: boolean;
    kindPenalty: number;
    priorBonus: number;
    recencyBonus: number;
    prefBonus: number;
    vis2dScore: number;
    preScore: number;
    pairKey: string;
  }

  const deduped = new Map<string, PreCandidate>();

  for (const tgt of selectedTargets) {
    for (let j = 0; j < tgt.points.length; j++) {
      const tPt = tgt.points[j];
      const tOcc = tgt.occupiedFlags[j];
      for (const mPt of movingPoints) {
        if (!areConnectorsCompatible(mPt.point.kind, tPt.point.kind)) continue;

        const bidir = Boolean(mPt.point.bidirectional || tPt.point.bidirectional);
        const flipOptions = bidir ? [false, true] : [false];
        const mKind = mPt.point.kind;
        const tKind = tPt.point.kind;
        const isAxlePair =
          mKind === 'axle_shaft' ||
          mKind === 'axle_bore' ||
          tKind === 'axle_shaft' ||
          tKind === 'axle_bore';
        const rollOptions = collinearMoving ? (isAxlePair ? [0, 90] : [0]) : [0, 90, 180, 270];

        const priorVal = lookupPriorWeight(
          priorWeights,
          cleanNewId,
          mKind,
          tgt.ldrawId,
          tKind
        );
        const kindPenalty =
          ((mKind === 'axle_bore' && tKind === 'pin_male') ||
            (mKind === 'pin_male' && tKind === 'axle_bore')) &&
          priorVal === 0
            ? -35
            : 0;
        const priorBonus = priorVal * 3;
        const preScore =
          (tOcc ? -60 : 10) +
          kindPenalty +
          priorBonus +
          tgt.recencyBonus +
          tgt.prefBonus;

        for (const flipAxis of flipOptions) {
          for (const rollDeg of rollOptions) {
            const snap = computeSnapForSpecificPoints(newPart, mPt, tPt, {
              rollDeg,
              flipAxis,
            });
            if (!snap) continue;
            const poseKey = makePoseKey(snap.targetPosition, snap.targetQuaternion);
            const existing = deduped.get(poseKey);
            if (!existing || preScore > existing.preScore) {
              deduped.set(poseKey, {
                position: snap.targetPosition,
                quaternion: snap.targetQuaternion,
                targetPartId: tgt.part.id,
                targetConnectorId: baseConnId(tPt.point.id),
                movingConnectorId: baseConnId(mPt.point.id),
                movingKind: mKind,
                targetKind: tKind,
                connectionType: snap.connectionType,
                targetOccupied: tOcc,
                kindPenalty,
                priorBonus,
                recencyBonus: tgt.recencyBonus,
                prefBonus: tgt.prefBonus,
                vis2dScore: 0,
                preScore,
                pairKey: `${tgt.part.id}|${tPt.point.id}|${mPt.point.id}`,
              });
            }
          }
        }
      }
    }
  }

  if (projector) {
    for (const c of deduped.values()) {
      const vg = projector.scorePartBbox(cleanNewId, c.position, c.quaternion);
      const vis2d = 130 * vg.hmMean + 50 * vg.hmMax - 75 * vg.outFrac;
      c.vis2dScore = vis2d;
      c.preScore += vis2d;
    }
  }

  const allPre = Array.from(deduped.values()).sort((a, b) => b.preScore - a.preScore);
  const maxExtended = projector
    ? (maxEval ? Math.min(240, Math.max(180, maxEval)) : 180)
    : (maxEval ? Math.min(200, Math.max(140, maxEval)) : 140);
  const evalQueue = projector
    ? buildVisualGuidedQueue(allPre, maxExtended, 8)
    : buildRoundRobinQueue(allPre, maxExtended, 2);

  let pairedTireTemplate: PartInstance | null = null;
  if (cleanTireId) {
    const tireDef = ensureLDrawPartRegistered(cleanTireId);
    pairedTireTemplate = {
      id: CAND_TIRE_ID,
      partId: tireDef.id,
      name: tireDef.name,
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      color: '#1b2a34',
      groupId: null,
      lockedAxes: { x: false, y: false, z: false },
    };
  }

  const staticMateIdx = buildStaticMateIndex(parts, baseMates);
  const farCand: PartInstance = {
    ...newPart,
    position: [1e6, 1e6, 1e6],
    quaternion: [0, 0, 0, 1],
  };
  const dummyParts = pairedTireTemplate
    ? [
        ...parts,
        farCand,
        {
          ...pairedTireTemplate,
          position: [1e6, 1e6, 1e6] as Vec3,
          quaternion: [0, 0, 0, 1] as Quat,
        },
      ]
    : [...parts, farCand];
  const baseColCtx = buildCollisionContext(dummyParts, baseMates, { checkRestOverlaps: false });
  const pairedIds = pairedTireTemplate ? { candId: CAND_ID, tireId: CAND_TIRE_ID } : null;

  const scored: Array<
    Record<string, unknown> & {
      position: number[];
      quaternion: number[];
      targetPartId: string;
      overlaps: number;
      score: number;
    }
  > = [];
  let evalCount = 0;
  let zeroOverlapCount = 0;
  const minEvalTarget = projector
    ? (maxEval ? Math.min(200, Math.max(96, maxEval)) : 96)
    : (maxEval ? Math.min(160, Math.max(56, maxEval)) : 56);

  for (const c of evalQueue) {
    const candPart: PartInstance = {
      ...newPart,
      position: c.position,
      quaternion: c.quaternion,
    };
    const candMates = detectCandidateMates([candPart], staticMateIdx);
    const { ignored: extraIgnored, slotConflicts } = analyzeCandidateClearance(
      candMates,
      staticMateIdx,
      pairedIds
    );
    const updates: Array<{ id: string; position: Vec3; quaternion: Quat }> = pairedTireTemplate
      ? [
          { id: CAND_ID, position: c.position, quaternion: c.quaternion },
          { id: CAND_TIRE_ID, position: c.position, quaternion: c.quaternion },
        ]
      : [{ id: CAND_ID, position: c.position, quaternion: c.quaternion }];
    const colRes = detectPoseCollisions(updates, dummyParts, baseColCtx, undefined, extraIgnored, {
      skipUnchanged: false,
    });
    const overlaps = (colRes.collidingPairs ? colRes.collidingPairs.size : colRes.count) + slotConflicts;

    const nM = candMates.length;
    const mateScore =
      nM === 0 ? 0
      : nM === 1 ? 24
      : nM === 2 ? 42
      : nM === 3 ? 50
      : 54;

    const horizDist = Math.hypot(c.position[0] - cx, c.position[2] - cz);
    const dist3d = Math.hypot(c.position[0] - cx, c.position[1] - cy, c.position[2] - cz);
    const radDist = horizDist > 0.2 ? horizDist : dist3d;
    const outwardNorm = Math.min(1.5, radDist / sceneRadius);
    const outwardBonus =
      partRole === 'wheel' ? 15 * outwardNorm : partRole === 'panel' ? 10 * outwardNorm : 0;

    const score =
      (overlaps === 0 ? 100 : -100 * overlaps) +
      mateScore +
      outwardBonus +
      c.kindPenalty +
      c.priorBonus +
      c.recencyBonus +
      c.prefBonus +
      c.vis2dScore +
      (c.targetOccupied ? -60 : 10);

    const ldrawPose = studioToLDrawPose(c.position, c.quaternion);
    scored.push({
      position: c.position.map(round4),
      quaternion: c.quaternion.map(round6),
      ldrawPos: ldrawPose.pos,
      ldrawRot: ldrawPose.rot,
      targetPartId: c.targetPartId,
      targetConnectorId: c.targetConnectorId,
      movingConnectorId: c.movingConnectorId,
      movingKind: c.movingKind,
      targetKind: c.targetKind,
      connectionType: c.connectionType,
      targetOccupied: c.targetOccupied,
      slotConflicts,
      priorBonus: round4(c.priorBonus),
      kindPenalty: c.kindPenalty,
      vis2dScore: round4(c.vis2dScore),
      mateCount: nM,
      overlaps,
      score: round4(score),
    });

    evalCount++;
    if (overlaps === 0) zeroOverlapCount++;
    if (evalCount >= minEvalTarget && zeroOverlapCount >= maxCandidates) break;
  }

  scored.sort(compareScored as (a: Record<string, unknown>, b: Record<string, unknown>) => number);
  return selectSpatiallyDiverse(scored, maxCandidates);
}

async function attachSubmodel(params: AttachSubmodelParams) {
  const {
    mainParts: mainInputs,
    submodelParts: subInputs,
    preferredTargetIds = [],
    targetWeights = {},
    visualGuide = null,
    maxCandidates = 6,
    maxTargetParts = 20,
  } = params;

  const needed = [
    ...mainInputs.map((p) => cleanId(p.ldrawId)),
    ...subInputs.map((p) => cleanId(p.ldrawId)),
  ].filter(Boolean);
  const uncached = needed.filter((id) => !hasStoredConnectors(id));
  if (uncached.length > 0) {
    await initParts(needed);
  }

  if (mainInputs.length === 0 || subInputs.length === 0) return [];

  const mParts = mainInputs.map(toPartInstance);
  const sParts = subInputs.map(toPartInstance);
  const mLdrawById = new Map(mainInputs.map((p) => [p.id, cleanId(p.ldrawId)]));
  const sLdrawById = new Map(subInputs.map((p) => [p.id, cleanId(p.ldrawId)]));

  const { mates: mainMates } = detectSceneMatesCached(mParts);
  const { mates: subMates } = detectSceneMatesCached(sParts);
  const isMainOccupied = buildPointOccupancyChecker(mParts, mainMates);
  const isSubOccupied = buildPointOccupancyChecker(sParts, subMates);
  const prefSet = new Set(preferredTargetIds);
  const projector = buildVisualProjector(mainInputs, visualGuide);

  // Collect candidate connection points on the submodel, favoring free connectors
  const subPoints: Array<{
    part: PartInstance;
    ldrawId: string;
    pt: WorldConnectionPoint;
    occupied: boolean;
    collinear: boolean;
  }> = [];
  for (const sp of sParts) {
    const sId = sLdrawById.get(sp.id) ?? '';
    if (!sId || getPartConnectors(sId).length === 0) continue;
    const col = isPartCollinear(sId);
    for (const pt of getWorldConnectionPoints(sp)) {
      subPoints.push({
        part: sp,
        ldrawId: sId,
        pt,
        occupied: isSubOccupied(sp.id, sId, pt),
        collinear: col,
      });
    }
  }
  // Prefer free submodel points first and cap to avoid quadratic blowup on huge submodels
  subPoints.sort((a, b) => Number(a.occupied) - Number(b.occupied));
  const selectedSubPoints = subPoints.slice(0, 24);
  if (selectedSubPoints.length === 0) return [];

  // Rank main target parts
  const targetEntries: Array<{
    part: PartInstance;
    ldrawId: string;
    points: WorldConnectionPoint[];
    occupiedFlags: boolean[];
    prefBonus: number;
    rankScore: number;
  }> = [];
  for (let idx = 0; idx < mParts.length; idx++) {
    const tp = mParts[idx];
    const tId = mLdrawById.get(tp.id) ?? '';
    if (!tId || getPartConnectors(tId).length === 0) continue;
    const tPts = getWorldConnectionPoints(tp);
    if (tPts.length === 0) continue;

    let freeCompat = 0;
    let totalCompat = 0;
    const occupiedFlags: boolean[] = new Array(tPts.length);
    for (let j = 0; j < tPts.length; j++) {
      const occ = isMainOccupied(tp.id, tId, tPts[j]);
      occupiedFlags[j] = occ;
      if (selectedSubPoints.some((s) => areConnectorsCompatible(s.pt.point.kind, tPts[j].point.kind))) {
        totalCompat++;
        if (!occ) freeCompat++;
      }
    }
    if (totalCompat === 0) continue;

    const isPref = prefSet.has(tp.id);
    const bboxVisW = projector
      ? (() => {
          const vg = projector.scorePartBbox(tId, tp.position, tp.quaternion);
          return 0.65 * vg.hmMax + 0.35 * vg.hmMean;
        })()
      : 0;
    const visWeight = Math.max(Math.max(0, Number(targetWeights[tp.id] ?? 0)), bboxVisW);
    const prefBonus = (isPref ? 35 : 0) + visWeight * 40;
    const recencyBonus = ((idx + 1) / mParts.length) * 8;
    const rankScore =
      (isPref ? 60 : 0) +
      visWeight * 80 +
      (freeCompat > 0 ? 50 : 0) +
      recencyBonus +
      Math.min(freeCompat, 6);
    targetEntries.push({
      part: tp,
      ldrawId: tId,
      points: tPts,
      occupiedFlags,
      prefBonus,
      rankScore,
    });
  }

  targetEntries.sort((a, b) => b.rankScore - a.rankScore);
  const selectedTargets = targetEntries.slice(0, maxTargetParts);

  interface GroupPreCand {
    groupPos: Vec3;
    groupQuat: Quat;
    groupMat: THREE.Matrix4;
    targetPartId: string;
    subPartId: string;
    targetConnectorId: string;
    subConnectorId: string;
    targetOccupied: boolean;
    prefBonus: number;
    vis2dScore: number;
    preScore: number;
    pairKey: string;
  }

  const deduped = new Map<string, GroupPreCand>();
  const matOld = new THREE.Matrix4();
  const matNew = new THREE.Matrix4();
  const invOld = new THREE.Matrix4();

  for (const tgt of selectedTargets) {
    for (let j = 0; j < tgt.points.length; j++) {
      const tPt = tgt.points[j];
      const tOcc = tgt.occupiedFlags[j];
      for (const sub of selectedSubPoints) {
        if (!areConnectorsCompatible(sub.pt.point.kind, tPt.point.kind)) continue;

        const bidir = Boolean(sub.pt.point.bidirectional || tPt.point.bidirectional);
        const flipOptions = bidir ? [false, true] : [false];
        const isAxlePair =
          sub.pt.point.kind === 'axle_shaft' ||
          sub.pt.point.kind === 'axle_bore' ||
          tPt.point.kind === 'axle_shaft' ||
          tPt.point.kind === 'axle_bore';
        // Single collinear sub-part on a rigid assembly can have non-collinear mates; check 4 rolls
        const rollOptions = sParts.length === 1 && sub.collinear ? (isAxlePair ? [0, 90] : [0]) : [0, 90, 180, 270];

        const preScore =
          (tOcc ? -15 : 10) + (sub.occupied ? -10 : 10) + tgt.prefBonus;

        matOld.compose(
          new THREE.Vector3(...sub.part.position),
          new THREE.Quaternion(...sub.part.quaternion).normalize(),
          new THREE.Vector3(1, 1, 1)
        );
        invOld.copy(matOld).invert();

        for (const flipAxis of flipOptions) {
          for (const rollDeg of rollOptions) {
            const snap = computeSnapForSpecificPoints(sub.part, sub.pt, tPt, {
              rollDeg,
              flipAxis,
            });
            if (!snap) continue;
            matNew.compose(
              new THREE.Vector3(...snap.targetPosition),
              new THREE.Quaternion(...snap.targetQuaternion).normalize(),
              new THREE.Vector3(1, 1, 1)
            );
            const groupMat = matNew.clone().multiply(invOld);
            const gPos = new THREE.Vector3();
            const gQuat = new THREE.Quaternion();
            const gScale = new THREE.Vector3();
            groupMat.decompose(gPos, gQuat, gScale);
            gQuat.normalize();

            const groupPos: Vec3 = [gPos.x, gPos.y, gPos.z];
            const groupQuat: Quat = [gQuat.x, gQuat.y, gQuat.z, gQuat.w];
            const poseKey = makePoseKey(groupPos, groupQuat);
            const existing = deduped.get(poseKey);
            if (!existing || preScore > existing.preScore) {
              deduped.set(poseKey, {
                groupPos,
                groupQuat,
                groupMat,
                targetPartId: tgt.part.id,
                subPartId: sub.part.id,
                targetConnectorId: baseConnId(tPt.point.id),
                subConnectorId: baseConnId(sub.pt.point.id),
                targetOccupied: tOcc,
                prefBonus: tgt.prefBonus,
                vis2dScore: 0,
                preScore,
                pairKey: `${tgt.part.id}|${tPt.point.id}|${sub.part.id}|${sub.pt.point.id}`,
              });
            }
          }
        }
      }
    }
  }

  if (projector) {
    const stride = Math.max(1, Math.floor(sParts.length / 8));
    const sampleSub = sParts.filter((_, idx) => idx % stride === 0).slice(0, 8);
    const sMatTmp = new THREE.Matrix4();
    const sPosTmp = new THREE.Vector3();
    for (const c of deduped.values()) {
      const samplePts: Vec3[] = [];
      for (const sp of sampleSub) {
        sMatTmp.compose(
          new THREE.Vector3(...sp.position),
          new THREE.Quaternion(...sp.quaternion).normalize(),
          new THREE.Vector3(1, 1, 1)
        );
        const wM = c.groupMat.clone().multiply(sMatTmp);
        sPosTmp.setFromMatrixPosition(wM);
        samplePts.push([sPosTmp.x, sPosTmp.y, sPosTmp.z]);
      }
      const vg = projector.scorePoints(samplePts);
      const vis2d = 130 * vg.hmMean + 50 * vg.hmMax - 75 * vg.outFrac;
      c.vis2dScore = vis2d;
      c.preScore += vis2d;
    }
  }

  const allPre = Array.from(deduped.values()).sort((a, b) => b.preScore - a.preScore);
  const MAX_GROUP_EVAL = projector ? 96 : 48;
  const evalQueue = projector
    ? buildVisualGuidedQueue(allPre, MAX_GROUP_EVAL, 8)
    : buildRoundRobinQueue(allPre, MAX_GROUP_EVAL, 2);

  const subPrefix = '__subcand__:';
  const staticMateIdx = buildStaticMateIndex(mParts, mainMates);
  const farSub: PartInstance[] = sParts.map((sp) => ({
    ...sp,
    id: `${subPrefix}${sp.id}`,
    position: [sp.position[0] + 1e6, sp.position[1] + 1e6, sp.position[2] + 1e6] as Vec3,
    quaternion: sp.quaternion,
  }));
  const dummyAll = [...mParts, ...farSub];
  const baseColCtx = buildCollisionContext(dummyAll, mainMates, { checkRestOverlaps: false });

  const scored: Array<
    Record<string, unknown> & {
      position: number[];
      quaternion: number[];
      targetPartId: string;
      overlaps: number;
      score: number;
    }
  > = [];
  const spMat = new THREE.Matrix4();
  const wPos = new THREE.Vector3();
  const wQuat = new THREE.Quaternion();
  const wScale = new THREE.Vector3();
  let evalCount = 0;
  let zeroOverlapCount = 0;

  for (const c of evalQueue) {
    const transformedSub: PartInstance[] = [];
    const subUpdates: Array<{ id: string; position: Vec3; quaternion: Quat }> = [];
    const transformedOut: Array<{
      id: string;
      ldrawId: string;
      position: number[];
      quaternion: number[];
    }> = [];

    for (const sp of sParts) {
      spMat.compose(
        new THREE.Vector3(...sp.position),
        new THREE.Quaternion(...sp.quaternion).normalize(),
        new THREE.Vector3(1, 1, 1)
      );
      const wMat = c.groupMat.clone().multiply(spMat);
      wMat.decompose(wPos, wQuat, wScale);
      wQuat.normalize();
      const pos: Vec3 = [wPos.x, wPos.y, wPos.z];
      const quat: Quat = [wQuat.x, wQuat.y, wQuat.z, wQuat.w];

      const subInstId = `${subPrefix}${sp.id}`;
      transformedSub.push({
        ...sp,
        id: subInstId,
        position: pos,
        quaternion: quat,
      });
      subUpdates.push({ id: subInstId, position: pos, quaternion: quat });
      transformedOut.push({
        id: sp.id,
        ldrawId: sLdrawById.get(sp.id) ?? '',
        position: pos.map(round4),
        quaternion: quat.map(round6),
      });
    }

    const candMates = detectCandidateMates(transformedSub, staticMateIdx);
    const crossMates = candMates.length;
    const { ignored: extraIgnored, slotConflicts } = analyzeCandidateClearance(
      candMates,
      staticMateIdx
    );
    const colRes = detectPoseCollisions(subUpdates, dummyAll, baseColCtx, undefined, extraIgnored, {
      skipUnchanged: false,
    });
    const overlaps = (colRes.collidingPairs ? colRes.collidingPairs.size : colRes.count) + slotConflicts;

    const crossMateScore =
      crossMates === 0 ? 0
      : crossMates === 1 ? 30
      : crossMates === 2 ? 50
      : crossMates === 3 ? 60
      : 66;

    const score =
      (overlaps === 0 ? 120 : -100 * overlaps) +
      crossMateScore +
      c.prefBonus +
      c.vis2dScore +
      (c.targetOccupied ? -60 : 10);

    const ldrawPose = studioToLDrawPose(c.groupPos, c.groupQuat);
    scored.push({
      position: c.groupPos.map(round4),
      quaternion: c.groupQuat.map(round6),
      ldrawPos: ldrawPose.pos,
      ldrawRot: ldrawPose.rot,
      targetPartId: c.targetPartId,
      targetConnectorId: c.targetConnectorId,
      subPartId: c.subPartId,
      subConnectorId: c.subConnectorId,
      vis2dScore: round4(c.vis2dScore),
      mateCount: crossMates,
      overlaps,
      score: round4(score),
      transformedParts: transformedOut,
    });

    evalCount++;
    if (overlaps === 0) zeroOverlapCount++;
    if (evalCount >= (projector ? 48 : 24) && zeroOverlapCount >= maxCandidates) break;
  }

  scored.sort(compareScored as (a: Record<string, unknown>, b: Record<string, unknown>) => number);
  return selectSpatiallyDiverse(scored, maxCandidates);
}

async function validateScene(params: { sceneParts: ScenePartInput[] }) {
  const { sceneParts } = params;
  const needed = sceneParts.map((sp) => cleanId(sp.ldrawId));
  const uncached = needed.filter((id) => !hasStoredConnectors(id));
  if (uncached.length > 0) {
    await initParts(needed);
  }

  const parts = sceneParts.map(toPartInstance);
  if (parts.length === 0) {
    return {
      partCount: 0,
      mateCount: 0,
      matedPartCount: 0,
      restOverlapCount: 0,
      coLocatedCount: 0,
      slotConflictCount: 0,
      restOverlaps: [],
      assemblyCount: 0,
      totalDof: 0,
      passiveDof: 0,
      mechanismCount: 0,
    };
  }

  const { mates } = detectSceneMatesCached(parts);
  const colCtx = buildCollisionContext(parts, mates, { checkRestOverlaps: true });
  const mob = analyzeSceneMobility(parts);

  const matedIds = new Set<string>();
  const matesBySlot = new Map<string, Array<{ partner: string; point: Vec3 }>>();
  for (const m of mates) {
    matedIds.add(m.partAId);
    matedIds.add(m.partBId);
    if (m.joint === 'gear' || !m.point) continue;
    const kA = `${m.partAId}|${m.connectorAId}`;
    let sA = matesBySlot.get(kA);
    if (!sA) {
      sA = [];
      matesBySlot.set(kA, sA);
    }
    sA.push({ partner: m.partBId, point: m.point });
    const kB = `${m.partBId}|${m.connectorBId}`;
    let sB = matesBySlot.get(kB);
    if (!sB) {
      sB = [];
      matesBySlot.set(kB, sB);
    }
    sB.push({ partner: m.partAId, point: m.point });
  }

  const slotConflictKeys = new Set<string>();
  for (const [slotKey, entries] of matesBySlot) {
    if (entries.length < 2) continue;
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        if (entries[i].partner === entries[j].partner) continue;
        const dx = entries[i].point[0] - entries[j].point[0];
        const dy = entries[i].point[1] - entries[j].point[1];
        const dz = entries[i].point[2] - entries[j].point[2];
        if (dx * dx + dy * dy + dz * dz < 0.45 * 0.45) {
          const [pa, pb] =
            entries[i].partner < entries[j].partner
              ? [entries[i].partner, entries[j].partner]
              : [entries[j].partner, entries[i].partner];
          slotConflictKeys.add(`${slotKey}|${pa}|${pb}`);
        }
      }
    }
  }

  let coLocatedCount = 0;
  const partHasConn = parts.map((p) => getPartLocalConnectors(p).length >= 1);
  for (let i = 0; i < parts.length; i++) {
    if (!partHasConn[i]) continue;
    for (let j = i + 1; j < parts.length; j++) {
      if (!partHasConn[j]) continue;
      if (colCtx.matedPairs.has(pairKey(parts[i].id, parts[j].id))) continue;
      const dx = parts[i].position[0] - parts[j].position[0];
      const dy = parts[i].position[1] - parts[j].position[1];
      const dz = parts[i].position[2] - parts[j].position[2];
      if (dx * dx + dy * dy + dz * dz < 0.35 * 0.35) {
        coLocatedCount++;
      }
    }
  }

  return {
    partCount: parts.length,
    mateCount: mates.length,
    matedPartCount: matedIds.size,
    restOverlapCount: colCtx.restOverlaps.size,
    coLocatedCount,
    slotConflictCount: slotConflictKeys.size,
    restOverlaps: Array.from(colCtx.restOverlaps).slice(0, 50),
    assemblyCount: mob.analysis.assemblies.length,
    totalDof: mob.mobility.dof,
    passiveDof: mob.mobility.passiveDof,
    mechanismCount: mob.analysis.assemblies.filter((a) => (a.dof ?? a.modes?.length ?? 0) >= 1).length,
  };
}

// --------------------------------------------------------------------------- Headless Orthographic Z-Buffer Renderer

interface RenderPartItem {
  id?: string;
  ldrawId: string;
  position: Vec3;
  quaternion: Quat;
  color?: string;
}

interface ViewBasis {
  right: THREE.Vector3;
  up: THREE.Vector3;
  dir: THREE.Vector3;
  lightDir: THREE.Vector3;
  centerX: number;
  centerY: number;
  scale: number;
  size: number;
}

function parseColorRgb(hex?: string): [number, number, number] {
  if (hex) {
    const clean = hex.trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{6}$/.test(clean)) {
      return [
        parseInt(clean.slice(0, 2), 16),
        parseInt(clean.slice(2, 4), 16),
        parseInt(clean.slice(4, 6), 16),
      ];
    }
  }
  return [160, 165, 169];
}

function buildViewBasis(
  parts: RenderPartItem[],
  azimuthDeg: number,
  elevationDeg: number,
  size: number
): ViewBasis {
  const az = (azimuthDeg * Math.PI) / 180;
  const el = (elevationDeg * Math.PI) / 180;
  const dir = new THREE.Vector3(
    Math.cos(el) * Math.sin(az),
    Math.sin(el),
    Math.cos(el) * Math.cos(az)
  ).normalize();
  const worldUp = new THREE.Vector3(0, 1, 0);
  const right = new THREE.Vector3().crossVectors(worldUp, dir);
  if (right.lengthSq() < 1e-6) {
    right.set(1, 0, 0);
  } else {
    right.normalize();
  }
  const up = new THREE.Vector3().crossVectors(dir, right).normalize();
  const lightDir = right
    .clone()
    .multiplyScalar(0.45)
    .addScaledVector(up, 0.65)
    .addScaledVector(dir, 0.61)
    .normalize();

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const mat = new THREE.Matrix4();
  const corner = new THREE.Vector3();
  const fallbackMin = new THREE.Vector3(-0.5, -0.5, -0.5);
  const fallbackMax = new THREE.Vector3(0.5, 0.5, 0.5);

  for (const p of parts) {
    const lid = cleanId(p.ldrawId);
    const geom = getCachedLDrawGeometry(lid);
    if (geom && !geom.boundingBox) geom.computeBoundingBox();
    const bb = geom?.boundingBox;
    const bMin = bb ? bb.min : fallbackMin;
    const bMax = bb ? bb.max : fallbackMax;

    mat.compose(
      new THREE.Vector3(p.position[0], p.position[1], p.position[2]),
      new THREE.Quaternion(p.quaternion[0], p.quaternion[1], p.quaternion[2], p.quaternion[3]).normalize(),
      new THREE.Vector3(1, 1, 1)
    );

    for (let ix = 0; ix < 2; ix++) {
      for (let iy = 0; iy < 2; iy++) {
        for (let iz = 0; iz < 2; iz++) {
          corner.set(ix ? bMax.x : bMin.x, iy ? bMax.y : bMin.y, iz ? bMax.z : bMin.z);
          corner.applyMatrix4(mat);
          const cx = corner.dot(right);
          const cy = corner.dot(up);
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;
        }
      }
    }
  }

  if (!Number.isFinite(minX)) {
    minX = -1;
    maxX = 1;
    minY = -1;
    maxY = 1;
  }
  const span = Math.max(maxX - minX, maxY - minY, 1.0) * 1.12;
  const scale = (size - 4) / span;
  return {
    right,
    up,
    dir,
    lightDir,
    centerX: (minX + maxX) * 0.5,
    centerY: (minY + maxY) * 0.5,
    scale,
    size,
  };
}

function rasterizePartIntoBuffers(
  part: RenderPartItem,
  partIntId: number,
  basis: ViewBasis,
  rgbBuf: Uint8Array,
  zBuf: Float32Array,
  partIdBuf: Int32Array
): void {
  const lid = cleanId(part.ldrawId);
  const geom = getCachedLDrawGeometry(lid);
  if (!geom) return;
  const posAttr = geom.getAttribute('position');
  if (!posAttr || posAttr.count < 3) return;
  const indexAttr = geom.getIndex();

  const [baseR, baseG, baseB] = parseColorRgb(part.color);
  const q = new THREE.Quaternion(
    part.quaternion[0],
    part.quaternion[1],
    part.quaternion[2],
    part.quaternion[3]
  ).normalize();
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3(part.position[0], part.position[1], part.position[2]),
    q,
    new THREE.Vector3(1, 1, 1)
  );
  const me = m.elements;
  const m00 = me[0], m01 = me[4], m02 = me[8], m03 = me[12];
  const m10 = me[1], m11 = me[5], m12 = me[9], m13 = me[13];
  const m20 = me[2], m21 = me[6], m22 = me[10], m23 = me[14];

  const rx = basis.right.x, ry = basis.right.y, rz = basis.right.z;
  const ux = basis.up.x, uy = basis.up.y, uz = basis.up.z;
  const dx = basis.dir.x, dy = basis.dir.y, dz = basis.dir.z;
  const lx = basis.lightDir.x, ly = basis.lightDir.y, lz = basis.lightDir.z;
  const { centerX, centerY, scale, size } = basis;
  const halfSize = size * 0.5;

  const triCount = indexAttr ? Math.floor(indexAttr.count / 3) : Math.floor(posAttr.count / 3);
  const arr = posAttr.array as Float32Array;

  for (let t = 0; t < triCount; t++) {
    const i0 = (indexAttr ? indexAttr.getX(t * 3) : t * 3) * 3;
    const i1 = (indexAttr ? indexAttr.getX(t * 3 + 1) : t * 3 + 1) * 3;
    const i2 = (indexAttr ? indexAttr.getX(t * 3 + 2) : t * 3 + 2) * 3;

    const ax = arr[i0], ay = arr[i0 + 1], az = arr[i0 + 2];
    const v0x = m00 * ax + m01 * ay + m02 * az + m03;
    const v0y = m10 * ax + m11 * ay + m12 * az + m13;
    const v0z = m20 * ax + m21 * ay + m22 * az + m23;

    const bx = arr[i1], by = arr[i1 + 1], bz = arr[i1 + 2];
    const v1x = m00 * bx + m01 * by + m02 * bz + m03;
    const v1y = m10 * bx + m11 * by + m12 * bz + m13;
    const v1z = m20 * bx + m21 * by + m22 * bz + m23;

    const cx = arr[i2], cy = arr[i2 + 1], cz = arr[i2 + 2];
    const v2x = m00 * cx + m01 * cy + m02 * cz + m03;
    const v2y = m10 * cx + m11 * cy + m12 * cz + m13;
    const v2z = m20 * cx + m21 * cy + m22 * cz + m23;

    // World face normal and bidirectional Lambertian shading
    const e1x = v1x - v0x, e1y = v1y - v0y, e1z = v1z - v0z;
    const e2x = v2x - v0x, e2y = v2y - v0y, e2z = v2z - v0z;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen < 1e-9) continue;

    const nDotL = Math.abs((nx * lx + ny * ly + nz * lz) / nLen);
    const shade = 0.42 + 0.58 * nDotL;
    const cr = Math.min(255, Math.round(baseR * shade));
    const cg = Math.min(255, Math.round(baseG * shade));
    const cb = Math.min(255, Math.round(baseB * shade));

    const sx0 = (v0x * rx + v0y * ry + v0z * rz - centerX) * scale + halfSize;
    const sy0 = halfSize - (v0x * ux + v0y * uy + v0z * uz - centerY) * scale;
    const sz0 = v0x * dx + v0y * dy + v0z * dz;

    const sx1 = (v1x * rx + v1y * ry + v1z * rz - centerX) * scale + halfSize;
    const sy1 = halfSize - (v1x * ux + v1y * uy + v1z * uz - centerY) * scale;
    const sz1 = v1x * dx + v1y * dy + v1z * dz;

    const sx2 = (v2x * rx + v2y * ry + v2z * rz - centerX) * scale + halfSize;
    const sy2 = halfSize - (v2x * ux + v2y * uy + v2z * uz - centerY) * scale;
    const sz2 = v2x * dx + v2y * dy + v2z * dz;

    const area = (sx2 - sx0) * (sy1 - sy0) - (sy2 - sy0) * (sx1 - sx0);
    if (Math.abs(area) < 1e-4) continue;
    const invArea = 1 / area;

    const minPx = Math.max(0, Math.floor(Math.min(sx0, sx1, sx2)));
    const maxPx = Math.min(size - 1, Math.ceil(Math.max(sx0, sx1, sx2)));
    const minPy = Math.max(0, Math.floor(Math.min(sy0, sy1, sy2)));
    const maxPy = Math.min(size - 1, Math.ceil(Math.max(sy0, sy1, sy2)));

    for (let py = minPy; py <= maxPy; py++) {
      const pcy = py + 0.5;
      const rowOff = py * size;
      for (let px = minPx; px <= maxPx; px++) {
        const pcx = px + 0.5;
        const w0 = ((pcx - sx1) * (sy2 - sy1) - (pcy - sy1) * (sx2 - sx1)) * invArea;
        if (w0 < -1e-4) continue;
        const w1 = ((pcx - sx2) * (sy0 - sy2) - (pcy - sy2) * (sx0 - sx2)) * invArea;
        if (w1 < -1e-4) continue;
        const w2 = 1 - w0 - w1;
        if (w2 < -1e-4) continue;

        const z = w0 * sz0 + w1 * sz1 + w2 * sz2;
        const idx = rowOff + px;
        if (z > zBuf[idx]) {
          zBuf[idx] = z;
          partIdBuf[idx] = partIntId;
          const off = idx * 3;
          rgbBuf[off] = cr;
          rgbBuf[off + 1] = cg;
          rgbBuf[off + 2] = cb;
        }
      }
    }
  }
}

function applyEdgeContours(
  rgbBuf: Uint8Array,
  zBuf: Float32Array,
  partIdBuf: Int32Array,
  size: number,
  highlightSet?: Set<number>
): void {
  const hasHi = Boolean(highlightSet && highlightSet.size > 0);
  for (let y = 0; y < size; y++) {
    const rowOff = y * size;
    for (let x = 0; x < size; x++) {
      const idx = rowOff + x;
      const pid = partIdBuf[idx];
      if (pid < 0) {
        if (hasHi) {
          let adjHi = false;
          if (x > 0 && highlightSet!.has(partIdBuf[idx - 1])) adjHi = true;
          else if (x + 1 < size && highlightSet!.has(partIdBuf[idx + 1])) adjHi = true;
          else if (y > 0 && highlightSet!.has(partIdBuf[idx - size])) adjHi = true;
          else if (y + 1 < size && highlightSet!.has(partIdBuf[idx + size])) adjHi = true;
          if (adjHi) {
            const off = idx * 3;
            rgbBuf[off] = 130;
            rgbBuf[off + 1] = 225;
            rgbBuf[off + 2] = 35;
          }
        }
        continue;
      }

      if (hasHi && highlightSet!.has(pid)) {
        let onBoundary = false;
        if (x === 0 || !highlightSet!.has(partIdBuf[idx - 1])) onBoundary = true;
        else if (x + 1 >= size || !highlightSet!.has(partIdBuf[idx + 1])) onBoundary = true;
        else if (y === 0 || !highlightSet!.has(partIdBuf[idx - size])) onBoundary = true;
        else if (y + 1 >= size || !highlightSet!.has(partIdBuf[idx + size])) onBoundary = true;
        if (onBoundary) {
          const off = idx * 3;
          rgbBuf[off] = 130;
          rgbBuf[off + 1] = 225;
          rgbBuf[off + 2] = 35;
          continue;
        }
      }

      const z = zBuf[idx];
      let edge = false;
      if (x + 1 < size) {
        const n = idx + 1;
        if (partIdBuf[n] !== pid || Math.abs(zBuf[n] - z) > 0.35) edge = true;
      }
      if (!edge && y + 1 < size) {
        const n = idx + size;
        if (partIdBuf[n] !== pid || Math.abs(zBuf[n] - z) > 0.35) edge = true;
      }
      if (edge) {
        const off = idx * 3;
        rgbBuf[off] = Math.round(rgbBuf[off] * 0.25);
        rgbBuf[off + 1] = Math.round(rgbBuf[off + 1] * 0.25);
        rgbBuf[off + 2] = Math.round(rgbBuf[off + 2] * 0.25);
      }
    }
  }
}

function packMaskBits(partIdBuf: Int32Array, pred: (pid: number) => boolean): { base64: string; count: number } {
  const n = partIdBuf.length;
  const packed = new Uint8Array(Math.ceil(n / 8));
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (pred(partIdBuf[i])) {
      packed[i >> 3] |= 1 << (i & 7);
      count++;
    }
  }
  return {
    base64: Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength).toString('base64'),
    count,
  };
}

async function ensureGeometriesReady(parts: RenderPartItem[]): Promise<void> {
  const missing = Array.from(new Set(parts.map((p) => cleanId(p.ldrawId)).filter(Boolean))).filter(
    (id) => !getCachedLDrawGeometry(id)
  );
  if (missing.length > 0) {
    preloadNodeLDrawGeometries(missing);
  }
}

async function renderSceneRpc(params: {
  sceneParts: Array<ScenePartInput | RenderPartItem>;
  azimuthDeg?: number;
  elevationDeg?: number;
  size?: number;
  highlightIndices?: number[];
  returnPartBoxes?: boolean;
  returnMaskForIndices?: number[];
}) {
  const {
    sceneParts,
    azimuthDeg = 35,
    elevationDeg = 30,
    size = 224,
    highlightIndices,
    returnPartBoxes = false,
    returnMaskForIndices,
  } = params;
  await ensureGeometriesReady(sceneParts);
  const pxCount = size * size;
  const rgbBuf = new Uint8Array(pxCount * 3);
  rgbBuf.fill(255);
  const zBuf = new Float32Array(pxCount);
  zBuf.fill(-Infinity);
  const partIdBuf = new Int32Array(pxCount);
  partIdBuf.fill(-1);

  if (sceneParts.length > 0) {
    const basis = buildViewBasis(sceneParts, azimuthDeg, elevationDeg, size);
    for (let i = 0; i < sceneParts.length; i++) {
      rasterizePartIntoBuffers(sceneParts[i], i, basis, rgbBuf, zBuf, partIdBuf);
    }
    const hiSet = highlightIndices && highlightIndices.length > 0 ? new Set(highlightIndices) : undefined;
    applyEdgeContours(rgbBuf, zBuf, partIdBuf, size, hiSet);
  }

  const out: Record<string, unknown> = {
    width: size,
    height: size,
    rgbBase64: Buffer.from(rgbBuf.buffer, rgbBuf.byteOffset, rgbBuf.byteLength).toString('base64'),
  };

  if (returnPartBoxes) {
    const n = sceneParts.length;
    const pMinX = new Int32Array(n).fill(size);
    const pMinY = new Int32Array(n).fill(size);
    const pMaxX = new Int32Array(n).fill(-1);
    const pMaxY = new Int32Array(n).fill(-1);
    let fgMinX = size, fgMinY = size, fgMaxX = -1, fgMaxY = -1;
    for (let y = 0; y < size; y++) {
      const rowOff = y * size;
      for (let x = 0; x < size; x++) {
        const pid = partIdBuf[rowOff + x];
        if (pid < 0) continue;
        if (x < fgMinX) fgMinX = x;
        if (x > fgMaxX) fgMaxX = x;
        if (y < fgMinY) fgMinY = y;
        if (y > fgMaxY) fgMaxY = y;
        if (pid < n) {
          if (x < pMinX[pid]) pMinX[pid] = x;
          if (x > pMaxX[pid]) pMaxX[pid] = x;
          if (y < pMinY[pid]) pMinY[pid] = y;
          if (y > pMaxY[pid]) pMaxY[pid] = y;
        }
      }
    }
    const partBoxes: Record<string, [number, number, number, number]> = {};
    for (let i = 0; i < n; i++) {
      if (pMaxX[i] >= 0) {
        const key = (sceneParts[i] as RenderPartItem).id ?? String(i);
        partBoxes[key] = [
          round4(pMinX[i] / size),
          round4(pMinY[i] / size),
          round4((pMaxX[i] + 1) / size),
          round4((pMaxY[i] + 1) / size),
        ];
      }
    }
    out.partBoxes = partBoxes;
    out.foregroundBox = fgMaxX >= 0 ? [fgMinX, fgMinY, fgMaxX + 1, fgMaxY + 1] : null;
  }

  if (returnMaskForIndices && returnMaskForIndices.length > 0) {
    const mSet = new Set(returnMaskForIndices);
    const m = packMaskBits(partIdBuf, (pid) => pid >= 0 && mSet.has(pid));
    out.highlightMaskBase64 = m.base64;
    out.highlightPixelCount = m.count;
  }

  return out;
}

async function renderCandidatesRpc(params: {
  baseParts: ScenePartInput[];
  candidates: RenderPartItem[];
  azimuthDeg?: number;
  elevationDeg?: number;
  size?: number;
  returnMasks?: boolean;
}) {
  const { baseParts, candidates, azimuthDeg = 35, elevationDeg = 30, size = 224, returnMasks = false } = params;
  await ensureGeometriesReady([...baseParts, ...candidates]);

  const basis = buildViewBasis([...baseParts, ...candidates], azimuthDeg, elevationDeg, size);
  const pxCount = size * size;
  const baseRgb = new Uint8Array(pxCount * 3);
  baseRgb.fill(255);
  const baseZ = new Float32Array(pxCount);
  baseZ.fill(-Infinity);
  const basePid = new Int32Array(pxCount);
  basePid.fill(-1);

  for (let i = 0; i < baseParts.length; i++) {
    rasterizePartIntoBuffers(baseParts[i], i, basis, baseRgb, baseZ, basePid);
  }

  const candIntId = baseParts.length;
  const renders: string[] = [];
  const masks: string[] = [];
  const visiblePixels: number[] = [];

  for (const cand of candidates) {
    const rgb = new Uint8Array(baseRgb);
    const z = new Float32Array(baseZ);
    const pid = new Int32Array(basePid);
    rasterizePartIntoBuffers(cand, candIntId, basis, rgb, z, pid);
    applyEdgeContours(rgb, z, pid, size);
    renders.push(Buffer.from(rgb.buffer, rgb.byteOffset, rgb.byteLength).toString('base64'));
    if (returnMasks) {
      const m = packMaskBits(pid, (p) => p === candIntId);
      masks.push(m.base64);
      visiblePixels.push(m.count);
    }
  }

  const out: Record<string, unknown> = { width: size, height: size, renders };
  if (returnMasks) {
    const baseCopy = new Uint8Array(baseRgb);
    applyEdgeContours(baseCopy, baseZ, basePid, size);
    out.baseRgbBase64 = Buffer.from(baseCopy.buffer, baseCopy.byteOffset, baseCopy.byteLength).toString('base64');
    out.masks = masks;
    out.visiblePixels = visiblePixels;
  }
  return out;
}

async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case 'ping':
      return { pong: true };
    case 'init_parts':
      return initParts((params.ldrawIds as string[]) ?? []);
    case 'get_connectors': {
      const id = cleanId(String(params.ldrawId ?? ''));
      if (id && !hasStoredConnectors(id)) {
        await initParts([id]);
      }
      return { ldrawId: id, connectors: id ? getPartConnectors(id) : [] };
    }
    case 'to_ldraw_pose':
      return studioToLDrawPose(params.position as Vec3, params.quaternion as Quat);
    case 'enumerate_placements':
      return enumeratePlacements(params as unknown as EnumerateParams);
    case 'attach_submodel':
      return attachSubmodel(params as unknown as AttachSubmodelParams);
    case 'validate_scene':
      return validateScene(params as unknown as { sceneParts: ScenePartInput[] });
    case 'render_scene':
      return renderSceneRpc(
        params as unknown as {
          sceneParts: Array<ScenePartInput | RenderPartItem>;
          azimuthDeg?: number;
          elevationDeg?: number;
          size?: number;
          highlightIndices?: number[];
          returnPartBoxes?: boolean;
          returnMaskForIndices?: number[];
        }
      );
    case 'render_candidates':
      return renderCandidatesRpc(
        params as unknown as {
          baseParts: ScenePartInput[];
          candidates: RenderPartItem[];
          azimuthDeg?: number;
          elevationDeg?: number;
          size?: number;
          returnMasks?: boolean;
        }
      );
    default:
      throw new Error(`Unknown RPC method: ${method}`);
  }
}

function sendLine(payload: Record<string, unknown>): void {
  rawStdoutWrite(JSON.stringify(payload) + '\n');
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

// Process requests strictly in order so shared caches mutate safely.
let queue = Promise.resolve();

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  queue = queue.then(async () => {
    let id: unknown = null;
    try {
      const req = JSON.parse(trimmed) as { id?: unknown; method?: string; params?: Record<string, unknown> };
      id = req.id ?? null;
      if (!req.method) throw new Error('Missing method');
      const result = await dispatch(req.method, req.params ?? {});
      sendLine({ id, ok: true, result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendLine({ id, ok: false, error: msg });
    }
  });
});

rl.on('close', () => {
  queue.finally(() => process.exit(0));
});
