import * as THREE from 'three';
import type {
  Connection,
  ConnectionPoint,
  ConnectionType,
  ConnectorKind,
  PartInstance,
  Quat,
  SnapCandidate,
  Vec3,
} from '../core/types';
import { resolveConnectionPoints } from '../ldraw/connectorRegistry';
import { getPartDefinition } from '../parts/library';
import { isDetectedConnectionValid } from '../simulation/sceneMates';
import type { WorldConnector } from '../simulation/mateDetector';

interface CompatibilityRule {
  connectionType: ConnectionType;
}

const COMPATIBILITY_MATRIX: Partial<Record<ConnectorKind, Partial<Record<ConnectorKind, CompatibilityRule>>>> = {
  pin_male: {
    pin_hole: { connectionType: 'pin' },
    axle_bore: { connectionType: 'pin' },
  },
  pin_hole: {
    pin_male: { connectionType: 'pin' },
    axle_shaft: { connectionType: 'rotational' },
  },
  axle_shaft: {
    axle_bore: { connectionType: 'axial' },
    pin_hole: { connectionType: 'rotational' },
  },
  axle_bore: {
    axle_shaft: { connectionType: 'axial' },
    pin_male: { connectionType: 'pin' },
  },
  ball_stud: {
    ball_socket: { connectionType: 'ball' },
  },
  ball_socket: {
    ball_stud: { connectionType: 'ball' },
  },
};

export function areConnectorsCompatible(
  kindA: ConnectorKind,
  kindB: ConnectorKind
): ConnectionType | null {
  return COMPATIBILITY_MATRIX[kindA]?.[kindB]?.connectionType ?? null;
}

export function canConnectOrAlign(
  kindA: ConnectorKind,
  kindB: ConnectorKind
): { connectionType: ConnectionType | null; alignOnly: boolean } {
  const connectionType = areConnectorsCompatible(kindA, kindB);
  if (connectionType) return { connectionType, alignOnly: false };
  if (kindA === kindB) return { connectionType: null, alignOnly: true };
  return { connectionType: null, alignOnly: false };
}

export function computeDirectPointAlignment(
  movingPart: PartInstance,
  movingPoint: WorldConnectionPoint,
  targetPoint: WorldConnectionPoint
): { candidate: SnapCandidate; isPhysicalConnection: boolean } | null {
  const { connectionType, alignOnly } = canConnectOrAlign(
    movingPoint.point.kind,
    targetPoint.point.kind
  );
  if (!connectionType && !alignOnly) return null;
  const dist = movingPoint.worldPos.distanceTo(targetPoint.worldPos);
  const candidate = buildSnapCandidate(
    movingPart,
    movingPoint,
    targetPoint,
    connectionType ?? 'rigid',
    dist
  );
  return { candidate, isPhysicalConnection: connectionType !== null };
}

export interface WorldConnectionPoint {
  partInstanceId: string;
  point: ConnectionPoint;
  worldPos: THREE.Vector3;
  worldAxis: THREE.Vector3;
  worldUp: THREE.Vector3;
}

export function getWorldConnectionPoints(instance: PartInstance): WorldConnectionPoint[] {
  const def = getPartDefinition(instance.partId);
  if (!def) return [];

  const pos = new THREE.Vector3(...instance.position);
  const quat = new THREE.Quaternion(...instance.quaternion);

  return resolveConnectionPoints(def).map((pt) => {
    const worldPos = new THREE.Vector3(...pt.position).applyQuaternion(quat).add(pos);
    const worldAxis = new THREE.Vector3(...pt.axis).applyQuaternion(quat).normalize();
    const worldUp = new THREE.Vector3(...pt.up).applyQuaternion(quat).normalize();
    return {
      partInstanceId: instance.id,
      point: pt,
      worldPos,
      worldAxis,
      worldUp,
    };
  });
}

/**
 * Computes a quaternion that rotates `fromDir` to `toDir`, safely handling 180° antiparallel vectors.
 */
function quaternionFromTo(fromDir: THREE.Vector3, toDir: THREE.Vector3): THREE.Quaternion {
  const dot = fromDir.dot(toDir);
  if (dot > 0.999999) {
    return new THREE.Quaternion();
  }
  if (dot < -0.999999) {
    const ortho = new THREE.Vector3(1, 0, 0);
    if (Math.abs(fromDir.dot(ortho)) > 0.9) {
      ortho.set(0, 1, 0);
    }
    const rotAxis = new THREE.Vector3().crossVectors(fromDir, ortho).normalize();
    return new THREE.Quaternion().setFromAxisAngle(rotAxis, Math.PI);
  }
  return new THREE.Quaternion().setFromUnitVectors(fromDir, toDir);
}

