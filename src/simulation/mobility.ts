/**
 * Mobility analysis: how many independent motions an assembly has, which parts take part in
 * each, and how they move relative to each other.
 *
 * Method: every mate contributes linear constraints on the body twists (angular + linear
 * velocity). The motions the assembly allows are exactly the null space of that constraint
 * matrix. Unlike the Gruebler count this is correct for redundant constraints (several
 * parallel pins) and for closed loops, and the null vectors are the motion modes themselves.
 *
 * Pure module: works on ids, positions and mates only.
 */
import { invertMatrix, nullSpace, type SparseRow } from './linalg';
import type { Mate } from './mateDetector';

type V3 = [number, number, number];

export interface MobilityPart {
  id: string;
  position: V3;
  /**
   * A part made only of collinear pin ends. It cannot transmit torque, so it is merged into
   * one of the parts it sits in instead of becoming a body with a meaningless spin freedom.
   */
  plainPin?: boolean;
  /**
   * Small part that is symmetric about its only connector axis (axle, bush). A motion that
   * only spins such parts is real but uninteresting and is reported as passive.
   */
  slender?: boolean;
  /** Forces the body containing this part to be the fixed base of its assembly. */
  fixed?: boolean;
  /** Relative size, used to pick the base (largest body) and the driver of each motion. */
  weight?: number;
}

export interface MobilityOptions {
  /**
   * An axle in a cross hole can slide but is held by friction. true (default) treats the
   * pair as rigid; false keeps the sliding freedom.
   */
  lockAxlesInCrossHoles?: boolean;
  /**
   * An axle in a round hole can also slide; in a real build bushes and neighbouring parts
   * stop it. true (default) ignores that sliding and keeps only the rotation.
   */
  ignoreAxialSliding?: boolean;
  /**
   * Singular values below this are treated as zero. It must exceed the misalignment of
   * redundant constraints (LDraw rotations are stored with 3 decimals) and stay below the
   * stiffness of real constraints on the half-stud grid.
   */
  tolerance?: number;
  /** Pairs of parts known to be rigidly attached without a detectable mate (e.g. tyre on rim). */
  rigidLinks?: Array<[string, string]>;
  /** Policy for selective locking of decorative friction pins (handled by sceneMobility). */
  frictionPinPolicy?: 'auto' | 'none' | 'all';
  /** Friction pin or attached part IDs explicitly freed on demand. */
  freeFrictionPinIds?: ReadonlySet<string>;
  /** Candidate friction-pin pairs used to rescue components exceeding MAX_UNKNOWNS. */
  frictionPinMates?: Array<[string, string]>;
  /** Mates (by id) of a shift lever: they keep their sliding freedom (handled by sceneMobility). */
  shiftLeverSlideMateIds?: ReadonlySet<string>;
}

export interface MechanismMember {
  partId: string;
  mode: 'rotate' | 'translate';
  /** A point on the rotation axis (world). Unused for translation. */
  pivot: V3;
  /** Rotation axis or translation direction (world, unit). */
  axis: V3;
  /** Angular speed (or linear speed in studs) per unit speed of the driver. */
  ratio: number;
}

export interface Mechanism {
  id: string;
  /** Mechanisms that share a component are coupled through common moving parts. */
  componentId: number;
  /**
   * The part carried by the joint that drives this motion. Ratios are per radian (or per
   * stud, for a sliding joint) of that joint, with the other driving joints of the
   * component held still.
   */
  driverPartId: string;
  driverKind: 'rotate' | 'slide';
  partIds: string[];
  members: MechanismMember[];
  /** Only small axisymmetric parts spin about their own axis. */
  passive: boolean;
  hasGear: boolean;
}

export interface KinematicBodySpec {
  id: string;
  partIds: string[];
  centre: V3;
  grounded: boolean;
}

export interface KinematicJointSpec {
  type: 'revolute' | 'cylindrical' | 'prismatic' | 'spherical' | 'gear';
  bodyA: number;
  bodyB: number;
  point: V3;
  axis: V3;
  slideLimits?: [number, number];
  cv?: boolean;
  cvAxisA?: V3;
  cvAxisB?: V3;
  gear?: Mate['gear'];
  carrierBody: number;
}

export interface KinematicDriverSpec {
  mechanismId: string;
  passive: boolean;
  movingBodyIndices: number[];
  jointDriver: {
    kind: 'rotate' | 'slide';
    bodyA: number;
    bodyB: number;
    point: V3;
    axis: V3;
    spherical: boolean;
  } | null;
  fallbackTwist?: number[];
}

export interface KinematicComponentSpec {
  componentId: number;
  bodies: KinematicBodySpec[];
  joints: KinematicJointSpec[];
  drivers: KinematicDriverSpec[];
  hasClosedLoop: boolean;
}

export interface MobilityResult {
  /** Rigid bodies: groups of parts that cannot move relative to each other. */
  bodies: string[][];
  mechanisms: Mechanism[];
  /** Per-component rigid-body graphs and exact joint drivers for finite-displacement continuation. */
  components: KinematicComponentSpec[];
  /** Number of non-passive degrees of freedom. */
  dof: number;
  passiveDof: number;
  anchoredPartIds: string[];
  movingPartIds: string[];
  /**
   * Per analysed sub-assembly: the largest singular value treated as zero and the smallest
   * one kept. A small gap between them means the tolerance decided the result. `lowest`
   * lists the zero singular values plus the next twelve, for diagnosis.
   */
  spectrumGaps: Array<{ bodies: number; largestZero: number; smallestKept: number; lowest: number[] }>;
  warnings: string[];
}

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scl = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const normalize = (a: V3): V3 => {
  const l = len(a);
  return l > 1e-12 ? scl(a, 1 / l) : [0, 0, 0];
};

