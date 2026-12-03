/**
 * Rubber bands (LDCad round band paths, LDraw rubber band parts) are return springs: a band is
 * looped around two or more parts and, when a motion pulls those parts apart, it stretches
 * and pulls the motion back toward rest once it is let go. A band never holds parts rigidly
 * together (that would lock the very levers it is meant to spring back).
 *
 * The band is laid out by the circles of its LDCad path (`0 !LDCAD PATH_POINT [type=circle]`):
 * each circle's centre sits on the pin, axle or bush the band wraps around. A band without
 * that path data is taken to wrap two points at the ends of its longest side.
 */
import * as THREE from 'three';
import type { PartInstance, Quat, Vec3 } from '../core/types';
import { getCachedLDrawGeometry, getEmbeddedLDrawFile } from '../ldraw/ldrawLoader';
import { getPartDefinition } from '../parts/library';

const LDU_TO_STUD = 0.05;
/** How far outside a part a wrap circle's centre may lie and still hold on it (studs) */
const WRAP_REACH = 0.15;

export interface RubberBandAnchor {
  /** Part the band wraps around here */
  partId: string;
  /** Wrap centre in that part's local frame (studs) */
  local: Vec3;
}

export interface RubberBandSpec {
  bandId: string;
  /** Band pose at rest (scale included) */
  rest: { position: Vec3; quaternion: Quat; scale: Vec3 };
  /** Wrap centres in the band's own frame (studs, before its scale), in loop order */
  points: Vec3[];
  anchors: RubberBandAnchor[];
  /** Loop length through the wrap centres at rest (studs) */
  restLength: number;
}

export type PoseLookup = (id: string) => { position: Vec3; quaternion: Quat } | undefined;

export function isRubberBandPart(part: Pick<PartInstance, 'partId' | 'name'>): boolean {
  return /rubber_?band/i.test(part.partId) || /\b(rubber band|elastic)\b/i.test(part.name ?? '');
}

function ldrawIdOf(part: PartInstance): string | null {
  const def = getPartDefinition(part.partId);
  return def?.geometrySpec.kind === 'ldraw' ? def.geometrySpec.ldrawId : null;
}

/** Wrap circle centres of an LDCad band path, in the band's local frame (studs). */
export function parseBandPathCircles(text: string): Vec3[] {
  const points: Vec3[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!/^0\s+!LDCAD\s+PATH_POINT\b/i.test(line) || !/\[type=circle\]/i.test(line)) continue;
    const m = /\[posOri=([^\]]+)\]/i.exec(line);
    if (!m) continue;
    const v = m[1].trim().split(/\s+/).map(Number);
    if (v.length < 3 || v.slice(0, 3).some((n) => !Number.isFinite(n))) continue;
    // LDraw -> scene: y and z flip (rotateX(PI)), 20 LDU per stud
    points.push([v[0] * LDU_TO_STUD, -v[1] * LDU_TO_STUD, -v[2] * LDU_TO_STUD]);
  }
  return points;
}

function localBox(part: PartInstance): THREE.Box3 | null {
  const id = ldrawIdOf(part);
  const g = id ? getCachedLDrawGeometry(id) : null;
  if (!g) return null;
  if (!g.boundingBox) g.computeBoundingBox();
  const bb = g.boundingBox;
  if (!bb || bb.isEmpty()) return null;
  if (!part.scale) return bb.clone();
  const s = new THREE.Vector3(...part.scale);
  return new THREE.Box3(bb.min.clone().multiply(s), bb.max.clone().multiply(s));
}

/** The band's wrap centres in its own frame: its LDCad path circles, or the two ends of its box. */
function bandPoints(band: PartInstance): Vec3[] {
  const id = ldrawIdOf(band);
  const text = id ? getEmbeddedLDrawFile(`${id}.dat`) : null;
  const circles = text ? parseBandPathCircles(text) : [];
  if (circles.length >= 2) return circles;
  const box = localBox(band);
  if (!box) return [];
  const size = box.getSize(new THREE.Vector3()).toArray();
  const centre = box.getCenter(new THREE.Vector3()).toArray() as Vec3;
  const order = [0, 1, 2].sort((a, b) => size[b] - size[a]);
  const long = order[0];
  // A loop stretched around two round parts: the wrap centres sit one half-width in from its ends
  const reach = Math.max(0, size[long] / 2 - size[order[1]] / 2);
  if (reach < 1e-3) return [];
  const a: Vec3 = [...centre];
  const b: Vec3 = [...centre];
  a[long] -= reach;
  b[long] += reach;
  return [a, b];
}

