import * as THREE from 'three';
import type { PartInstance, Quat, Vec3 } from '../core/types';
import { getWorldConnectionPoints, type WorldConnectionPoint } from './snapEngine';

interface SubPartSpec {
  suffix: string;
  partId: string;
  localOffset: Vec3;
  localQuat: Quat;
}

const SQRT1_2 = Math.SQRT1_2;

const UNIVERSAL_JOINT_3L_SPECS: SubPartSpec[] = [
  { suffix: 'ujA', partId: 'ldraw-62520', localOffset: [0, 0, 0], localQuat: [0, 0, 0, 1] },
  { suffix: 'ujC', partId: 'ldraw-62519', localOffset: [0, 0, 0], localQuat: [0, 0, 0, 1] },
  { suffix: 'ujB', partId: 'ldraw-62520', localOffset: [0, 0, 0], localQuat: [SQRT1_2, SQRT1_2, 0, 0] },
];

const UNIVERSAL_JOINT_4L_SPECS: SubPartSpec[] = [
  { suffix: 'ujA', partId: 'ldraw-3712', localOffset: [0, 0, -1.5], localQuat: [0, 0, 0, 1] },
  { suffix: 'ujC', partId: 'ldraw-3326b', localOffset: [0, 0, 0], localQuat: [0, 0, 0, 1] },
  { suffix: 'ujB', partId: 'ldraw-3712', localOffset: [0, 0, 1.5], localQuat: [SQRT1_2, -SQRT1_2, 0, 0] },
];

function getSplitSpecs(partId: string): SubPartSpec[] | null {
  const bare = partId.replace(/^ldraw-/i, '').toLowerCase();
  if (bare === '61903') return UNIVERSAL_JOINT_3L_SPECS;
  if (bare === '3712c01' || bare === '3712c02' || bare === '3712c03' || bare === '9244') {
    return UNIVERSAL_JOINT_4L_SPECS;
  }
  return null;
}

export interface UniversalJointSplitResult {
  parts: PartInstance[];
  replacements: Map<string, PartInstance[]>;
  sourcePart: PartInstance;
  sourcePoint: WorldConnectionPoint;
  targetPart: PartInstance;
  targetPoint: WorldConnectionPoint;
}

function buildSplitParts(part: PartInstance, specs: SubPartSpec[]): PartInstance[] {
  const basePos = new THREE.Vector3(...part.position);
  const baseQuat = new THREE.Quaternion(...part.quaternion);

  return specs.map((spec) => {
    const pos = new THREE.Vector3(...spec.localOffset).applyQuaternion(baseQuat).add(basePos);
    const quat = baseQuat.clone().multiply(new THREE.Quaternion(...spec.localQuat)).normalize();
    return {
      ...part,
      id: `${part.id}__${spec.suffix}`,
      partId: spec.partId,
      position: [pos.x, pos.y, pos.z],
      quaternion: [quat.x, quat.y, quat.z, quat.w],
      groupId: null,
    };
  });
}

function remapEndpoint(
  originalPart: PartInstance,
  originalPoint: WorldConnectionPoint,
  replacements: Map<string, PartInstance[]>
): { part: PartInstance; point: WorldConnectionPoint } {
  const split = replacements.get(originalPart.id);
  if (!split) return { part: originalPart, point: originalPoint };

  const targetVec = originalPoint.worldPos;
  let bestPart = split[0];
  let bestPoint = originalPoint;
  let bestDist = Infinity;

  for (const candidatePart of split) {
    if (candidatePart.id.endsWith('__ujC')) continue;
    const pts = getWorldConnectionPoints(candidatePart);
    for (const pt of pts) {
      if (pt.point.kind !== originalPoint.point.kind) continue;
      const d = pt.worldPos.distanceToSquared(targetVec);
      if (d < bestDist) {
        bestDist = d;
        bestPart = candidatePart;
        bestPoint = pt;
      }
    }
  }

  return { part: bestPart, point: bestPoint };
}

/**
 * Splits any rigid complete LDraw universal joint shortcuts (61903, 3712c01..c03, 9244)
 * into their articulated fork + centre + fork sub-parts so the DOF solver can bend them
 * around their universal joint centre.
 */
export function splitCompleteUniversalJoints(
  parts: PartInstance[],
  sourcePart: PartInstance,
  sourcePoint: WorldConnectionPoint,
  targetPart: PartInstance,
  targetPoint: WorldConnectionPoint
): UniversalJointSplitResult {
  const replacements = new Map<string, PartInstance[]>();
  const nextParts: PartInstance[] = [];

  for (const p of parts) {
    const specs = getSplitSpecs(p.partId);
    if (specs) {
      const split = buildSplitParts(p, specs);
      replacements.set(p.id, split);
      nextParts.push(...split);
    } else {
      nextParts.push(p);
    }
  }

  if (replacements.size === 0) {
    return { parts, replacements, sourcePart, sourcePoint, targetPart, targetPoint };
  }

  const mappedSource = remapEndpoint(sourcePart, sourcePoint, replacements);
  const mappedTarget = remapEndpoint(targetPart, targetPoint, replacements);

  return {
    parts: nextParts,
    replacements,
    sourcePart: mappedSource.part,
    sourcePoint: mappedSource.point,
    targetPart: mappedTarget.part,
    targetPoint: mappedTarget.point,
  };
}
