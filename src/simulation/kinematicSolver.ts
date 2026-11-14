import * as THREE from 'three';
import type { Connection, PartInstance, Quat, Vec3 } from '../core/types';
import {
  analyzeMechanisms,
  type AssemblyMember,
  type MechanismAssembly,
} from './mechanismGraph';

export interface KinematicDragPlan {
  assemblyId: string;
  label: string;
  gearRatioSummary: string;
  applyAngle: (deltaAngle: number) => Array<{ id: string; position: Vec3; quaternion: Quat }>;
}

export function createAssemblyDrivePlan(
  assembly: MechanismAssembly,
  parts: PartInstance[],
  driverPartId?: string
): KinematicDragPlan {
  const partMap = new Map(parts.map((p) => [p.id, p]));
  const driverMember = driverPartId
    ? assembly.members.find((m) => m.partId === driverPartId)
    : undefined;
  const driverScale =
    driverMember && Math.abs(driverMember.ratio) > 0.05 ? 1 / driverMember.ratio : 1;

  const prepared = assembly.members
    .map((m: AssemblyMember) => {
      const p = partMap.get(m.partId);
      if (!p) return null;
      return {
        member: m,
        initialPos: new THREE.Vector3(...p.position),
        initialQuat: new THREE.Quaternion(...p.quaternion),
        pivot: new THREE.Vector3(...m.pivot),
        axis: new THREE.Vector3(...m.axis).normalize(),
        effectiveRatio: m.ratio * driverScale,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  return {
    assemblyId: assembly.id,
    label: assembly.name,
    gearRatioSummary: assembly.gearRatioSummary,
    applyAngle: (deltaAngle: number) => {
      const updates: Array<{ id: string; position: Vec3; quaternion: Quat }> = [];
      for (const item of prepared) {
        let val = deltaAngle * item.effectiveRatio;
        if (item.member.minVal !== undefined) val = Math.max(item.member.minVal, val);
        if (item.member.maxVal !== undefined) val = Math.min(item.member.maxVal, val);

        if (item.member.mode === 'translate') {
          const newPos = item.initialPos.clone().addScaledVector(item.axis, val);
          updates.push({
            id: item.member.partId,
            position: [newPos.x, newPos.y, newPos.z],
            quaternion: [
              item.initialQuat.x,
              item.initialQuat.y,
              item.initialQuat.z,
              item.initialQuat.w,
            ],
          });
        } else {
          const qDelta = new THREE.Quaternion().setFromAxisAngle(item.axis, val);
          const offset = item.initialPos.clone().sub(item.pivot).applyQuaternion(qDelta);
          const newPos = item.pivot.clone().add(offset);
          const newQuat = qDelta.clone().multiply(item.initialQuat).normalize();
          updates.push({
            id: item.member.partId,
            position: [newPos.x, newPos.y, newPos.z],
            quaternion: [newQuat.x, newQuat.y, newQuat.z, newQuat.w],
          });
        }
      }
      return updates;
    },
  };
}

export function buildKinematicDragPlan(
  clickedPartId: string,
  parts: PartInstance[],
  connections: Connection[]
): KinematicDragPlan | null {
  const analysis = analyzeMechanisms(parts, connections);
  const asm = analysis.assemblyByPartId.get(clickedPartId);
  if (!asm) return null;
  return createAssemblyDrivePlan(asm, parts, clickedPartId);
}
