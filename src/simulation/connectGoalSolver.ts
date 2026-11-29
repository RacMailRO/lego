/**
 * Position solver for the Connect / Align tool.
 *
 * Brings two connectors together while every existing joint of the mechanism stays assembled:
 *  - parts locked together by two or more pins move as one rigid body;
 *  - pins and axles in round holes turn, axles in cross holes keep their roll;
 *  - an axle or pin may only slide while it stays engaged in its hole, and resists sliding
 *    (friction), so it is not pulled out of a joint it is already part of;
 *  - a drive ball joint (CV joint) prefers to run straight and cannot exceed its working angle.
 *
 * The poses are found by damped least squares (Levenberg-Marquardt) over the rigid bodies, which
 * converges where a Gauss-Seidel projection oscillates between competing joints.
 */
import * as THREE from 'three';
import type { Vec3 } from '../core/types';
import type { Mate } from './mateDetector';
import type { BodyPose } from './positionSolver';

type RestPose = { position: Vec3; quaternion: [number, number, number, number] };

/** Axial travel window of a sliding joint, measured as (anchor B - anchor A) . axis, zero at rest. */
export interface SlideLimit {
  min: number;
  max: number;
}

export interface ConnectGoal {
  partAId: string;
  /** Connector centre and axis in the part's local frame. */
  localA: THREE.Vector3;
  localAxisA: THREE.Vector3;
  partBId: string;
  localB: THREE.Vector3;
  localAxisB: THREE.Vector3;
  alignAxes: boolean;
  /**
   * Axial connectors: the centres may meet anywhere inside this window along the axis;
   * `preferred` is the depth to settle at when the mechanism leaves a choice.
   */
  slide?: SlideLimit & { preferred?: number };
}

export type RelativeGoal =
  | {
      kind: 'angle';
      partAId: string;
      localAxisA: THREE.Vector3;
      partBId: string;
      localAxisB: THREE.Vector3;
      /** Desired angle between the two world axes in radians [0, PI]. */
      targetAngleRad: number;
    }
  | {
      kind: 'distance';
      partAId: string;
      localA: THREE.Vector3;
      partBId: string;
      localB: THREE.Vector3;
      /** Desired distance between the two world points in studs. */
      targetDistance: number;
    }
  | {
      kind: 'coaxial';
      partAId: string;
      localA: THREE.Vector3;
      localAxisA: THREE.Vector3;
      partBId: string;
      localB: THREE.Vector3;
      localAxisB: THREE.Vector3;
    }
  | {
      kind: 'pose';
      partId: string;
      targetPosition: THREE.Vector3;
      targetQuaternion: THREE.Quaternion;
    };

export interface ConnectSolveBaseInput {
  /** Rest pose of every part taking part in the solve (anchored ones included). */
  restPoses: Map<string, RestPose>;
  /** Joint mates between those parts (gear meshes excluded). */
  mates: Mate[];
  anchoredIds: Set<string>;
  /** Parts made only of collinear pin ends: they ride with the part they sit in. */
  plainPinIds?: Set<string>;
  /** Travel window per sliding mate id. */
  slideLimits?: Map<string, SlideLimit>;
  /** Working angle (radians) per drive-ball mate id. */
  swingLimits?: Map<string, number>;
  /** Above this many moving bodies the dense solve is too slow; the caller should fall back. */
  maxBodies?: number;
  /** When true, keyed prismatic axle mates may slide axially within slideLimits instead of fusing bodies. */
  allowPrismaticSlide?: boolean;
  /** Deadband tolerance (studs) allowed on existing non-goal joints to close over-constrained loops. */
  jointTolerance?: number;
  /** Controls how parts are grouped into rigid bodies before Tarjan dead-end collapse. */
  rigidGroupingMode?: 'full' | 'groups_only' | 'keep_goals_separated';
  /** User group membership per part id (used when rigidGroupingMode === 'groups_only'). */
  partGroupIds?: ReadonlyMap<string, string | null>;
}

export interface ConnectSolveInput extends ConnectSolveBaseInput {
  goal: ConnectGoal;
}

export interface MultiConnectSolveInput extends ConnectSolveBaseInput {
  goals: ConnectGoal[];
}

export interface RelativeSolveInput extends ConnectSolveBaseInput {
  goal: RelativeGoal;
}

export interface ConnectSolveResult {
  /** Solved pose of every part that is not anchored. */
  poses: Map<string, BodyPose>;
  /** Largest remaining joint separation in studs (goal included). */
  residual: number;
  /** Largest remaining separation across goal constraints (studs). */
  goalResidual: number;
  /** Largest remaining separation across existing non-goal mates (studs). */
  mateResidual: number;
  iterations: number;
  bodyCount: number;
}

// Weights: hard joint constraints dominate; soft preferences only choose among valid poses.
const W_HARD = 10;
const W_LIMIT = 10;
const W_TOL_SOFT = 0.6;
const W_SLIDE_FRICTION = 0.25;
const W_SWING_NEUTRAL = 0.5;
/** Insertion depth of the new connection: weaker than staying put, so it never drags the mechanism. */
const W_GOAL_DEPTH = 0.02;
/** Among equally valid poses, the one closest to where the parts already are. */
const W_STAY = 0.03;
const W_DRAG = 2.5;
const MAX_ROTATION_STEP = 0.35;
const MAX_TRANSLATION_STEP = 1.5;

interface Body {
  index: number;
  /** -1 when anchored, otherwise position of the body's 6 unknowns in the solution vector. */
  slot: number;
  memberCount: number;
  centre: THREE.Vector3;
  rot: THREE.Quaternion;
  trans: THREE.Vector3;
}

