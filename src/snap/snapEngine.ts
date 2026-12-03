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
    // A stud is as wide as a pin: round 1x1 plates, studs and pin tips go into pin holes
    stud: { connectionType: 'rotational' },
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
  stud: {
    anti_stud: { connectionType: 'rigid' },
    pin_hole: { connectionType: 'rotational' },
  },
  anti_stud: {
    stud: { connectionType: 'rigid' },
  },
  tyre: {
    rim: { connectionType: 'rigid' },
  },
  rim: {
    tyre: { connectionType: 'rigid' },
  },
};

export function areConnectorsCompatible(
  kindA: ConnectorKind,
  kindB: ConnectorKind
): ConnectionType | null {
  return COMPATIBILITY_MATRIX[kindA]?.[kindB]?.connectionType ?? null;
}

/** Max connector length (studs) of a part that may use the half-stud axle points. */
const HALF_STEP_MAX_LENGTH = 0.6;

/**
 * Point-level compatibility: connector kinds must mate, and half-stud axle points only take
 * parts whose own connector is about ½ stud long (a full bush keeps the whole-stud points).
 */
export function arePointsCompatible(a: ConnectionPoint, b: ConnectionPoint): ConnectionType | null {
  const type = areConnectorsCompatible(a.kind, b.kind);
  if (!type) return null;
  // A pin's tip stud is for stud receptacles: in a pin hole the whole pin goes in instead
  if ((a.kind === 'pin_hole' && b.id.endsWith('@tip')) || (b.kind === 'pin_hole' && a.id.endsWith('@tip'))) return null;
  if (a.halfStep && !((b.segmentLength ?? Infinity) <= HALF_STEP_MAX_LENGTH)) return null;
  if (b.halfStep && !((a.segmentLength ?? Infinity) <= HALF_STEP_MAX_LENGTH)) return null;
  return type;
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

export interface SnapOrientOptions {
  /** Additional rotation around targetPoint.worldAxis in degrees (e.g., ±90, ±15). */
  rollDeg?: number;
  /** Flip part 180° (negates desiredAxis for bidirectional connectors, or adds 180° roll for unidirectional). */
  flipAxis?: boolean;
}

/**
 * Computes the aligned pose & SnapCandidate for snapping `mPt` on `movingPart` into `tPt`.
 */
function buildSnapCandidate(
  movingPart: PartInstance,
  mPt: WorldConnectionPoint,
  tPt: WorldConnectionPoint,
  connType: ConnectionType,
  dist: number,
  options?: SnapOrientOptions
): SnapCandidate {
  const bidirectional = Boolean(mPt.point.bidirectional || tPt.point.bidirectional);
  const desiredAxis = tPt.worldAxis.clone().normalize();
  if (bidirectional) {
    const dot = mPt.worldAxis.dot(desiredAxis);
    if (Math.abs(dot) >= 0.25) {
      // Align to whichever direction (+ or -) is closest to current orientation
      if (dot < 0) desiredAxis.negate();
    } else {
      // When nearly perpendicular, insert from the side the moving part is approaching from
      const approach = tPt.worldPos.clone().sub(mPt.worldPos);
      if (approach.lengthSq() > 1e-4 && approach.dot(desiredAxis) < 0) {
        desiredAxis.negate();
      }
    }
  } else {
    // Plug & socket face each other
    desiredAxis.negate();
  }

  let extraRollDeg = options?.rollDeg ?? 0;
  if (options?.flipAxis) {
    if (bidirectional) {
      desiredAxis.negate();
    } else {
      extraRollDeg += 180;
    }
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

  if (Math.abs(extraRollDeg) > 1e-6) {
    const rollAxis = tPt.worldAxis.clone().normalize();
    const extraRollQuat = new THREE.Quaternion().setFromAxisAngle(
      rollAxis,
      THREE.MathUtils.degToRad(extraRollDeg)
    );
    finalQuat = extraRollQuat.multiply(finalQuat).normalize();
  }

  // Compute exact world position so mPt lands on tPt.worldPos
  const localOffset = new THREE.Vector3(...mPt.point.position).applyQuaternion(finalQuat);
  const targetPos = tPt.worldPos.clone().sub(localOffset);
  // A stud's point is its base: in a pin hole the base sits at the hole's mouth, not its middle
  const studInHole =
    mPt.point.kind === 'stud' && tPt.point.kind === 'pin_hole'
      ? { studAxis: desiredAxis, sign: -1, hole: tPt.point }
      : mPt.point.kind === 'pin_hole' && tPt.point.kind === 'stud'
        ? { studAxis: tPt.worldAxis.clone().normalize(), sign: 1, hole: mPt.point }
        : null;
  if (studInHole) {
    const depth = 0.5 * Math.min(1, studInHole.hole.segmentLength ?? 1);
    targetPos.addScaledVector(studInHole.studAxis, studInHole.sign * depth);
  }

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

const ANCHORABLE_CONNECTOR_KINDS = new Set<ConnectorKind>([
  'pin_hole',
  'pin_male',
  'axle_shaft',
  'axle_bore',
  'ball_stud',
  'ball_socket',
  'stud',
  'anti_stud',
  'tyre',
  'rim',
]);

/**
 * Returns all connection points on `movingPart` compatible with `targetPoint`,
 * preserving natural connector order from the part definition.
 */
export function getCompatibleSourcePoints(
  movingPart: PartInstance,
  targetPoint: WorldConnectionPoint
): WorldConnectionPoint[] {
  return getWorldConnectionPoints(movingPart).filter(
    (mPt) => arePointsCompatible(mPt.point, targetPoint.point) !== null
  );
}

/**
 * True when `part` has another interactive connector lying > 0.4 studs perpendicular to
 * the first anchor's axis line (e.g. beams, L-beams, frames), false for collinear pins/axles.
 */
export function hasNonCollinearAnchorPoints(
  part: PartInstance,
  firstAnchorPointId: string
): boolean {
  const pts = getWorldConnectionPoints(part);
  const anchor = pts.find((p) => p.point.id === firstAnchorPointId);
  if (!anchor) return false;

  const anchorAxis = anchor.worldAxis.clone().normalize();
  for (const pt of pts) {
    if (pt.point.id === firstAnchorPointId) continue;
    if (!ANCHORABLE_CONNECTOR_KINDS.has(pt.point.kind)) continue;
    const v = pt.worldPos.clone().sub(anchor.worldPos);
    const perp = v.addScaledVector(anchorAxis, -v.dot(anchorAxis));
    if (perp.length() > 0.4) return true;
  }
  return false;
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
    movingPoints.some((mPt) => arePointsCompatible(mPt.point, tPt.point) !== null)
  );
}

/**
 * Computes a snap candidate aligning a caller-chosen `movingPoint` on `movingPart`
 * onto `targetPoint`, with optional roll/flip orientation overrides.
 */
export function computeSnapForSpecificPoints(
  movingPart: PartInstance,
  movingPoint: WorldConnectionPoint,
  targetPoint: WorldConnectionPoint,
  options?: SnapOrientOptions
): SnapCandidate | null {
  const connType = arePointsCompatible(movingPoint.point, targetPoint.point);
  if (!connType) return null;
  const dist = movingPoint.worldPos.distanceTo(targetPoint.worldPos);
  return buildSnapCandidate(movingPart, movingPoint, targetPoint, connType, dist, options);
}

/**
 * Computes a direct snap candidate placing `movingPart` into a specific `targetPoint`,
 * regardless of `movingPart`'s current orientation or distance.
 */
export function computeSnapToTargetPoint(
  movingPart: PartInstance,
  targetPoint: WorldConnectionPoint,
  options?: SnapOrientOptions
): SnapCandidate | null {
  const compat = getCompatibleSourcePoints(movingPart, targetPoint);
  let bestMPt: WorldConnectionPoint | null = null;
  let bestDist = Infinity;

  for (const mPt of compat) {
    const dist = mPt.worldPos.distanceTo(targetPoint.worldPos);
    if (dist < bestDist) {
      bestDist = dist;
      bestMPt = mPt;
    }
  }

  if (!bestMPt) return null;
  return computeSnapForSpecificPoints(movingPart, bestMPt, targetPoint, options);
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
    movingPoints.some((mPt) => arePointsCompatible(mPt.point, tPt.point) !== null)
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
  targetPoint2: WorldConnectionPoint,
  candidateOffset = 0
): GroupSecondSnapResult | null {
  const anchorVec = new THREE.Vector3(...anchorWorldPos);
  const vDst = targetPoint2.worldPos.clone().sub(anchorVec);
  const dstLen = vDst.length();
  if (dstLen < 1e-4) return null;
  const vDstDir = vDst.clone().divideScalar(dstLen);

  const candidates: Array<{
    part: PartInstance;
    mPt: WorldConnectionPoint;
    connType: ConnectionType;
    score: number;
  }> = [];

  for (const mp of movingParts) {
    for (const mPt of getWorldConnectionPoints(mp)) {
      if (mp.id === anchorPartId && mPt.point.id === anchorPointId) continue;
      const connType = arePointsCompatible(mPt.point, targetPoint2.point);
      if (!connType) continue;
      const srcLen = mPt.worldPos.distanceTo(anchorVec);
      if (srcLen < 1e-4) continue;
      // Prefer points whose spacing from anchor matches the target spacing, breaking ties by proximity
      const lenDiff = Math.abs(srcLen - dstLen);
      const prox = mPt.worldPos.distanceTo(targetPoint2.worldPos);
      const score = lenDiff * 10 + prox;
      candidates.push({ part: mp, mPt, connType, score });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.score - b.score);
  const pickedIdx =
    ((candidateOffset % candidates.length) + candidates.length) % candidates.length;
  const { part: bestPart, mPt: bestMPt, connType: bestConnType } = candidates[pickedIdx];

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
      const connType = arePointsCompatible(mPt.point, tPt.point);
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
