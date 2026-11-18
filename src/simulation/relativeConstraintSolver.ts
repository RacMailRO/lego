import * as THREE from 'three';
import type { Connection, PartInstance, Quat, Vec3 } from '../core/types';
import { getPartDefinition } from '../parts/library';
import { getCachedLDrawGeometry } from '../ldraw/ldrawLoader';
import { detectSceneMatesCached } from './sceneMates';
import { solveRelativeGoal, type RelativeGoal } from './connectGoalSolver';
import {
  computeDriveBallSwingLimits,
  computeSlideLimits,
  findPlainPins,
} from '../snap/dofConnectSolver';

export type AxisChoice = 'auto' | 'x' | 'y' | 'z';

export interface RelativeConstraintSolveInput {
  parts: PartInstance[];
  connections: Connection[];
  goal: RelativeGoal;
  extraAnchoredIds?: ReadonlySet<string>;
}

export type RelativeConstraintSolveResult =
  | {
      ok: true;
      transforms: Map<string, { position: Vec3; quaternion: Quat }>;
      residual: number;
      iterations: number;
      bodyCount: number;
    }
  | {
      ok: false;
      reason: string;
    };

/**
 * Returns the primary local axis of a part (its longest bounding dimension),
 * or the explicit X/Y/Z local axis when specified.
 */
export function getPartLocalAxis(part: PartInstance, choice: AxisChoice = 'auto'): THREE.Vector3 {
  if (choice === 'x') return new THREE.Vector3(1, 0, 0);
  if (choice === 'y') return new THREE.Vector3(0, 1, 0);
  if (choice === 'z') return new THREE.Vector3(0, 0, 1);

  const def = getPartDefinition(part.partId);
  let sx = def?.dimensions[0] ?? 1;
  let sy = def?.dimensions[1] ?? 1;
  let sz = def?.dimensions[2] ?? 1;

  if (def?.geometrySpec.kind === 'ldraw') {
    const geom = getCachedLDrawGeometry(def.geometrySpec.ldrawId);
    if (geom) {
      if (!geom.boundingBox) geom.computeBoundingBox();
      if (geom.boundingBox && !geom.boundingBox.isEmpty()) {
        sx = geom.boundingBox.max.x - geom.boundingBox.min.x;
        sy = geom.boundingBox.max.y - geom.boundingBox.min.y;
        sz = geom.boundingBox.max.z - geom.boundingBox.min.z;
      }
    }
  }

  if (sx >= sy && sx >= sz) return new THREE.Vector3(1, 0, 0);
  if (sy >= sx && sy >= sz) return new THREE.Vector3(0, 1, 0);
  return new THREE.Vector3(0, 0, 1);
}

/** Measures the current angle in degrees [0, 180] between the chosen local axes of two parts. */
export function measureRelativeAngleDeg(
  partA: PartInstance,
  axisChoiceA: AxisChoice,
  partB: PartInstance,
  axisChoiceB: AxisChoice
): number {
  const qA = new THREE.Quaternion(...partA.quaternion);
  const qB = new THREE.Quaternion(...partB.quaternion);
  const wA = getPartLocalAxis(partA, axisChoiceA).applyQuaternion(qA).normalize();
  const wB = getPartLocalAxis(partB, axisChoiceB).applyQuaternion(qB).normalize();
  const dot = Math.max(-1, Math.min(1, wA.dot(wB)));
  return (Math.acos(dot) * 180) / Math.PI;
}

/** Measures the current center-to-center distance in studs between two parts. */
export function measureRelativeDistance(partA: PartInstance, partB: PartInstance): number {
  return Math.hypot(
    partB.position[0] - partA.position[0],
    partB.position[1] - partA.position[1],
    partB.position[2] - partA.position[2]
  );
}

/**
 * Solves a relative geometric constraint (angle, distance, or coaxial) between two parts
 * while keeping all existing joints assembled and respecting fixed/pinned parts.
 */
