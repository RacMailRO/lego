import * as THREE from 'three';
import type { Mate } from './mateDetector';
import type { Vec3 } from '../core/types';

export interface BodyPose {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
}

interface MateAnchor {
  mate: Mate;
  localA: THREE.Vector3;
  localB: THREE.Vector3;
  localAxisA: THREE.Vector3;
  localAxisB: THREE.Vector3;
  localRefA: THREE.Vector3 | null;
  localRefB: THREE.Vector3 | null;
  projectPerp: boolean;
  alignAxes: boolean;
}

const tmpA = new THREE.Vector3();
const tmpB = new THREE.Vector3();
const wAxisA = new THREE.Vector3();
const wAxisB = new THREE.Vector3();
const wRefA = new THREE.Vector3();
const wRefB = new THREE.Vector3();
const err = new THREE.Vector3();
const rVec = new THREE.Vector3();
const torque = new THREE.Vector3();
const angAxis = new THREE.Vector3();
const dq = new THREE.Quaternion();

const restAnchorCache = new WeakMap<
  Mate[],
  WeakMap<Map<string, { position: Vec3; quaternion: [number, number, number, number] }>, MateAnchor[]>
>();

function getCachedRestLocalAnchors(
  mates: Mate[],
  restPoses: Map<string, { position: Vec3; quaternion: [number, number, number, number] }>
): MateAnchor[] {
  let byRest = restAnchorCache.get(mates);
  if (!byRest) {
    byRest = new WeakMap();
    restAnchorCache.set(mates, byRest);
  }
  let anchors = byRest.get(restPoses);
  if (!anchors) {
    anchors = computeRestLocalAnchors(mates, restPoses);
    byRest.set(restPoses, anchors);
  }
  return anchors;
}

