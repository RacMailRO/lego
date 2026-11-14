import * as THREE from 'three';
import type { PartInstance, Quat, Vec3 } from '../core/types';
import { getPartDefinition } from '../parts/library';
import { getCachedLDrawGeometry } from '../ldraw/ldrawLoader';
import type { Mate } from './mateDetector';

export interface OBB {
  center: THREE.Vector3;
  axes: [THREE.Vector3, THREE.Vector3, THREE.Vector3];
  half: THREE.Vector3;
  radius: number;
}

export interface CollisionContext {
  localHalfById: Map<string, THREE.Vector3>;
  matedPairs: Set<string>;
  restOverlaps: Set<string>;
  restObbs: Map<string, OBB>;
}

export interface CollisionResult {
  count: number;
  collidingPartIds: Set<string>;
}

export interface MotionLimits {
  minRad: number;
  maxRad: number;
  boundedNeg: boolean;
  boundedPos: boolean;
}

const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

function getPartLocalHalfExtents(part: PartInstance): THREE.Vector3 {
  const def = getPartDefinition(part.partId);
  let sx = def ? def.dimensions[0] : 1;
  let sy = def ? def.dimensions[1] : 1;
  let sz = def ? def.dimensions[2] : 1;

  if (def?.geometrySpec.kind === 'ldraw') {
    const geom = getCachedLDrawGeometry(def.geometrySpec.ldrawId);
    if (geom) {
      if (!geom.boundingBox) geom.computeBoundingBox();
      const bb = geom.boundingBox;
      if (bb) {
        sx = bb.max.x - bb.min.x;
        sy = bb.max.y - bb.min.y;
        sz = bb.max.z - bb.min.z;
      }
    }
  }

  // Inset slightly (0.08M) so flush LEGO contact faces do not trigger false positives
  const inset = 0.08;
  return new THREE.Vector3(
    Math.max(0.06, sx * 0.5 - inset),
    Math.max(0.06, sy * 0.5 - inset),
    Math.max(0.06, sz * 0.5 - inset)
  );
}

export function createOBB(pos: Vec3, quat: Quat, half: THREE.Vector3): OBB {
  const q = new THREE.Quaternion(quat[0], quat[1], quat[2], quat[3]);
  const ax0 = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
  const ax1 = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
  const ax2 = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
  return {
    center: new THREE.Vector3(pos[0], pos[1], pos[2]),
    axes: [ax0, ax1, ax2],
    half,
    radius: half.length(),
  };
}

const diffVec = new THREE.Vector3();
const crossAxis = new THREE.Vector3();

/**
 * Exact 15-axis Separating Axis Theorem (SAT) test for two 3D Oriented Bounding Boxes.
 */
export function obbIntersects(a: OBB, b: OBB): boolean {
  diffVec.subVectors(b.center, a.center);
  if (diffVec.lengthSq() > (a.radius + b.radius) * (a.radius + b.radius)) {
    return false;
  }

  const ha = [a.half.x, a.half.y, a.half.z];
  const hb = [b.half.x, b.half.y, b.half.z];

  // 3 face normals of A
  for (let i = 0; i < 3; i++) {
    const axis = a.axes[i];
    const dist = Math.abs(diffVec.dot(axis));
    const proj =
      ha[i] +
      hb[0] * Math.abs(axis.dot(b.axes[0])) +
      hb[1] * Math.abs(axis.dot(b.axes[1])) +
      hb[2] * Math.abs(axis.dot(b.axes[2]));
    if (dist > proj) return false;
  }

  // 3 face normals of B
  for (let j = 0; j < 3; j++) {
    const axis = b.axes[j];
    const dist = Math.abs(diffVec.dot(axis));
    const proj =
      hb[j] +
      ha[0] * Math.abs(axis.dot(a.axes[0])) +
      ha[1] * Math.abs(axis.dot(a.axes[1])) +
      ha[2] * Math.abs(axis.dot(a.axes[2]));
    if (dist > proj) return false;
  }

  // 9 edge cross-product axes
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      crossAxis.crossVectors(a.axes[i], b.axes[j]);
      if (crossAxis.lengthSq() < 1e-8) continue;
      crossAxis.normalize();
      const dist = Math.abs(diffVec.dot(crossAxis));
      const projA =
        ha[0] * Math.abs(crossAxis.dot(a.axes[0])) +
        ha[1] * Math.abs(crossAxis.dot(a.axes[1])) +
        ha[2] * Math.abs(crossAxis.dot(a.axes[2]));
      const projB =
        hb[0] * Math.abs(crossAxis.dot(b.axes[0])) +
        hb[1] * Math.abs(crossAxis.dot(b.axes[1])) +
        hb[2] * Math.abs(crossAxis.dot(b.axes[2]));
      if (dist > projA + projB) return false;
    }
  }

  return true;
}

