/**
 * Exact finite-displacement continuation solver on SE(3)^N for closed-loop rigid-body mechanisms.
 *
 * Replaces 1st-order rest-pose twist extrapolation + part-level PBD on mechanisms that contain
 * closed kinematic loops (4-bars, universal/Cardan joints, Ackermann linkages). Because each rigid
 * body discovered by mobility analysis moves strictly as a single rigid frame, internal tearing
 * within a rigid body is identically zero, and RK2 midpoint prediction + Gauss-Newton correction
 * with adaptive step-halving tracks nonlinear motions accurately up to physical toggle limits.
 */
import * as THREE from 'three';
import type { Quat, Vec3 } from '../core/types';
import type {
  KinematicComponentSpec,
  KinematicDriverSpec,
  KinematicJointSpec,
} from './mobility';

const WORM_ADVANCE_PER_RADIAN = 0.0625;
const MAX_NONLINEAR_BODIES = 256;
const MAX_SUBSTEP_ROT = (10 * Math.PI) / 180;
const MAX_SUBSTEP_SCREW_ROT = (30 * Math.PI) / 180;
const MAX_SUBSTEP_SLIDE = 0.35;
const MAX_HALVINGS = 4;
const MAX_CORRECTOR_ITERS = 6;
const POS_TOL = 0.03;
const ANG_TOL = 0.035;
const CACHE_BUCKET_LIMIT = 96;
const CHECKPOINT_ROT_SPACING = (25 * Math.PI) / 180;
const CHECKPOINT_SLIDE_SPACING = 0.75;

export interface RigidBodySolveResult {
  partPoses: Map<string, { position: THREE.Vector3; quaternion: THREE.Quaternion }>;
  feasible: boolean;
  maxPosErr: number;
  maxAngErr: number;
}

interface JointCache {
  joint: KinematicJointSpec;
  localPtA: [number, number, number];
  localPtB: [number, number, number];
  localAx: [number, number, number];
  localGearPt: [number, number, number];
  localTangent: [number, number, number];
  localWormAx: [number, number, number] | null;
  localCvAxA: [number, number, number] | null;
  localCvAxB: [number, number, number] | null;
}

interface ActiveContext {
  activeDrivers: KinematicDriverSpec[];
  trackedDrivers: KinematicDriverSpec[];
  activeBodyIds: number[];
  activeBodySet: Set<number>;
  excludedBodySet: Set<number>;
  hasCycle: boolean;
}

interface CachedEntry {
  u: number[];
  state: Float64Array;
}

const trajectoryCache = new WeakMap<KinematicComponentSpec, Map<string, CachedEntry[]>>();

function normalize3(x: number, y: number, z: number): [number, number, number] {
  const l = Math.hypot(x, y, z);
  return l > 1e-12 ? [x / l, y / l, z / l] : [0, 1, 0];
}

function computeExcludedBodySet(
  component: KinematicComponentSpec,
  excludedPartIds?: ReadonlySet<string>
): Set<number> {
  const excludedBodySet = new Set<number>();
  if (excludedPartIds && excludedPartIds.size > 0) {
    for (let bi = 0; bi < component.bodies.length; bi++) {
      const pids = component.bodies[bi].partIds;
      if (pids.length > 0 && pids.every((pid) => excludedPartIds.has(pid))) {
        excludedBodySet.add(bi);
      }
    }
  }
  return excludedBodySet;
}

function isSingleCoaxialCut(
  component: KinematicComponentSpec,
  jd: NonNullable<KinematicDriverSpec['jointDriver']>,
  bodySet: ReadonlySet<number>,
  excludedBodySet: ReadonlySet<number>
): boolean {
  const jdLo = Math.min(jd.bodyA, jd.bodyB);
  const jdHi = Math.max(jd.bodyA, jd.bodyB);
  const jAx = normalize3(jd.axis[0], jd.axis[1], jd.axis[2]);
  for (const j of component.joints) {
    if (excludedBodySet.has(j.bodyA) || excludedBodySet.has(j.bodyB)) continue;
    const inA = bodySet.has(j.bodyA);
    const inB = bodySet.has(j.bodyB);
    if (inA === inB) continue;
    if (j.type === 'gear' || j.type === 'spherical') return false;
    const lo = Math.min(j.bodyA, j.bodyB);
    const hi = Math.max(j.bodyA, j.bodyB);
    const ax = normalize3(j.axis[0], j.axis[1], j.axis[2]);
    const d = Math.abs(ax[0] * jAx[0] + ax[1] * jAx[1] + ax[2] * jAx[2]);
    if (lo !== jdLo || hi !== jdHi || d < 0.999) return false;
  }
  return true;
}

/**
 * Identifies active drivers (such as a turntable base) whose moving body set cuts the
 * grounded frame along a single coaxial hinge and strictly encloses all other active drivers
 * in the component, allowing outer rigid rotation to compose cleanly around inner solves.
 */
export function findRigidCarrierDriverIds(
  component: KinematicComponentSpec,
  values: Record<string, number>,
  excludedPartIds?: ReadonlySet<string>
): Set<string> {
  const result = new Set<string>();
  const excludedBodySet = computeExcludedBodySet(component, excludedPartIds);
  const active = component.drivers.filter((d) => Math.abs(values[`mode-${d.mechanismId}`] ?? 0) > 1e-9);
  if (active.length < 2) return result;

  const activeSets = active.map(
    (d) =>
      new Set(
        d.movingBodyIndices.filter((bi) => !component.bodies[bi].grounded && !excludedBodySet.has(bi))
      )
  );

  for (let i = 0; i < active.length; i++) {
    const d = active[i];
    const jd = d.jointDriver;
    if (!jd || jd.spherical) continue;
    const dSet = activeSets[i];
    if (dSet.size === 0 || dSet.has(jd.bodyA) === dSet.has(jd.bodyB)) continue;
    let enclosesAllOthers = true;
    for (let k = 0; k < active.length; k++) {
      if (k === i) continue;
      if (activeSets[k].size >= dSet.size) {
        enclosesAllOthers = false;
        break;
      }
      for (const bi of activeSets[k]) {
        if (!dSet.has(bi)) {
          enclosesAllOthers = false;
          break;
        }
      }
      if (!enclosesAllOthers) break;
    }
    if (enclosesAllOthers && isSingleCoaxialCut(component, jd, dSet, excludedBodySet)) {
      result.add(`mode-${d.mechanismId}`);
    }
  }
  return result;
}