/**
 * Computes the aligned pose & SnapCandidate for snapping `mPt` on `movingPart` into `tPt`.
 */
function buildSnapCandidate(
  movingPart: PartInstance,
  mPt: WorldConnectionPoint,
  tPt: WorldConnectionPoint,
  connType: ConnectionType,
  dist: number
): SnapCandidate {
  const bidirectional = Boolean(mPt.point.bidirectional || tPt.point.bidirectional);
  const desiredAxis = tPt.worldAxis.clone();
  if (bidirectional) {
    const dot = mPt.worldAxis.dot(tPt.worldAxis);
    if (Math.abs(dot) >= 0.25) {
      // Align to whichever direction (+ or -) is closest to current orientation
      if (dot < 0) desiredAxis.negate();
    } else {
      // When nearly perpendicular, insert from the side the moving part is approaching from
      const approach = tPt.worldPos.clone().sub(mPt.worldPos);
      if (approach.lengthSq() > 1e-4 && approach.dot(tPt.worldAxis) < 0) {
        desiredAxis.negate();
      }
    }
  } else {
    // Plug & socket face each other
    desiredAxis.negate();
  }

  const currentQuat = new THREE.Quaternion(...movingPart.quaternion);
  const alignQuat = quaternionFromTo(mPt.worldAxis, desiredAxis);
  const alignedQuat = alignQuat.clone().multiply(currentQuat).normalize();

  // Snap roll around desiredAxis to nearest 90° relative to target's up vector
  const currentUpAfterAlign = new THREE.Vector3(...mPt.point.up)
    .applyQuaternion(alignedQuat)
    .normalize();
  const projMovingUp = currentUpAfterAlign
    .clone()
    .addScaledVector(desiredAxis, -currentUpAfterAlign.dot(desiredAxis));
  const projTargetUp = tPt.worldUp
    .clone()
    .addScaledVector(desiredAxis, -tPt.worldUp.dot(desiredAxis));

  let finalQuat = alignedQuat;
  if (projMovingUp.lengthSq() > 1e-4 && projTargetUp.lengthSq() > 1e-4) {
    projMovingUp.normalize();
    projTargetUp.normalize();
    const cross = new THREE.Vector3().crossVectors(projTargetUp, projMovingUp);
    const signedAngle = Math.atan2(cross.dot(desiredAxis), projTargetUp.dot(projMovingUp));
    const snappedAngle = Math.round(signedAngle / (Math.PI / 2)) * (Math.PI / 2);
    const deltaRoll = snappedAngle - signedAngle;
    const rollQuat = new THREE.Quaternion().setFromAxisAngle(desiredAxis, deltaRoll);
    finalQuat = rollQuat.multiply(alignedQuat).normalize();
  }

  // Compute exact world position so mPt lands on tPt.worldPos
  const localOffset = new THREE.Vector3(...mPt.point.position).applyQuaternion(finalQuat);
  const targetPos = tPt.worldPos.clone().sub(localOffset);

  return {
    targetPosition: [targetPos.x, targetPos.y, targetPos.z] as Vec3,
    targetQuaternion: [finalQuat.x, finalQuat.y, finalQuat.z, finalQuat.w] as Quat,
    distance: dist,
    movingPartId: movingPart.id,
    movingPointId: mPt.point.id,
    movingWorldPos: [mPt.worldPos.x, mPt.worldPos.y, mPt.worldPos.z],
    targetPartId: tPt.partInstanceId,
    targetPointId: tPt.point.id,
    targetWorldPos: [tPt.worldPos.x, tPt.worldPos.y, tPt.worldPos.z],
    connectionType: connType,
  };
}

/**
 * Returns all connection points on `targetPart` compatible with at least one point on `movingPart`.
 */
export function getCompatibleTargetPoints(
  movingPart: PartInstance,
  targetPart: PartInstance
): WorldConnectionPoint[] {
  const movingPoints = getWorldConnectionPoints(movingPart);
  if (movingPoints.length === 0) return [];
  const targetPoints = getWorldConnectionPoints(targetPart);
  return targetPoints.filter((tPt) =>
    movingPoints.some((mPt) => areConnectorsCompatible(mPt.point.kind, tPt.point.kind) !== null)
  );
}

