import * as THREE from 'three';
import type { ConnectionType, PartInstance, Quat, Vec3 } from '../core/types';
import { type Mate, type MatePart } from '../simulation/mateDetector';
import { detectSceneMatesCached, findMisalignedConnectors, type MisalignedConnector } from '../simulation/sceneMates';
import {
  solveConnectGoal,
  solveMultiConnectGoals,
  type ConnectGoal,
  type ConnectSolveBaseInput,
  type ConnectSolveResult,
  type SlideLimit,
} from '../simulation/connectGoalSolver';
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
  ok?: boolean;
  goalResidual?: number;
  mateResidual?: number;
  usedTolerance?: boolean;
  movedPartCount?: number;
  reason?: string;
}

export interface SubassemblyAlignInput {
  parts: PartInstance[];
  misalignedItems: MisalignedConnector[];
  extraAnchoredIds?: ReadonlySet<string>;
  jointTolerance: number;
}

export interface SubassemblyAlignResult {
  ok: boolean;
  transforms: Map<string, { position: Vec3; quaternion: Quat }>;
  alignedCount: number;
  goalResidual: number;
  mateResidual: number;
  usedTolerance: boolean;
  movedPartCount: number;
  reason?: string;
}

/** Engaged length (studs) an axle or pin must keep inside its hole while the mechanism articulates. */
const MIN_SLIDE_ENGAGEMENT = 0.25;
/** Working angle of a constant-velocity ball joint (the ball of a wheel spindle in its hub). */
const DRIVE_BALL_MAX_SWING = (30 * Math.PI) / 180;
/** Joint separation (studs) below which a strict solve counts as assembled. */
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

function buildMateAdjacency(mates: Mate[]): Map<string, Mate[]> {
  const adj = new Map<string, Mate[]>();
  for (const m of mates) {
    let listA = adj.get(m.partAId);
    if (!listA) {
      listA = [];
      adj.set(m.partAId, listA);
    }
    let listB = adj.get(m.partBId);
    if (!listB) {
      listB = [];
      adj.set(m.partBId, listB);
    }
    listA.push(m);
    listB.push(m);
  }
  return adj;
}

function collectComponent(adj: Map<string, Mate[]>, seedId: string): Set<string> {
  const component = new Set<string>([seedId]);
  const queue = [seedId];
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
  return component;
}

function expandRigidCluster(
  adj: Map<string, Mate[]>,
  seedId: string,
  exclude: Set<string>
): Set<string> {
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
}

function findCoreAnchors(
  adj: Map<string, Mate[]>,
  comp: Set<string>,
  exclude: Set<string>
): string[] {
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
    const cluster = expandRigidCluster(adj, id, exclude);
    const score = cluster.size * 100 + neighbors.size;
    if (score > bestScore) {
      bestScore = score;
      bestCluster = cluster;
    }
  }
  if (bestCluster) return Array.from(bestCluster);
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
}

interface CascadeResult {
  solved: ConnectSolveResult | null;
  usedTolerance: boolean;
  bestAttempt: ConnectSolveResult | null;
}

function pickBetterResult(
  cur: ConnectSolveResult | null,
  cand: ConnectSolveResult | null
): ConnectSolveResult | null {
  if (!cand) return cur;
  if (!cur) return cand;
  return cand.residual < cur.residual ? cand : cur;
}

