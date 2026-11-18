import * as THREE from 'three';
import type { Connection, PartInstance, Quat, Vec3 } from '../core/types';
import { ensureLDrawPartRegistered } from '../parts/library';
import { getWorldConnectionPoints, type WorldConnectionPoint } from './snapEngine';

interface SubPartSpec {
  suffix: string;
  partId: string;
  localOffset: Vec3;
  localQuat: Quat;
  /** Optional fixed hex color override (e.g., black piston rod or silver spring). */
  color?: string;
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

function makeShock65Specs(springPartId: string, rodColor?: string): SubPartSpec[] {
  return [
    { suffix: 'shC', partId: 'ldraw-4255', localOffset: [0, 0, 0], localQuat: [0, 0, 0, 1] },
    { suffix: 'shP', partId: 'ldraw-4254', localOffset: [0, -5.5, 0], localQuat: [0, 0, 0, 1], color: rodColor },
    { suffix: 'shS', partId: springPartId, localOffset: [0, -2.8, 0], localQuat: [0, 0, 0, 1], color: '#a0a5a9' },
  ];
}

const SHOCK_65_SPECS: Record<string, SubPartSpec[]> = {
  '76537': makeShock65Specs('ldraw-22977', '#1b2a34'),
  '41838': makeShock65Specs('ldraw-41837', '#1b2a34'),
  '73129': makeShock65Specs('ldraw-70038', '#1b2a34'),
  '76138': makeShock65Specs('ldraw-71953', '#1b2a34'),
  '89953': makeShock65Specs('ldraw-90026'),
  '89953p01': makeShock65Specs('ldraw-90026', '#1b2a34'),
  '89953p02': makeShock65Specs('ldraw-90026', '#aa7f2e'),
  '89954': makeShock65Specs('ldraw-90033'),
  '89954p01': makeShock65Specs('ldraw-90033', '#1b2a34'),
};

export function isShockAbsorberPartId(partId: string): boolean {
  const bare = partId.replace(/^ldraw-/i, '').toLowerCase();
  return bare in SHOCK_65_SPECS;
}

function getSplitSpecs(partId: string): SubPartSpec[] | null {
  const bare = partId.replace(/^ldraw-/i, '').toLowerCase();
  if (bare === '61903') return UNIVERSAL_JOINT_3L_SPECS;
  if (bare === '3712c01' || bare === '3712c02' || bare === '3712c03' || bare === '9244') {
    return UNIVERSAL_JOINT_4L_SPECS;
  }
  return SHOCK_65_SPECS[bare] ?? null;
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
    const def = ensureLDrawPartRegistered(spec.partId.replace(/^ldraw-/i, ''));
    const pos = new THREE.Vector3(...spec.localOffset).applyQuaternion(baseQuat).add(basePos);
    const quat = baseQuat.clone().multiply(new THREE.Quaternion(...spec.localQuat)).normalize();
    return {
      ...part,
      id: `${part.id}__${spec.suffix}`,
      partId: spec.partId,
      name: def.name,
      ...(spec.color ? { color: spec.color } : {}),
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
    if (candidatePart.id.endsWith('__ujC') || candidatePart.id.endsWith('__shS')) continue;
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

export interface ShockAbsorberSceneSplitResult {
  changed: boolean;
  parts: PartInstance[];
  connections: Connection[];
  selectedIds: string[];
  alignPinnedIds: string[];
}

function pickShockSubpartId(
  splitParts: PartInstance[],
  otherPart: PartInstance | undefined,
  otherPointId: string
): string {
  const candidates = splitParts.filter((p) => !p.id.endsWith('__shS'));
  if (!otherPart || candidates.length === 0) return splitParts[0].id;
  const otherPt = getWorldConnectionPoints(otherPart).find((pt) => pt.point.id === otherPointId);
  const refPos = otherPt?.worldPos ?? new THREE.Vector3(...otherPart.position);
  let bestId = candidates[0].id;
  let bestDist = Infinity;
  for (const cand of candidates) {
    const d = new THREE.Vector3(...cand.position).distanceToSquared(refPos);
    if (d < bestDist) {
      bestDist = d;
      bestId = cand.id;
    }
  }
  return bestId;
}

/**
 * Splits any rigid complete 6.5L shock absorber parts (76537, 41838, 73129, 76138, 89953, 89954)
 * in a scene into articulated cylinder + piston rod + spring subparts, remapping connections,
 * selection, and pinned IDs.
 */
export function splitShockAbsorbersInScene(
  parts: PartInstance[],
  connections: Connection[],
  selectedIds: string[] = [],
  alignPinnedIds: string[] = []
): ShockAbsorberSceneSplitResult {
  const replacements = new Map<string, PartInstance[]>();
  const nextParts: PartInstance[] = [];

  for (const p of parts) {
    if (isShockAbsorberPartId(p.partId)) {
      const specs = getSplitSpecs(p.partId)!;
      const split = buildSplitParts(p, specs);
      replacements.set(p.id, split);
      nextParts.push(...split);
    } else {
      nextParts.push(p);
    }
  }

  if (replacements.size === 0) {
    return { changed: false, parts, connections, selectedIds, alignPinnedIds };
  }

  const origById = new Map(parts.map((p) => [p.id, p]));
  const nextConnections = connections.map((c) => {
    const fromSplit = replacements.get(c.partAId);
    const toSplit = replacements.get(c.partBId);
    if (!fromSplit && !toSplit) return c;
    return {
      ...c,
      ...(fromSplit ? { partAId: pickShockSubpartId(fromSplit, origById.get(c.partBId), c.pointBId) } : {}),
      ...(toSplit ? { partBId: pickShockSubpartId(toSplit, origById.get(c.partAId), c.pointAId) } : {}),
    };
  });

  const remapIds = (ids: string[]) =>
    ids.flatMap((id) => {
      const split = replacements.get(id);
      return split ? [split[0].id] : [id];
    });

  return {
    changed: true,
    parts: nextParts,
    connections: nextConnections,
    selectedIds: remapIds(selectedIds),
    alignPinnedIds: remapIds(alignPinnedIds),
  };
}
