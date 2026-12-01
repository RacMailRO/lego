import * as THREE from 'three';
import type { FlexPathData, FlexPathPoint, PartInstance, Quat, Vec3 } from '../core/types';

/**
 * Geometry for flexible elements (LDCad paths: hoses, cables, flex axles, chains).
 *
 * The path is a chain of cubic Bezier segments through control points; each point has a tangent
 * and two handle lengths. Members (segments, end caps, links) are stored relative to a
 * rotation-minimizing frame at their arc-length fraction `t`, so editing the points re-places
 * every member along the new curve. Unchanged points reproduce the original transforms exactly.
 */

const FRAME_SAMPLES = 256;
const v = (a: Vec3) => new THREE.Vector3(a[0], a[1], a[2]);
const arr = (x: THREE.Vector3): Vec3 => [x.x, x.y, x.z];

export function buildFlexCurve(points: FlexPathPoint[], looped = false): THREE.CurvePath<THREE.Vector3> {
  const path = new THREE.CurvePath<THREE.Vector3>();
  const n = points.length;
  const segCount = looped ? n : n - 1;
  for (let i = 0; i < segCount; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    const p0 = v(a.position);
    const p3 = v(b.position);
    const p1 = p0.clone().addScaledVector(v(a.tangent).normalize(), a.nextDist);
    const p2 = p3.clone().addScaledVector(v(b.tangent).normalize(), -b.prevDist);
    path.add(new THREE.CubicBezierCurve3(p0, p1, p2, p3));
  }
  return path;
}

/** Arc-length sampled rotation-minimizing frames (double reflection method). */
export class FlexFrames {
  readonly curve: THREE.CurvePath<THREE.Vector3>;
  readonly length: number;
  private readonly normals: THREE.Vector3[] = [];

  constructor(points: FlexPathPoint[], up: Vec3, looped = false) {
    this.curve = buildFlexCurve(points, looped);
    this.length = this.curve.getLength();
    const xs: THREE.Vector3[] = [];
    const ts: THREE.Vector3[] = [];
    for (let i = 0; i <= FRAME_SAMPLES; i++) {
      const u = i / FRAME_SAMPLES;
      xs.push(this.curve.getPointAt(u));
      ts.push(this.curve.getTangentAt(u).normalize());
    }
    let r = v(up);
    r.addScaledVector(ts[0], -r.dot(ts[0]));
    if (r.lengthSq() < 1e-8) r = anyPerpendicular(ts[0]);
    r.normalize();
    this.normals.push(r.clone());
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      const v1 = xs[i + 1].clone().sub(xs[i]);
      const c1 = v1.dot(v1);
      if (c1 < 1e-12) {
        this.normals.push(r.clone());
        continue;
      }
      const rL = r.clone().addScaledVector(v1, (-2 / c1) * v1.dot(r));
      const tL = ts[i].clone().addScaledVector(v1, (-2 / c1) * v1.dot(ts[i]));
      const v2 = ts[i + 1].clone().sub(tL);
      const c2 = v2.dot(v2);
      r = c2 < 1e-12 ? rL : rL.addScaledVector(v2, (-2 / c2) * v2.dot(rL));
      r.normalize();
      this.normals.push(r.clone());
    }
  }

  /** Frame matrix at arc-length fraction t: columns (tangent, normal, binormal), origin on the curve. */
  frameAt(t: number, out = new THREE.Matrix4()): THREE.Matrix4 {
    const u = THREE.MathUtils.clamp(t, 0, 1);
    const p = this.curve.getPointAt(u);
    const tan = this.curve.getTangentAt(u).normalize();
    const f = u * FRAME_SAMPLES;
    const i0 = Math.min(Math.floor(f), FRAME_SAMPLES);
    const i1 = Math.min(i0 + 1, FRAME_SAMPLES);
    const n = this.normals[i0].clone().lerp(this.normals[i1], f - i0);
    n.addScaledVector(tan, -n.dot(tan));
    if (n.lengthSq() < 1e-10) n.copy(anyPerpendicular(tan));
    n.normalize();
    const b = new THREE.Vector3().crossVectors(tan, n);
    return out.makeBasis(tan, n, b).setPosition(p);
  }

  /** Arc-length fraction of the curve point closest to `p`. */
  closestT(p: THREE.Vector3): number {
    const samples = 400;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i <= samples; i++) {
      const d = this.curve.getPointAt(i / samples).distanceToSquared(p);
      if (d < bestD) {
        bestD = d;
        best = i / samples;
      }
    }
    // Local refinement (ternary search around the best sample)
    let lo = Math.max(0, best - 1 / samples);
    let hi = Math.min(1, best + 1 / samples);
    for (let k = 0; k < 24; k++) {
      const m1 = lo + (hi - lo) / 3;
      const m2 = hi - (hi - lo) / 3;
      if (this.curve.getPointAt(m1).distanceToSquared(p) < this.curve.getPointAt(m2).distanceToSquared(p)) hi = m2;
      else lo = m1;
    }
    return (lo + hi) / 2;
  }
}