/** Two unit vectors perpendicular to `axis` and to each other. */
function perpendiculars(axis: V3): [V3, V3] {
  const ref: V3 = Math.abs(axis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = normalize(cross(axis, ref));
  return [u, cross(axis, u)];
}

/** Linear advance of a LEGO worm per radian: one 1 mm-module tooth (pi mm) per turn = 0.5 mm. */
const WORM_ADVANCE_PER_RADIAN = 0.0625;

/**
 * Default singular-value threshold. On the 42122 model the values treated as zero are at most
 * 0.001 (misaligned redundant constraints) and the smallest real constraint is 0.03, so 0.01
 * sits in the middle of that gap.
 */
const DEFAULT_TOLERANCE = 0.01;

/** Twists smaller than this fraction of a mode's largest twist are numerical leakage. */
const MOTION_FLOOR = 0.005;

/** Largest number of unknowns solved in one piece (6 per body) via sparse skyline solver. */
const MAX_UNKNOWNS = 2400;

type EffectiveJoint = 'revolute' | 'cylindrical' | 'prismatic' | 'fixed' | 'spherical' | 'gear';

interface Joint {
  type: EffectiveJoint;
  partA: string;
  partB: string;
  point: V3;
  axis: V3;
  slideLimits?: [number, number];
  cv?: boolean;
  cvAxisA?: V3;
  cvAxisB?: V3;
  gear?: Mate['gear'];
}

/**
 * Constraint vectors of a joint for one of its two bodies. Each vector w (angular part first,
 * then linear) multiplies that body's twist, taken at the body's own reference point `c`;
 * the constraint is wA . twistA - wB . twistB = 0. Expressing each twist at its own body
 * keeps lever arms short, so singular values reflect the joint geometry and not how far
 * the body is from some global origin.
 */
function constraintVectors(joint: Joint, c: V3): number[][] {
  const p = sub(joint.point, c);
  const pointRow = (n: V3): number[] => [...cross(p, n), ...n];
  const angularRow = (u: V3): number[] => [...u, 0, 0, 0];
  const X: V3 = [1, 0, 0];
  const Y: V3 = [0, 1, 0];
  const Z: V3 = [0, 0, 1];

  switch (joint.type) {
    case 'fixed':
      return [pointRow(X), pointRow(Y), pointRow(Z), angularRow(X), angularRow(Y), angularRow(Z)];
    case 'spherical': {
      const rows = [pointRow(X), pointRow(Y), pointRow(Z)];
      if (joint.cv && joint.cvAxisA && joint.cvAxisB) {
        const d =
          joint.cvAxisA[0] * joint.cvAxisB[0] +
          joint.cvAxisA[1] * joint.cvAxisB[1] +
          joint.cvAxisA[2] * joint.cvAxisB[2];
        const h = normalize(add(joint.cvAxisA, scl(joint.cvAxisB, d >= 0 ? 1 : -1)));
        if (len(h) > 1e-6) rows.push(angularRow(h));
      }
      return rows;
    }
    case 'revolute': {
      const [u, w] = perpendiculars(joint.axis);
      return [pointRow(X), pointRow(Y), pointRow(Z), angularRow(u), angularRow(w)];
    }
    case 'cylindrical': {
      const [u, w] = perpendiculars(joint.axis);
      return [pointRow(u), pointRow(w), angularRow(u), angularRow(w)];
    }
    case 'prismatic': {
      const [u, w] = perpendiculars(joint.axis);
      return [pointRow(u), pointRow(w), angularRow(X), angularRow(Y), angularRow(Z)];
    }
    case 'gear': {
      const g = joint.gear;
      if (!g) return [];
      // The two pitch surfaces have the same velocity along the tangent at the pitch point
      const row = pointRow(g.tangent);
      if (g.kind === 'worm' && g.wormAxis) {
        // Relative spin (omega_worm - omega_gear) . wormAxis is invariant under any 3D rigid
        // carrier rotation (since gearAxis ⊥ wormAxis) and matches the right-hand screw law
        // for both wormIsA=true and wormIsA=false.
        row[0] -= WORM_ADVANCE_PER_RADIAN * g.wormAxis[0];
        row[1] -= WORM_ADVANCE_PER_RADIAN * g.wormAxis[1];
        row[2] -= WORM_ADVANCE_PER_RADIAN * g.wormAxis[2];
      } else if (g.kind === 'screw') {
        const pitch = g.leadPitch ?? WORM_ADVANCE_PER_RADIAN;
        row[0] += pitch * g.tangent[0];
        row[1] += pitch * g.tangent[1];
        row[2] += pitch * g.tangent[2];
      }
      return [row];
    }
  }
}

/** The relative motion one joint allows, evaluated for every null vector of a sub-assembly. */
interface JointCoordinate {
  values: number[];
  kind: 'rotate' | 'slide';
  a: string;
  b: string;
  axis: V3;
  point: V3;
  jointType: EffectiveJoint;
  /** Joints from the base to the nearer of the two bodies. */
  depth: number;
  /** Size of the body the joint carries. */
  weight: number;
  /** Selection priority: 0 = functional joint, 1 = slender/ball-only, 2 = spherical spin. */
  priority: number;
}

class UnionFind {
  private parent = new Map<string, string>();
  find(x: string): string {
    let root = x;
    for (let p = this.parent.get(root); p !== undefined && p !== root; p = this.parent.get(root)) root = p;
    for (let cur = x; cur !== root; ) {
      const next = this.parent.get(cur) ?? root;
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }
  union(a: string, b: string): boolean {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return false;
    this.parent.set(rb, ra);
    return true;
  }
}

export function analyzeMobility(
  parts: MobilityPart[],
  mates: Mate[],
  options: MobilityOptions & { _rescued?: boolean } = {}
): MobilityResult {
  const lockAxles = options.lockAxlesInCrossHoles ?? true;
  const ignoreSliding = options.ignoreAxialSliding ?? true;
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  const warnings: string[] = [];
  const spectrumGaps: MobilityResult['spectrumGaps'] = [];

  const partById = new Map(parts.map((p) => [p.id, p]));
  // Canonical spatial ordering keeps rigid-body merging and pin-host assignment independent of input array order or UUIDs
  const canonicalParts = [...parts].sort(
    (a, b) =>
      Math.round(a.position[0] * 1e4) - Math.round(b.position[0] * 1e4) ||
      Math.round(a.position[1] * 1e4) - Math.round(b.position[1] * 1e4) ||
      Math.round(a.position[2] * 1e4) - Math.round(b.position[2] * 1e4) ||
      (a.fixed ? 0 : 1) - (b.fixed ? 0 : 1) ||
      (b.weight ?? 1) - (a.weight ?? 1) ||
      (a.plainPin ? 1 : 0) - (b.plainPin ? 1 : 0)
  );
  const partOrder = new Map(canonicalParts.map((p, i) => [p.id, i]));
  const orderOf = (id: string): number => partOrder.get(id) ?? Number.MAX_SAFE_INTEGER;
  const uf = new UnionFind();
  const unionOrdered = (a: string, b: string): boolean => {
    const ra = uf.find(a);
    const rb = uf.find(b);
    if (ra === rb) return false;
    return orderOf(ra) <= orderOf(rb) ? uf.union(ra, rb) : uf.union(rb, ra);
  };
  for (const [a, b] of options.rigidLinks ?? []) {
    if (partById.has(a) && partById.has(b)) unionOrdered(a, b);
  }

  // --- 1. Joints, with plain pins replaced by direct hinges between the parts they join ---
  // Also collapse slender non-fixed parts whose active scene mates are strictly coaxial male revolute pins.
  const matesByPart = new Map<string, Mate[]>();
  for (const m of mates) {
    if (!partById.has(m.partAId) || !partById.has(m.partBId)) continue;
    (matesByPart.get(m.partAId) ?? (matesByPart.set(m.partAId, []), matesByPart.get(m.partAId)!)).push(m);
    (matesByPart.get(m.partBId) ?? (matesByPart.set(m.partBId, []), matesByPart.get(m.partBId)!)).push(m);
  }
  const runtimePlainPins = new Set<string>();
  for (const p of parts) {
    if (!p.slender || p.fixed || p.plainPin) continue;
    const list = matesByPart.get(p.id);
    if (!list || list.length === 0) continue;
    const m0 = list[0];
    const allCoaxialMaleRev = list.every((m) => {
      if (m.joint !== 'revolute' || m.partAId !== p.id) return false;
      const dotA = m.axis[0] * m0.axis[0] + m.axis[1] * m0.axis[1] + m.axis[2] * m0.axis[2];
      if (Math.abs(dotA) < 0.99) return false;
      const d = sub(m.point, m0.point);
      const t = d[0] * m0.axis[0] + d[1] * m0.axis[1] + d[2] * m0.axis[2];
      return len(sub(d, scl(m0.axis, t))) < 0.06;
    });
    if (allCoaxialMaleRev) runtimePlainPins.add(p.id);
  }
  const isPlainPin = (id: string): boolean => Boolean(partById.get(id)?.plainPin || runtimePlainPins.has(id));

  const joints: Joint[] = [];
  const pinMates = new Map<string, Mate[]>();
  for (const m of mates) {
    if (!partById.has(m.partAId) || !partById.has(m.partBId)) continue;
    const pinId = isPlainPin(m.partAId) ? m.partAId : isPlainPin(m.partBId) ? m.partBId : null;
    if (pinId && m.joint === 'revolute') {
      const list = pinMates.get(pinId) ?? [];
      list.push(m);
      pinMates.set(pinId, list);
      continue;
    }
    let type: EffectiveJoint = m.joint;
    if (type === 'prismatic' && lockAxles && !m.freeSlide) type = 'fixed';
    if (type === 'cylindrical' && ignoreSliding && !m.freeSlide) type = 'revolute';
    joints.push({
      type,
      partA: m.partAId,
      partB: m.partBId,
      point: m.point,
      axis: m.axis,
      ...(m.slideLimits ? { slideLimits: m.slideLimits } : {}),
      ...(m.cv ? { cv: true, cvAxisA: m.cvAxisA, cvAxisB: m.cvAxisB } : {}),
      ...(m.gear ? { gear: m.gear } : {}),
    });
  }
  for (const [pinId, list] of [...pinMates.entries()].sort((x, y) => orderOf(x[0]) - orderOf(y[0]))) {
    const hostOf = (m: Mate) => (m.partAId === pinId ? m.partBId : m.partAId);
    const ordered = [...list].sort(
      (a, b) =>
        (partById.get(hostOf(a))?.fixed ? 0 : 1) - (partById.get(hostOf(b))?.fixed ? 0 : 1) ||
        (partById.get(hostOf(b))?.weight ?? 1) - (partById.get(hostOf(a))?.weight ?? 1) ||
        orderOf(hostOf(a)) - orderOf(hostOf(b))
    );
    const firstHost = hostOf(ordered[0]);
    unionOrdered(firstHost, pinId);
    for (const m of ordered) {
      const host = hostOf(m);
      if (host === firstHost) continue;
      joints.push({ type: 'revolute', partA: firstHost, partB: host, point: m.point, axis: m.axis });
    }
  }

  // --- 2. Rigid bodies: merge fixed joints upfront, then merge pairs whose mutual joints leave no relative motion ---
  for (const j of joints) {
    if (j.type === 'fixed') unionOrdered(j.partA, j.partB);
  }
  const checkedCounts = new Map<string, number>();
  const checkedTriangles = new Map<string, number>();
  const pairKey = (a: string, b: string): string => (orderOf(a) <= orderOf(b) ? `${a}|${b}` : `${b}|${a}`);
  for (let changed = true; changed; ) {
    changed = false;
    const byPair = new Map<string, Joint[]>();
    const nonGearByPair = new Map<string, Joint[]>();
    const adj = new Map<string, Set<string>>();
    for (const j of joints) {
      const a = uf.find(j.partA);
      const b = uf.find(j.partB);
      if (a === b) continue;
      const key = pairKey(a, b);
      const list = byPair.get(key) ?? [];
      list.push(j);
      byPair.set(key, list);
      if (j.type !== 'gear') {
        const ngList = nonGearByPair.get(key) ?? [];
        ngList.push(j);
        nonGearByPair.set(key, ngList);
        if (!adj.has(a)) adj.set(a, new Set());
        if (!adj.has(b)) adj.set(b, new Set());
        adj.get(a)!.add(b);
        adj.get(b)!.add(a);
      }
    }
    for (const [key, list] of byPair) {
      if (checkedCounts.get(key) === list.length) continue;
      checkedCounts.set(key, list.length);
      const a = uf.find(list[0].partA);
      const b = uf.find(list[0].partB);
      if (a === b) continue;
      // Relative twist of the pair, taken at one of their joints
      const rows: SparseRow[] = [];
      for (const j of list) {
        for (const w of constraintVectors(j, list[0].point)) rows.push({ cols: [0, 1, 2, 3, 4, 5], vals: w });
      }
      if (rows.length >= 6 && nullSpace(rows, 6, tolerance).basis.length === 0) {
        changed = unionOrdered(a, b) || changed;
      }
    }
    if (changed) continue;

    // 3-body rigid triangles: three bodies joined by non-gear joints in a braced triangle
    for (const a of adj.keys()) {
      if (uf.find(a) !== a) continue;
      const oa = orderOf(a);
      const nbs = [...(adj.get(a) ?? [])]
        .filter((x) => orderOf(x) > oa && uf.find(x) === x)
        .sort((x, y) => orderOf(x) - orderOf(y));
      for (let i = 0; i < nbs.length; i++) {
        const b = nbs[i];
        if (uf.find(b) !== b) continue;
        for (let k = i + 1; k < nbs.length; k++) {
          const c = nbs[k];
          if (uf.find(c) !== c || !adj.get(b)?.has(c)) continue;
          const eAB = nonGearByPair.get(pairKey(a, b)) ?? [];
          const eAC = nonGearByPair.get(pairKey(a, c)) ?? [];
          const eBC = nonGearByPair.get(pairKey(b, c)) ?? [];
          const totalCount = eAB.length + eAC.length + eBC.length;
          const triKey = `${a}|${b}|${c}`;
          if (checkedTriangles.get(triKey) === totalCount) continue;
          checkedTriangles.set(triKey, totalCount);
          const ref = eAB[0]?.point ?? eAC[0]?.point ?? eBC[0]?.point;
          if (!ref) continue;

          // Hold body `a` fixed; unknowns 0..5 for `b`, 6..11 for `c`
          const rows: SparseRow[] = [];
          const pushEdge = (list: Joint[], colU: number, colV: number) => {
            for (const j of list) {
              for (const w of constraintVectors(j, ref)) {
                const cols: number[] = [];
                const vals: number[] = [];
                for (let m = 0; m < 6; m++) {
                  if (w[m] === 0) continue;
                  if (colU >= 0) {
                    cols.push(colU + m);
                    vals.push(w[m]);
                  }
                  if (colV >= 0) {
                    cols.push(colV + m);
                    vals.push(-w[m]);
                  }
                }
                if (cols.length > 0) rows.push({ cols, vals });
              }
            }
          };
          pushEdge(eAB, -1, 0);
          pushEdge(eAC, -1, 6);
          pushEdge(eBC, 0, 6);
          if (rows.length >= 12 && nullSpace(rows, 12, tolerance).basis.length === 0) {
            unionOrdered(a, b);
            unionOrdered(a, c);
            changed = true;
          }
        }
      }
    }
  }

  const bodyParts = new Map<string, string[]>();
  for (const p of canonicalParts) {
    const root = uf.find(p.id);
    const list = bodyParts.get(root) ?? [];
    list.push(p.id);
    bodyParts.set(root, list);
  }
  // Each body's twist is expressed at the body's own centre
  const bodyCentre = new Map<string, V3>();
  for (const [root, ids] of bodyParts) {
    const c: V3 = [0, 0, 0];
    for (const id of ids) {
      const pos = partById.get(id)!.position;
      c[0] += pos[0] / ids.length;
      c[1] += pos[1] / ids.length;
      c[2] += pos[2] / ids.length;
    }
    bodyCentre.set(root, c);
  }
  const bodyWeight = (root: string): number =>
    (bodyParts.get(root) ?? []).reduce((s, id) => s + (partById.get(id)?.weight ?? 1), 0);
  const bodyIsFixed = (root: string): boolean =>
    (bodyParts.get(root) ?? []).some((id) => partById.get(id)?.fixed);
  const bodyIsSlenderOnly = (root: string): boolean => {
    const ids = bodyParts.get(root) ?? [];
    return ids.length > 0 && ids.every((id) => Boolean(partById.get(id)?.slender));
  };

  // --- 3. Body graph ---
  const bodyJoints: Array<{ a: string; b: string; joint: Joint }> = [];
  const neighbours = new Map<string, Set<string>>();
  const nonGearNeighbours = new Map<string, Set<string>>();
  const gearBodies = new Set<string>();
  const jointsOfBody = new Map<string, Joint[]>();
  for (const j of joints) {
    const a = uf.find(j.partA);
    const b = uf.find(j.partB);
    if (a === b) continue;
    bodyJoints.push({ a, b, joint: j });
    if (!neighbours.has(a)) neighbours.set(a, new Set());
    if (!neighbours.has(b)) neighbours.set(b, new Set());
    neighbours.get(a)!.add(b);
    neighbours.get(b)!.add(a);
    if (j.type === 'gear') {
      gearBodies.add(a);
      gearBodies.add(b);
    } else {
      if (!nonGearNeighbours.has(a)) nonGearNeighbours.set(a, new Set());
      if (!nonGearNeighbours.has(b)) nonGearNeighbours.set(b, new Set());
      nonGearNeighbours.get(a)!.add(b);
      nonGearNeighbours.get(b)!.add(a);
    }
    if (!jointsOfBody.has(a)) jointsOfBody.set(a, []);
    if (!jointsOfBody.has(b)) jointsOfBody.set(b, []);
    jointsOfBody.get(a)!.push(j);
    jointsOfBody.get(b)!.push(j);
  }
  const bodyBallPoints = new Map<string, V3[]>();
  const bodyIsBallOnly = new Map<string, boolean>();
  for (const [body, list] of jointsOfBody) {
    const onlyBalls = list.length > 0 && list.every((j) => j.type === 'spherical');
    bodyIsBallOnly.set(body, onlyBalls);
    if (onlyBalls) {
      bodyBallPoints.set(
        body,
        list.map((j) => j.point)
      );
    }
  }

  const collectFrom = (
    adj: Map<string, Set<string>>,
    start: string,
    allowed: (body: string) => boolean,
    seen: Set<string>
  ): string[] => {
    const group: string[] = [];
    const queue = [start];
    seen.add(start);
    while (queue.length > 0) {
      const cur = queue.pop()!;
      group.push(cur);
      for (const next of adj.get(cur) ?? []) {
        if (seen.has(next) || !allowed(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    return group;
  };
  const collect = (start: string, allowed: (body: string) => boolean, seen: Set<string>): string[] =>
    collectFrom(neighbours, start, allowed, seen);

  const mechanisms: Mechanism[] = [];
  const components: KinematicComponentSpec[] = [];
  const moving = new Set<string>();
  const seenBodies = new Set<string>();
  let componentId = 0;

  for (const start of bodyParts.keys()) {
    if (seenBodies.has(start)) continue;
    const assembly = collect(start, () => true, seenBodies);
    if (assembly.length < 2) continue;

    // The base of each connected assembly: all bodies marked fixed, otherwise the largest / most connected body
    const fixedGrounds = assembly.filter(bodyIsFixed);
    const groundScore = (b: string): number => bodyWeight(b) + (neighbours.get(b)?.size ?? 0) * 2;
    const pickBestGround = (pool: string[]): string =>
      pool.reduce((best, b) => {
        const sb = groundScore(b);
        const sBest = groundScore(best);
        return sb > sBest || (sb === sBest && orderOf(b) < orderOf(best)) ? b : best;
      });
    const groundSet = new Set<string>(
      fixedGrounds.length > 0 ? fixedGrounds : [pickBestGround(assembly)]
    );

    // Every structural sub-assembly connected only via gear/chain mates also needs its own frame anchor;
    // otherwise it floats with 5-6 rigid-body degrees of freedom.
    const seenStruct = new Set<string>();
    for (const member of assembly) {
      if (seenStruct.has(member)) continue;
      const comp = collectFrom(nonGearNeighbours, member, () => true, seenStruct);
      if (comp.some((b) => groundSet.has(b))) continue;
      const framePool = comp.filter((b) => !gearBodies.has(b));
      const candidates = framePool.length > 0 ? framePool : comp;
      groundSet.add(pickBestGround(candidates));
    }

    const computeDepths = (roots: Set<string>): Map<string, number> => {
      const dist = new Map<string, number>();
      const queue: string[] = [];
      for (const g of roots) {
        dist.set(g, 0);
        queue.push(g);
      }
      for (let head = 0; head < queue.length; head++) {
        const cur = queue[head];
        for (const next of neighbours.get(cur) ?? []) {
          if (dist.has(next)) continue;
          dist.set(next, dist.get(cur)! + 1);
          queue.push(next);
        }
      }
      return dist;
    };

    const runNullSpace = (subGroup: string[]) => {
      const nCols = subGroup.length * 6;
      if (nCols > MAX_UNKNOWNS) {
        return { tooLarge: true as const, nCols, column: new Map<string, number>(), basis: [] as Float64Array[], singularValues: [] as number[], hasGearJoint: false, effectiveTol: tolerance };
      }
      const effectiveTol =
        options.tolerance !== undefined
          ? tolerance
          : Math.max(0.0025, tolerance / Math.sqrt(Math.max(1, subGroup.length / 12)));
      const column = new Map(subGroup.map((b, i) => [b, i * 6]));
      const rows: SparseRow[] = [];
      let hasGearJoint = false;
      for (const { a, b, joint } of bodyJoints) {
        const ca = column.get(a);
        const cb = column.get(b);
        if (ca === undefined && cb === undefined) continue;
        if (joint.type === 'gear') hasGearJoint = true;
        const isChain = joint.type === 'gear' && joint.gear?.kind === 'chain';
        const wa =
          ca !== undefined
            ? isChain
              ? [[joint.axis[0] * joint.gear!.teethA, joint.axis[1] * joint.gear!.teethA, joint.axis[2] * joint.gear!.teethA, 0, 0, 0]]
              : constraintVectors(joint, bodyCentre.get(a)!)
            : null;
        const wb =
          cb !== undefined
            ? isChain
              ? [[joint.axis[0] * joint.gear!.teethB, joint.axis[1] * joint.gear!.teethB, joint.axis[2] * joint.gear!.teethB, 0, 0, 0]]
              : constraintVectors(joint, bodyCentre.get(b)!)
            : null;
        const count = (wa ?? wb ?? []).length;
        for (let r = 0; r < count; r++) {
          const cols: number[] = [];
          const vals: number[] = [];
          for (let k = 0; k < 6; k++) {
            if (wa && ca !== undefined && wa[r][k] !== 0) {
              cols.push(ca + k);
              vals.push(wa[r][k]);
            }
            if (wb && cb !== undefined && wb[r][k] !== 0) {
              cols.push(cb + k);
              vals.push(-wb[r][k]);
            }
          }
          if (cols.length > 0) rows.push({ cols, vals });
        }
      }
      const { basis, singularValues } = nullSpace(rows, nCols, effectiveTol);
      return { tooLarge: false as const, nCols, column, basis, singularValues, hasGearJoint, effectiveTol };
    };

    // Bodies that are linked without passing through the base are solved together
    const seenFree = new Set<string>(groundSet);
    for (const first of assembly) {
      if (seenFree.has(first)) continue;
      const group = collect(first, (b) => !groundSet.has(b), seenFree);
      group.sort((x, y) => bodyWeight(y) - bodyWeight(x) || orderOf(x) - orderOf(y));

      const initial = runNullSpace(group);
      if (initial.tooLarge) {
        if (!options._rescued && options.frictionPinMates && options.frictionPinMates.length > 0) {
          const maxBodies = Math.floor(MAX_UNKNOWNS / 6);
          const groupSet = new Set(group);
          const candidateEdges: Array<{
            link: [string, string];
            ba: string;
            bb: string;
            priority: number;
            score: number;
          }> = [];
          for (const link of options.frictionPinMates) {
            if (!partById.has(link[0]) || !partById.has(link[1])) continue;
            const ba = uf.find(link[0]);
            const bb = uf.find(link[1]);
            if (ba === bb) continue;
            if (!groupSet.has(ba) && !groupSet.has(bb)) continue;
            const aIn = groupSet.has(ba);
            const bIn = groupSet.has(bb);
            const aGround = groundSet.has(ba);
            const bGround = groundSet.has(bb);
            if ((!aIn && !aGround) || (!bIn && !bGround)) continue;
            const hasGear = gearBodies.has(ba) || gearBodies.has(bb);
            const touchesGround = aGround || bGround ? 0 : 1;
            const minW = Math.min(bodyWeight(ba), bodyWeight(bb));
            candidateEdges.push({
              link,
              ba,
              bb,
              priority: (hasGear ? 2 : 0) + touchesGround,
              score: minW,
            });
          }
          if (candidateEdges.length > 0) {
            candidateEdges.sort(
              (x, y) =>
                x.priority - y.priority ||
                x.score - y.score ||
                orderOf(x.ba) - orderOf(y.ba) ||
                orderOf(x.bb) - orderOf(y.bb)
            );
            // Simulate merging body-graph nodes until no free subgroup in `group` exceeds maxBodies
            const simUf = new UnionFind();
            const simGround = new Set<string>(groundSet);
            const isSimGrounded = (b: string) => simGround.has(simUf.find(b));
            const rescueLinks: Array<[string, string]> = [];
            const maxFreeComponentSize = (): number => {
              const seenSim = new Set<string>();
              let largest = 0;
              for (const node of group) {
                const rn = simUf.find(node);
                if (isSimGrounded(rn) || seenSim.has(rn)) continue;
                let count = 0;
                const q = [rn];
                seenSim.add(rn);
                for (let head = 0; head < q.length; head++) {
                  const cur = q[head];
                  count++;
                  for (const candNode of group) {
                    if (simUf.find(candNode) !== cur) continue;
                    for (const nb of neighbours.get(candNode) ?? []) {
                      const rnb = simUf.find(nb);
                      if (isSimGrounded(rnb) || seenSim.has(rnb)) continue;
                      seenSim.add(rnb);
                      q.push(rnb);
                    }
                  }
                }
                if (count > largest) largest = count;
              }
              return largest;
            };
            for (const edge of candidateEdges) {
              const ra = simUf.find(edge.ba);
              const rb = simUf.find(edge.bb);
              if (ra === rb) continue;
              const ga = simGround.has(ra);
              const gb = simGround.has(rb);
              simUf.union(ra, rb);
              if (ga || gb) simGround.add(simUf.find(ra));
              rescueLinks.push(edge.link);
              if (rescueLinks.length % 10 === 0 && maxFreeComponentSize() <= maxBodies) break;
            }
            if (rescueLinks.length > 0) {
              return analyzeMobility(parts, mates, {
                ...options,
                rigidLinks: [...(options.rigidLinks ?? []), ...rescueLinks],
                _rescued: true,
              });
            }
          }
        }
        warnings.push(
          `Subansamblu cu ${group.length} corpuri mobile: prea mare pentru analiză, tratat ca fix.`
        );
        continue;
      }
      const initialKept = initial.singularValues.find((s) => s >= initial.effectiveTol);
      if (initial.basis.length === 0) {
        if (initialKept !== undefined && initialKept < initial.effectiveTol * 4) {
          spectrumGaps.push({
            bodies: group.length,
            lowest: initial.singularValues.slice(0, 12),
            largestZero: 0,
            smallestKept: initialKept,
          });
        }
        continue;
      }

      // Stationary bodies act as part of the frame; add them to groundSet and re-solve each
      // connected moving subgroup separately so independent mechanisms never couple through noise.
      const movingInGroup = new Set<string>();
      for (const vec of initial.basis) {
        const mags = group.map((_, i) =>
          Math.max(
            Math.hypot(vec[i * 6], vec[i * 6 + 1], vec[i * 6 + 2]),
            Math.hypot(vec[i * 6 + 3], vec[i * 6 + 4], vec[i * 6 + 5])
          )
        );
        const maxMag = Math.max(...mags);
        if (maxMag < 1e-9) continue;
        group.forEach((b, i) => {
          if (mags[i] > maxMag * MOTION_FLOOR && mags[i] > 1e-7) movingInGroup.add(b);
        });
      }
      for (const b of group) {
        if (!movingInGroup.has(b)) groundSet.add(b);
      }
      const depth = computeDepths(groundSet);

      const movingSeen = new Set<string>();
      const movingSubGroups: string[][] = [];
      for (const b of movingInGroup) {
        if (movingSeen.has(b)) continue;
        const subGroup = collect(b, (x) => movingInGroup.has(x), movingSeen);
        subGroup.sort((x, y) => bodyWeight(y) - bodyWeight(x) || orderOf(x) - orderOf(y));
        movingSubGroups.push(subGroup);
      }

      for (const subGroup of movingSubGroups) {
        const solved = subGroup.length === group.length ? initial : runNullSpace(subGroup);
        if (solved.tooLarge) {
          warnings.push(
            `Subansamblu cu ${subGroup.length} corpuri mobile: prea mare pentru analiză, tratat ca fix.`
          );
          continue;
        }
        const { nCols, column, basis, singularValues, hasGearJoint, effectiveTol } = solved;
        const kept = singularValues.find((s) => s >= effectiveTol);
        if (basis.length > 0 || (kept !== undefined && kept < effectiveTol * 4)) {
          spectrumGaps.push({
            bodies: subGroup.length,
            lowest: singularValues.slice(0, basis.length + 12),
            largestZero: basis.length > 0 ? singularValues[basis.length - 1] : 0,
            smallestKept: kept ?? Infinity,
          });
        }
        if (basis.length === 0) continue;

        const k = basis.length;
        type GroupModeEntry = {
          mechanism: Mechanism;
          bodies: Set<string>;
          driver: JointCoordinate | null;
          modeIndex: number;
          scale: number;
        };
        const groupModes: GroupModeEntry[] = [];

        // Twist of a body in a null vector, with the linear velocity taken at point `p`
        const twistAt = (vec: Float64Array, body: string, p: V3): { omega: V3; velocity: V3 } => {
          const col = column.get(body);
          if (col === undefined) return { omega: [0, 0, 0], velocity: [0, 0, 0] };
          const omega: V3 = [vec[col], vec[col + 1], vec[col + 2]];
          const atCentre: V3 = [vec[col + 3], vec[col + 4], vec[col + 5]];
          return { omega, velocity: add(atCentre, cross(omega, sub(p, bodyCentre.get(body)!))) };
        };

        // --- Joint coordinates: the relative motion each joint allows, measured per null vector ---
        const coordinates: JointCoordinate[] = [];
        for (const { a, b, joint } of bodyJoints) {
          if (!column.has(a) && !column.has(b)) continue;
          const freedoms: Array<['rotate' | 'slide', V3]> =
            joint.type === 'revolute'
              ? [['rotate', joint.axis]]
              : joint.type === 'cylindrical'
                ? [
                    ['rotate', joint.axis],
                    ['slide', joint.axis],
                  ]
                : joint.type === 'prismatic'
                  ? [['slide', joint.axis]]
                  : joint.type === 'spherical'
                    ? [
                        ['rotate', [1, 0, 0]],
                        ['rotate', [0, 1, 0]],
                        ['rotate', [0, 0, 1]],
                      ]
                    : [];
          const da = depth.get(a) ?? 0;
          const db = depth.get(b) ?? 0;
          // The body further from the base is the one this joint carries; break equal-depth ties cleanly
          // so a passive slender/ball link is never arbitrary-host dependent.
          const aSlender = bodyIsSlenderOnly(a) || Boolean(bodyIsBallOnly.get(a));
          const bSlender = bodyIsSlenderOnly(b) || Boolean(bodyIsBallOnly.get(b));
          const carried =
            da !== db
              ? da > db
                ? a
                : b
              : aSlender !== bSlender
                ? aSlender
                  ? a
                  : b
                : bodyWeight(a) !== bodyWeight(b)
                  ? bodyWeight(a) < bodyWeight(b)
                    ? a
                    : b
                  : orderOf(a) < orderOf(b)
                    ? a
                    : b;
          const priority =
            joint.type === 'spherical'
              ? 2
              : bodyIsSlenderOnly(carried) || bodyIsBallOnly.get(carried)
                ? 1
                : 0;
          for (const [kind, axis] of freedoms) {
            const values = basis.map((vec) => {
              const ta = twistAt(vec, a, joint.point);
              const tb = twistAt(vec, b, joint.point);
              const rel = kind === 'rotate' ? sub(ta.omega, tb.omega) : sub(ta.velocity, tb.velocity);
              return rel[0] * axis[0] + rel[1] * axis[1] + rel[2] * axis[2];
            });
            coordinates.push({
              values,
              kind,
              a,
              b,
              axis,
              point: joint.point,
              jointType: joint.type,
              depth: Math.min(da, db),
              weight: bodyWeight(carried),
              priority,
            });
          }
        }
        // Prefer real mechanical joints nearest the base first, then slender/ball links, then spherical spin
        coordinates.sort(
          (x, y) =>
            x.priority - y.priority ||
            x.depth - y.depth ||
            y.weight - x.weight ||
            orderOf(x.a) - orderOf(y.a) ||
            orderOf(x.b) - orderOf(y.b)
        );

        // --- Differentials: a planet body P spins on a carrier C and meshes with two side bodies ---
        const differentialCoordinates = (
          group: string[],
          cols: Map<string, number>,
          coords: JointCoordinate[],
          twist: typeof twistAt,
          vecs: Float64Array[]
        ): JointCoordinate[] => {
          const inGroup = new Set(group);
          const result: JointCoordinate[] = [];
          const usedCarriers = new Set<string>();
          for (const planet of group) {
            const pJoints = bodyJoints.filter(({ a, b }) => a === planet || b === planet);
            const other = (e: { a: string; b: string }) => (e.a === planet ? e.b : e.a);
            const gearSides = new Set(pJoints.filter((e) => e.joint.type === 'gear').map(other));
            if (gearSides.size < 2) continue;
            for (const e of pJoints) {
              if (e.joint.type !== 'revolute' && e.joint.type !== 'cylindrical') continue;
              const carrier = other(e);
              if (!inGroup.has(carrier) || gearSides.has(carrier) || usedCarriers.has(carrier)) continue;
              const sides = [...gearSides].filter((s) => s !== carrier && inGroup.has(s));
              if (sides.length < 2) continue;
              // A real differential: the carrier turns on both side shafts, all on one common axis
              const bearingWith = (side: string) =>
                bodyJoints.find(
                  ({ a, b, joint }) =>
                    (joint.type === 'revolute' || joint.type === 'cylindrical') &&
                    ((a === carrier && b === side) || (b === carrier && a === side))
                );
              const sideBearings = sides.map(bearingWith).filter((x): x is NonNullable<typeof x> => Boolean(x));
              if (sideBearings.length < 2) continue;
              const bearing = sideBearings[0];
              const coaxial = sideBearings.every(({ joint }) => {
                const ax = bearing.joint.axis;
                if (Math.abs(joint.axis[0] * ax[0] + joint.axis[1] * ax[1] + joint.axis[2] * ax[2]) < 0.999) return false;
                const d = sub(joint.point, bearing.joint.point);
                const t = d[0] * ax[0] + d[1] * ax[1] + d[2] * ax[2];
                return len(sub(d, scl(ax, t))) < 0.1;
              });
              const planetSpin = coords.find(
                (c) => c.kind === 'rotate' && ((c.a === planet && c.b === carrier) || (c.a === carrier && c.b === planet))
              );
              if (!coaxial || !planetSpin) continue;
              // Any stationary body adjacent to the group serves as the reference frame
              let frame: string | undefined;
              for (const g of group) {
                for (const n of neighbours.get(g) ?? []) {
                  if (!cols.has(n) && groundSet.has(n)) frame = frame ?? n;
                }
              }
              if (!frame) continue;
              const axis = bearing.joint.axis;
              const point = bearing.joint.point;
              result.push({
                values: vecs.map((vec) => {
                  // Same convention as joint coordinates: (omega_a - omega_b) . axis, with a = frame at rest
                  const w = twist(vec, carrier, point).omega;
                  return -(w[0] * axis[0] + w[1] * axis[1] + w[2] * axis[2]);
                }),
                kind: 'rotate',
                a: frame,
                b: carrier,
                axis,
                point,
                jointType: 'revolute',
                depth: depth.get(carrier) ?? 0,
                weight: bodyWeight(carrier),
                priority: 0,
              });
              result.push(planetSpin);
              usedCarriers.add(carrier);
              break;
            }
          }
          return result;
        };

        // --- Choose k independent, well-conditioned joint coordinates as the drivers ---
        const drivers: Array<JointCoordinate | null> = [];
        const driverRows: number[][] = [];
        const orthonormal: number[][] = [];
        const tryAdd = (values: number[], coordinate: JointCoordinate | null, minRelNorm: number): void => {
          const valNorm = Math.hypot(...values);
          if (valNorm < 1e-8) return;
          const residual = values.slice();
          for (const q of orthonormal) {
            let proj = 0;
            for (let i = 0; i < k; i++) proj += residual[i] * q[i];
            for (let i = 0; i < k; i++) residual[i] -= proj * q[i];
          }
          const norm = Math.hypot(...residual);
          if (norm < 1e-5 || norm < minRelNorm * valNorm) return;
          orthonormal.push(residual.map((x) => x / norm));
          driverRows.push(values);
          drivers.push(coordinate);
        };
        // Differentials first: drive the carrier (planets locked, both outputs turn together)
        // and the planet spin (carrier held, outputs counter-rotate), instead of one output at a time.
        for (const c of differentialCoordinates(subGroup, column, coordinates, twistAt, basis)) tryAdd(c.values, c, 0.25);
        for (const minRel of [0.25, 0.05]) {
          for (const c of coordinates) {
            if (drivers.length === k) break;
            tryAdd(c.values, c, minRel);
          }
        }
        // Complete any remaining nullspace directions with orthogonal standard basis rows
        for (let i = 0; i < k && drivers.length < k; i++) {
          const basisDir = Array.from({ length: k }, (_, n) => (n === i ? 1 : 0));
          for (const q of orthonormal) {
            let proj = 0;
            for (let m = 0; m < k; m++) proj += basisDir[m] * q[m];
            for (let m = 0; m < k; m++) basisDir[m] -= proj * q[m];
          }
          const norm = Math.hypot(...basisDir);
          if (norm < 1e-6) continue;
          const unit = basisDir.map((x) => x / norm);
          orthonormal.push(unit);
          driverRows.push(unit);
          drivers.push(null);
        }

        // Mode i: driver i moves by one unit while every other driver is held still
        const combination = invertMatrix(driverRows);
        if (!combination) {
          warnings.push('Baza de mișcări a unui subansamblu nu a putut fi construită.');
          continue;
        }

        for (let modeIndex = 0; modeIndex < k; modeIndex++) {
          const mode = new Float64Array(nCols);
          for (let n = 0; n < k; n++) {
            const factor = combination[n][modeIndex];
            if (factor === 0) continue;
            const vec = basis[n];
            for (let c = 0; c < nCols; c++) mode[c] += factor * vec[c];
          }

          const twists = subGroup.map((_, i) => ({
            omega: [mode[i * 6], mode[i * 6 + 1], mode[i * 6 + 2]] as V3,
            velocity: [mode[i * 6 + 3], mode[i * 6 + 4], mode[i * 6 + 5]] as V3,
          }));
          const magnitude = twists.map((t) => Math.max(len(t.omega), len(t.velocity)));
          const largest = Math.max(...magnitude);
          if (largest < 1e-9) continue;
          // Null vectors of a slightly misaligned model are only approximate: bodies that should
          // stand still pick up a twist of the order of (misalignment / weakest real constraint),
          // about 2% on the 42122 model. Anything below MOTION_FLOOR of the largest twist is that
          // leakage, not motion. Real ratios this small need reductions beyond 1:200.
          const isMoving = magnitude.map((x) => x > largest * MOTION_FLOOR && x > 1e-7);
          // Raw null vectors have no driver joint: normalise them by their largest twist
          const scale = drivers[modeIndex] ? 1 : 1 / largest;

          const members: MechanismMember[] = [];
          const movingBodies = new Set<string>();
          let allPassiveBodies = true;
          subGroup.forEach((body, i) => {
            if (!isMoving[i]) return;
            movingBodies.add(body);
            const omega = scl(twists[i].omega, scale);
            const velocity = scl(twists[i].velocity, scale);
            const speed = len(omega);
            const turns = len(twists[i].omega) > magnitude[i] * 1e-3;
            const centre = bodyCentre.get(body)!;

            // Check whether this body's motion is passive self-spin:
            // (a) slender part spinning in place, (b) 1- or 2-ball link spinning about its ball(s) without translating,
            // or (c) guided piston/slider only rotating in place without sliding.
            let bodyPassive = bodyIsSlenderOnly(body);
            if (!bodyPassive && turns && bodyIsBallOnly.get(body)) {
              const pts = bodyBallPoints.get(body) ?? [];
              if (pts.length >= 2) {
                const span = sub(pts[pts.length - 1], pts[0]);
                const spanLen = len(span);
                const v0 = add(velocity, cross(omega, sub(pts[0], centre)));
                const v1 = add(velocity, cross(omega, sub(pts[pts.length - 1], centre)));
                if (
                  spanLen > 1e-3 &&
                  len(v0) < 0.08 * speed &&
                  len(v1) < 0.08 * speed &&
                  len(cross(scl(omega, 1 / speed), scl(span, 1 / spanLen))) < 0.25
                ) {
                  bodyPassive = true;
                }
              } else if (pts.length === 1) {
                const vBall = add(velocity, cross(omega, sub(pts[0], centre)));
                if (len(vBall) < 0.08 * speed) bodyPassive = true;
              }
            } else if (!bodyPassive && turns && jointsOfBody.get(body)) {
              const bJoints = jointsOfBody.get(body)!;
              const ball = bJoints.find((j) => j.type === 'spherical');
              const guide = bJoints.find((j) => j.type === 'cylindrical');
              if (ball && guide) {
                const vAtBall = add(velocity, cross(omega, sub(ball.point, centre)));
                if (len(vAtBall) < 0.08 * speed) bodyPassive = true;
              }
            }
            if (!bodyPassive) allPassiveBodies = false;

            for (const partId of bodyParts.get(body) ?? []) {
              if (turns) {
                members.push({
                  partId,
                  mode: 'rotate',
                  // Point of the rotation axis closest to the body centre
                  pivot: add(centre, scl(cross(omega, velocity), 1 / (speed * speed))),
                  axis: scl(omega, 1 / speed),
                  ratio: speed,
                });
              } else {
                members.push({
                  partId,
                  mode: 'translate',
                  pivot: partById.get(partId)?.position ?? centre,
                  axis: normalize(velocity),
                  ratio: len(velocity),
                });
              }
            }
          });
          if (members.length === 0) continue;

          // The driver is the heaviest part of the body carried by the driving joint
          const driver = drivers[modeIndex];
          let driverBody = subGroup[magnitude.indexOf(largest)];
          if (driver) {
            const candidates = [driver.a, driver.b].filter((body) => movingBodies.has(body));
            if (candidates.length > 0) {
              driverBody = candidates.reduce((best, body) =>
                (depth.get(body) ?? 0) > (depth.get(best) ?? 0) ? body : best
              );
            }
          }
          const driverPartId = (bodyParts.get(driverBody) ?? []).reduce((best, id) =>
            (partById.get(id)?.weight ?? 1) > (partById.get(best)?.weight ?? 1) ? id : best
          );

          const partIds = members.map((m) => m.partId);
          const passive = allPassiveBodies || partIds.every((id) => partById.get(id)?.slender);
          const mechanism: Mechanism = {
            id: `mech-${mechanisms.length}`,
            componentId: -1,
            driverPartId,
            driverKind: driver?.kind ?? (members[0].mode === 'rotate' ? 'rotate' : 'slide'),
            partIds,
            members,
            passive,
            hasGear:
              hasGearJoint &&
              bodyJoints.some(
                ({ a, b, joint }) => joint.type === 'gear' && (movingBodies.has(a) || movingBodies.has(b))
              ),
          };
          mechanisms.push(mechanism);
          groupModes.push({ mechanism, bodies: movingBodies, driver, modeIndex, scale });
          if (!passive) for (const id of partIds) moving.add(id);
        }

        // Motions that move a common body belong to one component. Bodies that never move act
        // as part of the base, so mechanisms hanging off different fixed bodies stay separate.
        const coupled = new UnionFind();
        for (const { bodies } of groupModes) {
          const [firstBody, ...rest] = bodies;
          for (const body of rest) coupled.union(firstBody, body);
        }
        const componentOf = new Map<string, number>();
        const entriesByComp = new Map<number, GroupModeEntry[]>();
        for (const entry of groupModes) {
          const root = coupled.find(entry.bodies.values().next().value as string);
          let id = componentOf.get(root);
          if (id === undefined) {
            id = componentId++;
            componentOf.set(root, id);
          }
          entry.mechanism.componentId = id;
          const list = entriesByComp.get(id) ?? [];
          list.push(entry);
          entriesByComp.set(id, list);
        }

        const findGearCarrier = (a: string, b: string): string | null => {
          const bfsDist = (start: string): Map<string, number> => {
            const d = new Map<string, number>([[start, 0]]);
            const q = [start];
            for (let h = 0; h < q.length; h++) {
              const cur = q[h];
              const curD = d.get(cur)!;
              if (curD >= 2) continue;
              for (const nb of nonGearNeighbours.get(cur) ?? []) {
                if (!d.has(nb)) {
                  d.set(nb, curD + 1);
                  q.push(nb);
                }
              }
            }
            return d;
          };
          const distA = bfsDist(a);
          const distB = bfsDist(b);
          let best: string | null = null;
          let bestMax = Infinity;
          let bestSum = Infinity;
          let bestGround = 1;
          let bestWeight = -Infinity;
          for (const [c, da] of distA) {
            if (da === 0) continue;
            const db = distB.get(c);
            if (db === undefined || db === 0) continue;
            const maxD = Math.max(da, db);
            const sumD = da + db;
            const g = groundSet.has(c) ? 0 : 1;
            const w = bodyWeight(c);
            if (
              maxD < bestMax ||
              (maxD === bestMax &&
                (sumD < bestSum ||
                  (sumD === bestSum && (g < bestGround || (g === bestGround && w > bestWeight)))))
            ) {
              best = c;
              bestMax = maxD;
              bestSum = sumD;
              bestGround = g;
              bestWeight = w;
            }
          }
          return best;
        };

        for (const [compId, entries] of entriesByComp) {
          const compMovingSet = new Set<string>();
          for (const e of entries) {
            for (const b of e.bodies) compMovingSet.add(b);
          }

          const compBodies: KinematicBodySpec[] = [];
          const bodyIdx = new Map<string, number>();
          const ensureBody = (bodyId: string, forceGrounded = false): number => {
            const existing = bodyIdx.get(bodyId);
            if (existing !== undefined) return existing;
            const idx = compBodies.length;
            bodyIdx.set(bodyId, idx);
            compBodies.push({
              id: bodyId,
              partIds: [...(bodyParts.get(bodyId) ?? [])],
              centre: bodyCentre.get(bodyId)!,
              grounded: forceGrounded || groundSet.has(bodyId) || !compMovingSet.has(bodyId),
            });
            return idx;
          };

          for (const b of compMovingSet) ensureBody(b, false);

          const compJoints: KinematicJointSpec[] = [];
          for (const { a, b, joint } of bodyJoints) {
            if (joint.type === 'fixed') continue;
            if (!compMovingSet.has(a) && !compMovingSet.has(b)) continue;
            const idxA = ensureBody(a, !compMovingSet.has(a));
            const idxB = ensureBody(b, !compMovingSet.has(b));
            let carrierBody = -1;
            if (joint.type === 'gear') {
              const carrier = findGearCarrier(a, b);
              if (carrier) {
                carrierBody = ensureBody(carrier, !compMovingSet.has(carrier));
              }
            }
            compJoints.push({
              type: joint.type,
              bodyA: idxA,
              bodyB: idxB,
              point: joint.point,
              axis: joint.axis,
              ...(joint.slideLimits ? { slideLimits: joint.slideLimits } : {}),
              ...(joint.cv ? { cv: true, cvAxisA: joint.cvAxisA, cvAxisB: joint.cvAxisB } : {}),
              ...(joint.gear ? { gear: joint.gear } : {}),
              carrierBody,
            });
          }

          for (const e of entries) {
            if (e.driver) {
              ensureBody(e.driver.a, !compMovingSet.has(e.driver.a));
              ensureBody(e.driver.b, !compMovingSet.has(e.driver.b));
            }
          }

          const compDrivers: KinematicDriverSpec[] = entries.map((e) => {
            const movingBodyIndices = Array.from(e.bodies, (b) => bodyIdx.get(b)!);
            if (e.driver) {
              return {
                mechanismId: e.mechanism.id,
                passive: e.mechanism.passive,
                movingBodyIndices,
                jointDriver: {
                  kind: e.driver.kind,
                  bodyA: bodyIdx.get(e.driver.a)!,
                  bodyB: bodyIdx.get(e.driver.b)!,
                  point: e.driver.point,
                  axis: e.driver.axis,
                  spherical: e.driver.jointType === 'spherical',
                },
              };
            }
            const row = driverRows[e.modeIndex];
            const fallbackTwist = new Array<number>(compBodies.length * 6).fill(0);
            for (let bi = 0; bi < compBodies.length; bi++) {
              if (compBodies[bi].grounded) continue;
              const col = column.get(compBodies[bi].id);
              if (col === undefined) continue;
              for (let d = 0; d < 6; d++) {
                let val = 0;
                for (let n = 0; n < k; n++) {
                  val += row[n] * basis[n][col + d];
                }
                fallbackTwist[bi * 6 + d] = val / e.scale;
              }
            }
            return {
              mechanismId: e.mechanism.id,
              passive: e.mechanism.passive,
              movingBodyIndices,
              jointDriver: null,
              fallbackTwist,
            };
          });

          const loopUf = new UnionFind();
          const seenLoopEdges = new Set<string>();
          let hasClosedLoop = false;
          for (const j of compJoints) {
            if (j.type === 'gear') continue;
            const nA = compBodies[j.bodyA].grounded ? 'GND' : String(j.bodyA);
            const nB = compBodies[j.bodyB].grounded ? 'GND' : String(j.bodyB);
            if (nA === nB) continue;
            const eKey = nA < nB ? `${nA}|${nB}` : `${nB}|${nA}`;
            if (seenLoopEdges.has(eKey)) continue;
            seenLoopEdges.add(eKey);
            if (!loopUf.union(nA, nB)) hasClosedLoop = true;
          }

          components.push({
            componentId: compId,
            bodies: compBodies,
            joints: compJoints,
            drivers: compDrivers,
            hasClosedLoop,
          });
        }
      }
    }
  }

  const active = mechanisms.filter((m) => !m.passive);
  return {
    bodies: Array.from(bodyParts.values()),
    mechanisms,
    components,
    dof: active.length,
    passiveDof: mechanisms.length - active.length,
    anchoredPartIds: parts.filter((p) => !moving.has(p.id)).map((p) => p.id),
    movingPartIds: Array.from(moving),
    spectrumGaps,
    warnings,
  };
}
