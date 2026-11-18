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
}

export interface ConnectSolveInput extends ConnectSolveBaseInput {
  goal: ConnectGoal;
}

export interface RelativeSolveInput extends ConnectSolveBaseInput {
  goal: RelativeGoal;
}

export interface ConnectSolveResult {
  /** Solved pose of every part that is not anchored. */
  poses: Map<string, BodyPose>;
  /** Largest remaining joint separation in studs (goal included). */
  residual: number;
  iterations: number;
  bodyCount: number;
}

// Weights: hard joint constraints dominate; soft preferences only choose among valid poses.
const W_HARD = 10;
const W_LIMIT = 10;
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
  goalPair?: [string, string]
): UnionFind {
  const uf = new UnionFind();
  const anchored = Array.from(input.anchoredIds).filter((id) => input.restPoses.has(id));
  for (let i = 1; i < anchored.length; i++) uf.union(anchored[0], anchored[i]);

  // Keyed prismatic mates (`axle_shaft <-> axle_bore` without `freeSlide`) lock a subassembly
  // together on its axle, unless the current goal moves two parts within that same prismatic cluster.
  const prismaticMates = input.mates.filter((m) => m.joint === 'prismatic' && !m.freeSlide);
  const prismaticUf = new UnionFind();
  for (const m of prismaticMates) prismaticUf.union(m.partAId, m.partBId);
  const excludedPrismaticCluster =
    goalPair &&
    goalPair[0] !== goalPair[1] &&
    prismaticUf.find(goalPair[0]) === prismaticUf.find(goalPair[1])
      ? prismaticUf.find(goalPair[0])
      : null;
  for (const m of prismaticMates) {
    if (excludedPrismaticCluster && prismaticUf.find(m.partAId) === excludedPrismaticCluster) {
      continue;
    }
    uf.union(m.partAId, m.partBId);
  }

  const axial = input.mates.filter(
    (m) => (m.joint === 'revolute' || m.joint === 'cylindrical' || m.joint === 'prismatic') && m.point && m.axis
  );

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
      const host = hosts.find((h) => input.anchoredIds.has(h)) ?? hosts[0];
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

  if (c.sliding) {
    const axial = tmpD.dot(tmpAxA);
    out[k++] = W_HARD * tmpD.dot(tmpU);
    out[k++] = W_HARD * tmpD.dot(tmpV);
    const lo = c.slide?.min ?? -Infinity;
    const hi = c.slide?.max ?? Infinity;
    const excess = axial > hi ? axial - hi : axial < lo ? axial - lo : 0;
    out[k++] = W_LIMIT * excess;
    const hold = c.kind === 'goal' ? W_GOAL_DEPTH : W_SLIDE_FRICTION;
    out[k++] = c.friction ? softScale * hold * (axial - c.slideRest) : 0;
    separation = Math.hypot(tmpD.dot(tmpU), tmpD.dot(tmpV), excess);
  } else {
    out[k++] = W_HARD * tmpD.x;
    out[k++] = W_HARD * tmpD.y;
    out[k++] = W_HARD * tmpD.z;
    separation = tmpD.length();
  }

  if (c.alignAxes) {
    const su = tmpAxB.dot(tmpU);
    const sv = tmpAxB.dot(tmpV);
    out[k++] = W_HARD * su;
    out[k++] = W_HARD * sv;
    // Half a stud of lever arm turns the misalignment angle into a comparable length
    separation = Math.max(separation, 0.5 * Math.hypot(su, sv));
  }

  if (c.lockRoll) {
    tmpW.copy(c.uB).applyQuaternion(c.b.rot);
    out[k++] = W_HARD * tmpW.dot(tmpV);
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
  const w = softScale * W_STAY;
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

/**
 * Solves the connection goal. Returns null when the mechanism has more moving bodies than
 * `maxBodies` (the caller then uses its own fallback).
 */
export function solveConnectGoal(input: ConnectSolveInput): ConnectSolveResult | null {
  return solveWithGoal(
    input,
    (bodyOf) => {
      const { goal, restPoses } = input;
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
    },
    [input.goal.partAId, input.goal.partBId]
  );
}

/**
 * Solves a relative geometric constraint (angle, distance, or coaxial) between two parts
 * while keeping all existing joints assembled and anchored parts stationary.
 */
export function solveRelativeGoal(input: RelativeSolveInput): ConnectSolveResult | null {
  const goalPair: [string, string] | undefined =
    input.goal.kind === 'pose' ? undefined : [input.goal.partAId, input.goal.partBId];
  return solveWithGoal(
    input,
    (bodyOf) => {
      const { goal, restPoses } = input;

      if (goal.kind === 'pose') {
        const body = bodyOf(goal.partId);
        if (!body || body.slot < 0) return null;
        const r = restPoses.get(goal.partId)!;
        const qRest = new THREE.Quaternion(...r.quaternion);
        const targetDeltaRot = goal.targetQuaternion.clone().multiply(qRest.clone().invert()).normalize();
        return {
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
        };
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
        return {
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
        };
      }

      if (goal.kind === 'distance') {
        return {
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
        };
      }

      // coaxial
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
        alignAxes: true,
        lockRoll: false,
        sliding: true,
        slideRest: 0,
        friction: false,
      };
    },
    goalPair
  );
}

function solveWithGoal(
  input: ConnectSolveBaseInput,
  buildGoal: (bodyOf: (id: string) => Body | undefined) => Omit<Constraint, 'rows'> | null,
  goalPair?: [string, string]
): ConnectSolveResult | null {
  const { restPoses } = input;
  const uf = groupRigidBodies(input, goalPair);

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
      centre,
      rot: new THREE.Quaternion(),
      trans: new THREE.Vector3(),
    });
    if (!isAnchored) slots += 6;
  }
  const bodyOf = (partId: string): Body | undefined =>
    restPoses.has(partId) ? bodyByRoot.get(uf.find(partId)) : undefined;

  const movingBodies = Array.from(bodyByRoot.values()).filter((b) => b.slot >= 0);
  if (movingBodies.length > (input.maxBodies ?? 60)) return null;
  const n = slots;

  // ── Constraints ───────────────────────────────────────────────────────────────────────
  const constraints: Constraint[] = [];
  const push = (c: Omit<Constraint, 'rows'>) => constraints.push({ ...c, rows: rowsOf(c) });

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
    });
  }

  const builtGoal = buildGoal(bodyOf);
  if (!builtGoal) return null;
  push(builtGoal);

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
    for (const b of [c.a, c.b]) {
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

  const evalAll = (softScale: number, out: Float64Array): { cost: number; separation: number } => {
    let cost = 0;
    let separation = 0;
    for (let i = 0; i < constraints.length; i++) {
      const sep = evaluate(constraints[i], softScale, out, offsets[i]);
      if (sep > separation) separation = sep;
    }
    for (const b of movingBodies) evaluateStay(b, softScale, out, stayBase + b.slot);
    for (let i = 0; i < m; i++) cost += out[i] * out[i];
    return { cost, separation };
  };

  const saved = movingBodies.map(() => ({ rot: new THREE.Quaternion(), trans: new THREE.Vector3() }));
  const save = () => movingBodies.forEach((b, i) => (saved[i].rot.copy(b.rot), saved[i].trans.copy(b.trans)));
  const restore = () => movingBodies.forEach((b, i) => (b.rot.copy(saved[i].rot), b.trans.copy(saved[i].trans)));

  let iterations = 0;
  let separation = 0;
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
    separation = evalAll(0, rTrial).separation;
  }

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

  return { poses, residual: separation, iterations, bodyCount: movingBodies.length };
}