function runSolverCascade(
  baseInput: ConnectSolveBaseInput,
  runSolve: (input: ConnectSolveBaseInput) => ConnectSolveResult | null,
  jointTolerance: number,
  goalMaxErr: number,
  mateMaxErr: number
): CascadeResult {
  // Stage 1: Strict rigid-body DOF solve
  const strict1 = runSolve({
    ...baseInput,
    allowPrismaticSlide: false,
    jointTolerance: 0,
    rigidGroupingMode: 'full',
  });
  if (strict1 && strict1.goalResidual <= SOLVED_RESIDUAL && strict1.mateResidual <= SOLVED_RESIDUAL) {
    return { solved: strict1, usedTolerance: false, bestAttempt: strict1 };
  }

  // Stage 2: Retry allowing keyed prismatic axles to slide axially within slideLimits
  const strict2 = runSolve({
    ...baseInput,
    allowPrismaticSlide: true,
    jointTolerance: 0,
    rigidGroupingMode: 'full',
  });
  let bestAttempt = pickBetterResult(strict1, strict2);
  if (
    bestAttempt &&
    bestAttempt.goalResidual <= SOLVED_RESIDUAL &&
    bestAttempt.mateResidual <= SOLVED_RESIDUAL
  ) {
    return { solved: bestAttempt, usedTolerance: false, bestAttempt };
  }

  // Stage 3: Tolerance Flex Fit when strictly over-constrained and jointTolerance > 0
  if (jointTolerance > 0) {
    const groupBuckets = new Set<string>();
    let hasNonNullGroup = false;
    if (baseInput.partGroupIds) {
      for (const id of baseInput.restPoses.keys()) {
        const gid = baseInput.partGroupIds.get(id) ?? null;
        if (gid) hasNonNullGroup = true;
        groupBuckets.add(gid ?? '__ungrouped__');
      }
    }
    const useGroupsOnly = hasNonNullGroup && groupBuckets.size >= 2;

    if (useGroupsOnly) {
      const tolGroups = runSolve({
        ...baseInput,
        allowPrismaticSlide: true,
        jointTolerance,
        rigidGroupingMode: 'groups_only',
      });
      bestAttempt = pickBetterResult(bestAttempt, tolGroups);
      if (
        tolGroups &&
        tolGroups.goalResidual <= goalMaxErr &&
        tolGroups.mateResidual <= mateMaxErr
      ) {
        return { solved: tolGroups, usedTolerance: true, bestAttempt: tolGroups };
      }
    }

    const tolSeparated = runSolve({
      ...baseInput,
      allowPrismaticSlide: true,
      jointTolerance,
      rigidGroupingMode: 'keep_goals_separated',
    });
    bestAttempt = pickBetterResult(bestAttempt, tolSeparated);
    if (
      tolSeparated &&
      tolSeparated.goalResidual <= goalMaxErr &&
      tolSeparated.mateResidual <= mateMaxErr
    ) {
      return { solved: tolSeparated, usedTolerance: true, bestAttempt: tolSeparated };
    }
  }

  return { solved: null, usedTolerance: false, bestAttempt };
}

function measureConnectGoalError(
  goal: ConnectGoal,
  poses: Map<string, BodyPose>
): number {
  const pA = poses.get(goal.partAId);
  const pB = poses.get(goal.partBId);
  if (!pA || !pB) return Infinity;
  const wA = goal.localA.clone().applyQuaternion(pA.quaternion).add(pA.position);
  const wB = goal.localB.clone().applyQuaternion(pB.quaternion).add(pB.position);
  const axA = goal.localAxisA.clone().applyQuaternion(pA.quaternion).normalize();
  const axB = goal.localAxisB.clone().applyQuaternion(pB.quaternion).normalize();
  const d = wB.sub(wA);

  let posErr: number;
  if (goal.slide && goal.alignAxes) {
    const axial = d.dot(axA);
    const perp = d.clone().addScaledVector(axA, -axial).length();
    const excess =
      axial > goal.slide.max
        ? axial - goal.slide.max
        : axial < goal.slide.min
          ? goal.slide.min - axial
          : 0;
    posErr = Math.hypot(perp, excess);
  } else {
    posErr = d.length();
  }

  const angErr = goal.alignAxes
    ? 0.5 * new THREE.Vector3().crossVectors(axA, axB).length()
    : 0;
  return Math.max(posErr, angErr);
}

function countMovedParts(
  restPoses: Map<string, { position: Vec3; quaternion: Quat }>,
  poses: Map<string, BodyPose>,
  anchoredIds: Set<string>
): number {
  let count = 0;
  for (const [id, pose] of poses) {
    if (anchoredIds.has(id)) continue;
    const rest = restPoses.get(id);
    if (!rest) continue;
    const dx = pose.position.x - rest.position[0];
    const dy = pose.position.y - rest.position[1];
    const dz = pose.position.z - rest.position[2];
    const dotQ = Math.abs(
      pose.quaternion.x * rest.quaternion[0] +
        pose.quaternion.y * rest.quaternion[1] +
        pose.quaternion.z * rest.quaternion[2] +
        pose.quaternion.w * rest.quaternion[3]
    );
    if (dx * dx + dy * dy + dz * dz > 1e-8 || dotQ < 0.999999) {
      count++;
    }
  }
  return count;
}

