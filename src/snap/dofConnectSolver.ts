import * as THREE from 'three';
import type { ConnectionType, PartInstance, Quat, Vec3 } from '../core/types';
import { getPartConnectors } from '../ldraw/connectorRegistry';
import { getPartDefinition } from '../parts/library';
import { detectMates, type Mate, type MatePart } from '../simulation/mateDetector';
import { buildCollisionContext, detectPoseCollisions } from '../simulation/collision';
import { solveConnectGoal, type SlideLimit } from '../simulation/connectGoalSolver';
import { measureMateResidual, solveGoalWithMates, type BodyPose } from '../simulation/positionSolver';
import {
  canConnectOrAlign,
  computeDirectPointAlignment,
  type WorldConnectionPoint,
} from './snapEngine';

export interface DofConnectResult {
  transforms: Map<string, { position: Vec3; quaternion: Quat }>;
  isPhysicalConnection: boolean;
  connectionType: ConnectionType;
  usedDofSolver: boolean;
}

/** Engaged length (studs) an axle or pin must keep inside its hole while the mechanism articulates. */
const MIN_SLIDE_ENGAGEMENT = 0.25;
/** Working angle of a constant-velocity ball joint (the ball of a wheel spindle in its hub). */
const DRIVE_BALL_MAX_SWING = (30 * Math.PI) / 180;
/** Joint separation (studs) below which a solve counts as assembled. */
const SOLVED_RESIDUAL = 0.02;

/** How far short of fully seated (studs) an axle may stop in the hole it is being pushed into. */
const AXLE_SEATING_PLAY = 0.25;

const AXIAL_KINDS = new Set(['axle_shaft', 'axle_bore', 'pin_male', 'pin_hole']);

/** The whole connector a per-stud snap point (`<connector id>@<stud>`) belongs to. */
function parentConnector(part: MatePart | undefined, pointId: string) {
  const at = pointId.lastIndexOf('@');
  const baseId = at > 0 ? pointId.slice(0, at) : pointId;
  return part?.connectors.find((c) => c.id === pointId) ?? part?.connectors.find((c) => c.id === baseId);
}

/**
 * Travel window of every sliding mate (axle in a hole), from the two connector lengths: the axle
 * may slide only while at least `MIN_SLIDE_ENGAGEMENT` of it stays inside the hole.
 * Expressed like the solver's axial error: (female anchor - male anchor) . axis, zero at rest.
 */
export function computeSlideLimits(mates: Mate[], partsById: Map<string, MatePart>): Map<string, SlideLimit> {
  const limits = new Map<string, SlideLimit>();
  for (const m of mates) {
    if (m.joint !== 'prismatic' && m.joint !== 'cylindrical' && !m.freeSlide) continue;
    if (!m.axis) continue;
    const partA = partsById.get(m.partAId);
    const partB = partsById.get(m.partBId);
    const connA = partA?.connectors.find((c) => c.id === m.connectorAId);
    const connB = partB?.connectors.find((c) => c.id === m.connectorBId);
    if (!partA || !partB || !connA || !connB) continue;

    const axis = new THREE.Vector3(...m.axis).normalize();
    const worldOrigin = (part: MatePart, origin: Vec3) =>
      new THREE.Vector3(...origin)
        .applyQuaternion(new THREE.Quaternion(...part.quaternion))
        .add(new THREE.Vector3(...part.position));
    // Male centre relative to female centre along the joint axis, at rest
    const offset = worldOrigin(partA, connA.origin as Vec3)
      .sub(worldOrigin(partB, connB.origin as Vec3))
      .dot(axis);
    const reach = Math.max(0, (connA.length + connB.length) / 2 - MIN_SLIDE_ENGAGEMENT);
    limits.set(m.id, { min: Math.min(0, offset - reach), max: Math.max(0, offset + reach) });
  }
  return limits;
}

/**
 * Swing cone of torque-transmitting ball joints. A ball whose own part carries an axle bore or
 * shaft on a line through the ball centre is a drive (CV) joint: it only works within a limited
 * angle, unlike a tow-ball link, which is left free.
 */