interface Constraint {
  kind: Mate['joint'] | 'goal' | 'angle' | 'distance' | 'pose';
  a: Body;
  b: Body;
  /** Rest world anchors and axes carried by each body. */
  pA: THREE.Vector3;
  pB: THREE.Vector3;
  axA: THREE.Vector3;
  axB: THREE.Vector3;
  uA: THREE.Vector3;
  vA: THREE.Vector3;
  uB: THREE.Vector3;
  alignAxes: boolean;
  lockRoll: boolean;
  /** Sliding joint: axial error is free inside `slide` (and softly resisted when `friction`). */
  sliding: boolean;
  slide?: SlideLimit;
  /** Axial position the joint is softly held at (0 = where it is now). */
  slideRest: number;
  friction: boolean;
  swingLimit?: number;
  /** Deadband tolerance (studs) on existing mates when solving with flex-fit play. */
  tolerance?: number;
  /** Target angle in radians [0, PI] for `kind === 'angle'`. */
  targetAngleRad?: number;
  /** Target distance in studs for `kind === 'distance'`. */
  targetDistance?: number;
  /** Target delta rotation for `kind === 'pose'`. */
  targetDeltaRot?: THREE.Quaternion;
  rows: number;
}

class UnionFind {
  private parent = new Map<string, string>();
  find(x: string): string {
    let p = this.parent.get(x) ?? x;
    if (p !== x) {
      p = this.find(p);
      this.parent.set(x, p);
    }
    return p;
  }
  union(a: string, b: string): boolean {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return false;
    this.parent.set(ra, rb);
    return true;
  }
}