function anyPerpendicular(t: THREE.Vector3): THREE.Vector3 {
  const ref = Math.abs(t.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
  return ref.addScaledVector(t, -ref.dot(t)).normalize();
}

export function partMatrix(p: Pick<PartInstance, 'position' | 'quaternion' | 'scale'>): THREE.Matrix4 {
  return new THREE.Matrix4().compose(
    v(p.position),
    new THREE.Quaternion(p.quaternion[0], p.quaternion[1], p.quaternion[2], p.quaternion[3]),
    p.scale ? v(p.scale) : new THREE.Vector3(1, 1, 1)
  );
}

/** Computes each member's path parameter (t + transform relative to the path frame). */
export function parametrizeFlexMembers(
  points: FlexPathPoint[],
  up: Vec3,
  looped: boolean,
  members: Array<Pick<PartInstance, 'position' | 'quaternion' | 'scale'>>
): { restLength: number; params: Array<{ t: number; local: number[] }> } {
  const frames = new FlexFrames(points, up, looped);
  const params = members.map((m) => {
    const world = partMatrix(m);
    const t = frames.closestT(v(m.position));
    const local = frames.frameAt(t).invert().multiply(world);
    return { t, local: local.toArray() };
  });
  return { restLength: frames.length, params };
}

export interface FlexMemberTransform {
  position: Vec3;
  quaternion: Quat;
  scale?: Vec3;
}

/**
 * Re-places members along the path. Stretched skin segments (parts with a non-unit scale) are
 * also stretched along the tangent by currentLength / restLength so the hose stays closed.
 */
export function deformFlexMembers(
  flex: FlexPathData,
  members: Array<Pick<PartInstance, 'id' | 'scale' | 'flexParam'>>
): Map<string, FlexMemberTransform> {
  const out = new Map<string, FlexMemberTransform>();
  if (flex.points.length < 2) return out;
  const frames = new FlexFrames(flex.points, flex.up, flex.looped);
  const k = flex.restLength > 1e-6 ? frames.length / flex.restLength : 1;
  const frame = new THREE.Matrix4();
  const stretch = new THREE.Matrix4().makeScale(k, 1, 1);
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scl = new THREE.Vector3();
  for (const m of members) {
    if (!m.flexParam) continue;
    frames.frameAt(m.flexParam.t, frame);
    const world = frame.clone();
    if (m.scale && Math.abs(k - 1) > 1e-4) world.multiply(stretch);
    world.multiply(new THREE.Matrix4().fromArray(m.flexParam.local));
    world.decompose(pos, quat, scl);
    quat.normalize();
    const hasScale = Math.abs(scl.x - 1) > 0.005 || Math.abs(scl.y - 1) > 0.005 || Math.abs(scl.z - 1) > 0.005;
    out.set(m.id, {
      position: arr(pos),
      quaternion: [quat.x, quat.y, quat.z, quat.w],
      ...(hasScale ? { scale: arr(scl) } : {}),
    });
  }
  return out;
}

/**
 * When the whole element was moved/rotated with the normal gizmo (or pasted with an offset),
 * the stored points lag behind the parts. Re-anchor them rigidly using the first member.
 */
export function syncFlexToMembers(flex: FlexPathData, members: PartInstance[]): FlexPathData {
  const anchor = members
    .filter((m) => m.flexParam)
    .sort((a, b) => a.flexParam!.t - b.flexParam!.t)[0];
  if (!anchor || flex.points.length < 2) return flex;
  const predicted = deformFlexMembers(flex, [anchor]).get(anchor.id);
  if (!predicted) return flex;
  const cur = partMatrix(anchor);
  const pred = partMatrix(predicted);
  const delta = cur.clone().multiply(pred.clone().invert());
  const dPos = new THREE.Vector3();
  const dQuat = new THREE.Quaternion();
  const dScale = new THREE.Vector3();
  delta.decompose(dPos, dQuat, dScale);
  const angle = 2 * Math.acos(Math.min(1, Math.abs(dQuat.w)));
  if (dPos.length() < 1e-4 && angle < 1e-4) return flex;
  // Keep only the rigid part of the difference (ignore scale noise)
  const rigid = new THREE.Matrix4().compose(dPos, dQuat.normalize(), new THREE.Vector3(1, 1, 1));
  return transformFlex(flex, rigid);
}

/** Applies a rigid transform to the path (current and original shapes). */
export function transformFlex(flex: FlexPathData, m: THREE.Matrix4): FlexPathData {
  const rot = new THREE.Matrix3().setFromMatrix4(m);
  const tp = (pts: FlexPathPoint[]) =>
    pts.map((p) => ({
      ...p,
      position: arr(v(p.position).applyMatrix4(m)),
      tangent: arr(v(p.tangent).applyMatrix3(rot).normalize()),
    }));
  return {
    ...flex,
    points: tp(flex.points),
    originalPoints: tp(flex.originalPoints),
    up: arr(v(flex.up).applyMatrix3(rot).normalize()),
    originalUp: arr(v(flex.originalUp).applyMatrix3(rot).normalize()),
  };
}

/** Inserts a control point halfway (by arc length) between point `index` and the next one. */
export function insertFlexPoint(flex: FlexPathData, index: number): FlexPathData {
  const n = flex.points.length;
  if (!flex.looped && index >= n - 1) index = n - 2;
  if (index < 0) return flex;
  const curve = buildFlexCurve(flex.points, flex.looped);
  const total = curve.getLength();
  const lengths = curve.getCurveLengths();
  const start = index === 0 ? 0 : lengths[index - 1];
  const segLen = lengths[index] - start;
  const tMid = (start + segLen / 2) / total;
  const pos = curve.getPointAt(tMid);
  const tan = curve.getTangentAt(tMid).normalize();
  const handle = segLen / 6;
  const a = flex.points[index];
  const b = flex.points[(index + 1) % n];
  const pt: FlexPathPoint = { position: arr(pos), tangent: arr(tan), prevDist: handle, nextDist: handle };
  const points = [...flex.points];
  points.splice(index + 1, 0, pt);
  points[index] = { ...a, nextDist: a.nextDist / 2 };
  const bi = (index + 2) % points.length;
  points[bi] = { ...b, prevDist: b.prevDist / 2 };
  return { ...flex, points };
}

/** Removes an interior control point (end points stay). */
export function removeFlexPoint(flex: FlexPathData, index: number): FlexPathData {
  if (flex.points.length <= 2 || index <= 0 || index >= flex.points.length - 1) return flex;
  return { ...flex, points: flex.points.filter((_, i) => i !== index) };
}

export function flexLength(flex: FlexPathData): number {
  if (flex.points.length < 2) return 0;
  return buildFlexCurve(flex.points, flex.looped).getLength();
}

/** Samples the path for drawing (scene coordinates). */
export function sampleFlexCurve(flex: FlexPathData, count = 96): Vec3[] {
  if (flex.points.length < 2) return [];
  return buildFlexCurve(flex.points, flex.looped).getSpacedPoints(count).map(arr);
}