export function computeDriveBallSwingLimits(mates: Mate[], partsById: Map<string, MatePart>): Map<string, number> {
  const limits = new Map<string, number>();
  for (const m of mates) {
    if (m.joint !== 'spherical') continue;
    const ballPart = partsById.get(m.partAId);
    const ball = ballPart?.connectors.find((c) => c.id === m.connectorAId);
    if (!ballPart || !ball) continue;
    const centre = new THREE.Vector3(...(ball.origin as Vec3));
    const isDriveBall = ballPart.connectors.some((c) => {
      if (c.kind !== 'axle_bore' && c.kind !== 'axle_shaft') return false;
      const axis = new THREE.Vector3(...(c.axis as Vec3)).normalize();
      const toCentre = centre.clone().sub(new THREE.Vector3(...(c.origin as Vec3)));
      return toCentre.addScaledVector(axis, -toCentre.dot(axis)).length() < 0.1;
    });
    if (isDriveBall) limits.set(m.id, DRIVE_BALL_MAX_SWING);
  }
  return limits;
}

/** Parts made only of collinear pin ends (plain pins): they carry no torque of their own. */
export function findPlainPins(mateParts: MatePart[]): Set<string> {
  const pins = new Set<string>();
  for (const mp of mateParts) {
    if (mp.connectors.length === 0 || !mp.connectors.every((c) => c.kind === 'pin_male')) continue;
    const first = mp.connectors[0];
    const axis = new THREE.Vector3(...(first.axis as Vec3)).normalize();
    const origin = new THREE.Vector3(...(first.origin as Vec3));
    const collinear = mp.connectors.every((c) => {
      if (Math.abs(new THREE.Vector3(...(c.axis as Vec3)).normalize().dot(axis)) < 0.999) return false;
      const d = new THREE.Vector3(...(c.origin as Vec3)).sub(origin);
      return d.addScaledVector(axis, -d.dot(axis)).length() < 0.05;
    });
    if (collinear) pins.add(mp.id);
  }
  return pins;
}

/**
 * Solves connecting/aligning `sourcePoint` on `sourcePart` to `targetPoint` on `targetPart`
 * while respecting all existing physical mates (degrees of freedom) of the connected assembly.
 *
 * - If `sourcePart` is connected to other parts via joints (ball, revolute, cylindrical, etc.),
 *   the connected mechanism articulates within its DOFs to reach `targetPoint` without detaching
 *   from existing joints.
 * - If `sourcePart` is isolated (no external mates), moves `sourcePart` (and its group) directly.
 */
