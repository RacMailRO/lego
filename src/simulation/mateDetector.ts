/**
 * Mate detection: finds which connector of one part engages which connector of another,
 * purely from geometry, and names the resulting joint.
 *
 * Input connectors are in each part's local frame (relative to its position/quaternion).
 * Pure module (no three.js, no store) so it can run in tests and in a worker.
 */
import type { ExtractedConnector } from '../ldraw/connectorExtractor';

type V3 = [number, number, number];
type Q4 = [number, number, number, number];

/** Kinematic joint a mate creates between two parts (true geometry, before any friction policy). */
export type JointType =
  /** Round pin in a round or cross hole: rotation about the axis. */
  | 'revolute'
  /** Axle in a round hole: rotation about the axis and sliding along it. */
  | 'cylindrical'
  /** Axle in a cross hole: sliding along the axis only (held by friction in practice). */
  | 'prismatic'
  /** Ball in a socket. */
  | 'spherical'
  /** Meshing teeth: couples the motion of two gears (or a pinion and a rack). */
  | 'gear';

export type GearMeshKind = 'parallel' | 'perpendicular' | 'worm' | 'rack' | 'chain' | 'screw';

export interface MatePart {
  id: string;
  position: V3;
  quaternion: Q4;
  connectors: ExtractedConnector[];
}

export interface Mate {
  id: string;
  joint: JointType;
  /** Male side (pin, axle, ball) or, for gears, the first gear. */
  partAId: string;
  connectorAId: string;
  /** Female side (hole, bore, socket) or the second gear. */
  partBId: string;
  connectorBId: string;
  /** World point on the joint: middle of the engaged length, ball centre, or gear pitch point. */
  point: V3;
  /** World joint axis (the female connector's axis; for gears, gear A's axis). */
  axis: V3;
  /** Engaged length in studs (0 for balls and gears). */
  overlap: number;
  /** Pin with friction ribs. */
  friction?: boolean;
  /** True when axial sliding is an intentional linear guide (e.g. rack carriage on guide rail). */
  freeSlide?: boolean;
  /** Physical travel bounds [min, max] in studs along `axis` (relative to rest) for bounded sliders. */
  slideLimits?: [number, number];
  /** True for constant-velocity ball/socket pairs (1:1 homokinetic spin across the bend). */
  cv?: boolean;
  cvAxisA?: V3;
  cvAxisB?: V3;
  gear?: {
    kind: GearMeshKind;
    teethA: number;
    teethB: number;
    /** World direction in which the two pitch surfaces move together at the pitch point. */
    tangent: V3;
    /** Worm / lead-screw meshes: which side is the screw, its world axis, and pitch. */
    wormIsA?: boolean;
    wormAxis?: V3;
    leadPitch?: number;
  };
}

export interface MateWarning {
  kind: 'gear_distance';
  partIds: [string, string];
  message: string;
}

export interface MateDetectionResult {
  mates: Mate[];
  warnings: MateWarning[];
}

export interface WorldConnector {
  partId: string;
  connector: ExtractedConnector;
  /** World origin and unit axis. */
  o: V3;
  a: V3;
  up?: V3;
  /** World shaft axis of a `looseFit` fork. */
  shaft?: V3;
}

/** Tolerances in studs / radians; LEGO play and LDraw placement errors are well inside them. */
export const MATE_TOLERANCE = {
  /** cos(2 deg): maximum angle between engaged axes. */
  parallelCos: 0.99939,
  /** Maximum distance between the two axis lines (slightly over 1 LDU = 0.05M to avoid float rejection). */
  axisDistance: 0.055,
  /** Minimum engaged length for a pin or axle to count as inserted. */
  minOverlap: 0.2,
  /** Maximum distance between a ball centre and its socket centre. */
  ballDistance: 0.15,
  /** cos(20 deg): axis angle accepted when either connector is a `looseFit` fork. */
  looseFitCos: 0.9397,
  /** Axis-line distance accepted when either connector is a `looseFit` fork. */
  looseFitAxisDistance: 0.3,
  /** Second-chance tolerances for otherwise unmated parts (~2.2 LDU offset, 5 deg tilt). */
  secondChanceParallelCos: 0.9962,
  secondChanceAxisDistance: 0.11,
  secondChanceMinOverlap: 0.12,
  secondChanceBallDistance: 0.22,
  /** Gear centre-distance error accepted as meshing. */
  gearDistance: 0.08,
  /** Gear centre-distance error reported as "almost meshing". */
  gearNearMiss: 0.3,
};

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scl = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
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