function buildFailureReason(
  bestAttempt: ConnectSolveResult | null,
  jointTolerance: number
): string {
  if (!bestAttempt) {
    return 'Prea multe corpuri mobile independente (>100). Grupează subansamblele (Ctrl+G) sau fixează baza cu «Fixează selecția».';
  }
  if (bestAttempt.bodyCount === 0) {
    return 'Toate piesele conectate sunt fixate/ancorate și nu se pot mișca. Deblochează o piesă sau schimbă ancorele.';
  }
  if (jointTolerance <= 0) {
    return `Subansamblele sunt blocate rigid împreună (eroare rămasă ${bestAttempt.goalResidual.toFixed(2)} M). Alege o toleranță de joc (ex. 0.05–0.15 M) sau verifică ancorele.`;
  }
  return `Alinierea nu încape în toleranța ±${jointTolerance.toFixed(2)} M (eroare țintă ${bestAttempt.goalResidual.toFixed(2)} M, joc îmbinări ${bestAttempt.mateResidual.toFixed(2)} M). Mărește toleranța sau verifică poziția pieselor din subansamblu.`;
}

/**
 * Solves connecting/aligning `sourcePoint` on `sourcePart` to `targetPoint` on `targetPart`
 * while respecting all existing physical mates (degrees of freedom) of the connected assembly.
 *
 * - If `sourcePart` is connected to other parts via joints (ball, revolute, cylindrical, etc.),
 *   the connected mechanism articulates within its DOFs to reach `targetPoint` without detaching
 *   from existing joints.
 * - If `sourcePart` is isolated (no external mates), moves `sourcePart` (and its group) directly.
 * - If `jointTolerance > 0` and strict alignment is over-constrained, allows existing joints
 *   to flex up to `jointTolerance` studs to close the connection without tearing subassemblies apart.
 */