export function solveConnectWithDOF(
  parts: PartInstance[],
  sourcePart: PartInstance,
  sourcePoint: WorldConnectionPoint,
  targetPart: PartInstance,
  targetPoint: WorldConnectionPoint,
  explicitMovingGroupIds?: string[],
  extraAnchoredIds?: ReadonlySet<string>
): DofConnectResult | null {
  const { connectionType, alignOnly } = canConnectOrAlign(
    sourcePoint.point.kind,
    targetPoint.point.kind
  );
  if (!connectionType && !alignOnly) return null;
  const isPhysicalConnection = connectionType !== null;
  const resolvedConnType: ConnectionType = connectionType ?? 'rigid';

  const mateParts: MatePart[] = parts.map((p) => {
    const def = getPartDefinition(p.partId);
    const connectors =
      def?.geometrySpec.kind === 'ldraw' ? getPartConnectors(def.geometrySpec.ldrawId) : [];
    return {
      id: p.id,
      position: p.position,
      quaternion: p.quaternion,
      connectors,
    };
  });
  const { mates } = detectMates(mateParts);
  const nonGearMates = mates.filter((m) => m.joint !== 'gear');

  // Build adjacency for source's connected component
  const adj = new Map<string, Mate[]>();
  for (const m of nonGearMates) {
    if (!adj.has(m.partAId)) adj.set(m.partAId, []);
    if (!adj.has(m.partBId)) adj.set(m.partBId, []);
    adj.get(m.partAId)!.push(m);
    adj.get(m.partBId)!.push(m);
  }

  const component = new Set<string>([sourcePart.id]);
  const queue = [sourcePart.id];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const m of adj.get(cur) ?? []) {
      const other = m.partAId === cur ? m.partBId : m.partAId;
      if (!component.has(other)) {
        component.add(other);
        queue.push(other);
      }
    }
  }

  // Check if sourcePart has any mate outside its rigid selection/group
  const groupSet = new Set(
    explicitMovingGroupIds && explicitMovingGroupIds.length > 0
      ? explicitMovingGroupIds
      : [sourcePart.id]
  );
  const hasExternalMates = Array.from(component).some((id) => !groupSet.has(id));

  if (!hasExternalMates) {
    const direct = computeDirectPointAlignment(sourcePart, sourcePoint, targetPoint);
    if (!direct) return null;
    const oldPos = new THREE.Vector3(...sourcePart.position);
    const oldQuat = new THREE.Quaternion(...sourcePart.quaternion);
    const newPos = new THREE.Vector3(...direct.candidate.targetPosition);
    const newQuat = new THREE.Quaternion(...direct.candidate.targetQuaternion);

    // Aligning two same-kind female holes (alignOnly): keep them coaxial & side-by-side instead of overlapping
    if (alignOnly) {
      const mpSrc = mateParts.find((mp) => mp.id === sourcePart.id);
      const mpTgt = mateParts.find((mp) => mp.id === targetPart.id);
      const cSrc = parentConnector(mpSrc, sourcePoint.point.id);
      const cTgt = parentConnector(mpTgt, targetPoint.point.id);
      if (cSrc && cTgt && AXIAL_KINDS.has(cSrc.kind) && AXIAL_KINDS.has(cTgt.kind)) {
        const minSep = (cSrc.length + cTgt.length) / 2;
        const proj = sourcePoint.worldPos.clone().sub(targetPoint.worldPos).dot(targetPoint.worldAxis);
        const sign = proj >= 0 ? 1 : -1;
        const sep = Math.max(minSep, Math.abs(proj));
        newPos.addScaledVector(targetPoint.worldAxis, sign * sep);
      }
    }

    const deltaPos = newPos.clone().sub(oldPos);
    const deltaQuat = newQuat.clone().multiply(oldQuat.clone().invert());

    const transforms = new Map<string, { position: Vec3; quaternion: Quat }>();
    for (const p of parts) {
      if (!groupSet.has(p.id)) continue;
      if (p.id === sourcePart.id) {
        transforms.set(p.id, {
          position: [newPos.x, newPos.y, newPos.z],
          quaternion: direct.candidate.targetQuaternion,
        });
      } else {
        const relPos = new THREE.Vector3(...p.position)
          .sub(oldPos)
          .applyQuaternion(deltaQuat)
          .add(oldPos)
          .add(deltaPos);
        const pQuat = deltaQuat.clone().multiply(new THREE.Quaternion(...p.quaternion)).normalize();
        transforms.set(p.id, {
          position: [relPos.x, relPos.y, relPos.z],
          quaternion: [pQuat.x, pQuat.y, pQuat.z, pQuat.w],
        });
      }
    }
    return {
      transforms,
      isPhysicalConnection,
      connectionType: resolvedConnType,
      usedDofSolver: false,
    };
  }

  const targetComponent = new Set<string>([targetPart.id]);
  const targetQueue = [targetPart.id];
  while (targetQueue.length > 0) {
    const cur = targetQueue.shift()!;
    for (const m of adj.get(cur) ?? []) {
      const other = m.partAId === cur ? m.partBId : m.partAId;
      if (!targetComponent.has(other)) {
        targetComponent.add(other);
        targetQueue.push(other);
      }
    }
  }

  const expandRigidCluster = (seedId: string, exclude: Set<string>): Set<string> => {
    const rigid = new Set<string>([seedId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of adj.keys()) {
        if (rigid.has(id) || exclude.has(id)) continue;

        // Collect all anchor constraints from `id` to `rigid`:
        // 1) Direct mates (id <-> r in rigid)
        // 2) 2-hop pin/axle bridges (id <-> bridge <-> r in rigid), which is how LEGO beams lock together.
        const anchorsToRigid: Array<{ point: THREE.Vector3; axis: THREE.Vector3; bridgeId?: string }> = [];
        for (const m of adj.get(id) ?? []) {
          const neighbor = m.partAId === id ? m.partBId : m.partAId;
          if (!m.point || !m.axis) continue;
          if (rigid.has(neighbor)) {
            anchorsToRigid.push({
              point: new THREE.Vector3(...m.point),
              axis: new THREE.Vector3(...m.axis).normalize(),
            });
          } else if (!exclude.has(neighbor)) {
            // Check if `neighbor` bridges directly to a part in `rigid`
            const bridgesToRigid = (adj.get(neighbor) ?? []).some((m2) => {
              const other2 = m2.partAId === neighbor ? m2.partBId : m2.partAId;
              return other2 !== id && rigid.has(other2);
            });
            if (bridgesToRigid) {
              anchorsToRigid.push({
                point: new THREE.Vector3(...m.point),
                axis: new THREE.Vector3(...m.axis).normalize(),
                bridgeId: neighbor,
              });
            }
          }
        }
        if (anchorsToRigid.length < 2) continue;

        // At least two non-coaxial anchors (different holes or non-parallel axes) remove all 6 DOFs.
        let isRigidlyLocked = false;
        const usedBridges: string[] = [];
        for (let i = 0; i < anchorsToRigid.length && !isRigidlyLocked; i++) {
          const c1 = anchorsToRigid[i];
          for (let j = i + 1; j < anchorsToRigid.length; j++) {
            const c2 = anchorsToRigid[j];
            const parallel = Math.abs(c1.axis.dot(c2.axis)) > 0.98;
            if (!parallel) {
              isRigidlyLocked = true;
              if (c1.bridgeId) usedBridges.push(c1.bridgeId);
              if (c2.bridgeId) usedBridges.push(c2.bridgeId);
              break;
            }
            const diff = c2.point.clone().sub(c1.point);
            const perpDist = diff.clone().addScaledVector(c1.axis, -diff.dot(c1.axis)).length();
            if (perpDist > 0.25) {
              isRigidlyLocked = true;
              if (c1.bridgeId) usedBridges.push(c1.bridgeId);
              if (c2.bridgeId) usedBridges.push(c2.bridgeId);
              break;
            }
          }
        }
        if (isRigidlyLocked) {
          rigid.add(id);
          for (const bId of usedBridges) rigid.add(bId);
          changed = true;
        }
      }
    }
    return rigid;
  };

  const findCoreAnchors = (comp: Set<string>, exclude: Set<string>): string[] => {
    // Ground the rigid cluster with the most distinct connected neighbors (and largest rigid core),
    // so multi-mate joints like a U-joint centre (2 neighbors, 4 trunnion mates) never beat a chassis frame.
    let bestCluster: Set<string> | null = null;
    let bestScore = -1;
    for (const id of comp) {
      if (exclude.has(id)) continue;
      const neighbors = new Set<string>();
      for (const m of adj.get(id) ?? []) {
        neighbors.add(m.partAId === id ? m.partBId : m.partAId);
      }
      if (neighbors.size < 2) continue;
      const cluster = expandRigidCluster(id, exclude);
      const score = cluster.size * 100 + neighbors.size;
      if (score > bestScore) {
        bestScore = score;
        bestCluster = cluster;
      }
    }
    if (bestCluster) return Array.from(bestCluster);
    // Fallback: highest neighbor count
    let bestId: string | null = null;
    let bestDeg = 0;
    for (const id of comp) {
      if (exclude.has(id)) continue;
      const deg = (adj.get(id) ?? []).length;
      if (deg > bestDeg) {
        bestDeg = deg;
        bestId = id;
      }
    }
    return bestId ? [bestId] : [];
  };

  const anchoredIds = new Set<string>();
  const sourceDeg = (adj.get(sourcePart.id) ?? []).length;
  const targetDeg = (adj.get(targetPart.id) ?? []).length;

  if (component.has(targetPart.id)) {
    // Closed loop: anchor ONE chassis core so hinged arms, knuckles & U-joints can articulate.
    const cores = findCoreAnchors(component, new Set([sourcePart.id, targetPart.id]));
    if (cores.length > 0) {
      for (const id of cores) anchoredIds.add(id);
    } else {
      anchoredIds.add(targetPart.id);
    }
  } else if (component.size >= 4 && component.size >= targetComponent.size * 2) {
    // Source belongs to a much larger base/chassis: anchor the chassis core (leaving leaf source/U-joint free)
    // and let the smaller target assembly move/tilt to connect cleanly.
    const exclude = new Set<string>([sourcePart.id]);
    if (sourceDeg <= 1) {
      for (const m of adj.get(sourcePart.id) ?? []) {
        exclude.add(m.partAId === sourcePart.id ? m.partBId : m.partAId);
      }
    }
    const cores = findCoreAnchors(component, exclude);
    if (cores.length > 0) {
      for (const id of cores) anchoredIds.add(id);
    } else {
      anchoredIds.add(targetPart.id);
    }
  } else if (targetComponent.size >= 4) {
    // Target belongs to a larger chassis: anchor its core, and only freeze targetPart itself
    // if it isn't a degree <= 1 articulated tip (e.g. axle at the end of a universal joint).
    const exclude = new Set<string>(targetDeg <= 1 ? [targetPart.id] : []);
    const cores = findCoreAnchors(targetComponent, exclude);
    if (cores.length > 0) {
      for (const id of cores) anchoredIds.add(id);
      if (targetDeg >= 2) anchoredIds.add(targetPart.id);
    } else {
      anchoredIds.add(targetPart.id);
    }
  } else {
    anchoredIds.add(targetPart.id);
  }

  // Parts the user marked as fixed never move, whichever side of the connection they are on
  for (const p of parts) {
    const isFixed = Boolean(p.mechanical?.fixed) || Boolean(extraAnchoredIds?.has(p.id));
    if (isFixed && (component.has(p.id) || targetComponent.has(p.id))) anchoredIds.add(p.id);
  }

  if (anchoredIds.has(targetPart.id) && targetPart.groupId) {
    for (const p of parts) {
      if (p.groupId === targetPart.groupId && p.id !== sourcePart.id) {
        anchoredIds.add(p.id);
      }
    }
  }

  const restPoses = new Map<string, { position: Vec3; quaternion: Quat }>();
  const poses = new Map<string, BodyPose>();
  for (const p of parts) {
    if (!component.has(p.id) && !targetComponent.has(p.id) && !anchoredIds.has(p.id)) continue;
    restPoses.set(p.id, { position: p.position, quaternion: p.quaternion });
    poses.set(p.id, {
      position: new THREE.Vector3(...p.position),
      quaternion: new THREE.Quaternion(...p.quaternion),
    });
  }

  const flipTargetAxis = sourcePoint.worldAxis.dot(targetPoint.worldAxis) < 0;
  const localAxisA = new THREE.Vector3(...sourcePoint.point.axis).normalize();
  const localAxisB = new THREE.Vector3(...targetPoint.point.axis).normalize();
  if (flipTargetAxis) localAxisB.negate();

  // For axial connectors (axle_shaft/axle_bore, pin_male/pin_hole), engage at the closest
  // valid point along the longer connector's span rather than pulling a bore to the midpoint
  // of a multi-stud axle/pin.
  const localA = new THREE.Vector3(...sourcePoint.point.position);
  const localB = new THREE.Vector3(...targetPoint.point.position);
  const matePartMap = new Map(mateParts.map((mp) => [mp.id, mp]));
  const lenA =
    matePartMap
      .get(sourcePart.id)
      ?.connectors.find((c) => c.id === sourcePoint.point.id)?.length ?? 0;
  const lenB =
    matePartMap
      .get(targetPart.id)
      ?.connectors.find((c) => c.id === targetPoint.point.id)?.length ?? 0;
  if (lenA > lenB + 0.1) {
    const maxOffset = Math.max(0, (lenA - lenB) / 2);
    const proj = targetPoint.worldPos.clone().sub(sourcePoint.worldPos).dot(sourcePoint.worldAxis);
    const clamped = Math.max(-maxOffset, Math.min(maxOffset, proj));
    localA.addScaledVector(localAxisA, clamped);
  } else if (lenB > lenA + 0.1) {
    const maxOffset = Math.max(0, (lenB - lenA) / 2);
    const proj = sourcePoint.worldPos.clone().sub(targetPoint.worldPos).dot(targetPoint.worldAxis);
    const clamped = Math.max(-maxOffset, Math.min(maxOffset, proj));
    localB.addScaledVector(new THREE.Vector3(...targetPoint.point.axis).normalize(), clamped);
  }

  const goalSpec = {
    partAId: sourcePart.id,
    localA,
    localAxisA,
    partBId: targetPart.id,
    localB,
    localAxisB,
    alignAxes: true,
  };

  // Primary solver: rigid bodies + joint limits. An axle or pin goes into a hole as a whole
  // connector, so the insertion depth is left to the mechanism: anywhere the shorter connector is
  // fully engaged, preferring to stop flush on the side it entered from.
  const sourceConn = parentConnector(matePartMap.get(sourcePart.id), sourcePoint.point.id);
  const targetConn = parentConnector(matePartMap.get(targetPart.id), targetPoint.point.id);
  const goalLocalA = new THREE.Vector3(...sourcePoint.point.position);
  const goalLocalB = new THREE.Vector3(...targetPoint.point.position);
  let goalSlide: (SlideLimit & { preferred: number }) | undefined;
  const alreadyMated = nonGearMates.some(
    (m) =>
      (m.partAId === sourcePart.id && m.partBId === targetPart.id) ||
      (m.partAId === targetPart.id && m.partBId === sourcePart.id)
  );
  if (sourceConn && targetConn && AXIAL_KINDS.has(sourceConn.kind) && AXIAL_KINDS.has(targetConn.kind)) {
    const worldOf = (local: THREE.Vector3, part: PartInstance) =>
      local
        .clone()
        .applyQuaternion(new THREE.Quaternion(...part.quaternion))
        .add(new THREE.Vector3(...part.position));

    if (alignOnly) {
      goalLocalA.set(...(sourceConn.origin as Vec3));
      goalLocalB.set(...(targetConn.origin as Vec3));
      const toTarget = worldOf(goalLocalB, targetPart)
        .sub(worldOf(goalLocalA, sourcePart))
        .dot(sourcePoint.worldAxis);
      // Aligning two holes (female-to-female): keep them coaxial & separated along the axis
      // by at least the sum of their half-thicknesses so the parts never intersect.
      const minSep = (sourceConn.length + targetConn.length) / 2;
      const sign = toTarget >= 0 ? 1 : -1;
      const sep = Math.max(minSep, Math.abs(toTarget));
      goalSlide =
        sign > 0
          ? { min: minSep, max: 100, preferred: sep }
          : { min: -100, max: -minSep, preferred: -sep };
    } else if (!alreadyMated) {
      goalLocalA.set(...(sourceConn.origin as Vec3));
      goalLocalB.set(...(targetConn.origin as Vec3));
      const toTarget = worldOf(goalLocalB, targetPart)
        .sub(worldOf(goalLocalA, sourcePart))
        .dot(sourcePoint.worldAxis);
      // Full engagement of the shorter connector; an axle may stop up to a quarter stud short of it
      const isAxle = sourceConn.kind === 'axle_shaft' || targetConn.kind === 'axle_shaft';
      const flush = Math.abs(sourceConn.length - targetConn.length) / 2;
      const reach = flush + (isAxle ? AXLE_SEATING_PLAY : 0);
      goalSlide = { min: -reach, max: reach, preferred: toTarget >= 0 ? flush : -flush };
    }
  }

  const solverMates = nonGearMates.filter((m) => restPoses.has(m.partAId) && restPoses.has(m.partBId));
  const direct = solveConnectGoal({
    restPoses,
    mates: solverMates,
    goal: { ...goalSpec, localA: goalLocalA, localB: goalLocalB, slide: goalSlide },
    anchoredIds,
    plainPinIds: findPlainPins(mateParts),
    slideLimits: computeSlideLimits(solverMates, matePartMap),
    swingLimits: computeDriveBallSwingLimits(solverMates, matePartMap),
  });

  let solver = 'bodies';
  if (direct) {
    for (const [id, pose] of direct.poses) poses.set(id, pose);
  }
  if (!direct || direct.residual > SOLVED_RESIDUAL) {
    // Very large mechanisms, or a goal the joint limits cannot reach: iterative projection
    const fallback = new Map<string, BodyPose>();
    for (const [id, rest] of restPoses) {
      fallback.set(id, {
        position: new THREE.Vector3(...rest.position),
        quaternion: new THREE.Quaternion(...rest.quaternion),
      });
    }
    solveGoalWithMates(fallback, nonGearMates, goalSpec, anchoredIds, restPoses, 600);
    if (!direct || measureMateResidual(fallback, nonGearMates, restPoses) < direct.residual) {
      for (const [id, pose] of fallback) poses.set(id, pose);
      solver = 'projection';
    }
  }

  // Validate collisions (read-only) without tearing apart mates
  const collisionCtx = buildCollisionContext(parts, mates);
  const newGoalPair =
    sourcePart.id < targetPart.id
      ? `${sourcePart.id}|${targetPart.id}`
      : `${targetPart.id}|${sourcePart.id}`;
  const extraIgnored = new Set<string>(isPhysicalConnection ? [newGoalPair] : []);
  const updates: Array<{ id: string; position: Vec3; quaternion: Quat }> = [];
  for (const [id, pose] of poses) {
    if (anchoredIds.has(id)) continue;
    updates.push({
      id,
      position: [pose.position.x, pose.position.y, pose.position.z],
      quaternion: [pose.quaternion.x, pose.quaternion.y, pose.quaternion.z, pose.quaternion.w],
    });
  }
  const collisionResult = detectPoseCollisions(updates, parts, collisionCtx, anchoredIds, extraIgnored);

  const residual = measureMateResidual(poses, nonGearMates, restPoses);
  console.info('[DOF-Connect] solved', {
    source: `${sourcePart.partId}(${sourcePart.id})`,
    target: `${targetPart.partId}(${targetPart.id})`,
    sameComponent: component.has(targetPart.id),
    compSourceSize: component.size,
    compTargetSize: targetComponent.size,
    solver,
    bodies: direct?.bodyCount,
    iterations: direct?.iterations,
    matesCount: nonGearMates.length,
    anchoredCount: anchoredIds.size,
    residualStuds: Number(residual.toFixed(5)),
    collisions: collisionResult.count,
  });

  const transforms = new Map<string, { position: Vec3; quaternion: Quat }>();
  for (const [id, pose] of poses) {
    if (anchoredIds.has(id)) continue;
    transforms.set(id, {
      position: [pose.position.x, pose.position.y, pose.position.z],
      quaternion: [pose.quaternion.x, pose.quaternion.y, pose.quaternion.z, pose.quaternion.w],
    });
  }

  return {
    transforms,
    isPhysicalConnection,
    connectionType: resolvedConnType,
    usedDofSolver: true,
  };
}