function perpendicularTo(axis: THREE.Vector3): THREE.Vector3 {
  const ref = Math.abs(axis.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
  return new THREE.Vector3().crossVectors(axis, ref).normalize();
}

/** True when the two joint axes are the same line (so together they still allow rotation). */
function coaxial(p1: THREE.Vector3, a1: THREE.Vector3, p2: THREE.Vector3, a2: THREE.Vector3): boolean {
  if (Math.abs(a1.dot(a2)) < 0.98) return false;
  const d = p2.clone().sub(p1);
  return d.addScaledVector(a1, -d.dot(a1)).length() < 0.25;
}

/**
 * Groups parts that cannot move relative to each other: everything anchored, plain pins with the
 * part they sit in, non-free-sliding prismatic cross-axle mates (gears/wheels/bushes keyed to an
 * axle), and any two groups joined by pin/axle joints on two different axes.
 */
function groupRigidBodies(
  input: ConnectSolveBaseInput,
  goalPairs?: Array<[string, string]>
): UnionFind {
  const uf = new UnionFind();
  const anchored = Array.from(input.anchoredIds).filter((id) => input.restPoses.has(id));
  for (let i = 1; i < anchored.length; i++) uf.union(anchored[0], anchored[i]);

  const prismaticMates = input.mates.filter((m) => m.joint === 'prismatic' && !m.freeSlide);
  const axial = input.mates.filter(
    (m) => (m.joint === 'revolute' || m.joint === 'cylindrical' || m.joint === 'prismatic') && m.point && m.axis
  );

  if (input.rigidGroupingMode === 'groups_only' && input.partGroupIds) {
    const groupIds = input.partGroupIds;
    const firstByGroup = new Map<string, string>();
    for (const id of input.restPoses.keys()) {
      const gid = groupIds.get(id);
      if (!gid) continue;
      const first = firstByGroup.get(gid);
      if (first) uf.union(first, id);
      else firstByGroup.set(gid, id);
    }

    const groupedRoots = new Set<string>();
    for (const id of input.restPoses.keys()) {
      if (groupIds.get(id)) groupedRoots.add(uf.find(id));
    }
    const isUngrouped = (id: string) => !groupIds.get(id);
    const hasGroupedRoot = (id: string) => groupedRoots.has(uf.find(id));

    if (!input.allowPrismaticSlide) {
      for (const m of prismaticMates) {
        if (isUngrouped(m.partAId) && isUngrouped(m.partBId) && !hasGroupedRoot(m.partAId) && !hasGroupedRoot(m.partBId)) {
          uf.union(m.partAId, m.partBId);
        }
      }
    }

    if (input.plainPinIds) {
      const hostsByPin = new Map<string, string[]>();
      for (const m of axial) {
        if (m.joint !== 'revolute') continue;
        for (const [pin, host] of [
          [m.partAId, m.partBId],
          [m.partBId, m.partAId],
        ]) {
          if (!input.plainPinIds.has(pin) || input.plainPinIds.has(host)) continue;
          if (!isUngrouped(pin) || !isUngrouped(host)) continue;
          hostsByPin.set(pin, [...(hostsByPin.get(pin) ?? []), host]);
        }
      }
      for (const [pin, hosts] of hostsByPin) {
        if (input.anchoredIds.has(pin) || hasGroupedRoot(pin)) continue;
        const validHosts = hosts.filter((h) => !hasGroupedRoot(h));
        if (validHosts.length === 0) continue;
        const host = validHosts.find((h) => input.anchoredIds.has(h)) ?? validHosts[0];
        uf.union(pin, host);
      }
    }

    let merged = true;
    while (merged) {
      merged = false;
      const byPair = new Map<string, Array<{ p: THREE.Vector3; a: THREE.Vector3 }>>();
      for (const m of axial) {
        if (!isUngrouped(m.partAId) || !isUngrouped(m.partBId)) continue;
        const ra = uf.find(m.partAId);
        const rb = uf.find(m.partBId);
        if (ra === rb || groupedRoots.has(ra) || groupedRoots.has(rb)) continue;
        const key = ra < rb ? `${ra}|${rb}` : `${rb}|${ra}`;
        const joint = { p: new THREE.Vector3(...m.point), a: new THREE.Vector3(...m.axis).normalize() };
        const list = byPair.get(key) ?? [];
        if (list.some((j) => !coaxial(j.p, j.a, joint.p, joint.a))) {
          uf.union(ra, rb);
          merged = true;
          break;
        }
        list.push(joint);
        byPair.set(key, list);
      }
    }
    return uf;
  }

  const wouldMergeGoal = (a: string, b: string): boolean => {
    if (input.rigidGroupingMode !== 'keep_goals_separated' || !goalPairs || goalPairs.length === 0) {
      return false;
    }
    const ra = uf.find(a);
    const rb = uf.find(b);
    if (ra === rb) return false;
    for (const [gA, gB] of goalPairs) {
      const rGA = uf.find(gA);
      const rGB = uf.find(gB);
      if ((rGA === ra && rGB === rb) || (rGA === rb && rGB === ra)) {
        return true;
      }
    }
    return false;
  };

  // Keyed prismatic mates (`axle_shaft <-> axle_bore` without `freeSlide`) lock a subassembly
  // together on its axle, unless `allowPrismaticSlide` is enabled or the single goal moves two
  // parts within that same prismatic cluster.
  if (!input.allowPrismaticSlide) {
    const singleGoalPair = goalPairs?.length === 1 ? goalPairs[0] : undefined;
    const prismaticUf = new UnionFind();
    for (const m of prismaticMates) prismaticUf.union(m.partAId, m.partBId);
    const excludedPrismaticCluster =
      singleGoalPair &&
      singleGoalPair[0] !== singleGoalPair[1] &&
      prismaticUf.find(singleGoalPair[0]) === prismaticUf.find(singleGoalPair[1])
        ? prismaticUf.find(singleGoalPair[0])
        : null;
    for (const m of prismaticMates) {
      if (excludedPrismaticCluster && prismaticUf.find(m.partAId) === excludedPrismaticCluster) {
        continue;
      }
      if (wouldMergeGoal(m.partAId, m.partBId)) continue;
      uf.union(m.partAId, m.partBId);
    }
  }

  // A plain pin carries no torque: it rides with one of its hosts, preferably an anchored one
  if (input.plainPinIds) {
    const hostsByPin = new Map<string, string[]>();
    for (const m of axial) {
      if (m.joint !== 'revolute') continue;
      for (const [pin, host] of [
        [m.partAId, m.partBId],
        [m.partBId, m.partAId],
      ]) {
        if (!input.plainPinIds.has(pin) || input.plainPinIds.has(host)) continue;
        hostsByPin.set(pin, [...(hostsByPin.get(pin) ?? []), host]);
      }
    }
    for (const [pin, hosts] of hostsByPin) {
      if (input.anchoredIds.has(pin)) continue;
      const candidateHosts = hosts.filter((h) => !wouldMergeGoal(pin, h));
      if (candidateHosts.length === 0) continue;
      const host = candidateHosts.find((h) => input.anchoredIds.has(h)) ?? candidateHosts[0];
      uf.union(pin, host);
    }
  }

  // Two different joint axes between the same two groups leave no freedom
  let merged = true;
  while (merged) {
    merged = false;
    const byPair = new Map<string, Array<{ p: THREE.Vector3; a: THREE.Vector3 }>>();
    for (const m of axial) {
      const ra = uf.find(m.partAId);
      const rb = uf.find(m.partBId);
      if (ra === rb) continue;
      const key = ra < rb ? `${ra}|${rb}` : `${rb}|${ra}`;
      const joint = { p: new THREE.Vector3(...m.point), a: new THREE.Vector3(...m.axis).normalize() };
      const list = byPair.get(key) ?? [];
      if (list.some((j) => !coaxial(j.p, j.a, joint.p, joint.a))) {
        if (wouldMergeGoal(ra, rb)) continue;
        uf.union(ra, rb);
        merged = true;
        break;
      }
      list.push(joint);
      byPair.set(key, list);
    }
  }
  return uf;
}

/**
 * Losslessly collapses hanging dead-end branches (gears, bushes, pins, or even closed loops
 * attached at a single cut-vertex) that contain neither an anchored part nor a goal endpoint.
 * They have zero reason to move relative to their cut-vertex host, reducing moving body count.
 */
function collapseTerminalFreeBranches(
  uf: UnionFind,
  input: ConnectSolveBaseInput,
  terminalPartIds: Iterable<string>
): void {
  const terminals = new Set<string>();
  for (const id of input.anchoredIds) {
    if (input.restPoses.has(id)) terminals.add(uf.find(id));
  }
  for (const id of terminalPartIds) {
    if (input.restPoses.has(id)) terminals.add(uf.find(id));
  }
  if (terminals.size === 0) return;

  const adj = new Map<string, Set<string>>();
  const ensure = (r: string) => {
    let s = adj.get(r);
    if (!s) {
      s = new Set();
      adj.set(r, s);
    }
    return s;
  };
  for (const m of input.mates) {
    if (m.joint === 'gear' || !m.point) continue;
    if (!input.restPoses.has(m.partAId) || !input.restPoses.has(m.partBId)) continue;
    const ra = uf.find(m.partAId);
    const rb = uf.find(m.partBId);
    if (ra === rb) continue;
    ensure(ra).add(rb);
    ensure(rb).add(ra);
  }

  const visited = new Set<string>();
  const disc = new Map<string, number>();
  const low = new Map<string, number>();
  let timer = 0;

  const dfs = (u: string, parent: string | null): { hasTerminal: boolean; nodes: string[] } => {
    visited.add(u);
    const d = timer++;
    disc.set(u, d);
    low.set(u, d);
    let hasTerminal = terminals.has(u);
    const nodes: string[] = [u];

    for (const v of adj.get(u) ?? []) {
      if (v === parent) continue;
      if (!visited.has(v)) {
        const child = dfs(v, u);
        low.set(u, Math.min(low.get(u)!, low.get(v)!));
        if (low.get(v)! >= disc.get(u)! && !child.hasTerminal) {
          for (const w of child.nodes) uf.union(w, u);
        } else if (child.hasTerminal) {
          hasTerminal = true;
        }
        for (const w of child.nodes) nodes.push(w);
      } else {
        low.set(u, Math.min(low.get(u)!, disc.get(v)!));
      }
    }

    return { hasTerminal, nodes };
  };

  for (const start of terminals) {
    if (!visited.has(start) && adj.has(start)) {
      dfs(start, null);
    }
  }
}

const tmpP = new THREE.Vector3();
const tmpQ = new THREE.Vector3();
const tmpAxA = new THREE.Vector3();
const tmpAxB = new THREE.Vector3();
const tmpU = new THREE.Vector3();
const tmpV = new THREE.Vector3();
const tmpW = new THREE.Vector3();
const tmpD = new THREE.Vector3();

function bodyPoint(b: Body, rest: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
  return out.copy(rest).sub(b.centre).applyQuaternion(b.rot).add(b.centre).add(b.trans);
}

/** Writes the weighted residual rows of one constraint; returns its unweighted joint separation. */
const tmpQuatErr = new THREE.Quaternion();

function evaluate(c: Constraint, softScale: number, out: Float64Array, offset: number): number {
  if (c.kind === 'pose') {
    bodyPoint(c.a, c.pA, tmpP);
    out[offset] = W_DRAG * (tmpP.x - c.pB.x);
    out[offset + 1] = W_DRAG * (tmpP.y - c.pB.y);
    out[offset + 2] = W_DRAG * (tmpP.z - c.pB.z);
    if (c.targetDeltaRot) {
      tmpQuatErr.copy(c.a.rot).invert().premultiply(c.targetDeltaRot);
      const sin = Math.hypot(tmpQuatErr.x, tmpQuatErr.y, tmpQuatErr.z);
      const scale =
        sin > 1e-12
          ? (2 * Math.atan2(sin, Math.abs(tmpQuatErr.w)) * Math.sign(tmpQuatErr.w || 1)) / sin
          : 0;
      out[offset + 3] = W_DRAG * 0.5 * tmpQuatErr.x * scale;
      out[offset + 4] = W_DRAG * 0.5 * tmpQuatErr.y * scale;
      out[offset + 5] = W_DRAG * 0.5 * tmpQuatErr.z * scale;
    } else {
      out[offset + 3] = 0;
      out[offset + 4] = 0;
      out[offset + 5] = 0;
    }
    return 0;
  }

  tmpAxA.copy(c.axA).applyQuaternion(c.a.rot);
  tmpAxB.copy(c.axB).applyQuaternion(c.b.rot);
  tmpU.copy(c.uA).applyQuaternion(c.a.rot);
  tmpV.copy(c.vA).applyQuaternion(c.a.rot);

  let k = offset;

  if (c.kind === 'angle') {
    const target = c.targetAngleRad ?? 0;
    const su = tmpAxB.dot(tmpU);
    const sv = tmpAxB.dot(tmpV);
    const dot = Math.max(-1, Math.min(1, tmpAxA.dot(tmpAxB)));
    if (target <= 1e-4) {
      out[k++] = W_HARD * 0.5 * su;
      out[k++] = W_HARD * 0.5 * sv;
      out[k++] = dot < 0 ? W_HARD * 0.5 * (1 - dot) : 0;
      return 0.5 * Math.atan2(Math.hypot(su, sv), dot);
    }
    if (target >= Math.PI - 1e-4) {
      out[k++] = W_HARD * 0.5 * su;
      out[k++] = W_HARD * 0.5 * sv;
      out[k++] = dot > 0 ? W_HARD * 0.5 * (1 + dot) : 0;
      return 0.5 * Math.abs(Math.PI - Math.atan2(Math.hypot(su, sv), dot));
    }
    const angle = Math.atan2(Math.hypot(su, sv), dot);
    const err = angle - target;
    out[k++] = W_HARD * 0.5 * err;
    return 0.5 * Math.abs(err);
  }

  bodyPoint(c.a, c.pA, tmpP);
  bodyPoint(c.b, c.pB, tmpQ);
  tmpD.subVectors(tmpQ, tmpP);

  if (c.kind === 'distance') {
    const err = tmpD.length() - (c.targetDistance ?? 0);
    out[k++] = W_HARD * err;
    return Math.abs(err);
  }

  let separation: number;
  const tol = c.tolerance && c.tolerance > 0 ? c.tolerance : 0;

  if (c.sliding) {
    const du = tmpD.dot(tmpU);
    const dv = tmpD.dot(tmpV);
    const axial = tmpD.dot(tmpAxA);
    if (tol > 0) {
      const perpMag = Math.hypot(du, dv);
      const excessScale = perpMag > tol ? (W_HARD * (perpMag - tol)) / perpMag : 0;
      const factor = softScale * W_TOL_SOFT + excessScale;
      out[k++] = factor * du;
      out[k++] = factor * dv;
    } else {
      out[k++] = W_HARD * du;
      out[k++] = W_HARD * dv;
    }
    const lo = c.slide?.min ?? -Infinity;
    const hi = c.slide?.max ?? Infinity;
    const excess = axial > hi ? axial - hi : axial < lo ? axial - lo : 0;
    out[k++] = W_LIMIT * excess;
    const hold = c.kind === 'goal' ? W_GOAL_DEPTH : W_SLIDE_FRICTION;
    out[k++] = c.friction ? softScale * hold * (axial - c.slideRest) : 0;
    separation = Math.hypot(du, dv, excess);
  } else {
    const mag = tmpD.length();
    if (tol > 0) {
      const excessScale = mag > tol ? (W_HARD * (mag - tol)) / mag : 0;
      const factor = softScale * W_TOL_SOFT + excessScale;
      out[k++] = factor * tmpD.x;
      out[k++] = factor * tmpD.y;
      out[k++] = factor * tmpD.z;
    } else {
      out[k++] = W_HARD * tmpD.x;
      out[k++] = W_HARD * tmpD.y;
      out[k++] = W_HARD * tmpD.z;
    }
    separation = mag;
  }

  if (c.alignAxes) {
    const su = tmpAxB.dot(tmpU);
    const sv = tmpAxB.dot(tmpV);
    if (tol > 0) {
      const sinMag = Math.hypot(su, sv);
      const angTol = Math.min(0.12, tol * 0.5);
      const excessScale = sinMag > angTol ? (W_HARD * (sinMag - angTol)) / sinMag : 0;
      const factor = softScale * W_TOL_SOFT + excessScale;
      out[k++] = factor * su;
      out[k++] = factor * sv;
    } else {
      out[k++] = W_HARD * su;
      out[k++] = W_HARD * sv;
    }
    // Half a stud of lever arm turns the misalignment angle into a comparable length
    separation = Math.max(separation, 0.5 * Math.hypot(su, sv));
  }

  if (c.lockRoll) {
    tmpW.copy(c.uB).applyQuaternion(c.b.rot);
    const roll = tmpW.dot(tmpV);
    if (tol > 0) {
      const angTol = Math.min(0.12, tol * 0.5);
      const absRoll = Math.abs(roll);
      const excessRoll = absRoll > angTol ? (absRoll - angTol) * Math.sign(roll) : 0;
      out[k++] = softScale * W_TOL_SOFT * roll + W_HARD * excessRoll;
      separation = Math.max(separation, 0.5 * absRoll);
    } else {
      out[k++] = W_HARD * roll;
    }
  }

  if (c.swingLimit !== undefined) {
    const su = tmpAxB.dot(tmpU);
    const sv = tmpAxB.dot(tmpV);
    const sin = Math.hypot(su, sv);
    const angle = Math.atan2(sin, tmpAxA.dot(tmpAxB));
    out[k++] = softScale * W_SWING_NEUTRAL * su;
    out[k++] = softScale * W_SWING_NEUTRAL * sv;
    out[k++] = W_LIMIT * Math.max(0, angle - c.swingLimit);
  }

  return separation;
}

/** Six rows that softly hold a body at its rest pose (translation, then rotation vector). */
function evaluateStay(b: Body, softScale: number, out: Float64Array, offset: number): void {
  const w = softScale * W_STAY * Math.sqrt(Math.min(b.memberCount, 25));
  out[offset] = w * b.trans.x;
  out[offset + 1] = w * b.trans.y;
  out[offset + 2] = w * b.trans.z;
  const sin = Math.hypot(b.rot.x, b.rot.y, b.rot.z);
  const scale = sin > 1e-12 ? (2 * Math.atan2(sin, Math.abs(b.rot.w)) * Math.sign(b.rot.w || 1)) / sin : 0;
  out[offset + 3] = w * b.rot.x * scale;
  out[offset + 4] = w * b.rot.y * scale;
  out[offset + 5] = w * b.rot.z * scale;
}

function rowsOf(c: Omit<Constraint, 'rows'>): number {
  if (c.kind === 'angle') {
    const target = c.targetAngleRad ?? 0;
    return target <= 1e-4 || target >= Math.PI - 1e-4 ? 3 : 1;
  }
  if (c.kind === 'distance') return 1;
  if (c.kind === 'pose') return 6;
  return (c.sliding ? 4 : 3) + (c.alignAxes ? 2 : 0) + (c.lockRoll ? 1 : 0) + (c.swingLimit !== undefined ? 3 : 0);
}

/** Solves `A x = b` for a symmetric positive-definite matrix in place; false when it is not SPD. */
function choleskySolve(A: Float64Array, b: Float64Array, n: number): boolean {
  for (let j = 0; j < n; j++) {
    let d = A[j * n + j];
    for (let k = 0; k < j; k++) d -= A[j * n + k] * A[j * n + k];
    if (!(d > 1e-14)) return false;
    d = Math.sqrt(d);
    A[j * n + j] = d;
    for (let i = j + 1; i < n; i++) {
      let s = A[i * n + j];
      for (let k = 0; k < j; k++) s -= A[i * n + k] * A[j * n + k];
      A[i * n + j] = s / d;
    }
  }
  for (let i = 0; i < n; i++) {
    let s = b[i];
    for (let k = 0; k < i; k++) s -= A[i * n + k] * b[k];
    b[i] = s / A[i * n + i];
  }
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i];
    for (let k = i + 1; k < n; k++) s -= A[k * n + i] * b[k];
    b[i] = s / A[i * n + i];
  }
  return true;
}