/** Rotates a vector by a unit quaternion [x, y, z, w]. */
export function rotateByQuaternion(q: Q4, v: V3): V3 {
  const [x, y, z, w] = q;
  // t = 2 * cross(q.xyz, v);  v' = v + w * t + cross(q.xyz, t)
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}

export function toWorldConnectors(part: MatePart): WorldConnector[] {
  return part.connectors.map((c) => ({
    partId: part.id,
    connector: c,
    o: add(rotateByQuaternion(part.quaternion, c.origin), part.position),
    a: normalize(rotateByQuaternion(part.quaternion, c.axis)),
    ...(c.up ? { up: normalize(rotateByQuaternion(part.quaternion, c.up)) } : {}),
    ...(c.shaftAxis ? { shaft: normalize(rotateByQuaternion(part.quaternion, c.shaftAxis)) } : {}),
  }));
}

const MALE_KINDS = new Set(['pin_male', 'axle_shaft', 'ball_stud', 'slider', 'clutch_male']);
const FEMALE_KINDS = new Set(['pin_hole', 'axle_bore', 'ball_socket', 'slider_bore', 'clutch_female']);

function jointFor(maleKind: string, femaleKind: string): JointType | null {
  if (maleKind === 'pin_male' && (femaleKind === 'pin_hole' || femaleKind === 'axle_bore')) {
    return 'revolute';
  }
  if (maleKind === 'axle_shaft' && femaleKind === 'pin_hole') return 'cylindrical';
  if (maleKind === 'axle_shaft' && femaleKind === 'axle_bore') return 'prismatic';
  if (maleKind === 'ball_stud' && femaleKind === 'ball_socket') return 'spherical';
  // A piston in its cylinder is a linear guide: it travels along the bore and nothing else
  if (maleKind === 'slider' && femaleKind === 'slider_bore') return 'prismatic';
  // Engaged dog clutch locks driving ring rotationally to the clutch gear / joiner
  if (maleKind === 'clutch_male' && femaleKind === 'clutch_female') return 'prismatic';
  return null;
}

export interface ConnectorMatch {
  joint: JointType;
  point: V3;
  axis: V3;
  overlap: number;
  slideLimits?: [number, number];
  cv?: boolean;
  cvAxisA?: V3;
  cvAxisB?: V3;
}

export interface ConnectorToleranceOverride {
  parallelCos: number;
  axisDistance: number;
  minOverlap: number;
  ballDistance: number;
}

/**
 * Tests whether a male connector is engaged in a female one. Returns the joint geometry,
 * or null when the kinds are incompatible or the connectors are not coaxial and overlapping.
 */