function buildActiveContext(
  component: KinematicComponentSpec,
  values: Record<string, number>,
  excludedPartIds?: ReadonlySet<string>
): ActiveContext | null {
  const activeDrivers: KinematicDriverSpec[] = [];
  for (const d of component.drivers) {
    const v = values[`mode-${d.mechanismId}`] ?? 0;
    if (Math.abs(v) > 1e-9) activeDrivers.push(d);
  }
  if (activeDrivers.length === 0) return null;

  const excludedBodySet = computeExcludedBodySet(component, excludedPartIds);

  const activeBodySet = new Set<number>();
  for (const d of activeDrivers) {
    for (const bi of d.movingBodyIndices) {
      if (!component.bodies[bi].grounded && !excludedBodySet.has(bi)) {
        activeBodySet.add(bi);
      }
    }
  }
  // Also free any non-grounded telescoping cylinder barrel hinged to a stationary host when its
  // active piston moves linearly (e.g. a perpendicular rocker actuator with sub-threshold initial pitch).
  for (const j of component.joints) {
    if (!j.slideLimits && j.gear?.kind !== 'screw') continue;
    for (const cand of [j.bodyA, j.bodyB]) {
      if (activeBodySet.has(cand) || component.bodies[cand].grounded || excludedBodySet.has(cand)) {
        continue;
      }
      const partner = cand === j.bodyA ? j.bodyB : j.bodyA;
      if (!activeBodySet.has(partner)) continue;
      let hostBody = -1;
      let hingeAx: [number, number, number] | null = null;
      let validHinge = true;
      for (const hj of component.joints) {
        if (hj.type === 'gear') continue;
        if (hj.bodyA !== cand && hj.bodyB !== cand) continue;
        const other = hj.bodyA === cand ? hj.bodyB : hj.bodyA;
        if (activeBodySet.has(other)) continue;
        if (excludedBodySet.has(other) || (hj.type !== 'revolute' && hj.type !== 'cylindrical')) {
          validHinge = false;
          break;
        }
        const ax = normalize3(hj.axis[0], hj.axis[1], hj.axis[2]);
        if (hostBody < 0) {
          hostBody = other;
          hingeAx = ax;
        } else if (
          other !== hostBody ||
          Math.abs(ax[0] * hingeAx![0] + ax[1] * hingeAx![1] + ax[2] * hingeAx![2]) < 0.999
        ) {
          validHinge = false;
          break;
        }
      }
      if (validHinge && hostBody >= 0) activeBodySet.add(cand);
    }
  }
  if (activeBodySet.size === 0 || activeBodySet.size > MAX_NONLINEAR_BODIES) return null;

  // Reverse Cuthill-McKee (RCM) ordering over active bodies minimizes Cholesky bandwidth/fill-in.
  const sortedActive = Array.from(activeBodySet).sort((a, b) => a - b);
  const rcmAdj = new Map<number, number[]>();
  for (const bi of sortedActive) rcmAdj.set(bi, []);
  for (const j of component.joints) {
    if (excludedBodySet.has(j.bodyA) || excludedBodySet.has(j.bodyB)) continue;
    if (activeBodySet.has(j.bodyA) && activeBodySet.has(j.bodyB) && j.bodyA !== j.bodyB) {
      rcmAdj.get(j.bodyA)!.push(j.bodyB);
      rcmAdj.get(j.bodyB)!.push(j.bodyA);
    }
  }
  const rcmSeen = new Set<number>();
  const cmOrder: number[] = [];
  for (const seed of sortedActive) {
    if (rcmSeen.has(seed)) continue;
    const compNodes = [seed];
    rcmSeen.add(seed);
    for (let i = 0; i < compNodes.length; i++) {
      for (const nb of rcmAdj.get(compNodes[i])!) {
        if (!rcmSeen.has(nb)) {
          rcmSeen.add(nb);
          compNodes.push(nb);
        }
      }
    }
    let root = compNodes[0];
    let minDeg = rcmAdj.get(root)!.length;
    for (let i = 1; i < compNodes.length; i++) {
      const c = compNodes[i];
      const d = rcmAdj.get(c)!.length;
      if (d < minDeg || (d === minDeg && c < root)) {
        root = c;
        minDeg = d;
      }
    }
    const bfsVisited = new Set<number>([root]);
    const queue = [root];
    for (let i = 0; i < queue.length; i++) {
      const cur = queue[i];
      cmOrder.push(cur);
      const nbs = rcmAdj
        .get(cur)!
        .filter((nb) => !bfsVisited.has(nb))
        .sort((a, b) => rcmAdj.get(a)!.length - rcmAdj.get(b)!.length || a - b);
      for (const nb of nbs) {
        bfsVisited.add(nb);
        queue.push(nb);
      }
    }
  }
  const activeBodyIds = cmOrder.reverse();

  // Union-Find cycle detection over active bodies, collapsing all stationary bodies to -1
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let root = x;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    let cur = x;
    while (cur !== root) {
      const nxt = parent.get(cur) ?? root;
      parent.set(cur, root);
      cur = nxt;
    }
    return root;
  };
  const union = (a: number, b: number): boolean => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return false;
    parent.set(rb, ra);
    return true;
  };

  const seenEdges = new Set<string>();
  let hasCycle = false;
  for (const j of component.joints) {
    if (j.type === 'gear') continue;
    if (excludedBodySet.has(j.bodyA) || excludedBodySet.has(j.bodyB)) continue;
    const nA = activeBodySet.has(j.bodyA) ? j.bodyA : -1;
    const nB = activeBodySet.has(j.bodyB) ? j.bodyB : -1;
    if (nA === nB) continue;
    const eKey = nA < nB ? `${nA}|${nB}` : `${nB}|${nA}`;
    if (seenEdges.has(eKey)) continue;
    seenEdges.add(eKey);
    if (!union(nA, nB)) {
      hasCycle = true;
      break;
    }
  }

  if (hasCycle && activeDrivers.length === 1 && activeDrivers[0].jointDriver && !activeDrivers[0].jointDriver.spherical) {
    if (isSingleCoaxialCut(component, activeDrivers[0].jointDriver, activeBodySet, excludedBodySet)) {
      hasCycle = false;
    }
  }

  const activeDriverSet = new Set(activeDrivers);
  const trackedDrivers: KinematicDriverSpec[] = [...activeDrivers];
  for (const d of component.drivers) {
    if (activeDriverSet.has(d)) continue;
    if (d.jointDriver) {
      if (excludedBodySet.has(d.jointDriver.bodyA) || excludedBodySet.has(d.jointDriver.bodyB)) continue;
      if (activeBodySet.has(d.jointDriver.bodyA) || activeBodySet.has(d.jointDriver.bodyB)) {
        trackedDrivers.push(d);
      }
    } else if (d.movingBodyIndices.some((bi) => activeBodySet.has(bi))) {
      trackedDrivers.push(d);
    }
  }

  return {
    activeDrivers,
    trackedDrivers,
    activeBodyIds,
    activeBodySet,
    excludedBodySet,
    hasCycle,
  };
}