const AXES = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)];
const stepQuat = new THREE.Quaternion();
const stepVec = new THREE.Vector3();

function applyStep(b: Body, x: Float64Array, scale: number): void {
  const s = b.slot;
  b.trans.x += x[s] * scale;
  b.trans.y += x[s + 1] * scale;
  b.trans.z += x[s + 2] * scale;
  stepVec.set(x[s + 3], x[s + 4], x[s + 5]).multiplyScalar(scale);
  const angle = stepVec.length();
  if (angle > 1e-12) {
    stepQuat.setFromAxisAngle(stepVec.divideScalar(angle), angle);
    b.rot.premultiply(stepQuat).normalize();
  }
}

function buildConnectConstraint(
  goal: ConnectGoal,
  restPoses: Map<string, RestPose>,
  bodyOf: (id: string) => Body | undefined
): Omit<Constraint, 'rows'> | null {
  const goalA = bodyOf(goal.partAId);
  const goalB = bodyOf(goal.partBId);
  if (!goalA || !goalB) return null;
  const rA = restPoses.get(goal.partAId)!;
  const rB = restPoses.get(goal.partBId)!;
  const qA = new THREE.Quaternion(...rA.quaternion);
  const qB = new THREE.Quaternion(...rB.quaternion);
  const axA = goal.localAxisA.clone().applyQuaternion(qA).normalize();
  const u = perpendicularTo(axA);
  return {
    kind: 'goal',
    a: goalA,
    b: goalB,
    pA: goal.localA.clone().applyQuaternion(qA).add(new THREE.Vector3(...rA.position)),
    pB: goal.localB.clone().applyQuaternion(qB).add(new THREE.Vector3(...rB.position)),
    axA,
    axB: goal.localAxisB.clone().applyQuaternion(qB).normalize(),
    uA: u,
    vA: new THREE.Vector3().crossVectors(axA, u),
    uB: u.clone(),
    alignAxes: goal.alignAxes,
    lockRoll: false,
    sliding: Boolean(goal.slide) && goal.alignAxes,
    slide: goal.slide,
    slideRest: goal.slide?.preferred ?? 0,
    friction: goal.slide?.preferred !== undefined,
    swingLimit: undefined,
  };
}