/**
 * Computes a direct snap candidate placing `movingPart` into a specific `targetPoint`,
 * regardless of `movingPart`'s current orientation or distance.
 */
export function computeSnapToTargetPoint(
  movingPart: PartInstance,
  targetPoint: WorldConnectionPoint
): SnapCandidate | null {
  const movingPoints = getWorldConnectionPoints(movingPart);
  let bestMPt: WorldConnectionPoint | null = null;
  let bestConnType: ConnectionType | null = null;
  let bestDist = Infinity;

  for (const mPt of movingPoints) {
    const connType = areConnectorsCompatible(mPt.point.kind, targetPoint.point.kind);
    if (!connType) continue;
    const dist = mPt.worldPos.distanceTo(targetPoint.worldPos);
    if (dist < bestDist) {
      bestDist = dist;
      bestMPt = mPt;
      bestConnType = connType;
    }
  }

  if (!bestMPt || !bestConnType) return null;
  return buildSnapCandidate(movingPart, bestMPt, targetPoint, bestConnType, bestDist);
}

/**
 * Returns all connection points on `targetPart` compatible with at least one point across `movingParts`.
 */
export function getCompatibleTargetPointsForGroup(
  movingParts: PartInstance[],
  targetPart: PartInstance
): WorldConnectionPoint[] {
  const movingPoints: WorldConnectionPoint[] = [];
  for (const mp of movingParts) {
    movingPoints.push(...getWorldConnectionPoints(mp));
  }
  if (movingPoints.length === 0) return [];
  const targetPoints = getWorldConnectionPoints(targetPart);
  return targetPoints.filter((tPt) =>
    movingPoints.some((mPt) => areConnectorsCompatible(mPt.point.kind, tPt.point.kind) !== null)
  );
}

/**
 * Finds the best (movingPart, mPt) across a group of selected parts to snap onto `targetPoint`.
 */
export function computeGroupFirstSnap(
  movingParts: PartInstance[],
  targetPoint: WorldConnectionPoint
): SnapCandidate | null {
  let best: SnapCandidate | null = null;
  let bestDist = Infinity;

  for (const mp of movingParts) {
    const cand = computeSnapToTargetPoint(mp, targetPoint);
    if (cand && cand.distance < bestDist) {
      bestDist = cand.distance;
      best = cand;
    }
  }
  return best;
}

export interface GroupSecondSnapResult {
  deltaQuat: Quat;
  pivot: Vec3;
  movingPartId: string;
  movingPointId: string;
  targetPartId: string;
  targetPointId: string;
  connectionType: ConnectionType;
}

/**
 * Given a group already anchored at `anchorWorldPos` (via `anchorPartId`/`anchorPointId`),
 * computes the rigid rotation around `anchorWorldPos` that aligns a second compatible point
 * in the group onto `targetPoint2`.
 */