export function solveRelativeConstraint(
  input: RelativeConstraintSolveInput
): RelativeConstraintSolveResult {
  const { parts, goal, extraAnchoredIds } = input;
  const partAId = goal.kind === 'pose' ? goal.partId : goal.partAId;
  const partBId = goal.kind === 'pose' ? goal.partId : goal.partBId;

  if (goal.kind !== 'pose' && partAId === partBId) {
    return { ok: false, reason: 'Selectează două piese diferite (A și B).' };
  }

  const { mateParts, mates } = detectSceneMatesCached(parts);
  const nonGearMates = mates.filter((m) => m.joint !== 'gear');

  const adj = new Map<string, string[]>();
  for (const m of nonGearMates) {
    const la = adj.get(m.partAId) ?? [];
    la.push(m.partBId);
    adj.set(m.partAId, la);
    const lb = adj.get(m.partBId) ?? [];
    lb.push(m.partAId);
    adj.set(m.partBId, lb);
  }

  const collectComponent = (startId: string): Set<string> => {
    const visited = new Set<string>([startId]);
    const queue = [startId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    return visited;
  };

  const compA = collectComponent(partAId);
  const compB = goal.kind === 'pose' ? compA : collectComponent(partBId);

  const anchoredIds = new Set<string>();
  for (const p of parts) {
    if (!compA.has(p.id) && !compB.has(p.id)) continue;
    if (p.mechanical?.fixed || extraAnchoredIds?.has(p.id)) {
      anchoredIds.add(p.id);
    }
  }

  if (goal.kind === 'pose' && anchoredIds.has(goal.partId)) {
    return {
      ok: false,
      reason: 'Piesa selectată este fixată (ancorată) și nu poate fi mutată.',
    };
  }

  // If no part in either component is anchored:
  // - For 2-part constraints, anchor Part A so the assembly doesn't drift as a whole.
  // - For 1-part IK drag ('pose'), auto-anchor the largest rigid core / highest-degree part
  //   in the component (excluding the dragged part) so the chassis stays put.
  if (anchoredIds.size === 0) {
    if (goal.kind !== 'pose') {
      anchoredIds.add(partAId);
    } else {
      const matePartMapTmp = new Map(mateParts.map((mp) => [mp.id, mp]));
      const plainPins = findPlainPins(mateParts);
      let bestId: string | null = null;
      let bestScore = -1;
      for (const id of compA) {
        if (id === goal.partId || plainPins.has(id)) continue;
        const deg = (adj.get(id) ?? []).length;
        const connCount = matePartMapTmp.get(id)?.connectors.length ?? 0;
        const score = deg * 10 + connCount;
        if (score > bestScore) {
          bestScore = score;
          bestId = id;
        }
      }
      if (bestId) anchoredIds.add(bestId);
    }
  }

  const restPoses = new Map<string, { position: Vec3; quaternion: Quat }>();
  for (const p of parts) {
    if (!compA.has(p.id) && !compB.has(p.id) && !anchoredIds.has(p.id)) continue;
    restPoses.set(p.id, { position: p.position, quaternion: p.quaternion });
  }

  const solverMates = nonGearMates.filter(
    (m) => restPoses.has(m.partAId) && restPoses.has(m.partBId)
  );
  const matePartMap = new Map(mateParts.map((mp) => [mp.id, mp]));

  const solved = solveRelativeGoal({
    restPoses,
    mates: solverMates,
    goal,
    anchoredIds,
    plainPinIds: findPlainPins(mateParts),
    slideLimits: computeSlideLimits(solverMates, matePartMap),
    swingLimits: computeDriveBallSwingLimits(solverMates, matePartMap),
  });

  if (!solved) {
    return {
      ok: false,
      reason:
        'Piesele A și B sunt blocate rigid împreună (sau ambele sunt ancorate) și nu se pot mișca relativ.',
    };
  }

  const maxResidual = goal.kind === 'pose' ? 0.02 : 0.15;
  if (solved.residual > maxResidual) {
    return {
      ok: false,
      reason: `Restricția nu poate fi satisfăcută fără a desface îmbinările (eroare ${solved.residual.toFixed(2)} studs).`,
    };
  }

  const transforms = new Map<string, { position: Vec3; quaternion: Quat }>();
  for (const [id, pose] of solved.poses) {
    if (anchoredIds.has(id)) continue;
    transforms.set(id, {
      position: [pose.position.x, pose.position.y, pose.position.z],
      quaternion: [pose.quaternion.x, pose.quaternion.y, pose.quaternion.z, pose.quaternion.w],
    });
  }

  return {
    ok: true,
    transforms,
    residual: solved.residual,
    iterations: solved.iterations,
    bodyCount: solved.bodyCount,
  };
}