/**
 * Solves the connection goal. Returns null when the mechanism has more moving bodies than
 * `maxBodies` (the caller then uses its own fallback).
 */
export function solveConnectGoal(input: ConnectSolveInput): ConnectSolveResult | null {
  return solveWithGoals(
    input,
    (bodyOf) => {
      const c = buildConnectConstraint(input.goal, input.restPoses, bodyOf);
      return c ? [c] : null;
    },
    [[input.goal.partAId, input.goal.partBId]]
  );
}

/**
 * Solves multiple connection goals simultaneously while keeping existing joints assembled
 * (within `jointTolerance` if specified) and anchored parts stationary.
 */
export function solveMultiConnectGoals(input: MultiConnectSolveInput): ConnectSolveResult | null {
  if (input.goals.length === 0) return null;
  const goalPairs = input.goals.map((g): [string, string] => [g.partAId, g.partBId]);
  return solveWithGoals(
    input,
    (bodyOf) => {
      const built: Omit<Constraint, 'rows'>[] = [];
      for (const goal of input.goals) {
        const c = buildConnectConstraint(goal, input.restPoses, bodyOf);
        if (!c) return null;
        built.push(c);
      }
      return built;
    },
    goalPairs
  );
}

/**
 * Solves a relative geometric constraint (angle, distance, or coaxial) between two parts
 * while keeping all existing joints assembled and anchored parts stationary.
 */