/**
 * Returns true when the active non-zero modes in `component` form at least one non-gear
 * closed kinematic loop over <= MAX_NONLINEAR_BODIES rigid bodies.
 */
export function needsNonlinearSolve(
  component: KinematicComponentSpec,
  values: Record<string, number>,
  excludedPartIds?: ReadonlySet<string>
): boolean {
  if (!component.hasClosedLoop) return false;
  const ctx = buildActiveContext(component, values, excludedPartIds);
  return Boolean(ctx && ctx.hasCycle);
}

/** Rotates vector (vx, vy, vz) by quaternion (qx, qy, qz, qw) into out[outIdx..outIdx+2]. */
function rotateQuatVec(
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  vx: number,
  vy: number,
  vz: number,
  out: Float64Array,
  outIdx: number
): void {
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[outIdx] = vx + qw * tx + (qy * tz - qz * ty);
  out[outIdx + 1] = vy + qw * ty + (qz * tx - qx * tz);
  out[outIdx + 2] = vz + qw * tz + (qx * ty - qy * tx);
}

function solveCholesky(
  ata: Float64Array,
  atb: Float64Array,
  L: Float64Array,
  y: Float64Array,
  x: Float64Array,
  rowStart: Int32Array,
  n: number,
  lambda: number
): boolean {
  for (let i = 0; i < n; i++) {
    const rowOff = i * n;
    ata[rowOff + i] += lambda;
    let firstNz = i;
    for (let j = 0; j < i; j++) {
      if (ata[rowOff + j] !== 0) {
        firstNz = j;
        break;
      }
    }
    rowStart[i] = firstNz;
    for (let j = firstNz; j <= i; j++) {
      const colOff = j * n;
      const kStart = firstNz > rowStart[j] ? firstNz : rowStart[j];
      let sum = ata[rowOff + j];
      for (let k = kStart; k < j; k++) sum -= L[rowOff + k] * L[colOff + k];
      if (i === j) {
        if (!(sum > 1e-18) || !Number.isFinite(sum)) return false;
        L[rowOff + j] = Math.sqrt(sum);
      } else {
        L[rowOff + j] = sum / L[colOff + j];
      }
    }
  }
  for (let i = 0; i < n; i++) {
    const rowOff = i * n;
    let sum = atb[i];
    for (let k = rowStart[i]; k < i; k++) sum -= L[rowOff + k] * y[k];
    y[i] = sum / L[rowOff + i];
  }
  for (let i = 0; i < n; i++) x[i] = y[i];
  for (let m = n - 1; m >= 0; m--) {
    const rowOff = m * n;
    const xm = (x[m] /= L[rowOff + m]);
    for (let i = rowStart[m]; i < m; i++) x[i] -= L[rowOff + i] * xm;
  }
  return true;
}

/**
 * Solves finite displacements on SE(3)^N for all active bodies of `component` given `values`.
 * Returns `null` if the active submechanism has no closed kinematic loops or exceeds body limits.
 */