const toWorld = (pose: { position: Vec3; quaternion: Quat }, local: Vec3, scale?: Vec3): THREE.Vector3 =>
  new THREE.Vector3(local[0] * (scale?.[0] ?? 1), local[1] * (scale?.[1] ?? 1), local[2] * (scale?.[2] ?? 1))
    .applyQuaternion(new THREE.Quaternion(...pose.quaternion))
    .add(new THREE.Vector3(...pose.position));

const toLocal = (pose: { position: Vec3; quaternion: Quat }, world: THREE.Vector3): Vec3 =>
  world
    .clone()
    .sub(new THREE.Vector3(...pose.position))
    .applyQuaternion(new THREE.Quaternion(...pose.quaternion).invert())
    .toArray() as Vec3;

function loopLength(points: THREE.Vector3[]): number {
  if (points.length < 2) return 0;
  let len = 0;
  for (let i = 0; i < points.length; i++) len += points[i].distanceTo(points[(i + 1) % points.length]);
  return len;
}

/**
 * Finds every rubber band of the scene and the parts it wraps around: at each wrap centre, the
 * smallest part whose geometry holds that point (the pin or axle rather than the beam it sits in).
 */
export function detectRubberBands(parts: PartInstance[]): RubberBandSpec[] {
  const bands = parts.filter(isRubberBandPart);
  if (bands.length === 0) return [];
  const others = parts.filter((p) => !isRubberBandPart(p) && !p.flexParam);
  const boxes = new Map<string, { box: THREE.Box3; volume: number; inv: THREE.Quaternion }>();
  const boxOf = (p: PartInstance) => {
    let e = boxes.get(p.id);
    if (!e) {
      const box = localBox(p);
      if (!box) return null;
      const s = box.getSize(new THREE.Vector3());
      e = { box, volume: Math.max(1e-6, s.x * s.y * s.z), inv: new THREE.Quaternion(...p.quaternion).invert() };
      boxes.set(p.id, e);
    }
    return e;
  };

  const specs: RubberBandSpec[] = [];
  const tmp = new THREE.Vector3();
  for (const band of bands) {
    const points = bandPoints(band);
    if (points.length < 2) continue;
    const world = points.map((pt) => toWorld(band, pt, band.scale));
    const anchors: RubberBandAnchor[] = [];
    for (const w of world) {
      let best: PartInstance | null = null;
      let bestScore = Infinity;
      for (const p of others) {
        // Cheap reject before the box test: no part reaches 12 studs from its origin
        if (Math.abs(p.position[0] - w.x) > 12 || Math.abs(p.position[1] - w.y) > 12 || Math.abs(p.position[2] - w.z) > 12) {
          continue;
        }
        const e = boxOf(p);
        if (!e) continue;
        tmp.copy(w).sub(new THREE.Vector3(...p.position)).applyQuaternion(e.inv);
        // A band also wraps the outside of a beam's edge: its circle centre then lies just
        // outside the beam (the rubber's own radius). Inside parts win, smallest first.
        const gap = e.box.distanceToPoint(tmp);
        if (gap > WRAP_REACH) continue;
        const score = gap > 0.01 ? 1e6 + gap : e.volume;
        if (score < bestScore) {
          bestScore = score;
          best = p;
        }
      }
      if (!best) break;
      anchors.push({ partId: best.id, local: toLocal(best, w) });
    }
    if (anchors.length !== points.length) continue;
    if (new Set(anchors.map((a) => a.partId)).size < 2) continue;
    specs.push({
      bandId: band.id,
      rest: { position: band.position, quaternion: band.quaternion, scale: band.scale ?? [1, 1, 1] },
      points,
      anchors,
      restLength: loopLength(world),
    });
  }
  return specs;
}

function anchorWorld(spec: RubberBandSpec, poseOf: PoseLookup): THREE.Vector3[] | null {
  const out: THREE.Vector3[] = [];
  for (const a of spec.anchors) {
    const pose = poseOf(a.partId);
    if (!pose) return null;
    out.push(toWorld(pose, a.local));
  }
  return out;
}

/** How far the band is stretched past its rest length (studs; negative when slack). */
export function bandStretch(spec: RubberBandSpec, poseOf: PoseLookup): number {
  const w = anchorWorld(spec, poseOf);
  return w ? loopLength(w) - spec.restLength : 0;
}