export function solveRelativeGoal(input: RelativeSolveInput): ConnectSolveResult | null {
  const goalPairs: Array<[string, string]> | undefined =
    input.goal.kind === 'pose' ? undefined : [[input.goal.partAId, input.goal.partBId]];
  const terminalIds = input.goal.kind === 'pose' ? [input.goal.partId] : undefined;
  return solveWithGoals(
    input,
    (bodyOf) => {
      const { goal, restPoses } = input;

      if (goal.kind === 'pose') {
        const body = bodyOf(goal.partId);
        if (!body || body.slot < 0) return null;
        const r = restPoses.get(goal.partId)!;
        const qRest = new THREE.Quaternion(...r.quaternion);
        const targetDeltaRot = goal.targetQuaternion.clone().multiply(qRest.clone().invert()).normalize();
        return [
          {
            kind: 'pose',
            a: body,
            b: body,
            pA: new THREE.Vector3(...r.position),
            pB: goal.targetPosition.clone(),
            axA: new THREE.Vector3(1, 0, 0),
            axB: new THREE.Vector3(1, 0, 0),
            uA: new THREE.Vector3(0, 1, 0),
            vA: new THREE.Vector3(0, 0, 1),
            uB: new THREE.Vector3(0, 1, 0),
            alignAxes: false,
            lockRoll: false,
            sliding: false,
            slideRest: 0,
            friction: false,
            targetDeltaRot,
          },
        ];
      }

      const goalA = bodyOf(goal.partAId);
      const goalB = bodyOf(goal.partBId);
      if (!goalA || !goalB || goalA === goalB) return null;
      const rA = restPoses.get(goal.partAId)!;
      const rB = restPoses.get(goal.partBId)!;
      const qA = new THREE.Quaternion(...rA.quaternion);
      const qB = new THREE.Quaternion(...rB.quaternion);

      if (goal.kind === 'angle') {
        const axA = goal.localAxisA.clone().applyQuaternion(qA).normalize();
        const u = perpendicularTo(axA);
        return [
          {
            kind: 'angle',
            a: goalA,
            b: goalB,
            pA: new THREE.Vector3(),
            pB: new THREE.Vector3(),
            axA,
            axB: goal.localAxisB.clone().applyQuaternion(qB).normalize(),
            uA: u,
            vA: new THREE.Vector3().crossVectors(axA, u),
            uB: u.clone(),
            alignAxes: false,
            lockRoll: false,
            sliding: false,
            slideRest: 0,
            friction: false,
            targetAngleRad: Math.max(0, Math.min(Math.PI, goal.targetAngleRad)),
          },
        ];
      }

      if (goal.kind === 'distance') {
        return [
          {
            kind: 'distance',
            a: goalA,
            b: goalB,
            pA: goal.localA.clone().applyQuaternion(qA).add(new THREE.Vector3(...rA.position)),
            pB: goal.localB.clone().applyQuaternion(qB).add(new THREE.Vector3(...rB.position)),
            axA: new THREE.Vector3(1, 0, 0),
            axB: new THREE.Vector3(1, 0, 0),
            uA: new THREE.Vector3(0, 1, 0),
            vA: new THREE.Vector3(0, 0, 1),
            uB: new THREE.Vector3(0, 1, 0),
            alignAxes: false,
            lockRoll: false,
            sliding: false,
            slideRest: 0,
            friction: false,
            targetDistance: Math.max(0, goal.targetDistance),
          },
        ];
      }

      // coaxial
      const axA = goal.localAxisA.clone().applyQuaternion(qA).normalize();
      const u = perpendicularTo(axA);
      return [
        {
          kind: 'goal',
          a: goalA,
          b: goalB,
          pA: goal.localA.clone().applyQuaternion(qA).add(new THREE.Vector3(...rA.position)),
          pB: goal.localB.clone().applyQuaternion(qB).add(new THREE.Vector3(...rB.position)),
          axA,
          axB: goal.localAxisB.clone().applyQuaternion(qB).normalize(),
          uA: u,
          vA: new THREE.Vector3().crossVectors(axA, u),
          uB: u.clone(),
          alignAxes: true,
          lockRoll: false,
          sliding: true,
          slideRest: 0,
          friction: false,
        },
      ];
    },
    goalPairs,
    terminalIds
  );
}

