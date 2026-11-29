import type { PartInstance, Vec3 } from '../core/types';
import {
  MATE_TOLERANCE,
  matchConnectors,
  matchGears,
  toWorldConnectors,
  type Mate,
  type WorldConnector,
} from './mateDetector';
import { getPartLocalConnectors } from './sceneMates';

/**
 * Candidate-placement mate analysis shared by the headless CAD server (scripts/cadServer.ts,
 * used by the Python solver) and the in-app placement suggestions (src/pdf/placementSuggestions.ts):
 * a spatial index of the static scene's connectors, the mates a candidate pose would form, and
 * which collisions those mates make expected (parts sharing the same pin/axle).
 */

export const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

export const MALE_KINDS = new Set(['pin_male', 'axle_shaft', 'ball_stud', 'slider', 'clutch_male']);
export const FEMALE_KINDS = new Set(['pin_hole', 'axle_bore', 'ball_socket', 'slider_bore', 'clutch_female']);

export interface CandidateMateHit {
  candId: string;
  partnerId: string;
  partnerConnectorId: string;
  joint: string;
  point: Vec3;
  axis: Vec3;
}

export interface HostMateSibling {
  partner: string;
  connectorId: string;
  joint: string;
  point: Vec3;
  axis: Vec3;
}

export interface StaticMateIndex {
  males: WorldConnector[];
  females: WorldConnector[];
  gears: WorldConnector[];
  maleGrid: Map<string, number[]>;
  femaleGrid: Map<string, number[]>;
  baseMatesByHost: Map<string, HostMateSibling[]>;
  tiresByHost: Map<string, string[]>;
}

export function sampleConnPoints(c: WorldConnector): Vec3[] {
  const half = c.connector.length / 2;
  const steps = Math.max(1, Math.ceil(c.connector.length / 0.5));
  const out: Vec3[] = [];
  for (let i = 0; i <= steps; i++) {
    const s = -half + (2 * half * i) / steps;
    out.push([c.o[0] + c.a[0] * s, c.o[1] + c.a[1] * s, c.o[2] + c.a[2] * s]);
  }
  return out;
}

export function insertIntoConnGrid(grid: Map<string, number[]>, wc: WorldConnector, index: number): void {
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

export function buildStaticMateIndex(parts: PartInstance[], baseMates: Mate[]): StaticMateIndex {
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

export function queryConnGrid(grid: Map<string, number[]>, wc: WorldConnector): number[] {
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

export function detectCandidateMates(candParts: PartInstance[], idx: StaticMateIndex): CandidateMateHit[] {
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

export function analyzeCandidateClearance(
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