export function computeGroupSecondSnap(
  movingParts: PartInstance[],
  anchorWorldPos: Vec3,
  anchorPartId: string,
  anchorPointId: string,
  targetPoint2: WorldConnectionPoint
): GroupSecondSnapResult | null {
  const anchorVec = new THREE.Vector3(...anchorWorldPos);
  const vDst = targetPoint2.worldPos.clone().sub(anchorVec);
  const dstLen = vDst.length();
  if (dstLen < 1e-4) return null;
  const vDstDir = vDst.clone().divideScalar(dstLen);

  let bestPart: PartInstance | null = null;
  let bestMPt: WorldConnectionPoint | null = null;
  let bestConnType: ConnectionType | null = null;
  let bestScore = Infinity;

  for (const mp of movingParts) {
    for (const mPt of getWorldConnectionPoints(mp)) {
      if (mp.id === anchorPartId && mPt.point.id === anchorPointId) continue;
      const connType = areConnectorsCompatible(mPt.point.kind, targetPoint2.point.kind);
      if (!connType) continue;
      const srcLen = mPt.worldPos.distanceTo(anchorVec);
      if (srcLen < 1e-4) continue;
      // Prefer points whose spacing from anchor matches the target spacing, breaking ties by proximity
      const lenDiff = Math.abs(srcLen - dstLen);
      const prox = mPt.worldPos.distanceTo(targetPoint2.worldPos);
      const score = lenDiff * 10 + prox;
      if (score < bestScore) {
        bestScore = score;
        bestPart = mp;
        bestMPt = mPt;
        bestConnType = connType;
      }
    }
  }

  if (!bestPart || !bestMPt || !bestConnType) return null;

  const vSrcDir = bestMPt.worldPos.clone().sub(anchorVec).normalize();
  const qYaw = quaternionFromTo(vSrcDir, vDstDir);

  // Align roll around vDstDir so the 2nd connector's axis matches targetPoint2's axis
  const axisAfterYaw = bestMPt.worldAxis.clone().applyQuaternion(qYaw).normalize();
  const bidirectional = Boolean(bestMPt.point.bidirectional || targetPoint2.point.bidirectional);
  const desiredAxis = targetPoint2.worldAxis.clone();
  if (bidirectional) {
    if (axisAfterYaw.dot(targetPoint2.worldAxis) < 0) desiredAxis.negate();
  } else {
    desiredAxis.negate();
  }

  const projSrcAxis = axisAfterYaw.clone().addScaledVector(vDstDir, -axisAfterYaw.dot(vDstDir));
  const projDstAxis = desiredAxis.clone().addScaledVector(vDstDir, -desiredAxis.dot(vDstDir));

  let totalQuat = qYaw;
  if (projSrcAxis.lengthSq() > 1e-4 && projDstAxis.lengthSq() > 1e-4) {
    projSrcAxis.normalize();
    projDstAxis.normalize();
    const qRoll = new THREE.Quaternion().setFromAxisAngle(
      vDstDir,
      Math.atan2(
        new THREE.Vector3().crossVectors(projSrcAxis, projDstAxis).dot(vDstDir),
        projSrcAxis.dot(projDstAxis)
      )
    );
    totalQuat = qRoll.multiply(qYaw).normalize();
  }

  return {
    deltaQuat: [totalQuat.x, totalQuat.y, totalQuat.z, totalQuat.w],
    pivot: anchorWorldPos,
    movingPartId: bestPart.id,
    movingPointId: bestMPt.point.id,
    targetPartId: targetPoint2.partInstanceId,
    targetPointId: targetPoint2.point.id,
    connectionType: bestConnType,
  };
}

/**
 * Finds the best geometric snap candidate for a moving part against all stationary parts.
 */
export function findBestSnapCandidate(
  movingPart: PartInstance,
  allParts: PartInstance[],
  excludedPartIds: Set<string>,
  snapDistance: number
): SnapCandidate | null {
  const movingPoints = getWorldConnectionPoints(movingPart);
  if (movingPoints.length === 0) return null;

  const stationaryPoints: WorldConnectionPoint[] = [];
  for (const part of allParts) {
    if (part.id === movingPart.id || excludedPartIds.has(part.id)) continue;
    stationaryPoints.push(...getWorldConnectionPoints(part));
  }

  let best: SnapCandidate | null = null;
  let bestDist = snapDistance;

  for (const mPt of movingPoints) {
    for (const tPt of stationaryPoints) {
      const connType = areConnectorsCompatible(mPt.point.kind, tPt.point.kind);
      if (!connType) continue;

      const dist = mPt.worldPos.distanceTo(tPt.worldPos);
      if (dist > bestDist) continue;

      bestDist = dist;
      best = buildSnapCandidate(movingPart, mPt, tPt, connType, dist);
    }
  }

  return best;
}

/**
 * Removes any connection whose two mating points are no longer geometrically coincident.
 */
export function pruneBrokenConnections(
  parts: PartInstance[],
  connections: Connection[],
  tolerance = 0.06
): Connection[] {
  const partMap = new Map(parts.map((p) => [p.id, p]));
  const pointsCache = new Map<string, WorldConnectionPoint[]>();

  const getPoints = (partId: string) => {
    let pts = pointsCache.get(partId);
    if (!pts) {
      const part = partMap.get(partId);
      pts = part ? getWorldConnectionPoints(part) : [];
      pointsCache.set(partId, pts);
    }
    return pts;
  };

  const worldConnectorCache = new Map<string, WorldConnector[]>();

  return connections.filter((c) => {
    // Detected mates are judged on their connectors (an axle may sit anywhere along a hole)
    if (c.joint) return isDetectedConnectionValid(c, partMap, worldConnectorCache);
    const ptsA = getPoints(c.partAId);
    const ptsB = getPoints(c.partBId);
    const pA = ptsA.find((p) => p.point.id === c.pointAId);
    const pB = ptsB.find((p) => p.point.id === c.pointBId);
    if (!pA || !pB) return false;
    return pA.worldPos.distanceTo(pB.worldPos) <= tolerance;
  });
}
