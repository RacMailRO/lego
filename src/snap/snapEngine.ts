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

      // Determine target axis direction for moving point's axis
      const bidirectional = Boolean(mPt.point.bidirectional || tPt.point.bidirectional);
      const desiredAxis = tPt.worldAxis.clone();
      if (bidirectional) {
        // Align to whichever direction (+ or -) is closest to current orientation
        if (mPt.worldAxis.dot(tPt.worldAxis) < 0) {
          desiredAxis.negate();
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
      // Project both up vectors onto plane perpendicular to desiredAxis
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

      bestDist = dist;
      best = {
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