export function solveConnectWithDOF(
  parts: PartInstance[],
  sourcePart: PartInstance,
  sourcePoint: WorldConnectionPoint,
  targetPart: PartInstance,
  targetPoint: WorldConnectionPoint,
  explicitMovingGroupIds?: string[],
  extraAnchoredIds?: ReadonlySet<string>,
  jointTolerance = 0
): DofConnectResult | null {
  const { connectionType, alignOnly } = canConnectOrAlign(
    sourcePoint.point.kind,
    targetPoint.point.kind
  );
  if (!connectionType && !alignOnly) return null;
  const isPhysicalConnection = connectionType !== null;
  const resolvedConnType: ConnectionType = connectionType ?? 'rigid';

  const { mateParts, mates } = detectSceneMatesCached(parts);
  const nonGearMates = mates.filter((m) => m.joint !== 'gear');

  const adj = buildMateAdjacency(nonGearMates);
  const component = collectComponent(adj, sourcePart.id);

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
      ok: true,
      goalResidual: 0,
      mateResidual: 0,
      usedTolerance: false,
      movedPartCount: transforms.size,
    };
  }

  const targetComponent = collectComponent(adj, targetPart.id);

  // Explicit user/model anchors take absolute priority so auto-anchoring never creates deadlocks.
  const anchoredIds = new Set<string>();
  for (const p of parts) {
    const isFixed = Boolean(p.mechanical?.fixed) || Boolean(extraAnchoredIds?.has(p.id));
    if (isFixed && (component.has(p.id) || targetComponent.has(p.id))) {
      anchoredIds.add(p.id);
    }
  }

  if (anchoredIds.size === 0) {
    const sourceDeg = (adj.get(sourcePart.id) ?? []).length;
    const targetDeg = (adj.get(targetPart.id) ?? []).length;

    if (component.has(targetPart.id)) {
      // Closed loop: anchor ONE chassis core so hinged arms, knuckles & U-joints can articulate.
      const cores = findCoreAnchors(adj, component, new Set([sourcePart.id, targetPart.id]));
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
      const cores = findCoreAnchors(adj, component, exclude);
      if (cores.length > 0) {
        for (const id of cores) anchoredIds.add(id);
      } else {
        anchoredIds.add(targetPart.id);
      }
    } else if (targetComponent.size >= 4) {
      // Target belongs to a larger chassis: anchor its core, and only freeze targetPart itself
      // if it isn't a degree <= 1 articulated tip (e.g. axle at the end of a universal joint).
      const exclude = new Set<string>(targetDeg <= 1 ? [targetPart.id] : []);
      const cores = findCoreAnchors(adj, targetComponent, exclude);
      if (cores.length > 0) {
        for (const id of cores) anchoredIds.add(id);
        if (targetDeg >= 2) anchoredIds.add(targetPart.id);
      } else {
        anchoredIds.add(targetPart.id);
      }
    } else {
      anchoredIds.add(targetPart.id);
    }

    if (anchoredIds.has(targetPart.id) && targetPart.groupId) {
      for (const p of parts) {
        if (p.groupId === targetPart.groupId && p.id !== sourcePart.id) {
          anchoredIds.add(p.id);
        }
      }
    }
  }

  const restPoses = new Map<string, { position: Vec3; quaternion: Quat }>();
  const poses = new Map<string, BodyPose>();
  const partGroupIds = new Map<string, string | null>();
  for (const p of parts) {
    if (!component.has(p.id) && !targetComponent.has(p.id) && !anchoredIds.has(p.id)) continue;
    restPoses.set(p.id, { position: p.position, quaternion: p.quaternion });
    partGroupIds.set(p.id, p.groupId ?? null);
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
      const isAxle = sourceConn.kind === 'axle_shaft' || targetConn.kind === 'axle_shaft';
      const flush = Math.abs(sourceConn.length - targetConn.length) / 2;
      const reach = flush + (isAxle ? AXLE_SEATING_PLAY : 0);
      goalSlide = { min: -reach, max: reach, preferred: toTarget >= 0 ? flush : -flush };
    }
  }

  const goal: ConnectGoal = {
    partAId: sourcePart.id,
    localA: goalLocalA,
    localAxisA,
    partBId: targetPart.id,
    localB: goalLocalB,
    localAxisB,
    alignAxes: true,
    slide: goalSlide,
  };

  const solverMates = nonGearMates.filter((m) => restPoses.has(m.partAId) && restPoses.has(m.partBId));
  const baseInput: ConnectSolveBaseInput = {
    restPoses,
    mates: solverMates,
    anchoredIds,
    plainPinIds: findPlainPins(mateParts),
    slideLimits: computeSlideLimits(solverMates, matePartMap),
    swingLimits: computeDriveBallSwingLimits(solverMates, matePartMap),
    partGroupIds,
  };

  const goalMaxErr = Math.max(0.04, jointTolerance * 0.6);
  const mateMaxErr = Math.max(SOLVED_RESIDUAL, jointTolerance) + 0.015;
  const cascade = runSolverCascade(
    baseInput,
    (inp) => solveConnectGoal({ ...inp, goal }),
    jointTolerance,
    goalMaxErr,
    mateMaxErr
  );

  let solver = 'bodies';
  let solvedOk = Boolean(cascade.solved);
  let goalResidual = cascade.solved?.goalResidual ?? cascade.bestAttempt?.goalResidual ?? Infinity;
  let mateResidual = cascade.solved?.mateResidual ?? cascade.bestAttempt?.mateResidual ?? Infinity;
  let usedTolerance = cascade.usedTolerance;
  let solvedResult = cascade.solved;

  if (cascade.solved) {
    for (const [id, pose] of cascade.solved.poses) poses.set(id, pose);
  } else if (!cascade.bestAttempt) {
    // Only invoke PBD fallback when the rigid-body graph still exceeds maxBodies after Tarjan collapse
    const fallback = new Map<string, BodyPose>();
    for (const [id, rest] of restPoses) {
      fallback.set(id, {
        position: new THREE.Vector3(...rest.position),
        quaternion: new THREE.Quaternion(...rest.quaternion),
      });
    }
    solveGoalWithMates(
      fallback,
      nonGearMates,
      {
        partAId: sourcePart.id,
        localA,
        localAxisA,
        partBId: targetPart.id,
        localB,
        localAxisB,
        alignAxes: true,
      },
      anchoredIds,
      restPoses,
      600
    );
    const pbdMateErr = measureMateResidual(fallback, nonGearMates, restPoses);
    const pbdGoalErr = measureConnectGoalError(goal, fallback);
    goalResidual = pbdGoalErr;
    mateResidual = pbdMateErr;
    if (
      pbdGoalErr <= Math.max(0.05, jointTolerance * 0.6) &&
      pbdMateErr <= Math.max(SOLVED_RESIDUAL, jointTolerance) + 0.015
    ) {
      for (const [id, pose] of fallback) poses.set(id, pose);
      solver = 'projection';
      solvedOk = true;
      usedTolerance = pbdMateErr > SOLVED_RESIDUAL;
    }
  }

  if (!solvedOk) {
    const reason = buildFailureReason(cascade.bestAttempt, jointTolerance);
    console.info('[DOF-Connect] infeasible', {
      source: `${sourcePart.partId}(${sourcePart.id})`,
      target: `${targetPart.partId}(${targetPart.id})`,
      goalResidual: Number.isFinite(goalResidual) ? Number(goalResidual.toFixed(4)) : null,
      mateResidual: Number.isFinite(mateResidual) ? Number(mateResidual.toFixed(4)) : null,
      jointTolerance,
      reason,
    });
    return {
      transforms: new Map(),
      isPhysicalConnection,
      connectionType: resolvedConnType,
      usedDofSolver: true,
      ok: false,
      goalResidual,
      mateResidual,
      usedTolerance: false,
      movedPartCount: 0,
      reason,
    };
  }

  const finalPoses = solvedResult ? solvedResult.poses : poses;
  const movedPartCount = countMovedParts(restPoses, finalPoses, anchoredIds);

  console.info('[DOF-Connect] solved', {
    source: `${sourcePart.partId}(${sourcePart.id})`,
    target: `${targetPart.partId}(${targetPart.id})`,
    sameComponent: component.has(targetPart.id),
    compSourceSize: component.size,
    compTargetSize: targetComponent.size,
    solver,
    bodies: solvedResult?.bodyCount,
    iterations: solvedResult?.iterations,
    matesCount: nonGearMates.length,
    anchoredCount: anchoredIds.size,
    movedPartCount,
    residualStuds: Number(Math.max(goalResidual, mateResidual).toFixed(5)),
    usedTolerance,
  });

  const transforms = new Map<string, { position: Vec3; quaternion: Quat }>();
  for (const [id, pose] of finalPoses) {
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
    ok: true,
    goalResidual,
    mateResidual,
    usedTolerance,
    movedPartCount,
  };
}