export function buildCollisionContext(
  parts: PartInstance[],
  mates: Mate[] = [],
  options: { checkRestOverlaps?: boolean } = {}
): CollisionContext {
  const { checkRestOverlaps = true } = options;
  const localHalfById = new Map<string, THREE.Vector3>();
  const restObbs = new Map<string, OBB>();
  const matedPairs = new Set<string>();
  const restOverlaps = new Set<string>();

  for (const m of mates) {
    matedPairs.add(pairKey(m.partAId, m.partBId));
  }

  for (const p of parts) {
    const half = getPartLocalHalfExtents(p);
    localHalfById.set(p.id, half);
    restObbs.set(p.id, createOBB(p.position, p.quaternion, half));
  }

  // Only run O(N^2) rest-overlap detection when explicitly requested (e.g. model creation/save),
  // never during live loading or preview simulation.
  if (checkRestOverlaps) {
    for (let i = 0; i < parts.length; i++) {
      const pA = parts[i];
      const obbA = restObbs.get(pA.id)!;
      for (let j = i + 1; j < parts.length; j++) {
        const pB = parts[j];
        const key = pairKey(pA.id, pB.id);
        if (matedPairs.has(key)) continue;
        const obbB = restObbs.get(pB.id)!;
        if (obbIntersects(obbA, obbB)) {
          restOverlaps.add(key);
        }
      }
    }
  }

  return { localHalfById, matedPairs, restOverlaps, restObbs };
}

export function detectPoseCollisions(
  updates: Array<{ id: string; position: Vec3; quaternion: Quat }>,
  allParts: PartInstance[],
  context: CollisionContext,
  anchoredIds?: Set<string>
): CollisionResult {
  if (updates.length === 0) return { count: 0, collidingPartIds: new Set() };

  const movedIds = new Set(updates.map((u) => u.id));
  const collidingPartIds = new Set<string>();
  let count = 0;

  const movedObbs = updates.map((u) => {
    const half = context.localHalfById.get(u.id) ?? new THREE.Vector3(0.4, 0.4, 0.4);
    return { id: u.id, obb: createOBB(u.position, u.quaternion, half) };
  });

  for (const p of allParts) {
    if (movedIds.has(p.id)) continue;
    if (anchoredIds && !anchoredIds.has(p.id)) continue;
    const staticObb = context.restObbs.get(p.id);
    if (!staticObb) continue;

    for (const m of movedObbs) {
      const key = pairKey(m.id, p.id);
      if (context.matedPairs.has(key) || context.restOverlaps.has(key)) continue;
      if (obbIntersects(m.obb, staticObb)) {
        count++;
        collidingPartIds.add(m.id);
        collidingPartIds.add(p.id);
      }
    }
  }

  return { count, collidingPartIds };
}

/**
 * Finds the collision-free travel range [minRad, maxRad] for a single motion mode
 * by scanning and binary-searching against the stationary chassis.
 */