export function matchConnectors(
  male: WorldConnector,
  female: WorldConnector,
  toleranceOverride?: ConnectorToleranceOverride
): ConnectorMatch | null {
  const joint = jointFor(male.connector.kind, female.connector.kind);
  if (!joint) return null;

  const tol = toleranceOverride ?? MATE_TOLERANCE;

  if (joint === 'spherical') {
    if (len(sub(male.o, female.o)) > tol.ballDistance) return null;
    const isCv = Boolean(male.connector.cv && female.connector.cv);
    return {
      joint,
      point: female.o,
      axis: female.a,
      overlap: 0,
      ...(isCv ? { cv: true, cvAxisA: male.a, cvAxisB: female.a } : {}),
    };
  }

  const loose = Boolean(male.connector.looseFit || female.connector.looseFit);
  const minCos = loose ? MATE_TOLERANCE.looseFitCos : tol.parallelCos;
  if (Math.abs(dot(male.a, female.a)) < minCos) return null;
  const w = sub(male.o, female.o);
  const t = dot(w, female.a);
  const maxAxisDistance = loose ? MATE_TOLERANCE.looseFitAxisDistance : tol.axisDistance;
  const axisDistance = len(sub(w, scl(female.a, t)));
  if (axisDistance > maxAxisDistance) return null;

  const halfM = male.connector.length / 2;
  const halfF = female.connector.length / 2;
  const lo = Math.max(t - halfM, -halfF);
  const hi = Math.min(t + halfM, halfF);
  const overlap = hi - lo;
  if (overlap < tol.minOverlap) return null;

  // A fork that only roughly holds its cross: an exact revolute would over-constrain the
  // shaft / cross / shaft loop and lock it. Keep the cross on the fork's shaft axis and pass
  // the shaft's spin across it (homokinetic row), leaving the small tilt free.
  const fork = female.connector.looseFit ? female : male.connector.looseFit ? male : null;
  const inexact =
    Math.abs(dot(male.a, female.a)) < MATE_TOLERANCE.parallelCos || axisDistance > MATE_TOLERANCE.axisDistance;
  if (fork?.shaft && inexact) {
    return { joint: 'spherical', point: fork.o, axis: fork.a, overlap, cv: true, cvAxisA: fork.shaft, cvAxisB: fork.shaft };
  }

  // Project onto the male shaft/pin axis so every hole on the same straight shaft is strictly collinear.
  const pointOnFemale = add(female.o, scl(female.a, (lo + hi) / 2));
  const point = add(male.o, scl(male.a, dot(sub(pointOnFemale, male.o), male.a)));

  let slideLimits: [number, number] | undefined;
  if (
    male.connector.kind === 'slider' &&
    female.connector.kind === 'slider_bore' &&
    female.connector.boundedStroke
  ) {
    const tMin = halfM - halfF;
    const tMax = halfF + halfM - 0.4;
    const dMinF = Math.min(0, tMin - t);
    const dMaxF = Math.max(0, tMax - t);
    slideLimits = dot(male.a, female.a) >= 0 ? [dMinF, dMaxF] : [-dMaxF, -dMinF];
  }

  return {
    joint,
    point,
    axis: male.a,
    overlap,
    ...(slideLimits ? { slideLimits } : {}),
  };
}

/**
 * Effective pitch radius when two bevel-type gears mesh at 90 degrees: their teeth engage on
 * the bevelled flank, a quarter stud inside the spur pitch circle (12T -> 0.5, 20T -> 1.0).
 */
const perpendicularRadius = (teeth: number): number => (teeth - 4) / 16;

/** Worm gears behave like a 0.5-stud pitch radius screw (8T at 1M, 24T at 2M centre distance). */
const WORM_RADIUS = 0.5;
/** Rack teeth are 0.25 stud tall; the pitch line runs through their middle. */
const RACK_PITCH_OFFSET = 0.125;

export interface GearMatch {
  kind: GearMeshKind;
  /** Pitch point in world space. */
  point: V3;
  /** Centre-distance error in studs (0 = ideal mesh). */
  error: number;
  /** World direction of the common pitch-point velocity. */
  tangent: V3;
  /** Worm meshes only. */
  wormIsA?: boolean;
  wormAxis?: V3;
}

/**
 * Tests two gear connectors for meshing. `error` is how far the pair is from the ideal mesh
 * distance; callers accept it under `gearDistance` and warn under `gearNearMiss`.
 */