/**
 * Aligns one or more near-miss connection points simultaneously across large subassemblies,
 * solving strict DOFs first and falling back to flex-fit within `jointTolerance` if needed.
 */
export function solveSubassemblyAlignment(
  input: SubassemblyAlignInput
): SubassemblyAlignResult {
  const { parts, misalignedItems, extraAnchoredIds, jointTolerance } = input;
  if (misalignedItems.length === 0) {
    return {
      ok: false,
      transforms: new Map(),
      alignedCount: 0,
      goalResidual: 0,
      mateResidual: 0,
      usedTolerance: false,
      movedPartCount: 0,
      reason: 'Nu a fost selectat niciun punct de aliniere.',
    };
  }

  const { mateParts, mates } = detectSceneMatesCached(parts);
  const nonGearMates = mates.filter((m) => m.joint !== 'gear');
  const partMap = new Map(parts.map((p) => [p.id, p]));
  const matePartMap = new Map(mateParts.map((mp) => [mp.id, mp]));

  const goals: ConnectGoal[] = [];
  for (const item of misalignedItems) {
    const partA = partMap.get(item.partAId);
    const partB = partMap.get(item.partBId);
    const connA = matePartMap.get(item.partAId)?.connectors.find((c) => c.id === item.connectorAId);
    const connB = matePartMap.get(item.partBId)?.connectors.find((c) => c.id === item.connectorBId);
    if (!partA || !partB || !connA || !connB) continue;

    const qA = new THREE.Quaternion(...partA.quaternion);
    const qB = new THREE.Quaternion(...partB.quaternion);
    const localA = new THREE.Vector3(...(connA.origin as Vec3));
    const localB = new THREE.Vector3(...(connB.origin as Vec3));
    const localAxisA = new THREE.Vector3(...(connA.axis as Vec3)).normalize();
    const localAxisB = new THREE.Vector3(...(connB.axis as Vec3)).normalize();
    const worldAxisA = localAxisA.clone().applyQuaternion(qA).normalize();
    const worldAxisB = localAxisB.clone().applyQuaternion(qB).normalize();
    if (worldAxisA.dot(worldAxisB) < 0) localAxisB.negate();

    const isSpherical =
      item.jointKind === 'spherical' ||
      connA.kind === 'ball_stud' ||
      connB.kind === 'ball_socket';

    let slide: (SlideLimit & { preferred: number }) | undefined;
    if (!isSpherical && AXIAL_KINDS.has(connA.kind) && AXIAL_KINDS.has(connB.kind)) {
      const wA = localA.clone().applyQuaternion(qA).add(new THREE.Vector3(...partA.position));
      const wB = localB.clone().applyQuaternion(qB).add(new THREE.Vector3(...partB.position));
      const toTarget = wB.sub(wA).dot(worldAxisA);
      const isAxle = connA.kind === 'axle_shaft' || connB.kind === 'axle_shaft';
      const flush = Math.abs(connA.length - connB.length) / 2;
      const reach = flush + (isAxle ? AXLE_SEATING_PLAY : 0);
      slide = { min: -reach, max: reach, preferred: toTarget >= 0 ? flush : -flush };
    }

    goals.push({
      partAId: partA.id,
      localA,
      localAxisA,
      partBId: partB.id,
      localB,
      localAxisB,
      alignAxes: !isSpherical,
      slide,
    });
  }

  if (goals.length === 0) {
    return {
      ok: false,
      transforms: new Map(),
      alignedCount: 0,
      goalResidual: 0,
      mateResidual: 0,
      usedTolerance: false,
      movedPartCount: 0,
      reason: 'Conectorii selectați nu mai există în scenă.',
    };
  }

  const adj = buildMateAdjacency(nonGearMates);
  const activeComp = new Set<string>();
  for (const g of goals) {
    if (!activeComp.has(g.partAId)) {
      for (const id of collectComponent(adj, g.partAId)) activeComp.add(id);
    }
    if (!activeComp.has(g.partBId)) {
      for (const id of collectComponent(adj, g.partBId)) activeComp.add(id);
    }
  }

  const anchoredIds = new Set<string>();
  for (const p of parts) {
    if (!activeComp.has(p.id)) continue;
    if (p.mechanical?.fixed || extraAnchoredIds?.has(p.id)) {
      anchoredIds.add(p.id);
    }
  }

  if (anchoredIds.size === 0) {
    const goalPartSet = new Set<string>();
    for (const g of goals) {
      goalPartSet.add(g.partAId);
      goalPartSet.add(g.partBId);
    }
    let cores = findCoreAnchors(adj, activeComp, goalPartSet);
    if (cores.length === 0) {
      cores = findCoreAnchors(adj, activeComp, new Set());
    }
    if (cores.length > 0) {
      for (const id of cores) anchoredIds.add(id);
    } else {
      anchoredIds.add(goals[0].partBId);
      const tgt = partMap.get(goals[0].partBId);
      if (tgt?.groupId) {
        for (const p of parts) {
          if (p.groupId === tgt.groupId && p.id !== goals[0].partAId) anchoredIds.add(p.id);
        }
      }
    }
  }

  const restPoses = new Map<string, { position: Vec3; quaternion: Quat }>();
  const partGroupIds = new Map<string, string | null>();
  for (const p of parts) {
    if (!activeComp.has(p.id) && !anchoredIds.has(p.id)) continue;
    restPoses.set(p.id, { position: p.position, quaternion: p.quaternion });
    partGroupIds.set(p.id, p.groupId ?? null);
  }

  const solverMates = nonGearMates.filter((m) => restPoses.has(m.partAId) && restPoses.has(m.partBId));
  const baseInput: ConnectSolveBaseInput = {
    restPoses,
    mates: solverMates,
    anchoredIds,
    plainPinIds: findPlainPins(mateParts),
    slideLimits: computeSlideLimits(solverMates, matePartMap),
    swingLimits: computeDriveBallSwingLimits(solverMates, matePartMap),
    partGroupIds,
  };

  const goalMaxErr = Math.max(0.045, jointTolerance * 0.6);
  const mateMaxErr = Math.max(SOLVED_RESIDUAL, jointTolerance) + 0.015;
  const cascade = runSolverCascade(
    baseInput,
    (inp) => solveMultiConnectGoals({ ...inp, goals }),
    jointTolerance,
    goalMaxErr,
    mateMaxErr
  );

  if (!cascade.solved) {
    const goalRes = cascade.bestAttempt?.goalResidual ?? Infinity;
    const mateRes = cascade.bestAttempt?.mateResidual ?? Infinity;
    return {
      ok: false,
      transforms: new Map(),
      alignedCount: 0,
      goalResidual: goalRes,
      mateResidual: mateRes,
      usedTolerance: false,
      movedPartCount: 0,
      reason: buildFailureReason(cascade.bestAttempt, jointTolerance),
    };
  }

  const transforms = new Map<string, { position: Vec3; quaternion: Quat }>();
  for (const [id, pose] of cascade.solved.poses) {
    if (anchoredIds.has(id)) continue;
    transforms.set(id, {
      position: [pose.position.x, pose.position.y, pose.position.z],
      quaternion: [pose.quaternion.x, pose.quaternion.y, pose.quaternion.z, pose.quaternion.w],
    });
  }
  const movedPartCount = countMovedParts(restPoses, cascade.solved.poses, anchoredIds);

  return {
    ok: true,
    transforms,
    alignedCount: goals.length,
    goalResidual: cascade.solved.goalResidual,
    mateResidual: cascade.solved.mateResidual,
    usedTolerance: cascade.usedTolerance,
    movedPartCount,
  };
}

