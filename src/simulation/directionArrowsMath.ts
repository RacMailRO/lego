import * as THREE from 'three';
import type { Quat, Vec3 } from '../core/types';
import type { MotionLimits } from './collision';
import type { AssemblyMode, GearboxSelectorSpec } from './mechanismGraph';
import type { MechanismMember } from './mobility';

export type DirectionArrowKind = 'rotate-arc' | 'rotate-ring' | 'translate';

export interface DirectionArrowCue {
  kind: DirectionArrowKind;
  modeId: string;
  label: string;
  isSlidingGearbox?: boolean;
  /** Cue origin in the target part's local frame. */
  localCenter: Vec3;
  /** Motion/rotation axis unit vector in the target part's local frame (+tangentPos aligns with +modeValue). */
  localAxis: Vec3;
  /** Radial unit vector in the target part's local frame (pointing from axis toward anchor for arcs). */
  localRadial: Vec3;
  /** Tangential (+modeValue) unit vector in the target part's local frame. */
  localTangentPos: Vec3;
  /** Anchor/hit point in the target part's local frame. */
  localAnchor: Vec3;
  radius: number;
  arcHalfAngle: number;
  halfLength: number;
  canMovePos: boolean;
  canMoveNeg: boolean;
}

export interface ComputePartDirectionCuesParams {
  restPart: { position: Vec3; quaternion: Quat };
  localHitOffset: Vec3 | null;
  partRadius: number;
  picked: { mode: AssemblyMode; ratio: number; member: MechanismMember } | null;
  matchedSelector?: GearboxSelectorSpec | null;
  isSlidingPart?: boolean;
  modeValue?: number;
  limits?: MotionLimits | null;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function toVec3Tuple(v: THREE.Vector3): Vec3 {
  return [v.x, v.y, v.z];
}

function worldDirToLocal(dir: THREE.Vector3, invRestQuat: THREE.Quaternion): Vec3 {
  return toVec3Tuple(dir.clone().applyQuaternion(invRestQuat).normalize());
}

function worldPointToLocal(
  pt: THREE.Vector3,
  restPos: THREE.Vector3,
  invRestQuat: THREE.Quaternion,
): Vec3 {
  return toVec3Tuple(pt.clone().sub(restPos).applyQuaternion(invRestQuat));
}

function anyPerpendicularUnit(axis: THREE.Vector3): THREE.Vector3 {
  const ref =
    Math.abs(axis.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
  return new THREE.Vector3().crossVectors(axis, ref).normalize();
}

/**
 * Transforms a member's rest-pose world `axis` and `pivot` into the live pose
 * using the rigid delta quaternion `dq = liveQuat * inv(restQuat)`.
 */
export function computeLiveMemberAxisAndPivot(
  member: Pick<MechanismMember, 'axis' | 'pivot'>,
  restPose: { position: Vec3; quaternion: Quat },
  livePose: { position: Vec3; quaternion: Quat },
): { liveAxis: Vec3; livePivot: Vec3 } {
  const qRest = new THREE.Quaternion(...restPose.quaternion);
  const qLive = new THREE.Quaternion(...livePose.quaternion);
  const dq = qLive.clone().multiply(qRest.invert());

  const liveAxisVec = new THREE.Vector3(...member.axis).applyQuaternion(dq).normalize();
  const offset = new THREE.Vector3(
    member.pivot[0] - restPose.position[0],
    member.pivot[1] - restPose.position[1],
    member.pivot[2] - restPose.position[2],
  ).applyQuaternion(dq);

  return {
    liveAxis: toVec3Tuple(liveAxisVec),
    livePivot: [
      livePose.position[0] + offset.x,
      livePose.position[1] + offset.y,
      livePose.position[2] + offset.z,
    ],
  };
}

/**
 * Computes 3D direction cues in the selected part's local coordinate frame so the
 * overlay can track live preview animation smoothly without rebuilding geometry.
 */
export function computePartDirectionCues({
  restPart,
  localHitOffset,
  partRadius,
  picked,
  matchedSelector,
  isSlidingPart = false,
  modeValue = 0,
  limits,
}: ComputePartDirectionCuesParams): DirectionArrowCue[] {
  const restPos = new THREE.Vector3(...restPart.position);
  const restQuat = new THREE.Quaternion(...restPart.quaternion);
  const invRestQuat = restQuat.clone().invert();

  const localAnchor: Vec3 = localHitOffset ? [...localHitOffset] : [0, 0, 0];
  const worldAnchor = restPos
    .clone()
    .add(new THREE.Vector3(...localAnchor).applyQuaternion(restQuat));

  const halfLength = clamp(partRadius * 0.95, 1.4, 3.2);
  const canMovePos = !(limits?.boundedPos && modeValue >= limits.maxRad - 0.02);
  const canMoveNeg = !(limits?.boundedNeg && modeValue <= limits.minRad + 0.02);

  if (matchedSelector?.catchCluster?.modeId) {
    const slideAxis = new THREE.Vector3(...matchedSelector.slideAxis);
    if (slideAxis.lengthSq() > 1e-12) {
      slideAxis.normalize();
      const radial = anyPerpendicularUnit(slideAxis);
      const localAx = worldDirToLocal(slideAxis, invRestQuat);
      return [
        {
          kind: 'translate',
          modeId: matchedSelector.catchCluster.modeId,
          label: matchedSelector.label,
          localCenter: [...localAnchor],
          localAxis: localAx,
          localRadial: worldDirToLocal(radial, invRestQuat),
          localTangentPos: [...localAx],
          localAnchor: [...localAnchor],
          radius: 0,
          arcHalfAngle: 0,
          halfLength,
          canMovePos,
          canMoveNeg,
        },
      ];
    }
  }

  const cues: DirectionArrowCue[] = [];

  if (isSlidingPart) {
    const slideAxis = new THREE.Vector3(1, 0, 0);
    const radial = anyPerpendicularUnit(slideAxis);
    const localAx = worldDirToLocal(slideAxis, invRestQuat);
    cues.push({
      kind: 'translate',
      modeId: '__gearbox_slide__',
      label: 'Glisare ax (+X)',
      isSlidingGearbox: true,
      localCenter: [...localAnchor],
      localAxis: localAx,
      localRadial: worldDirToLocal(radial, invRestQuat),
      localTangentPos: [...localAx],
      localAnchor: [...localAnchor],
      radius: 0,
      arcHalfAngle: 0,
      halfLength,
      canMovePos: true,
      canMoveNeg: true,
    });
  }

  if (picked) {
    const rawAxis = new THREE.Vector3(...picked.member.axis);
    if (rawAxis.lengthSq() > 1e-12) {
      const sign = picked.ratio >= 0 ? 1 : -1;
      const signedAxis = rawAxis.normalize().multiplyScalar(sign);

      if (picked.member.mode === 'translate') {
        const radial = anyPerpendicularUnit(signedAxis);
        const localAx = worldDirToLocal(signedAxis, invRestQuat);
        cues.push({
          kind: 'translate',
          modeId: picked.mode.id,
          label: picked.mode.name,
          localCenter: [...localAnchor],
          localAxis: localAx,
          localRadial: worldDirToLocal(radial, invRestQuat),
          localTangentPos: [...localAx],
          localAnchor: [...localAnchor],
          radius: 0,
          arcHalfAngle: 0,
          halfLength,
          canMovePos,
          canMoveNeg,
        });
      } else {
        const pivotVec = new THREE.Vector3(...picked.member.pivot);
        const r = worldAnchor.clone().sub(pivotVec);
        const proj = r.dot(signedAxis);
        const rPerp = r.clone().addScaledVector(signedAxis, -proj);
        const rLen = rPerp.length();
        const axisPoint = pivotVec.clone().addScaledVector(signedAxis, proj);

        if (rLen >= 0.45) {
          const radial = rPerp.clone().divideScalar(rLen);
          const tangentPos = new THREE.Vector3().crossVectors(signedAxis, radial).normalize();
          const radius = rLen + 0.18;
          const arcHalfAngle = clamp(1.65 / radius, 0.24, 0.68);
          cues.push({
            kind: 'rotate-arc',
            modeId: picked.mode.id,
            label: picked.mode.name,
            localCenter: worldPointToLocal(axisPoint, restPos, invRestQuat),
            localAxis: worldDirToLocal(signedAxis, invRestQuat),
            localRadial: worldDirToLocal(radial, invRestQuat),
            localTangentPos: worldDirToLocal(tangentPos, invRestQuat),
            localAnchor: [...localAnchor],
            radius,
            arcHalfAngle,
            halfLength: 0,
            canMovePos,
            canMoveNeg,
          });
        } else {
          const radial = anyPerpendicularUnit(signedAxis);
          const tangentPos = new THREE.Vector3().crossVectors(signedAxis, radial).normalize();
          const radius = Math.max(partRadius * 0.72, 0.95);
          cues.push({
            kind: 'rotate-ring',
            modeId: picked.mode.id,
            label: picked.mode.name,
            localCenter: [...localAnchor],
            localAxis: worldDirToLocal(signedAxis, invRestQuat),
            localRadial: worldDirToLocal(radial, invRestQuat),
            localTangentPos: worldDirToLocal(tangentPos, invRestQuat),
            localAnchor: [...localAnchor],
            radius,
            arcHalfAngle: Math.PI * 0.72,
            halfLength: 0,
            canMovePos,
            canMoveNeg,
          });
        }
      }
    }
  }

  return cues;
}