export function matchGears(ga: WorldConnector, gb: WorldConnector): GearMatch | null {
  const a = ga.connector.gear;
  const b = gb.connector.gear;
  if (!a || !b) return null;

  // Normalise so that a rack or a worm, if present, is always `second`
  const special = (t: string) => t === 'rack' || t === 'worm';
  if (special(a.type) && special(b.type)) return null;
  const [first, second, fa, fb] = special(a.type) ? [gb, ga, b, a] : [ga, gb, a, b];
  const d = sub(second.o, first.o);

  if (fb.type === 'rack') {
    if (fa.type !== 'spur' && fa.type !== 'double_bevel') return null;
    const up = second.up;
    if (!up) return null;
    // Pinion axis must be perpendicular to both the rack travel direction and its tooth direction
    if (Math.abs(dot(first.a, second.a)) > 0.05 || Math.abs(dot(first.a, up)) > 0.05) return null;
    const rel = sub(first.o, second.o);
    if (Math.abs(dot(rel, first.a)) > 0.6) return null;
    // Rack length: teeth are 0.4 stud apart
    if (Math.abs(dot(rel, second.a)) > (fb.teeth * 0.4) / 2 + 0.2) return null;
    const height = dot(rel, up) - RACK_PITCH_OFFSET;
    return {
      kind: 'rack',
      point: sub(first.o, scl(up, fa.pitchRadius)),
      error: Math.abs(height - fa.pitchRadius),
      tangent: second.a,
    };
  }

  if (fb.type === 'worm') {
    if (fa.type !== 'spur' && fa.type !== 'double_bevel') return null;
    if (Math.abs(dot(first.a, second.a)) > 0.05) return null;
    // The worm axis must lie in the gear's plane
    if (Math.abs(dot(d, first.a)) > 0.3) return null;
    // Distance between the two (skew) axes, measured along their common normal
    const n = normalize(cross(first.a, second.a));
    const distance = Math.abs(dot(d, n));
    // The gear must sit alongside the worm's threaded length (2 studs)
    if (Math.abs(dot(d, second.a)) > 1.2) return null;
    const towardsWorm = scl(n, Math.sign(dot(d, n)) || 1);
    return {
      kind: 'worm',
      point: add(first.o, scl(towardsWorm, fa.pitchRadius)),
      error: Math.abs(distance - (fa.pitchRadius + WORM_RADIUS)),
      tangent: second.a,
      wormIsA: second === ga,
      wormAxis: second.a,
    };
  }

  const axesDot = Math.abs(dot(first.a, second.a));

  // 4-knob wheels (32072) only mesh with each other, on perpendicular axles that cross:
  // each wheel's centre sits `pitchRadius` (1 stud) from the crossing point, ratio 1:1.
  if (fa.type === 'knob' || fb.type === 'knob') {
    if (fa.type !== 'knob' || fb.type !== 'knob' || axesDot > 0.035) return null;
    const n = normalize(cross(first.a, second.a));
    const skew = Math.abs(dot(d, n));
    const distAToAxisB = len(sub(d, scl(second.a, dot(d, second.a))));
    const distBToAxisA = len(sub(d, scl(first.a, dot(d, first.a))));
    const apex = add(first.o, scl(first.a, dot(d, first.a)));
    const toA = sub(first.o, apex);
    const toB = sub(second.o, apex);
    if (len(toA) < 1e-6 || len(toB) < 1e-6) return null;
    return {
      kind: 'perpendicular',
      // One pitch radius from each axis (same construction as the bevel pitch point at 1:1)
      point: add(apex, add(toA, toB)),
      error: Math.max(Math.abs(distAToAxisB - fb.pitchRadius), Math.abs(distBToAxisA - fa.pitchRadius), skew),
      tangent: normalize(cross(first.a, toB)),
    };
  }

  if (axesDot > 0.999) {
    const meshable = (t: string) => t === 'spur' || t === 'double_bevel';
    if (!meshable(fa.type) || !meshable(fb.type)) return null;
    const axial = dot(d, first.a);
    if (Math.abs(axial) > 0.6) return null;
    const radial = sub(d, scl(first.a, axial));
    const distance = len(radial);
    if (distance < 1e-6) return null;
    const rSum = fa.pitchRadius + fb.pitchRadius;
    const frac = rSum > 1e-6 ? fa.pitchRadius / rSum : 0.5;
    return {
      kind: 'parallel',
      point: add(first.o, scl(radial, frac)),
      error: Math.abs(distance - rSum),
      tangent: normalize(cross(first.a, radial)),
    };
  }

  if (axesDot < 0.035) {
    const bevel = (t: string) => t === 'bevel' || t === 'double_bevel';
    if (!bevel(fa.type) || !bevel(fb.type)) return null;
    // Each gear centre must sit one (other gear's) bevel radius away from the other gear's axis
    // (either inner cone `(teeth - 4)/16` or outer double-bevel face `(teeth + 4)/16`)
    const raIn = perpendicularRadius(fa.teeth);
    const rbIn = perpendicularRadius(fb.teeth);
    const raOut = raIn + 0.5;
    const rbOut = rbIn + 0.5;
    const distAToAxisB = len(sub(d, scl(second.a, dot(d, second.a))));
    const distBToAxisA = len(sub(d, scl(first.a, dot(d, first.a))));
    // The axes themselves must intersect
    const n = normalize(cross(first.a, second.a));
    const skew = Math.abs(dot(d, n));
    // Thin single-bevel gears (6589/87407) also seat at their nominal pitch radius `teeth / 16`.
    const singleBevel = fa.type === 'bevel' || fb.type === 'bevel';
    const errA = singleBevel
      ? Math.min(
          Math.abs(distAToAxisB - rbIn),
          Math.abs(distAToAxisB - fb.pitchRadius),
          Math.abs(distAToAxisB - rbOut)
        )
      : Math.min(Math.abs(distAToAxisB - rbIn), Math.abs(distAToAxisB - rbOut));
    const errB = singleBevel
      ? Math.min(
          Math.abs(distBToAxisA - raIn),
          Math.abs(distBToAxisA - fa.pitchRadius),
          Math.abs(distBToAxisA - raOut)
        )
      : Math.min(Math.abs(distBToAxisA - raIn), Math.abs(distBToAxisA - raOut));
    // Pitch point: on the line through the apex (where the axes cross) whose distances to
    // the two axes are in the ratio of the tooth counts, level with gear A.
    const apex = add(first.o, scl(first.a, dot(d, first.a)));
    const toA = sub(first.o, apex);
    const toB = sub(second.o, apex);
    const lenB = len(toB);
    if (lenB < 1e-6 || len(toA) < 1e-6) return null;
    return {
      kind: 'perpendicular',
      point: add(first.o, scl(toB, (len(toA) * fa.teeth) / (fb.teeth * lenB))),
      error: Math.max(errA, errB, skew),
      tangent: normalize(cross(first.a, toB)),
    };
  }

  return null;
}