/** Below this offset (studs) two compatible connectors were meant to be joined: a hand placement off by a hair. */
export const SMALL_MISALIGNMENT = 0.1;

/**
 * Closes every near-miss joint of the scene (offset up to `maxDistance`), smallest first, each
 * with its subassembly like "Aliniază conector". A model rebuilt from saved step poses, or
 * assembled by hand, keeps such hairline gaps; the joint they hide (an axle not counted in its
 * hole) can cut a mechanism in two. Returns the new parts and how many joints were closed.
 */
export function alignSmallMisalignments(
  parts: PartInstance[],
  options: { maxDistance?: number; jointTolerance?: number; anchoredIds?: Set<string>; maxJoints?: number } = {}
): { parts: PartInstance[]; aligned: number } {
  const maxDistance = options.maxDistance ?? SMALL_MISALIGNMENT;
  const failed = new Set<string>();
  let current = parts;
  let aligned = 0;
  for (let k = 0; k < (options.maxJoints ?? 20); k++) {
    const keyOf = (m: MisalignedConnector) => `${m.partAId}/${m.connectorAId}|${m.partBId}/${m.connectorBId}`;
    const next = findMisalignedConnectors(current, undefined, maxDistance)
      .filter((m) => !failed.has(keyOf(m)))
      .sort((a, b) => a.distance - b.distance)[0];
    if (!next) break;
    const res = solveSubassemblyAlignment({
      parts: current,
      misalignedItems: [next],
      extraAnchoredIds: options.anchoredIds ?? new Set(),
      jointTolerance: options.jointTolerance ?? 0.05,
    });
    if (!res.ok || res.transforms.size === 0) {
      failed.add(keyOf(next));
      continue;
    }
    current = current.map((p) => {
      const t = res.transforms.get(p.id);
      return t ? { ...p, position: t.position, quaternion: t.quaternion } : p;
    });
    aligned++;
  }
  return { parts: current, aligned };
}
