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
}

const tmpA = new THREE.Vector3();
const tmpB = new THREE.Vector3();
const err = new THREE.Vector3();
const rVec = new THREE.Vector3();
const torque = new THREE.Vector3();
const dq = new THREE.Quaternion();

function computeRestLocalAnchors(
  mates: Mate[],
  restPoses: Map<string, { position: Vec3; quaternion: [number, number, number, number] }>
): MateAnchor[] {
  const anchors: MateAnchor[] = [];
  for (const m of mates) {
    // Gear mates are velocity-coupled, not point-coincident ball/pin anchors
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

    const localA = worldAnchor.clone().sub(posA).applyQuaternion(quatA.clone().invert());
    const localB = worldAnchor.clone().sub(posB).applyQuaternion(quatB.clone().invert());
    anchors.push({ mate: m, localA, localB });
  }
  return anchors;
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
    tmpA.copy(a.localA).applyQuaternion(pA.quaternion).add(pA.position);
    tmpB.copy(a.localB).applyQuaternion(pB.quaternion).add(pB.position);
    const d = tmpA.distanceTo(tmpB);
    if (d > maxErr) maxErr = d;
  }
  return maxErr;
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
  iterations = 14
): void {
  if (mates.length === 0 || poses.size === 0) return;

  // Only solve mates where at least one side is in `poses` (moving)
  const relevantMates = mates.filter(
    (m) => (poses.has(m.partAId) || poses.has(m.partBId)) && m.joint !== 'gear'
  );
  if (relevantMates.length === 0) return;

  const anchors = computeRestLocalAnchors(relevantMates, restPoses);
  if (anchors.length === 0) return;

  // Quick check: if 1st-order pose already has negligible residual, skip iterations
  let initialMax = 0;
  for (const a of anchors) {
    const pA = poses.get(a.mate.partAId);
    const pB = poses.get(a.mate.partBId);
    if (!pA || !pB) continue;
    tmpA.copy(a.localA).applyQuaternion(pA.quaternion).add(pA.position);
    tmpB.copy(a.localB).applyQuaternion(pB.quaternion).add(pB.position);
    const d = tmpA.distanceTo(tmpB);
    if (d > initialMax) initialMax = d;
  }
  if (initialMax < 0.008) return;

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

  for (let iter = 0; iter < iterations; iter++) {
    for (const a of anchors) {
      const wA = weightOf(a.mate.partAId);
      const wB = weightOf(a.mate.partBId);
      const wSum = wA + wB;
      if (wSum <= 1e-6) continue;

      const pA = ensurePose(a.mate.partAId);
      const pB = ensurePose(a.mate.partBId);
      if (!pA || !pB) continue;

      tmpA.copy(a.localA).applyQuaternion(pA.quaternion).add(pA.position);
      tmpB.copy(a.localB).applyQuaternion(pB.quaternion).add(pB.position);
      err.subVectors(tmpB, tmpA);
      const dist = err.length();
      if (dist < 1e-5) continue;

      const stiffness = 0.65;
      const corrScale = stiffness / wSum;

      if (wA > 0) {
        pA.position.addScaledVector(err, wA * corrScale);
        rVec.copy(a.localA).applyQuaternion(pA.quaternion);
        const rLenSq = Math.max(rVec.lengthSq(), 0.25);
        torque.crossVectors(rVec, err);
        const ang = (torque.length() / rLenSq) * wA * 0.35;
        if (ang > 1e-5 && torque.lengthSq() > 1e-10) {
          torque.normalize();
          dq.setFromAxisAngle(torque, Math.min(ang, 0.2));
          pA.quaternion.premultiply(dq).normalize();
        }
      }

      if (wB > 0) {
        pB.position.addScaledVector(err, -wB * corrScale);
        rVec.copy(a.localB).applyQuaternion(pB.quaternion);
        const rLenSq = Math.max(rVec.lengthSq(), 0.25);
        torque.crossVectors(rVec, err).negate();
        const ang = (torque.length() / rLenSq) * wB * 0.35;
        if (ang > 1e-5 && torque.lengthSq() > 1e-10) {
          torque.normalize();
          dq.setFromAxisAngle(torque, Math.min(ang, 0.2));
          pB.quaternion.premultiply(dq).normalize();
        }
      }
    }
  }
}