const cellKey = (x: number, y: number, z: number): string => `${x},${y},${z}`;

/** Points every half stud along a connector, used to register it in the spatial grid. */
function samplePoints(c: WorldConnector): V3[] {
  const half = c.connector.length / 2;
  const steps = Math.max(1, Math.ceil(c.connector.length / 0.5));
  const points: V3[] = [];
  for (let i = 0; i <= steps; i++) {
    points.push(add(c.o, scl(c.a, -half + (2 * half * i) / steps)));
  }
  return points;
}

/**
 * Finds every mate in the scene. Connectors of the same part never mate with each other.
 * When `options.looseFits` is true, runs a second-chance pass for otherwise unmated parts
 * within ~2.2 LDU / 5 deg (ideal for hand-authored OMR models during mobility simulation).
 */
export function detectMates(
  parts: MatePart[],
  options: { looseFits?: boolean } = {}
): MateDetectionResult {
  const males: WorldConnector[] = [];
  const females: WorldConnector[] = [];
  const gears: WorldConnector[] = [];
  const screws: WorldConnector[] = [];
  const nuts: WorldConnector[] = [];
  for (const part of parts) {
    for (const wc of toWorldConnectors(part)) {
      if (MALE_KINDS.has(wc.connector.kind)) males.push(wc);
      else if (FEMALE_KINDS.has(wc.connector.kind)) females.push(wc);
      else if (wc.connector.kind === 'gear') gears.push(wc);
      else if (wc.connector.kind === 'lead_screw') screws.push(wc);
      else if (wc.connector.kind === 'screw_nut') nuts.push(wc);
    }
  }

  // Spatial grid over the female connectors (1-stud cells)
  const grid = new Map<string, number[]>();
  females.forEach((f, index) => {
    const seen = new Set<string>();
    for (const p of samplePoints(f)) {
      const key = cellKey(Math.floor(p[0]), Math.floor(p[1]), Math.floor(p[2]));
      if (seen.has(key)) continue;
      seen.add(key);
      const bucket = grid.get(key);
      if (bucket) bucket.push(index);
      else grid.set(key, [index]);
    }
  });

  const mates: Mate[] = [];
  const warnings: MateWarning[] = [];
  const strictMateCountByPart = new Map<string, number>();
  const matchedConns = new Set<string>();
  const matedPartPairs = new Set<string>();
  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const connKey = (wc: WorldConnector) => `${wc.partId}/${wc.connector.id}`;
  const isPinOnlyPart = new Set<string>();
  for (const part of parts) {
    if (
      part.connectors.length > 0 &&
      part.connectors.every((c) => c.kind === 'pin_male' || c.kind === 'axle_shaft')
    ) {
      isPinOnlyPart.add(part.id);
    }
  }

  const candidatesByMale: number[][] = [];

  for (let mi = 0; mi < males.length; mi++) {
    const male = males[mi];
    const candidates = new Set<number>();
    for (const p of samplePoints(male)) {
      const cx = Math.floor(p[0]);
      const cy = Math.floor(p[1]);
      const cz = Math.floor(p[2]);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const bucket = grid.get(cellKey(cx + dx, cy + dy, cz + dz));
            if (bucket) for (const index of bucket) candidates.add(index);
          }
        }
      }
    }
    const sortedCandidates = Array.from(candidates).sort((x, y) => x - y);
    candidatesByMale.push(sortedCandidates);
    for (const index of sortedCandidates) {
      const female = females[index];
      if (female.partId === male.partId) continue;
      const match = matchConnectors(male, female);
      if (!match) continue;
      matchedConns.add(connKey(male));
      matchedConns.add(connKey(female));
      matedPartPairs.add(pairKey(male.partId, female.partId));
      strictMateCountByPart.set(male.partId, (strictMateCountByPart.get(male.partId) ?? 0) + 1);
      strictMateCountByPart.set(female.partId, (strictMateCountByPart.get(female.partId) ?? 0) + 1);
      mates.push({
        id: `mate-${mates.length}`,
        joint: match.joint,
        partAId: male.partId,
        connectorAId: male.connector.id,
        partBId: female.partId,
        connectorBId: female.connector.id,
        point: match.point,
        axis: match.axis,
        overlap: match.overlap,
        ...(male.connector.kind === 'pin_male' ? { friction: Boolean(male.connector.friction) } : {}),
        // Unlike an axle in a cross hole, a slider is meant to travel: never treat it as held by friction
        ...(male.connector.kind === 'slider' ? { freeSlide: true } : {}),
        ...(match.slideLimits ? { slideLimits: match.slideLimits } : {}),
        ...(match.cv ? { cv: true, cvAxisA: match.cvAxisA, cvAxisB: match.cvAxisB } : {}),
      });
    }
  }

  // Second-chance looseFits pass: recover slightly misaligned (~2.2 LDU / 5 deg) joints for
  // unmatched connectors where at least one part has no strict mates (or is a 1-sided pin).
  if (options.looseFits) {
    const looseTol: ConnectorToleranceOverride = {
      parallelCos: MATE_TOLERANCE.secondChanceParallelCos,
      axisDistance: MATE_TOLERANCE.secondChanceAxisDistance,
      minOverlap: MATE_TOLERANCE.secondChanceMinOverlap,
      ballDistance: MATE_TOLERANCE.secondChanceBallDistance,
    };
    const needsRescue = (partId: string): boolean => {
      const cnt = strictMateCountByPart.get(partId) ?? 0;
      return cnt === 0 || (cnt <= 1 && isPinOnlyPart.has(partId));
    };
    const looseCandidates: Array<{
      male: WorldConnector;
      female: WorldConnector;
      match: ConnectorMatch;
      err: number;
    }> = [];
    for (let mi = 0; mi < males.length; mi++) {
      const male = males[mi];
      if (matchedConns.has(connKey(male))) continue;
      for (const index of candidatesByMale[mi]) {
        const female = females[index];
        if (female.partId === male.partId) continue;
        if (matchedConns.has(connKey(female))) continue;
        if (matedPartPairs.has(pairKey(male.partId, female.partId))) continue;
        if (!needsRescue(male.partId) && !needsRescue(female.partId)) continue;
        const match = matchConnectors(male, female, looseTol);
        if (!match) continue;
        const w = sub(male.o, female.o);
        const t = dot(w, female.a);
        const err =
          match.joint === 'spherical'
            ? len(w)
            : len(sub(w, scl(female.a, t))) + (1 - Math.abs(dot(male.a, female.a))) * 2;
        looseCandidates.push({ male, female, match, err });
      }
    }
    looseCandidates.sort(
      (x, y) =>
        x.err - y.err ||
        x.male.o[0] - y.male.o[0] ||
        x.male.o[1] - y.male.o[1] ||
        x.male.o[2] - y.male.o[2] ||
        x.female.o[0] - y.female.o[0] ||
        x.female.o[1] - y.female.o[1] ||
        x.female.o[2] - y.female.o[2]
    );
    for (const cand of looseCandidates) {
      const { male, female, match } = cand;
      if (matchedConns.has(connKey(male)) || matchedConns.has(connKey(female))) continue;
      if (matedPartPairs.has(pairKey(male.partId, female.partId))) continue;
      matchedConns.add(connKey(male));
      matchedConns.add(connKey(female));
      matedPartPairs.add(pairKey(male.partId, female.partId));
      mates.push({
        id: `mate-${mates.length}`,
        joint: match.joint,
        partAId: male.partId,
        connectorAId: male.connector.id,
        partBId: female.partId,
        connectorBId: female.connector.id,
        point: match.point,
        axis: match.axis,
        overlap: match.overlap,
        ...(male.connector.kind === 'pin_male' ? { friction: Boolean(male.connector.friction) } : {}),
        ...(male.connector.kind === 'slider' ? { freeSlide: true } : {}),
        ...(match.slideLimits ? { slideLimits: match.slideLimits } : {}),
        ...(match.cv ? { cv: true, cvAxisA: match.cvAxisA, cvAxisB: match.cvAxisB } : {}),
      });
    }
  }

  // Coaxial lead screw <-> screw nut couplings (linear actuators)
  for (const screw of screws) {
    for (const nut of nuts) {
      if (screw.partId === nut.partId) continue;
      if (Math.abs(dot(screw.a, nut.a)) < MATE_TOLERANCE.parallelCos) continue;
      const w = sub(nut.o, screw.o);
      const t = dot(w, screw.a);
      if (len(sub(w, scl(screw.a, t))) > MATE_TOLERANCE.axisDistance) continue;
      const halfS = screw.connector.length / 2;
      const halfN = nut.connector.length / 2;
      const lo = Math.max(t - halfN, -halfS);
      const hi = Math.min(t + halfN, halfS);
      const overlap = hi - lo;
      if (overlap < MATE_TOLERANCE.minOverlap) continue;
      mates.push({
        id: `mate-${mates.length}`,
        joint: 'gear',
        partAId: screw.partId,
        connectorAId: screw.connector.id,
        partBId: nut.partId,
        connectorBId: nut.connector.id,
        point: add(screw.o, scl(screw.a, (lo + hi) / 2)),
        axis: screw.a,
        overlap,
        gear: {
          kind: 'screw',
          teethA: 0,
          teethB: 0,
          tangent: screw.a,
          wormIsA: true,
          wormAxis: screw.a,
          leadPitch: screw.connector.leadPitch ?? 0.0625,
        },
      });
    }
  }

  // Gears are few: test every pair
  for (let i = 0; i < gears.length; i++) {
    for (let j = i + 1; j < gears.length; j++) {
      const ga = gears[i];
      const gb = gears[j];
      if (ga.partId === gb.partId) continue;
      const match = matchGears(ga, gb);
      if (!match) continue;
      const teethA = ga.connector.gear?.teeth ?? 0;
      const teethB = gb.connector.gear?.teeth ?? 0;
      if (match.error <= MATE_TOLERANCE.gearDistance) {
        mates.push({
          id: `mate-${mates.length}`,
          joint: 'gear',
          partAId: ga.partId,
          connectorAId: ga.connector.id,
          partBId: gb.partId,
          connectorBId: gb.connector.id,
          point: match.point,
          axis: ga.a,
          overlap: 0,
          gear: {
            kind: match.kind,
            teethA,
            teethB,
            tangent: match.tangent,
            ...(match.wormAxis ? { wormIsA: match.wormIsA, wormAxis: match.wormAxis } : {}),
          },
        });
      } else if (match.error <= MATE_TOLERANCE.gearNearMiss) {
        warnings.push({
          kind: 'gear_distance',
          partIds: [ga.partId, gb.partId],
          message: `Roțile dințate ${teethA}T și ${teethB}T sunt la ${match.error.toFixed(2)}M de distanța de angrenare.`,
        });
      }
    }
  }

  return { mates, warnings };
}