export function solveKinematicComponent(
  component: KinematicComponentSpec,
  rest: Map<string, { position: Vec3; quaternion: Quat }>,
  values: Record<string, number>,
  excludedPartIds?: ReadonlySet<string>
): RigidBodySolveResult | null {
  if (!component.hasClosedLoop) return null;
  const ctx = buildActiveContext(component, values, excludedPartIds);
  if (!ctx || !ctx.hasCycle) return null;

  const { activeDrivers, trackedDrivers, activeBodyIds, activeBodySet, excludedBodySet } = ctx;
  const nActiveDrivers = activeDrivers.length;
  const nActive = activeBodyIds.length;
  const nCols = nActive * 6;
  const slotOfBody = new Int32Array(component.bodies.length).fill(-1);
  for (let i = 0; i < nActive; i++) slotOfBody[activeBodyIds[i]] = i;

  const relevantJoints: JointCache[] = [];
  for (const j of component.joints) {
    if (excludedBodySet.has(j.bodyA) || excludedBodySet.has(j.bodyB)) continue;
    if (!activeBodySet.has(j.bodyA) && !activeBodySet.has(j.bodyB)) continue;
    const cA = component.bodies[j.bodyA].centre;
    const cB = component.bodies[j.bodyB].centre;
    const cC: Vec3 = j.carrierBody >= 0 ? component.bodies[j.carrierBody].centre : [0, 0, 0];
    const ax = normalize3(j.axis[0], j.axis[1], j.axis[2]);
    const tan = j.gear ? normalize3(j.gear.tangent[0], j.gear.tangent[1], j.gear.tangent[2]) : ax;
    const wormAx = j.gear?.wormAxis
      ? normalize3(j.gear.wormAxis[0], j.gear.wormAxis[1], j.gear.wormAxis[2])
      : null;
    let localCvAxA: [number, number, number] | null = null;
    let localCvAxB: [number, number, number] | null = null;
    if (j.type === 'spherical' && j.cv && j.cvAxisA && j.cvAxisB) {
      const ua = normalize3(j.cvAxisA[0], j.cvAxisA[1], j.cvAxisA[2]);
      const ub = normalize3(j.cvAxisB[0], j.cvAxisB[1], j.cvAxisB[2]);
      const sgn = ua[0] * ub[0] + ua[1] * ub[1] + ua[2] * ub[2] >= 0 ? 1 : -1;
      localCvAxA = ua;
      localCvAxB = [ub[0] * sgn, ub[1] * sgn, ub[2] * sgn];
    }
    relevantJoints.push({
      joint: j,
      localPtA: [j.point[0] - cA[0], j.point[1] - cA[1], j.point[2] - cA[2]],
      localPtB: [j.point[0] - cB[0], j.point[1] - cB[1], j.point[2] - cB[2]],
      localAx: ax,
      localGearPt: [j.point[0] - cC[0], j.point[1] - cC[1], j.point[2] - cC[2]],
      localTangent: tan,
      localWormAx: wormAx,
      localCvAxA,
      localCvAxB,
    });
  }

  // Precompute local anchors for tracked slide/rotate drivers
  const driverMeta = trackedDrivers.map((d, idx) => {
    const jd = d.jointDriver;
    if (!jd) return { spec: d, idx, localAx: [0, 1, 0] as [number, number, number], localPtA: [0, 0, 0] as [number, number, number], localPtB: [0, 0, 0] as [number, number, number], axCarrier: -1 };
    const cA = component.bodies[jd.bodyA].centre;
    const cB = component.bodies[jd.bodyB].centre;
    const ax = normalize3(jd.axis[0], jd.axis[1], jd.axis[2]);
    const axCarrier =
      jd.spherical && activeBodySet.has(jd.bodyA)
        ? jd.bodyA
        : activeBodySet.has(jd.bodyB)
          ? jd.bodyB
          : -1;
    return {
      spec: d,
      idx,
      localAx: ax,
      localPtA: [jd.point[0] - cA[0], jd.point[1] - cA[1], jd.point[2] - cA[2]] as [number, number, number],
      localPtB: [jd.point[0] - cB[0], jd.point[1] - cB[1], jd.point[2] - cB[2]] as [number, number, number],
      axCarrier,
    };
  });

  const ata = new Float64Array(nCols * nCols);
  const atb = new Float64Array(nCols);
  const L = new Float64Array(nCols * nCols);
  const rowStart = new Int32Array(nCols);
  const cholY = new Float64Array(nCols);
  const xi = new Float64Array(nCols);
  const xi1 = new Float64Array(nCols);
  const midState = new Float64Array(nActive * 7);
  const vecScratch = new Float64Array(28); // slots for rotated temporary 3-vectors
  const denseRowCols = new Int32Array(nCols);
  const denseRowVals = new Float64Array(nCols);
  const wA = new Float64Array(6);
  const wB = new Float64Array(6);

  const initRestState = (out: Float64Array): void => {
    for (let i = 0; i < nActive; i++) {
      const c = component.bodies[activeBodyIds[i]].centre;
      const off = i * 7;
      out[off] = c[0];
      out[off + 1] = c[1];
      out[off + 2] = c[2];
      out[off + 3] = 0;
      out[off + 4] = 0;
      out[off + 5] = 0;
      out[off + 6] = 1;
    }
  };

  const readPose = (
    state: Float64Array,
    bi: number,
    outIdx: number // writes 7 floats [px,py,pz,qx,qy,qz,qw] into vecScratch[outIdx..outIdx+6]
  ): void => {
    if (bi < 0) {
      vecScratch[outIdx] = 0;
      vecScratch[outIdx + 1] = 0;
      vecScratch[outIdx + 2] = 0;
      vecScratch[outIdx + 3] = 0;
      vecScratch[outIdx + 4] = 0;
      vecScratch[outIdx + 5] = 0;
      vecScratch[outIdx + 6] = 1;
      return;
    }
    const slot = slotOfBody[bi];
    if (slot >= 0) {
      const off = slot * 7;
      for (let k = 0; k < 7; k++) vecScratch[outIdx + k] = state[off + k];
    } else {
      const c = component.bodies[bi].centre;
      vecScratch[outIdx] = c[0];
      vecScratch[outIdx + 1] = c[1];
      vecScratch[outIdx + 2] = c[2];
      vecScratch[outIdx + 3] = 0;
      vecScratch[outIdx + 4] = 0;
      vecScratch[outIdx + 5] = 0;
      vecScratch[outIdx + 6] = 1;
    }
  };

  const accumulatePairRow = (
    slotA: number,
    slotB: number,
    rhsVal: number,
    weight = 1
  ): void => {
    let cnt = 0;
    if (slotA >= 0) {
      const base = slotA * 6;
      for (let k = 0; k < 6; k++) {
        if (wA[k] !== 0) {
          denseRowCols[cnt] = base + k;
          denseRowVals[cnt] = wA[k] * weight;
          cnt++;
        }
      }
    }
    if (slotB >= 0) {
      const base = slotB * 6;
      for (let k = 0; k < 6; k++) {
        if (wB[k] !== 0) {
          denseRowCols[cnt] = base + k;
          denseRowVals[cnt] = -wB[k] * weight;
          cnt++;
        }
      }
    }
    const weightedRhs = rhsVal * weight;
    for (let i = 0; i < cnt; i++) {
      const ci = denseRowCols[i];
      const vi = denseRowVals[i];
      atb[ci] += vi * weightedRhs;
      const rowOff = ci * nCols;
      for (let j = 0; j < cnt; j++) {
        ata[rowOff + denseRowCols[j]] += vi * denseRowVals[j];
      }
    }
  };

  const setPointRow = (
    out: Float64Array,
    rx: number,
    ry: number,
    rz: number,
    nx: number,
    ny: number,
    nz: number
  ): void => {
    out[0] = ry * nz - rz * ny;
    out[1] = rz * nx - rx * nz;
    out[2] = rx * ny - ry * nx;
    out[3] = nx;
    out[4] = ny;
    out[5] = nz;
  };

  const setAngRow = (out: Float64Array, ux: number, uy: number, uz: number): void => {
    out[0] = ux;
    out[1] = uy;
    out[2] = uz;
    out[3] = 0;
    out[4] = 0;
    out[5] = 0;
  };

  const buildSystem = (
    state: Float64Array,
    driverDeltas: number[] | null,
    assemble: boolean
  ): { maxPosErr: number; maxAngErr: number; strokeExceeded: boolean } => {
    if (assemble) {
      ata.fill(0);
      atb.fill(0);
    }
    let maxPosErr = 0;
    let maxAngErr = 0;
    let strokeExceeded = false;

    for (let ji = 0; ji < relevantJoints.length; ji++) {
      const jc = relevantJoints[ji];
      const j = jc.joint;
      const sA = slotOfBody[j.bodyA];
      const sB = slotOfBody[j.bodyB];

      readPose(state, j.bodyA, 0); // pA: 0..2, qA: 3..6
      readPose(state, j.bodyB, 7); // pB: 7..9, qB: 10..13
      const pAx = vecScratch[0], pAy = vecScratch[1], pAz = vecScratch[2];
      const qAx = vecScratch[3], qAy = vecScratch[4], qAz = vecScratch[5], qAw = vecScratch[6];
      const pBx = vecScratch[7], pBy = vecScratch[8], pBz = vecScratch[9];
      const qBx = vecScratch[10], qBy = vecScratch[11], qBz = vecScratch[12], qBw = vecScratch[13];

      if (j.type === 'gear' && j.gear) {
        if (!assemble) continue;
        if (j.gear.kind === 'chain') {
          const carrier = j.carrierBody >= 0 ? j.carrierBody : j.bodyA;
          readPose(state, carrier, 14);
          rotateQuatVec(
            vecScratch[17], vecScratch[18], vecScratch[19], vecScratch[20],
            jc.localAx[0], jc.localAx[1], jc.localAx[2],
            vecScratch, 21
          );
          const ax = vecScratch[21], ay = vecScratch[22], az = vecScratch[23];
          setAngRow(wA, ax * j.gear.teethA, ay * j.gear.teethA, az * j.gear.teethA);
          setAngRow(wB, ax * j.gear.teethB, ay * j.gear.teethB, az * j.gear.teethB);
          accumulatePairRow(sA, sB, 0);
          continue;
        }
        readPose(state, j.carrierBody, 14); // pC: 14..16, qC: 17..20
        const qCx = vecScratch[17], qCy = vecScratch[18], qCz = vecScratch[19], qCw = vecScratch[20];
        rotateQuatVec(qCx, qCy, qCz, qCw, jc.localGearPt[0], jc.localGearPt[1], jc.localGearPt[2], vecScratch, 21);
        const ptx = vecScratch[14] + vecScratch[21];
        const pty = vecScratch[15] + vecScratch[22];
        const ptz = vecScratch[16] + vecScratch[23];
        rotateQuatVec(qCx, qCy, qCz, qCw, jc.localTangent[0], jc.localTangent[1], jc.localTangent[2], vecScratch, 21);
        const tx = vecScratch[21], ty = vecScratch[22], tz = vecScratch[23];
        setPointRow(wA, ptx - pAx, pty - pAy, ptz - pAz, tx, ty, tz);
        setPointRow(wB, ptx - pBx, pty - pBy, ptz - pBz, tx, ty, tz);
        if (j.gear.kind === 'worm' && jc.localWormAx) {
          rotateQuatVec(qCx, qCy, qCz, qCw, jc.localWormAx[0], jc.localWormAx[1], jc.localWormAx[2], vecScratch, 21);
          const wx = WORM_ADVANCE_PER_RADIAN * vecScratch[21];
          const wy = WORM_ADVANCE_PER_RADIAN * vecScratch[22];
          const wz = WORM_ADVANCE_PER_RADIAN * vecScratch[23];
          wA[0] -= wx; wA[1] -= wy; wA[2] -= wz;
          wB[0] -= wx; wB[1] -= wy; wB[2] -= wz;
        } else if (j.gear.kind === 'screw') {
          const pitch = j.gear.leadPitch ?? WORM_ADVANCE_PER_RADIAN;
          wA[0] += pitch * tx; wA[1] += pitch * ty; wA[2] += pitch * tz;
          wB[0] += pitch * tx; wB[1] += pitch * ty; wB[2] += pitch * tz;
        }
        accumulatePairRow(sA, sB, 0);
        continue;
      }

      rotateQuatVec(qAx, qAy, qAz, qAw, jc.localPtA[0], jc.localPtA[1], jc.localPtA[2], vecScratch, 14);
      rotateQuatVec(qBx, qBy, qBz, qBw, jc.localPtB[0], jc.localPtB[1], jc.localPtB[2], vecScratch, 17);
      const rAx = vecScratch[14], rAy = vecScratch[15], rAz = vecScratch[16];
      const rBx = vecScratch[17], rBy = vecScratch[18], rBz = vecScratch[19];
      const ex = pAx + rAx - (pBx + rBx);
      const ey = pAy + rAy - (pBy + rBy);
      const ez = pAz + rAz - (pBz + rBz);

      if (j.type === 'revolute' || j.type === 'spherical') {
        const pe = Math.hypot(ex, ey, ez);
        if (pe > maxPosErr) maxPosErr = pe;
        if (assemble) {
          setPointRow(wA, rAx, rAy, rAz, 1, 0, 0);
          setPointRow(wB, rBx, rBy, rBz, 1, 0, 0);
          accumulatePairRow(sA, sB, -ex);
          setPointRow(wA, rAx, rAy, rAz, 0, 1, 0);
          setPointRow(wB, rBx, rBy, rBz, 0, 1, 0);
          accumulatePairRow(sA, sB, -ey);
          setPointRow(wA, rAx, rAy, rAz, 0, 0, 1);
          setPointRow(wB, rBx, rBy, rBz, 0, 0, 1);
          accumulatePairRow(sA, sB, -ez);
          if (j.type === 'spherical' && j.cv && jc.localCvAxA && jc.localCvAxB) {
            rotateQuatVec(qAx, qAy, qAz, qAw, jc.localCvAxA[0], jc.localCvAxA[1], jc.localCvAxA[2], vecScratch, 20);
            rotateQuatVec(qBx, qBy, qBz, qBw, jc.localCvAxB[0], jc.localCvAxB[1], jc.localCvAxB[2], vecScratch, 23);
            const [hx, hy, hz] = normalize3(
              vecScratch[20] + vecScratch[23],
              vecScratch[21] + vecScratch[24],
              vecScratch[22] + vecScratch[25]
            );
            setAngRow(wA, hx, hy, hz);
            setAngRow(wB, hx, hy, hz);
            accumulatePairRow(sA, sB, 0);
          }
        }
      } else if (j.type === 'cylindrical' || j.type === 'prismatic') {
        rotateQuatVec(qAx, qAy, qAz, qAw, jc.localAx[0], jc.localAx[1], jc.localAx[2], vecScratch, 20);
        const ax = vecScratch[20], ay = vecScratch[21], az = vecScratch[22];
        const slide = ex * ax + ey * ay + ez * az;
        if (j.slideLimits && (slide < j.slideLimits[0] - 0.02 || slide > j.slideLimits[1] + 0.02)) {
          strokeExceeded = true;
        }
        const refX = Math.abs(ax) < 0.9 ? 1 : 0;
        const refY = Math.abs(ax) < 0.9 ? 0 : 1;
        let ux = -az * refY;
        let uy = az * refX;
        let uz = ax * refY - ay * refX;
        const uLen = Math.hypot(ux, uy, uz) || 1;
        ux /= uLen; uy /= uLen; uz /= uLen;
        const wx = ay * uz - az * uy;
        const wy = az * ux - ax * uz;
        const wz = ax * uy - ay * ux;
        const eu = ex * ux + ey * uy + ez * uz;
        const ew = ex * wx + ey * wy + ez * wz;
        const pe = Math.hypot(eu, ew);
        if (pe > maxPosErr) maxPosErr = pe;
        if (assemble) {
          const rAcx = rAx - slide * ax;
          const rAcy = rAy - slide * ay;
          const rAcz = rAz - slide * az;
          setPointRow(wA, rAcx, rAcy, rAcz, ux, uy, uz);
          setPointRow(wB, rBx, rBy, rBz, ux, uy, uz);
          accumulatePairRow(sA, sB, -eu);
          setPointRow(wA, rAcx, rAcy, rAcz, wx, wy, wz);
          setPointRow(wB, rBx, rBy, rBz, wx, wy, wz);
          accumulatePairRow(sA, sB, -ew);
        }
      }

      if (j.type === 'revolute' || j.type === 'cylindrical') {
        rotateQuatVec(qAx, qAy, qAz, qAw, jc.localAx[0], jc.localAx[1], jc.localAx[2], vecScratch, 14);
        rotateQuatVec(qBx, qBy, qBz, qBw, jc.localAx[0], jc.localAx[1], jc.localAx[2], vecScratch, 17);
        const ax = vecScratch[14], ay = vecScratch[15], az = vecScratch[16];
        const dotAB = ax * vecScratch[17] + ay * vecScratch[18] + az * vecScratch[19];
        const sgn = dotAB >= 0 ? 1 : -1;
        const bx = vecScratch[17] * sgn, by = vecScratch[18] * sgn, bz = vecScratch[19] * sgn;
        const cx = ay * bz - az * by;
        const cy = az * bx - ax * bz;
        const cz = ax * by - ay * bx;
        const sinA = Math.hypot(cx, cy, cz);
        const angMag = Math.atan2(sinA, Math.max(-1, Math.min(1, dotAB * sgn)));
        if (angMag > maxAngErr) maxAngErr = angMag;
        if (assemble) {
          const refX = Math.abs(ax) < 0.9 ? 1 : 0;
          const refY = Math.abs(ax) < 0.9 ? 0 : 1;
          let ux = -az * refY;
          let uy = az * refX;
          let uz = ax * refY - ay * refX;
          const uLen = Math.hypot(ux, uy, uz) || 1;
          ux /= uLen; uy /= uLen; uz /= uLen;
          const wx = ay * uz - az * uy;
          const wy = az * ux - ax * uz;
          const wz = ax * uy - ay * ux;
          const scale = sinA > 1e-10 ? angMag / sinA : 1;
          const rvx = cx * scale, rvy = cy * scale, rvz = cz * scale;
          setAngRow(wA, ux, uy, uz);
          setAngRow(wB, ux, uy, uz);
          accumulatePairRow(sA, sB, rvx * ux + rvy * uy + rvz * uz);
          setAngRow(wA, wx, wy, wz);
          setAngRow(wB, wx, wy, wz);
          accumulatePairRow(sA, sB, rvx * wx + rvy * wy + rvz * wz);
        }
      } else if (j.type === 'prismatic') {
        // dq = qB * inv(qA)
        const dqx = qBw * (-qAx) + qBx * qAw + qBy * (-qAz) - qBz * (-qAy);
        const dqy = qBw * (-qAy) - qBx * (-qAz) + qBy * qAw + qBz * (-qAx);
        const dqz = qBw * (-qAz) + qBx * (-qAy) - qBy * (-qAx) + qBz * qAw;
        const dqw = qBw * qAw - qBx * (-qAx) - qBy * (-qAy) - qBz * (-qAz);
        const sgn = dqw >= 0 ? 1 : -1;
        const vx = dqx * sgn, vy = dqy * sgn, vz = dqz * sgn, vw = dqw * sgn;
        const sinH = Math.hypot(vx, vy, vz);
        const ang = 2 * Math.atan2(sinH, vw);
        if (ang > maxAngErr) maxAngErr = ang;
        if (assemble) {
          const scale = sinH > 1e-10 ? ang / sinH : 2;
          const rvx = vx * scale, rvy = vy * scale, rvz = vz * scale;
          setAngRow(wA, 1, 0, 0); setAngRow(wB, 1, 0, 0);
          accumulatePairRow(sA, sB, rvx);
          setAngRow(wA, 0, 1, 0); setAngRow(wB, 0, 1, 0);
          accumulatePairRow(sA, sB, rvy);
          setAngRow(wA, 0, 0, 1); setAngRow(wB, 0, 0, 1);
          accumulatePairRow(sA, sB, rvz);
        }
      }
    }

    if (assemble) {
      for (let di = 0; di < driverMeta.length; di++) {
        const dm = driverMeta[di];
        const delta = driverDeltas ? (driverDeltas[di] ?? 0) : 0;
        // Tiered holds: actively driven DOFs keep full stiffness (1.0), held sibling
        // drivers keep soft regularization (0.25) so cross-DOF loops stay unlocked.
        const rowWeight = di < nActiveDrivers ? 1 : 0.25;
        const jd = dm.spec.jointDriver;
        if (jd) {
          const sA = slotOfBody[jd.bodyA];
          const sB = slotOfBody[jd.bodyB];
          readPose(state, dm.axCarrier, 14);
          rotateQuatVec(
            vecScratch[17], vecScratch[18], vecScratch[19], vecScratch[20],
            dm.localAx[0], dm.localAx[1], dm.localAx[2],
            vecScratch, 21
          );
          const ax = vecScratch[21], ay = vecScratch[22], az = vecScratch[23];
          if (jd.kind === 'rotate') {
            setAngRow(wA, ax, ay, az);
            setAngRow(wB, ax, ay, az);
            accumulatePairRow(sA, sB, delta, rowWeight);
          } else {
            readPose(state, jd.bodyA, 0);
            readPose(state, jd.bodyB, 7);
            rotateQuatVec(
              vecScratch[3], vecScratch[4], vecScratch[5], vecScratch[6],
              dm.localPtA[0], dm.localPtA[1], dm.localPtA[2],
              vecScratch, 14
            );
            rotateQuatVec(
              vecScratch[10], vecScratch[11], vecScratch[12], vecScratch[13],
              dm.localPtB[0], dm.localPtB[1], dm.localPtB[2],
              vecScratch, 17
            );
            setPointRow(wA, vecScratch[14], vecScratch[15], vecScratch[16], ax, ay, az);
            setPointRow(wB, vecScratch[17], vecScratch[18], vecScratch[19], ax, ay, az);
            accumulatePairRow(sA, sB, delta, rowWeight);
          }
        } else if (dm.spec.fallbackTwist) {
          const ft = dm.spec.fallbackTwist;
          let cnt = 0;
          for (let i = 0; i < nActive; i++) {
            const bi = activeBodyIds[i];
            const srcBase = bi * 6;
            const dstBase = i * 6;
            for (let k = 0; k < 6; k++) {
              const v = ft[srcBase + k];
              if (v !== 0) {
                denseRowCols[cnt] = dstBase + k;
                denseRowVals[cnt] = v * rowWeight;
                cnt++;
              }
            }
          }
          const weightedDelta = delta * rowWeight;
          for (let i = 0; i < cnt; i++) {
            const ci = denseRowCols[i];
            const vi = denseRowVals[i];
            atb[ci] += vi * weightedDelta;
            const rowOff = ci * nCols;
            for (let j = 0; j < cnt; j++) {
              ata[rowOff + denseRowCols[j]] += vi * denseRowVals[j];
            }
          }
        }
      }
    }

    return { maxPosErr, maxAngErr, strokeExceeded };
  };

  const applyTwist = (
    dst: Float64Array,
    src: Float64Array,
    stepVec: Float64Array,
    scale: number
  ): { maxStep: number; maxLinearStep: number } => {
    let maxStep = 0;
    let maxLinearStep = 0;
    for (let i = 0; i < nActive; i++) {
      const xOff = i * 6;
      const wx = stepVec[xOff] * scale;
      const wy = stepVec[xOff + 1] * scale;
      const wz = stepVec[xOff + 2] * scale;
      const vx = stepVec[xOff + 3] * scale;
      const vy = stepVec[xOff + 4] * scale;
      const vz = stepVec[xOff + 5] * scale;
      const ang = Math.hypot(wx, wy, wz);
      const lin = Math.hypot(vx, vy, vz);
      if (ang > maxStep) maxStep = ang;
      if (lin > maxStep) maxStep = lin;
      if (lin > maxLinearStep) maxLinearStep = lin;

      const sOff = i * 7;
      dst[sOff] = src[sOff] + vx;
      dst[sOff + 1] = src[sOff + 1] + vy;
      dst[sOff + 2] = src[sOff + 2] + vz;

      const qx = src[sOff + 3], qy = src[sOff + 4], qz = src[sOff + 5], qw = src[sOff + 6];
      if (ang > 1e-12) {
        const half = 0.5 * ang;
        const s = Math.sin(half) / ang;
        const dqx = wx * s, dqy = wy * s, dqz = wz * s, dqw = Math.cos(half);
        // dq * q
        const rx = dqw * qx + dqx * qw + dqy * qz - dqz * qy;
        const ry = dqw * qy - dqx * qz + dqy * qw + dqz * qx;
        const rz = dqw * qz + dqx * qy - dqy * qx + dqz * qw;
        const rw = dqw * qw - dqx * qx - dqy * qy - dqz * qz;
        const qLen = Math.hypot(rx, ry, rz, rw) || 1;
        dst[sOff + 3] = rx / qLen;
        dst[sOff + 4] = ry / qLen;
        dst[sOff + 5] = rz / qLen;
        dst[sOff + 6] = rw / qLen;
      } else {
        dst[sOff + 3] = qx;
        dst[sOff + 4] = qy;
        dst[sOff + 5] = qz;
        dst[sOff + 6] = qw;
      }
    }
    return { maxStep, maxLinearStep };
  };

  const targetU = activeDrivers.map((d) => values[`mode-${d.mechanismId}`] ?? 0);
  const deltaBuf = new Array<number>(trackedDrivers.length).fill(0);

  const runContinuation = (
    startU: number[],
    startState: Float64Array,
    recordCheckpoints: Array<CachedEntry>
  ): { state: Float64Array; feasible: boolean; maxPosErr: number; maxAngErr: number } => {
    const state = Float64Array.from(startState);
    const snapshot = new Float64Array(state.length);
    const uCur = startU.slice();
    let lastPosErr = 0;
    let lastAngErr = 0;
    let lastCpU = startU.slice();

    const maybeRecordCheckpoint = () => {
      let far = false;
      for (let i = 0; i < nActiveDrivers; i++) {
        const limit = activeDrivers[i].jointDriver?.kind === 'slide' ? CHECKPOINT_SLIDE_SPACING : CHECKPOINT_ROT_SPACING;
        if (Math.abs(uCur[i] - lastCpU[i]) >= limit) {
          far = true;
          break;
        }
      }
      if (far) {
        recordCheckpoints.push({ u: uCur.slice(), state: Float64Array.from(state) });
        lastCpU = uCur.slice();
      }
    };

    // Build initial substep stack (LIFO so halved first-half executes next)
    const hasScrew = relevantJoints.some((jc) => jc.joint.gear?.kind === 'screw');
    const maxHalvings = hasScrew ? 5 : MAX_HALVINGS;
    const remaining = targetU.map((t, i) => t - uCur[i]);
    let initCount = 1;
    for (let i = 0; i < nActiveDrivers; i++) {
      const stepMax =
        activeDrivers[i].jointDriver?.kind === 'slide'
          ? MAX_SUBSTEP_SLIDE
          : hasScrew && Math.abs(remaining[i]) > Math.PI * 2
            ? MAX_SUBSTEP_SCREW_ROT
            : MAX_SUBSTEP_ROT;
      initCount = Math.max(initCount, Math.ceil(Math.abs(remaining[i]) / stepMax));
    }

    const workStack: Array<{ du: number[]; halvings: number }> = [];
    if (remaining.some((v) => Math.abs(v) > 1e-12)) {
      const stepDu = remaining.map((v) => v / initCount);
      for (let s = 0; s < initCount; s++) {
        workStack.push({ du: stepDu, halvings: 0 });
      }
    }

    while (workStack.length > 0) {
      const job = workStack.pop()!;
      snapshot.set(state);
      for (let i = 0; i < nActiveDrivers; i++) deltaBuf[i] = job.du[i];

      let ok = true;
      // RK2 midpoint predictor
      buildSystem(state, deltaBuf, true);
      if (!solveCholesky(ata, atb, L, cholY, xi1, rowStart, nCols, 1e-9)) {
        ok = false;
      } else {
        const midInfo = applyTwist(midState, state, xi1, 0.5);
        if (!Number.isFinite(midInfo.maxLinearStep) || midInfo.maxLinearStep > 10.0) {
          ok = false;
        } else {
          buildSystem(midState, deltaBuf, true);
          if (!solveCholesky(ata, atb, L, cholY, xi, rowStart, nCols, 1e-9)) {
            ok = false;
          } else {
            const fullInfo = applyTwist(state, state, xi, 1.0);
            if (!Number.isFinite(fullInfo.maxLinearStep) || fullInfo.maxLinearStep > 10.0) {
              ok = false;
            }
          }
        }
      }

      // Gauss-Newton corrector (drivers held fixed at 0)
      if (ok) {
        for (let i = 0; i < nActiveDrivers; i++) deltaBuf[i] = 0;
        for (let it = 0; it < MAX_CORRECTOR_ITERS; it++) {
          const errs = buildSystem(state, deltaBuf, true);
          lastPosErr = errs.maxPosErr;
          lastAngErr = errs.maxAngErr;
          if (lastPosErr < 5e-5 && lastAngErr < 5e-5) break;
          if (!solveCholesky(ata, atb, L, cholY, xi, rowStart, nCols, 1e-9)) {
            ok = false;
            break;
          }
          const corrInfo = applyTwist(state, state, xi, 1.0);
          if (!Number.isFinite(corrInfo.maxLinearStep) || corrInfo.maxLinearStep > 4.0) {
            ok = false;
            break;
          }
          if (corrInfo.maxStep < 1e-6) break;
        }
        if (ok) {
          const finalErrs = buildSystem(state, null, false);
          lastPosErr = finalErrs.maxPosErr;
          lastAngErr = finalErrs.maxAngErr;
          if (lastPosErr > POS_TOL || lastAngErr > ANG_TOL || finalErrs.strokeExceeded) ok = false;
        }
      }

      if (ok) {
        for (let i = 0; i < nActiveDrivers; i++) uCur[i] += job.du[i];
        maybeRecordCheckpoint();
      } else {
        state.set(snapshot);
        if (job.halvings < maxHalvings) {
          const halfDu = job.du.map((v) => v * 0.5);
          workStack.push({ du: halfDu, halvings: job.halvings + 1 });
          workStack.push({ du: halfDu, halvings: job.halvings + 1 });
        } else {
          // Stopped at physical toggle / singularity limit: return last converged pose cleanly
          const finalErrs = buildSystem(state, null, false);
          if (
            uCur.some((v, i) => Math.abs(v - startU[i]) > 1e-4) &&
            !finalErrs.strokeExceeded &&
            finalErrs.maxPosErr <= POS_TOL &&
            finalErrs.maxAngErr <= ANG_TOL
          ) {
            recordCheckpoints.push({ u: uCur.slice(), state: Float64Array.from(state) });
          }
          return {
            state,
            feasible: false,
            maxPosErr: finalErrs.maxPosErr,
            maxAngErr: finalErrs.maxAngErr,
          };
        }
      }
    }

    const endErrs = buildSystem(state, null, false);
    return {
      state,
      feasible: !endErrs.strokeExceeded,
      maxPosErr: endErrs.maxPosErr,
      maxAngErr: endErrs.maxAngErr,
    };
  };

  // Warm-start cache lookup
  const activeKey =
    activeDrivers.map((d) => d.mechanismId).sort().join('|') +
    (excludedBodySet.size > 0 ? `#${activeBodyIds.join(',')}` : '');
  let compCache = trajectoryCache.get(component);
  if (!compCache) {
    compCache = new Map();
    trajectoryCache.set(component, compCache);
  }
  let bucket = compCache.get(activeKey);
  if (!bucket) {
    bucket = [];
    compCache.set(activeKey, bucket);
  }

  let bestEntry: CachedEntry | null = null;
  let bestDist = 0;
  for (let i = 0; i < nActiveDrivers; i++) bestDist = Math.max(bestDist, Math.abs(targetU[i]));
  for (const entry of bucket) {
    if (entry.u.length !== nActiveDrivers) continue;
    let dMax = 0;
    for (let i = 0; i < nActiveDrivers; i++) {
      dMax = Math.max(dMax, Math.abs(targetU[i] - entry.u[i]));
    }
    if (dMax < bestDist) {
      bestDist = dMax;
      bestEntry = entry;
    }
  }

  let res: { state: Float64Array; feasible: boolean; maxPosErr: number; maxAngErr: number };
  const newCheckpoints: CachedEntry[] = [];

  if (bestEntry && bestDist < 1e-12) {
    const errs = buildSystem(bestEntry.state, null, false);
    res = { state: bestEntry.state, feasible: !errs.strokeExceeded, maxPosErr: errs.maxPosErr, maxAngErr: errs.maxAngErr };
  } else if (bestEntry) {
    res = runContinuation(bestEntry.u, bestEntry.state, newCheckpoints);
    const monotonic1D =
      nActiveDrivers === 1 &&
      bestEntry.u[0] * targetU[0] > 0 &&
      Math.abs(bestEntry.u[0]) <= Math.abs(targetU[0]) + 1e-12;
    if (!res.feasible && !monotonic1D) {
      // Retry cleanly from rest u = 0 in case warm-start crossed a branch/fold
      const restState = new Float64Array(nActive * 7);
      initRestState(restState);
      newCheckpoints.length = 0;
      res = runContinuation(new Array(nActiveDrivers).fill(0), restState, newCheckpoints);
    }
  } else {
    const restState = new Float64Array(nActive * 7);
    initRestState(restState);
    res = runContinuation(new Array(nActiveDrivers).fill(0), restState, newCheckpoints);
  }

  if (res.feasible && bestDist >= 1e-12) {
    newCheckpoints.push({ u: targetU.slice(), state: Float64Array.from(res.state) });
  }
  for (const cp of newCheckpoints) {
    bucket.push(cp);
    if (bucket.length > CACHE_BUCKET_LIMIT) bucket.shift();
  }

  // Reconstruct exact per-part world poses from converged body frames
  const partPoses = new Map<string, { position: THREE.Vector3; quaternion: THREE.Quaternion }>();
  const bodyQuat = new THREE.Quaternion();
  const bodyPos = new THREE.Vector3();
  const bodyCentre = new THREE.Vector3();

  for (let i = 0; i < nActive; i++) {
    const body = component.bodies[activeBodyIds[i]];
    const off = i * 7;
    bodyPos.set(res.state[off], res.state[off + 1], res.state[off + 2]);
    bodyQuat.set(res.state[off + 3], res.state[off + 4], res.state[off + 5], res.state[off + 6]);
    bodyCentre.set(body.centre[0], body.centre[1], body.centre[2]);

    for (const pid of body.partIds) {
      const rp = rest.get(pid);
      if (!rp) continue;
      const pos = new THREE.Vector3(rp.position[0], rp.position[1], rp.position[2])
        .sub(bodyCentre)
        .applyQuaternion(bodyQuat)
        .add(bodyPos);
      const quat = bodyQuat
        .clone()
        .multiply(new THREE.Quaternion(rp.quaternion[0], rp.quaternion[1], rp.quaternion[2], rp.quaternion[3]))
        .normalize();
      partPoses.set(pid, { position: pos, quaternion: quat });
    }
  }

  return {
    partPoses,
    feasible: res.feasible,
    maxPosErr: res.maxPosErr,
    maxAngErr: res.maxAngErr,
  };
}