export function findMotionLimits(
  evaluateUpdates: (angleRad: number) => Array<{ id: string; position: Vec3; quaternion: Quat }>,
  allParts: PartInstance[],
  context: CollisionContext,
  anchoredIds: Set<string>,
  maxScanRad = Math.PI
): MotionLimits {
  const isFree = (rad: number): boolean => {
    const updates = evaluateUpdates(rad);
    return detectPoseCollisions(updates, allParts, context, anchoredIds).count === 0;
  };

  const scanDirection = (sign: 1 | -1): { limit: number; bounded: boolean } => {
    const steps = 12;
    let lastFree = 0;
    let firstBlocked: number | null = null;

    for (let i = 1; i <= steps; i++) {
      const a = sign * (maxScanRad * (i / steps));
      if (isFree(a)) {
        lastFree = a;
      } else {
        firstBlocked = a;
        break;
      }
    }

    if (firstBlocked === null) {
      return { limit: sign * maxScanRad, bounded: false };
    }

    let lo = lastFree;
    let hi = firstBlocked;
    for (let iter = 0; iter < 8; iter++) {
      const mid = (lo + hi) * 0.5;
      if (isFree(mid)) lo = mid;
      else hi = mid;
    }
    return { limit: lo, bounded: true };
  };

  const pos = scanDirection(1);
  const neg = scanDirection(-1);
  return {
    minRad: neg.limit,
    maxRad: pos.limit,
    boundedNeg: neg.bounded,
    boundedPos: pos.bounded,
  };
}

/**
 * Detects non-mated overlapping part pairs and separates movable parts along
 * the shortest axis-aligned clearance step (0.1M increments) until clear.
 */
export function autoResolvePartOverlaps(
  parts: PartInstance[],
  mates: Mate[] = []
): { parts: PartInstance[]; resolvedCount: number } {
  const working = parts.map((p) => ({
    ...p,
    position: [...p.position] as Vec3,
    quaternion: [...p.quaternion] as Quat,
  }));
  let resolvedCount = 0;

  for (let pass = 0; pass < 4; pass++) {
    const ctx = buildCollisionContext(working, mates);
    if (ctx.restOverlaps.size === 0) break;

    let movedThisPass = false;
    for (const key of ctx.restOverlaps) {
      const [idA, idB] = key.split('|');
      const idxA = working.findIndex((p) => p.id === idA);
      const idxB = working.findIndex((p) => p.id === idB);
      if (idxA < 0 || idxB < 0) continue;

      const pA = working[idxA];
      const pB = working[idxB];
      const fixedA = Boolean(pA.mechanical?.fixed);
      const fixedB = Boolean(pB.mechanical?.fixed);
      if (fixedA && fixedB) continue;

      const moveIdx = fixedA ? idxB : fixedB ? idxA : idxB;
      const anchorIdx = moveIdx === idxA ? idxB : idxA;
      const moving = working[moveIdx];
      const anchor = working[anchorIdx];
      const halfM = ctx.localHalfById.get(moving.id)!;
      const obbAnchor = ctx.restObbs.get(anchor.id)!;

      // Try minimal shifts along +/- X, Y, Z to clear the overlap
      let bestShift: Vec3 | null = null;
      let bestDist = Infinity;
      const dirs: Vec3[] = [
        [1, 0, 0], [-1, 0, 0],
        [0, 1, 0], [0, -1, 0],
        [0, 0, 1], [0, 0, -1],
      ];
      for (const dir of dirs) {
        for (let step = 0.1; step <= 2.0; step += 0.1) {
          const candPos: Vec3 = [
            moving.position[0] + dir[0] * step,
            moving.position[1] + dir[1] * step,
            moving.position[2] + dir[2] * step,
          ];
          const candObb = createOBB(candPos, moving.quaternion, halfM);
          if (!obbIntersects(candObb, obbAnchor)) {
            if (step < bestDist) {
              bestDist = step;
              bestShift = candPos;
            }
            break;
          }
        }
      }

      if (bestShift) {
        working[moveIdx] = { ...moving, position: bestShift };
        movedThisPass = true;
        resolvedCount++;
      }
    }
    if (!movedThisPass) break;
  }

  return { parts: working, resolvedCount };
}