function solveWithGoals(
  input: ConnectSolveBaseInput,
  buildGoals: (bodyOf: (id: string) => Body | undefined) => Array<Omit<Constraint, 'rows'>> | null,
  goalPairs?: Array<[string, string]>,
  extraTerminalIds?: string[]
): ConnectSolveResult | null {
  const { restPoses } = input;
  const uf = groupRigidBodies(input, goalPairs);

  const terminalIds: string[] = [];
  if (goalPairs) {
    for (const [a, b] of goalPairs) {
      terminalIds.push(a, b);
    }
  }
  if (extraTerminalIds) terminalIds.push(...extraTerminalIds);
  collapseTerminalFreeBranches(uf, input, terminalIds);

  // ── Bodies ────────────────────────────────────────────────────────────────────────────
  const anchoredRoots = new Set<string>();
  for (const id of input.anchoredIds) if (restPoses.has(id)) anchoredRoots.add(uf.find(id));

  const bodyByRoot = new Map<string, Body>();
  const membersByRoot = new Map<string, string[]>();
  for (const id of restPoses.keys()) {
    const root = uf.find(id);
    membersByRoot.set(root, [...(membersByRoot.get(root) ?? []), id]);
  }
  let slots = 0;
  for (const [root, members] of membersByRoot) {
    const centre = new THREE.Vector3();
    for (const id of members) centre.add(new THREE.Vector3(...restPoses.get(id)!.position));
    centre.divideScalar(members.length);
    const isAnchored = anchoredRoots.has(root);
    bodyByRoot.set(root, {
      index: bodyByRoot.size,
      slot: isAnchored ? -1 : slots,
      memberCount: members.length,
      centre,
      rot: new THREE.Quaternion(),
      trans: new THREE.Vector3(),
    });
    if (!isAnchored) slots += 6;
  }
  const bodyOf = (partId: string): Body | undefined =>
    restPoses.has(partId) ? bodyByRoot.get(uf.find(partId)) : undefined;

  const movingBodies = Array.from(bodyByRoot.values()).filter((b) => b.slot >= 0);
  if (movingBodies.length > (input.maxBodies ?? 100)) return null;
  const n = slots;

  // ── Constraints ───────────────────────────────────────────────────────────────────────
  const constraints: Constraint[] = [];
  const push = (c: Omit<Constraint, 'rows'>) => constraints.push({ ...c, rows: rowsOf(c) });
  const mateTolerance =
    input.jointTolerance && input.jointTolerance > 0 ? input.jointTolerance : undefined;

  for (const m of input.mates) {
    if (m.joint === 'gear' || !m.point) continue;
    const a = bodyOf(m.partAId);
    const b = bodyOf(m.partBId);
    if (!a || !b || a === b) continue;
    const p = new THREE.Vector3(...m.point);
    const axis = new THREE.Vector3(...(m.axis ?? [0, 1, 0]));
    if (axis.lengthSq() < 1e-10) axis.set(0, 1, 0);
    axis.normalize();
    const u = perpendicularTo(axis);
    const v = new THREE.Vector3().crossVectors(axis, u);
    const spherical = m.joint === 'spherical';
    const sliding = !spherical && (m.joint === 'cylindrical' || m.joint === 'prismatic' || Boolean(m.freeSlide));
    push({
      kind: m.joint,
      a,
      b,
      pA: p,
      pB: p.clone(),
      axA: axis,
      axB: axis.clone(),
      uA: u,
      vA: v,
      uB: u.clone(),
      alignAxes: !spherical,
      lockRoll: m.joint === 'prismatic',
      sliding,
      slide: sliding ? input.slideLimits?.get(m.id) : undefined,
      slideRest: 0,
      friction: sliding && !m.freeSlide,
      swingLimit: spherical ? input.swingLimits?.get(m.id) : undefined,
      ...(mateTolerance !== undefined ? { tolerance: mateTolerance } : {}),
    });
  }

  const builtGoals = buildGoals(bodyOf);
  if (!builtGoals || builtGoals.length === 0) return null;
  for (const builtGoal of builtGoals) push(builtGoal);

  const offsets: number[] = [];
  let m = 0;
  for (const c of constraints) {
    offsets.push(m);
    m += c.rows;
  }
  // One block of stay-put rows per moving body, after the joint rows
  const stayBase = m;
  m += n;
  const incident = new Map<Body, number[]>();
  constraints.forEach((c, i) => {
    const bodies = c.a === c.b ? [c.a] : [c.a, c.b];
    for (const b of bodies) {
      if (b.slot < 0) continue;
      incident.set(b, [...(incident.get(b) ?? []), i]);
    }
  });

  // ── Levenberg-Marquardt ───────────────────────────────────────────────────────────────
  const r = new Float64Array(m);
  const rTrial = new Float64Array(m);
  const scratch = new Float64Array(16);
  const J = new Float64Array(m * n);
  const A = new Float64Array(n * n);
  const g = new Float64Array(n);
  const step = new Float64Array(n);
  const nonZero = new Int32Array(n);
  const EPS = 1e-6;

  const evalAll = (
    softScale: number,
    out: Float64Array
  ): { cost: number; separation: number; goalResidual: number; mateResidual: number } => {
    let cost = 0;
    let separation = 0;
    let goalResidual = 0;
    let mateResidual = 0;
    for (let i = 0; i < constraints.length; i++) {
      const c = constraints[i];
      const sep = evaluate(c, softScale, out, offsets[i]);
      if (sep > separation) separation = sep;
      const isGoal =
        c.kind === 'goal' || c.kind === 'angle' || c.kind === 'distance' || c.kind === 'pose';
      if (isGoal) {
        if (sep > goalResidual) goalResidual = sep;
      } else if (sep > mateResidual) {
        mateResidual = sep;
      }
    }
    for (const b of movingBodies) evaluateStay(b, softScale, out, stayBase + b.slot);
    for (let i = 0; i < m; i++) cost += out[i] * out[i];
    return { cost, separation, goalResidual, mateResidual };
  };

  const saved = movingBodies.map(() => ({ rot: new THREE.Quaternion(), trans: new THREE.Vector3() }));
  const save = () => movingBodies.forEach((b, i) => (saved[i].rot.copy(b.rot), saved[i].trans.copy(b.trans)));
  const restore = () => movingBodies.forEach((b, i) => (b.rot.copy(saved[i].rot), b.trans.copy(saved[i].trans)));

  let iterations = 0;
  if (n > 0) {
    // Phase 1 settles on the preferred pose (straight drive joints, unslid axles); phase 2 drops
    // the preferences so the joints themselves close exactly.
    for (const phase of [{ soft: 1, maxIter: 80 }, { soft: 0.02, maxIter: 30 }]) {
      let lambda = 1e-2;
      let { cost } = evalAll(phase.soft, r);
      for (let iter = 0; iter < phase.maxIter; iter++) {
        iterations++;

        // Numerical Jacobian: each body only affects the constraints it takes part in
        J.fill(0);
        for (const b of movingBodies) {
          const rows = incident.get(b) ?? [];
          for (let d = 0; d < 6; d++) {
            const rot0 = b.rot.clone();
            const trans0 = b.trans.clone();
            if (d < 3) b.trans.addScaledVector(AXES[d], EPS);
            else b.rot.premultiply(stepQuat.setFromAxisAngle(AXES[d - 3], EPS)).normalize();
            for (const ci of rows) {
              const c = constraints[ci];
              evaluate(c, phase.soft, scratch, 0);
              const off = offsets[ci];
              for (let k = 0; k < c.rows; k++) {
                J[(off + k) * n + b.slot + d] = (scratch[k] - r[off + k]) / EPS;
              }
            }
            evaluateStay(b, phase.soft, scratch, 0);
            for (let k = 0; k < 6; k++) {
              const row = stayBase + b.slot + k;
              J[row * n + b.slot + d] = (scratch[k] - r[row]) / EPS;
            }
            b.rot.copy(rot0);
            b.trans.copy(trans0);
          }
        }

        // Normal equations
        A.fill(0);
        g.fill(0);
        // Each row touches at most two bodies, so only its few non-zero columns are combined
        for (let row = 0; row < m; row++) {
          const base = row * n;
          const rv = r[row];
          let count = 0;
          for (let i = 0; i < n; i++) {
            if (J[base + i] !== 0) nonZero[count++] = i;
          }
          for (let a = 0; a < count; a++) {
            const i = nonZero[a];
            const ji = J[base + i];
            g[i] += ji * rv;
            for (let b = a; b < count; b++) {
              const j = nonZero[b];
              A[i * n + j] += ji * J[base + j];
            }
          }
        }
        for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) A[i * n + j] = A[j * n + i];

        let improved = false;
        let stepNorm = 0;
        for (let attempt = 0; attempt < 8 && !improved; attempt++) {
          const M = A.slice();
          for (let i = 0; i < n; i++) {
            M[i * n + i] += lambda * (A[i * n + i] + 1e-3);
            step[i] = -g[i];
          }
          if (!choleskySolve(M, step, n)) {
            lambda *= 10;
            continue;
          }
          // Trust region: no body turns or travels too far in one step
          let scale = 1;
          for (const b of movingBodies) {
            const t = Math.hypot(step[b.slot], step[b.slot + 1], step[b.slot + 2]);
            const w = Math.hypot(step[b.slot + 3], step[b.slot + 4], step[b.slot + 5]);
            scale = Math.min(scale, MAX_TRANSLATION_STEP / Math.max(t, 1e-12), MAX_ROTATION_STEP / Math.max(w, 1e-12));
          }
          save();
          for (const b of movingBodies) applyStep(b, step, scale);
          const trial = evalAll(phase.soft, rTrial);
          if (trial.cost < cost) {
            cost = trial.cost;
            r.set(rTrial);
            lambda = Math.max(lambda / 3, 1e-7);
            improved = true;
            stepNorm = 0;
            for (let i = 0; i < n; i++) stepNorm = Math.max(stepNorm, Math.abs(step[i] * scale));
          } else {
            restore();
            lambda *= 4;
          }
        }
        if (!improved || stepNorm < 1e-7) break;
      }
    }
  }
  const finalEval = evalAll(0, rTrial);

  // ── Part poses ────────────────────────────────────────────────────────────────────────
  const poses = new Map<string, BodyPose>();
  for (const [root, members] of membersByRoot) {
    const b = bodyByRoot.get(root)!;
    if (b.slot < 0) continue;
    for (const id of members) {
      const rest = restPoses.get(id)!;
      poses.set(id, {
        position: bodyPoint(b, new THREE.Vector3(...rest.position), new THREE.Vector3()),
        quaternion: b.rot.clone().multiply(new THREE.Quaternion(...rest.quaternion)).normalize(),
      });
    }
  }

  return {
    poses,
    residual: finalEval.separation,
    goalResidual: finalEval.goalResidual,
    mateResidual: finalEval.mateResidual,
    iterations,
    bodyCount: movingBodies.length,
  };
}