/**
 * The band's pose for the current anchor positions: it turns with its first anchor part, swings
 * to keep its wrap centres on their anchors and stretches (scales) to reach them.
 */
export function bandPose(
  spec: RubberBandSpec,
  poseOf: PoseLookup,
  restPoseOf: PoseLookup
): { id: string; position: Vec3; quaternion: Quat; scale: Vec3 } | null {
  const now = anchorWorld(spec, poseOf);
  const was = anchorWorld(spec, restPoseOf);
  if (!now || !was) return null;
  const firstNow = poseOf(spec.anchors[0].partId)!;
  const firstRest = restPoseOf(spec.anchors[0].partId)!;
  // The first anchor's turn...
  const q = new THREE.Quaternion(...firstNow.quaternion).multiply(new THREE.Quaternion(...firstRest.quaternion).invert());
  // ...then the swing that lines the band up with its farthest anchor again
  let far = 1;
  for (let i = 2; i < now.length; i++) if (was[i].distanceTo(was[0]) > was[far].distanceTo(was[0])) far = i;
  const dirWas = was[far].clone().sub(was[0]).applyQuaternion(q);
  const dirNow = now[far].clone().sub(now[0]);
  if (dirWas.lengthSq() > 1e-12 && dirNow.lengthSq() > 1e-12) {
    q.premultiply(new THREE.Quaternion().setFromUnitVectors(dirWas.normalize(), dirNow.normalize()));
  }
  const quat = q.multiply(new THREE.Quaternion(...spec.rest.quaternion)).normalize();

  // Per-axis stretch in the band's frame that best maps its wrap centres onto the anchors
  const s0 = spec.rest.scale;
  const n = spec.points.length;
  const meanLocal = [0, 1, 2].map((k) => spec.points.reduce((sum, p) => sum + p[k] * s0[k], 0) / n);
  const meanNow = now.reduce((acc, v) => acc.add(v), new THREE.Vector3()).divideScalar(n);
  const local = spec.points.map((p) => [0, 1, 2].map((k) => p[k] * s0[k] - meanLocal[k]));
  // The band lies across its thinnest spread of wrap centres: it turns in the plane of the other two
  const spread = [0, 1, 2].map((k) => local.reduce((sum, p) => sum + p[k] * p[k], 0));
  const normal = spread.indexOf(Math.min(...spread));
  const [ia, ib] = [0, 1, 2].filter((k) => k !== normal);
  const axis = new THREE.Vector3().setComponent(normal, 1);
  let stretch = [1, 1, 1];
  for (let iter = 0; iter < 4; iter++) {
    const inv = quat.clone().invert();
    const u = now.map((v) => v.clone().sub(meanNow).applyQuaternion(inv).toArray());
    // Stretch along each axis of the band's frame (least squares)...
    stretch = [0, 1, 2].map((k) => {
      let num = 0;
      let den = 0;
      for (let i = 0; i < n; i++) {
        num += local[i][k] * u[i][k];
        den += local[i][k] * local[i][k];
      }
      return den > 1e-4 ? Math.min(3, Math.max(0.5, num / den)) : 1;
    });
    // ...then the in-plane turn that best lines the stretched band up with its anchors
    let cross = 0;
    let dot = 0;
    for (let i = 0; i < n; i++) {
      const a0 = local[i][ia] * stretch[ia];
      const b0 = local[i][ib] * stretch[ib];
      cross += a0 * u[i][ib] - b0 * u[i][ia];
      dot += a0 * u[i][ia] + b0 * u[i][ib];
    }
    const angle = Math.atan2(cross, dot);
    if (Math.abs(angle) < 1e-5) break;
    quat.multiply(new THREE.Quaternion().setFromAxisAngle(axis, ia < ib === (normal !== 1) ? angle : -angle)).normalize();
  }
  const scale: Vec3 = [s0[0] * stretch[0], s0[1] * stretch[1], s0[2] * stretch[2]];
  // Position: the mean wrap centre lands on the mean anchor
  const meanScaled = new THREE.Vector3(meanLocal[0] * stretch[0], meanLocal[1] * stretch[1], meanLocal[2] * stretch[2]);
  const position = meanNow.clone().sub(meanScaled.applyQuaternion(quat));
  return {
    id: spec.bandId,
    position: position.toArray() as Vec3,
    quaternion: quat.toArray() as Quat,
    scale,
  };
}