function computeRestLocalAnchors(
  mates: Mate[],
  restPoses: Map<string, { position: Vec3; quaternion: [number, number, number, number] }>
): MateAnchor[] {
  const anchors: MateAnchor[] = [];
  for (const m of mates) {
    // Gear mates are velocity-coupled, not point/axis anchors
    if (m.joint === 'gear') continue;
    const rA = restPoses.get(m.partAId);
    const rB = restPoses.get(m.partBId);
    if (!rA || !rB) continue;

    const pt = m.point;
    if (!pt) continue;
    const worldAnchor = new THREE.Vector3(pt[0], pt[1], pt[2]);
    const posA = new THREE.Vector3(...rA.position);
    const quatA = new THREE.Quaternion(...rA.quaternion);
    const posB = new THREE.Vector3(...rB.position);
    const quatB = new THREE.Quaternion(...rB.quaternion);
    const invA = quatA.clone().invert();
    const invB = quatB.clone().invert();

    const localA = worldAnchor.clone().sub(posA).applyQuaternion(invA);
    const localB = worldAnchor.clone().sub(posB).applyQuaternion(invB);

    const worldAxis = new THREE.Vector3(...(m.axis ?? [0, 1, 0]));
    const hasAxis = worldAxis.lengthSq() > 1e-10;
    if (hasAxis) worldAxis.normalize();
    else worldAxis.set(0, 1, 0);

    const localAxisA = worldAxis.clone().applyQuaternion(invA).normalize();
    const localAxisB = worldAxis.clone().applyQuaternion(invB).normalize();
    const projectPerp = Boolean(m.freeSlide || m.joint === 'cylindrical');
    const alignAxes = hasAxis && m.joint !== 'spherical';
    const lockRoll = m.joint === 'prismatic' && !m.freeSlide && hasAxis;
    let localRefA: THREE.Vector3 | null = null;
    let localRefB: THREE.Vector3 | null = null;
    if (lockRoll) {
      const seed = Math.abs(worldAxis.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
      const worldRef = new THREE.Vector3().crossVectors(worldAxis, seed).normalize();
      localRefA = worldRef.clone().applyQuaternion(invA).normalize();
      localRefB = worldRef.clone().applyQuaternion(invB).normalize();
    }

    anchors.push({
      mate: m,
      localA,
      localB,
      localAxisA,
      localAxisB,
      localRefA,
      localRefB,
      projectPerp,
      alignAxes,
    });
  }
  return anchors;
}

/**
 * Evaluates world-space anchor separation and joint axes. For sliding/cylindrical joints,
 * the axial component is projected out so free travel along the axis is never fought.
 */
function computeAnchorError(a: MateAnchor, pA: BodyPose, pB: BodyPose): number {
  tmpA.copy(a.localA).applyQuaternion(pA.quaternion).add(pA.position);
  tmpB.copy(a.localB).applyQuaternion(pB.quaternion).add(pB.position);
  err.subVectors(tmpB, tmpA);
  if (a.projectPerp) {
    wAxisA.copy(a.localAxisA).applyQuaternion(pA.quaternion).normalize();
    err.addScaledVector(wAxisA, -err.dot(wAxisA));
  }
  return err.length();
}

/**
 * Measures the maximum point-to-point separation (in studs) across all joint mates
 * for the given poses.
 */
export function measureMateResidual(
  poses: Map<string, BodyPose>,
  mates: Mate[],
  restPoses: Map<string, { position: Vec3; quaternion: [number, number, number, number] }>
): number {
  const anchors = computeRestLocalAnchors(mates, restPoses);
  let maxErr = 0;
  for (const a of anchors) {
    const pA = poses.get(a.mate.partAId);
    const pB = poses.get(a.mate.partBId);
    if (!pA || !pB) continue;
    const d = computeAnchorError(a, pA, pB);
    if (d > maxErr) maxErr = d;
  }
  return maxErr;
}

function runAnchorIterations(
  anchors: MateAnchor[],
  poses: Map<string, BodyPose>,
  anchoredIds: Set<string>,
  restPoses: Map<string, { position: Vec3; quaternion: [number, number, number, number] }>,
  drivenPartIds: Set<string> | undefined,
  iterations: number
): void {
  const ensurePose = (id: string): BodyPose | null => {
    const existing = poses.get(id);
    if (existing) return existing;
    const r = restPoses.get(id);
    if (!r) return null;
    return {
      position: new THREE.Vector3(...r.position),
      quaternion: new THREE.Quaternion(...r.quaternion),
    };
  };

  const weightOf = (id: string): number => {
    if (anchoredIds.has(id) || !poses.has(id)) return 0;
    if (drivenPartIds?.has(id)) return 0.1;
    return 1.0;
  };

  const activeAnchors = anchors.filter(
    (a) => weightOf(a.mate.partAId) + weightOf(a.mate.partBId) > 1e-6
  );

  for (let iter = 0; iter < iterations; iter++) {
    let maxPosErr = 0;
    let maxAngErr = 0;
    for (const a of activeAnchors) {
      const wA = weightOf(a.mate.partAId);
      const wB = weightOf(a.mate.partBId);
      const wSum = wA + wB;
      if (wSum <= 1e-6) continue;

      const pA = ensurePose(a.mate.partAId);
      const pB = ensurePose(a.mate.partBId);
      if (!pA || !pB) continue;

      const dist = computeAnchorError(a, pA, pB);
      if (dist > maxPosErr) maxPosErr = dist;
      if (dist > 1e-5) {
        const stiffness = 0.95;
        const corrScale = stiffness / wSum;

        if (wA > 0) {
          pA.position.addScaledVector(err, wA * corrScale);
          rVec.copy(a.localA).applyQuaternion(pA.quaternion);
          const rLenSq = Math.max(rVec.lengthSq(), 0.25);
          torque.crossVectors(rVec, err);
          const ang = (torque.length() / rLenSq) * wA * 0.5;
          if (ang > 1e-5 && torque.lengthSq() > 1e-10) {
            torque.normalize();
            dq.setFromAxisAngle(torque, Math.min(ang, 0.35));
            pA.quaternion.premultiply(dq).normalize();
          }
        }

        if (wB > 0) {
          pB.position.addScaledVector(err, -wB * corrScale);
          rVec.copy(a.localB).applyQuaternion(pB.quaternion);
          const rLenSq = Math.max(rVec.lengthSq(), 0.25);
          torque.crossVectors(rVec, err).negate();
          const ang = (torque.length() / rLenSq) * wB * 0.5;
          if (ang > 1e-5 && torque.lengthSq() > 1e-10) {
            torque.normalize();
            dq.setFromAxisAngle(torque, Math.min(ang, 0.35));
            pB.quaternion.premultiply(dq).normalize();
          }
        }
      }

      if (a.alignAxes) {
        wAxisA.copy(a.localAxisA).applyQuaternion(pA.quaternion).normalize();
        wAxisB.copy(a.localAxisB).applyQuaternion(pB.quaternion).normalize();
        angAxis.crossVectors(wAxisA, wAxisB);
        const sinAng = angAxis.length();
        if (sinAng > maxAngErr) maxAngErr = sinAng;
        if (sinAng > 1e-5) {
          const angle = Math.atan2(sinAng, Math.max(-1, Math.min(1, wAxisA.dot(wAxisB))));
          angAxis.divideScalar(sinAng);
          const angScale = Math.min(angle, 0.5) * 0.95 / wSum;
          if (wA > 0) {
            tmpA.copy(a.localA).applyQuaternion(pA.quaternion).add(pA.position);
            dq.setFromAxisAngle(angAxis, wA * angScale);
            pA.position.sub(tmpA).applyQuaternion(dq).add(tmpA);
            pA.quaternion.premultiply(dq).normalize();
          }
          if (wB > 0) {
            tmpB.copy(a.localB).applyQuaternion(pB.quaternion).add(pB.position);
            dq.setFromAxisAngle(angAxis, -wB * angScale);
            pB.position.sub(tmpB).applyQuaternion(dq).add(tmpB);
            pB.quaternion.premultiply(dq).normalize();
          }
        }
      }

      if (a.localRefA && a.localRefB) {
        wAxisA.copy(a.localAxisA).applyQuaternion(pA.quaternion).normalize();
        wRefA.copy(a.localRefA).applyQuaternion(pA.quaternion);
        wRefA.addScaledVector(wAxisA, -wRefA.dot(wAxisA)).normalize();
        wRefB.copy(a.localRefB).applyQuaternion(pB.quaternion);
        wRefB.addScaledVector(wAxisA, -wRefB.dot(wAxisA)).normalize();
        angAxis.crossVectors(wRefA, wRefB);
        const sinRoll = angAxis.length();
        const rollAngle = Math.atan2(sinRoll, Math.max(-1, Math.min(1, wRefA.dot(wRefB))));
        const signedRoll = angAxis.dot(wAxisA) >= 0 ? rollAngle : -rollAngle;
        if (Math.abs(signedRoll) > maxAngErr) maxAngErr = Math.abs(signedRoll);
        if (Math.abs(signedRoll) > 1e-5) {
          const angScale = (Math.max(-0.5, Math.min(0.5, signedRoll)) * 0.95) / wSum;
          if (wA > 0) {
            tmpA.copy(a.localA).applyQuaternion(pA.quaternion).add(pA.position);
            dq.setFromAxisAngle(wAxisA, wA * angScale);
            pA.position.sub(tmpA).applyQuaternion(dq).add(tmpA);
            pA.quaternion.premultiply(dq).normalize();
          }
          if (wB > 0) {
            tmpB.copy(a.localB).applyQuaternion(pB.quaternion).add(pB.position);
            dq.setFromAxisAngle(wAxisA, -wB * angScale);
            pB.position.sub(tmpB).applyQuaternion(dq).add(tmpB);
            pB.quaternion.premultiply(dq).normalize();
          }
        }
      }
    }
    if (maxPosErr < 1e-4 && maxAngErr < 1e-4) break;
  }
}

export interface GoalMateSpec {
  partAId: string;
  localA: THREE.Vector3;
  localAxisA: THREE.Vector3;
  partBId: string;
  localB: THREE.Vector3;
  localAxisB: THREE.Vector3;
  alignAxes: boolean;
}

/**
 * Solves a new connection/alignment goal between two parts while preserving all existing
 * physical mates across the connected mechanism (moving only within available DOFs).
 */
export function solveGoalWithMates(
  poses: Map<string, BodyPose>,
  mates: Mate[],
  goal: GoalMateSpec,
  anchoredIds: Set<string>,
  restPoses: Map<string, { position: Vec3; quaternion: [number, number, number, number] }>,
  iterations = 60
): void {
  const relevantMates = mates.filter(
    (m) => (poses.has(m.partAId) || poses.has(m.partBId)) && m.joint !== 'gear'
  );
  const anchors = computeRestLocalAnchors(relevantMates, restPoses);
  anchors.push({
    mate: {
      id: '__connect_goal__',
      partAId: goal.partAId,
      partBId: goal.partBId,
      connectorAId: '__goal_a__',
      connectorBId: '__goal_b__',
      overlap: 0,
      joint: goal.alignAxes ? 'revolute' : 'spherical',
      axis: [0, 1, 0],
      point: [0, 0, 0],
    },
    localA: goal.localA.clone(),
    localB: goal.localB.clone(),
    localAxisA: goal.localAxisA.clone().normalize(),
    localAxisB: goal.localAxisB.clone().normalize(),
    localRefA: null,
    localRefB: null,
    projectPerp: false,
    alignAxes: goal.alignAxes,
  });
  runAnchorIterations(anchors, poses, anchoredIds, restPoses, undefined, iterations);
}

/**
 * Refines 1st-order composed poses on closed kinematic loops using iterative
 * position-based constraint projection (PBD / Gauss-Seidel) so ball joints,
 * steering tie-rods, and 4-bar linkages stay connected at large angles.
 */
export function solveClosedLoopPoses(
  poses: Map<string, BodyPose>,
  mates: Mate[],
  anchoredIds: Set<string>,
  restPoses: Map<string, { position: Vec3; quaternion: [number, number, number, number] }>,
  drivenPartIds?: Set<string>,
  iterations = 14,
  /** Parts whose pose is solved exactly elsewhere (e.g. slider-crank rod and piston). */
  excludedPartIds?: Set<string>
): void {
  if (mates.length === 0 || poses.size === 0) return;

  const anchors = getCachedRestLocalAnchors(mates, restPoses).filter(
    (a) =>
      (poses.has(a.mate.partAId) || poses.has(a.mate.partBId)) &&
      !excludedPartIds?.has(a.mate.partAId) &&
      !excludedPartIds?.has(a.mate.partBId)
  );
  if (anchors.length === 0) return;

  // Quick check: if 1st-order pose already has negligible positional and axis error, skip iterations
  let initialMax = 0;
  let initialAngMax = 0;
  for (const a of anchors) {
    const pA = poses.get(a.mate.partAId);
    const pB = poses.get(a.mate.partBId);
    if (!pA || !pB) continue;
    const d = computeAnchorError(a, pA, pB);
    if (d > initialMax) initialMax = d;
    if (a.alignAxes) {
      wAxisA.copy(a.localAxisA).applyQuaternion(pA.quaternion).normalize();
      wAxisB.copy(a.localAxisB).applyQuaternion(pB.quaternion).normalize();
      const sinAng = angAxis.crossVectors(wAxisA, wAxisB).length();
      if (sinAng > initialAngMax) initialAngMax = sinAng;
    }
    if (a.localRefA && a.localRefB) {
      wAxisA.copy(a.localAxisA).applyQuaternion(pA.quaternion).normalize();
      wRefA.copy(a.localRefA).applyQuaternion(pA.quaternion);
      wRefA.addScaledVector(wAxisA, -wRefA.dot(wAxisA)).normalize();
      wRefB.copy(a.localRefB).applyQuaternion(pB.quaternion);
      wRefB.addScaledVector(wAxisA, -wRefB.dot(wAxisA)).normalize();
      const sinRoll = angAxis.crossVectors(wRefA, wRefB).length();
      if (sinRoll > initialAngMax) initialAngMax = sinRoll;
    }
  }
  if (initialMax < 0.008 && initialAngMax < 0.008) return;

  runAnchorIterations(anchors, poses, anchoredIds, restPoses, drivenPartIds, iterations);
}
