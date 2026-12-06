/**
 * Runs the rank-based mobility analysis on the scene and presents the result in the shape
 * the Mechanism Map and the preview drag already use (MechanismAnalysis).
 */
import * as THREE from 'three';
import type { PartInstance, Quat, Vec3 } from '../core/types';
import type { ExtractedConnector } from '../ldraw/connectorExtractor';
import { getCachedLDrawGeometry } from '../ldraw/ldrawLoader';
import { getPartDefinition } from '../parts/library';
import { MATE_TOLERANCE, type Mate, type MatePart, type MateWarning } from './mateDetector';
import type {
  AssemblyMode,
  CamFollowerSpec,
  ChainLoop,
  GearboxSelectorSpec,
  MechanismAnalysis,
  MechanismAssembly,
  SliderCrank,
} from './mechanismGraph';
import { analyzeMobility, type Mechanism, type MobilityOptions, type MobilityPart, type MobilityResult } from './mobility';
import { selectiveFrictionPinLinks } from './frictionPins';
import { detectSceneMatesCached, findClosedLinkLoops } from './sceneMates';
import { isRubberBandPart } from './rubberBands';
import { getShiftDrumProfile, grooveOffsetAt, type ShiftDrumProfile } from './shiftDrums';

/** Parts wider than this across their axis (wheels, gears, turntables) are never "passive". */
const SLENDER_MAX_WIDTH = 1.3;
/** A part with no mate is taken to ride on the part whose centre is this close (tyre on rim). */
const PROXIMITY_LINK_DISTANCE = 0.75;
/** A rack carriage larger than this is assumed to have leaked into the chassis. */
const CLOSED_CARRIAGE_MAX_PARTS = 48;

/** Bounding dimensions of a part, largest first, in studs. */
function sortedDimensions(part: PartInstance): [number, number, number] {
  const def = getPartDefinition(part.partId);
  let dims: number[] = def ? [...def.dimensions] : [1, 1, 1];
  if (def?.geometrySpec.kind === 'ldraw') {
    const geometry = getCachedLDrawGeometry(def.geometrySpec.ldrawId);
    if (geometry) {
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      const box = geometry.boundingBox;
      if (box) dims = [box.max.x - box.min.x, box.max.y - box.min.y, box.max.z - box.min.z];
    }
  }
  dims.sort((a, b) => b - a);
  return [dims[0], dims[1], dims[2]];
}

const isBall = (c: ExtractedConnector): boolean => c.kind === 'ball_stud' || c.kind === 'ball_socket';

/** True when every connector lies on one common line (balls only need their centre on it). */
function connectorsCollinear(connectors: ExtractedConnector[]): boolean {
  const relevant = connectors.filter((c) => c.kind !== 'stud');
  const ref = relevant.find((c) => !isBall(c));
  if (!ref) return false;
  return relevant.every((c) => {
    if (c === ref) return true;
    const d = c.axis[0] * ref.axis[0] + c.axis[1] * ref.axis[1] + c.axis[2] * ref.axis[2];
    if (!isBall(c) && Math.abs(d) < 0.999) return false;
    const w = [c.origin[0] - ref.origin[0], c.origin[1] - ref.origin[1], c.origin[2] - ref.origin[2]];
    const t = w[0] * ref.axis[0] + w[1] * ref.axis[1] + w[2] * ref.axis[2];
    return Math.hypot(w[0] - ref.axis[0] * t, w[1] - ref.axis[1] * t, w[2] - ref.axis[2] * t) < 0.05;
  });
}

function describePart(part: PartInstance, connectors: ExtractedConnector[]): MobilityPart {
  const dims = sortedDimensions(part);
  const collinear = connectorsCollinear(connectors);
  const hasGear = connectors.some((c) => c.kind === 'gear');
  const isNonChassis =
    hasGear ||
    connectors.some(
      (c) =>
        c.kind === 'ball_stud' ||
        c.kind === 'ball_socket' ||
        c.kind === 'slider' ||
        c.kind === 'lead_screw' ||
        c.kind === 'screw_nut' ||
        c.kind === 'clutch_male'
    ) ||
    connectors.length === 0;
  return {
    id: part.id,
    position: part.position,
    plainPin: collinear && connectors.every((c) => c.kind === 'pin_male'),
    slender: collinear && !hasGear && dims[1] <= SLENDER_MAX_WIDTH,
    fixed: Boolean(part.mechanical?.fixed),
    weight: isNonChassis ? 0.25 : Math.max(dims[0] * dims[1] * dims[2], 0.05),
  };
}

const isFreeTurn = (m: Mate) => (m.joint === 'revolute' && !m.friction) || m.joint === 'cylindrical';

/**
 * A pin with friction ribs turns much harder in its hole than an axle in a round hole. When a
 * part sits on a friction pin and also turns freely on the same axis somewhere else, a torque
 * on it turns the free joint and the friction pin carries its partner along: 42233 road roller,
 * where the steering axle-pin turns in a round hole of the chassis and its friction pin end
 * swings the rear wheel block. Such a friction pin is held as rigid. A friction pin with no
 * free joint in series keeps its rotation, so a liftarm on a friction pin can still be posed.
 */
export function frictionPinLinks(mates: Mate[]): Array<[string, string]> {
  const free = mates.filter(isFreeTurn);
  const coaxial = (a: Mate, b: Mate) => {
    const dot = a.axis[0] * b.axis[0] + a.axis[1] * b.axis[1] + a.axis[2] * b.axis[2];
    if (Math.abs(dot) < 0.99) return false;
    const d: Vec3 = [b.point[0] - a.point[0], b.point[1] - a.point[1], b.point[2] - a.point[2]];
    const along = d[0] * a.axis[0] + d[1] * a.axis[1] + d[2] * a.axis[2];
    const off = Math.hypot(d[0] - along * a.axis[0], d[1] - along * a.axis[1], d[2] - along * a.axis[2]);
    return off < 0.1;
  };
  const links: Array<[string, string]> = [];
  for (const m of mates) {
    if (m.joint !== 'revolute' || !m.friction) continue;
    const inSeries = (partId: string, other: string) =>
      free.some(
        (f) =>
          (f.partAId === partId ? f.partBId !== other : f.partBId === partId && f.partAId !== other) &&
          coaxial(m, f)
      );
    if (inSeries(m.partAId, m.partBId) || inSeries(m.partBId, m.partAId)) links.push([m.partAId, m.partBId]);
  }
  return links;
}

/** Deterministic spatial key for breaking ties independently of input array order or UUIDs. */
function comparePartSpatial(a: PartInstance, b: PartInstance): number {
  return (
    a.position[0] - b.position[0] ||
    a.position[1] - b.position[1] ||
    a.position[2] - b.position[2] ||
    a.partId.localeCompare(b.partId)
  );
}

/** Identifies dedicated non-root submodels (< 40% of parts) so rideAlong prefers same-subassembly hosts. */
function buildSpecificSubmodels(parts: PartInstance[]): Set<string> {
  const counts = new Map<string, number>();
  for (const p of parts) {
    if (!p.submodel) continue;
    counts.set(p.submodel, (counts.get(p.submodel) ?? 0) + 1);
  }
  const limit = parts.length * 0.4;
  const specific = new Set<string>();
  for (const [sub, count] of counts) {
    if (count > 1 && count < limit) specific.add(sub);
  }
  return specific;
}

/**
 * Unmated parts (caps, bushes, 1x1 plates/tiles) seated coaxially right on the protruding tip
 * of a linked axle or pin attach rigidly to that axle/pin host (preferring same submodel).
 */
export function axleTipLinks(
  parts: PartInstance[],
  matePartById: Map<string, MatePart>,
  mates: Mate[],
  excludeIds?: ReadonlySet<string>,
  seedLinkedIds?: ReadonlySet<string>
): Array<[string, string]> {
  const linked = new Set<string>(seedLinkedIds);
  for (const m of mates) {
    linked.add(m.partAId);
    linked.add(m.partBId);
  }
  const unlinked = parts.filter((p) => !linked.has(p.id) && !excludeIds?.has(p.id));
  if (unlinked.length === 0) return [];

  const specificSubmodels = buildSpecificSubmodels(parts);
  const q = new THREE.Quaternion();
  const basePos = new THREE.Vector3();

  interface TipEntry {
    part: PartInstance;
    pos: THREE.Vector3;
    axis: THREE.Vector3;
  }
  const CELL = 1.0;
  const tipGrid = new Map<string, TipEntry[]>();
  const addTip = (part: PartInstance, pos: THREE.Vector3, axis: THREE.Vector3) => {
    const key = `${Math.floor(pos.x / CELL)},${Math.floor(pos.y / CELL)},${Math.floor(pos.z / CELL)}`;
    const bucket = tipGrid.get(key);
    const entry: TipEntry = { part, pos, axis };
    if (bucket) bucket.push(entry);
    else tipGrid.set(key, [entry]);
  };

  for (const host of parts) {
    if (!linked.has(host.id) || excludeIds?.has(host.id)) continue;
    const conns = matePartById.get(host.id)?.connectors;
    if (!conns) continue;
    q.set(...host.quaternion);
    basePos.set(...host.position);
    for (const c of conns) {
      if ((c.kind !== 'axle_shaft' && c.kind !== 'pin_male') || c.length <= 0) continue;
      const o = new THREE.Vector3(...c.origin).applyQuaternion(q).add(basePos);
      const ax = new THREE.Vector3(...c.axis).applyQuaternion(q).normalize();
      const half = c.length * 0.5;
      if (!c.stops?.pos) addTip(host, o.clone().addScaledVector(ax, half), ax.clone());
      if (!c.stops?.neg) addTip(host, o.clone().addScaledVector(ax, -half), ax.clone().negate());
    }
  }
  if (tipGrid.size === 0) return [];

  const links: Array<[string, string]> = [];
  const tmpPt = new THREE.Vector3();
  const delta = new THREE.Vector3();

  for (const p of unlinked) {
    const conns = matePartById.get(p.id)?.connectors ?? [];
    if (conns.some((c) => c.kind === 'gear')) continue;

    q.set(...p.quaternion);
    basePos.set(...p.position);
    const anchors: Array<{ pt: THREE.Vector3; ax: THREE.Vector3 | null }> = [];
    for (const c of conns) {
      if (c.kind === 'axle_bore' || c.kind === 'pin_hole' || c.kind === 'anti_stud') {
        anchors.push({
          pt: new THREE.Vector3(...c.origin).applyQuaternion(q).add(basePos),
          ax: new THREE.Vector3(...c.axis).applyQuaternion(q).normalize(),
        });
      }
    }
    if (anchors.length === 0) {
      const dims = sortedDimensions(p);
      if (dims[0] <= 1.55) {
        anchors.push({ pt: basePos.clone(), ax: null });
      }
    }
    if (anchors.length === 0) continue;

    let bestTip: TipEntry | null = null;
    let bestTier = 2;
    let bestErr = Infinity;

    for (const anc of anchors) {
      const cx = Math.floor(anc.pt.x / CELL);
      const cy = Math.floor(anc.pt.y / CELL);
      const cz = Math.floor(anc.pt.z / CELL);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            for (const tip of tipGrid.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? []) {
              if (tip.part.id === p.id) continue;
              if (!anc.ax && p.submodel && specificSubmodels.has(p.submodel) && tip.part.submodel !== p.submodel) {
                continue;
              }
              if (anc.ax && Math.abs(anc.ax.dot(tip.axis)) < 0.98) continue;
              delta.copy(anc.pt).sub(tip.pos);
              const along = delta.dot(tip.axis);
              if (Math.abs(along) > 0.25) continue;
              tmpPt.copy(delta).addScaledVector(tip.axis, -along);
              const radial = tmpPt.length();
              if (radial > 0.1) continue;
              const tier =
                p.submodel &&
                tip.part.submodel &&
                p.submodel === tip.part.submodel &&
                specificSubmodels.has(p.submodel)
                  ? 0
                  : 1;
              const err = radial * 2 + Math.abs(along);
              if (
                tier < bestTier ||
                (tier === bestTier &&
                  (err < bestErr - 1e-6 ||
                    (Math.abs(err - bestErr) <= 1e-6 &&
                      bestTip !== null &&
                      comparePartSpatial(tip.part, bestTip.part) < 0)))
              ) {
                bestTier = tier;
                bestErr = err;
                bestTip = tip;
              }
            }
          }
        }
      }
    }
    if (bestTip) {
      links.push([bestTip.part.id, p.id]);
    }
  }
  return links;
}

/** Parts that engage nothing are attached iteratively to already-linked neighbours (by submodel, centre, or touching LDraw bounds). */
function proximityLinks(
  parts: PartInstance[],
  mates: Mate[],
  excludeIds?: ReadonlySet<string>,
  matePartById?: Map<string, MatePart>,
  seedLinkedIds?: ReadonlySet<string>
): Array<[string, string]> {
  const linked = new Set<string>(seedLinkedIds);
  for (const m of mates) {
    linked.add(m.partAId);
    linked.add(m.partBId);
  }
  const unlinked = parts
    .filter((p) => !linked.has(p.id) && !excludeIds?.has(p.id))
    .sort(comparePartSpatial);
  if (unlinked.length === 0) return [];

  const specificSubmodels = buildSpecificSubmodels(parts);
  const isConnectorless = (id: string): boolean => {
    const conns = matePartById?.get(id)?.connectors;
    return !conns || !conns.some((c) => c.kind !== 'stud');
  };
  const hasGear = (id: string): boolean =>
    Boolean(matePartById?.get(id)?.connectors.some((c) => c.kind === 'gear'));

  // Precompute bounding boxes + bounding radii + volumes for all parts
  const boxInfo = new Map<
    string,
    {
      min: THREE.Vector3;
      max: THREE.Vector3;
      invQ: THREE.Quaternion;
      rad: number;
      vol: number;
      geom: THREE.BufferGeometry;
    }
  >();
  const CELL = 2.0;
  const partGrid = new Map<string, PartInstance[]>();
  const qTmp = new THREE.Quaternion();
  const cornerTmp = new THREE.Vector3();

  for (const q of parts) {
    const def = getPartDefinition(q.partId);
    const g =
      def?.geometrySpec.kind === 'ldraw' ? getCachedLDrawGeometry(def.geometrySpec.ldrawId) : null;
    const worldBox = new THREE.Box3(
      new THREE.Vector3(
        q.position[0] - PROXIMITY_LINK_DISTANCE - 0.05,
        q.position[1] - PROXIMITY_LINK_DISTANCE - 0.05,
        q.position[2] - PROXIMITY_LINK_DISTANCE - 0.05
      ),
      new THREE.Vector3(
        q.position[0] + PROXIMITY_LINK_DISTANCE + 0.05,
        q.position[1] + PROXIMITY_LINK_DISTANCE + 0.05,
        q.position[2] + PROXIMITY_LINK_DISTANCE + 0.05
      )
    );
    if (g) {
      if (!g.boundingBox) g.computeBoundingBox();
      const bb = g.boundingBox;
      if (bb) {
        const min = q.scale
          ? new THREE.Vector3(bb.min.x * q.scale[0], bb.min.y * q.scale[1], bb.min.z * q.scale[2])
          : bb.min;
        const max = q.scale
          ? new THREE.Vector3(bb.max.x * q.scale[0], bb.max.y * q.scale[1], bb.max.z * q.scale[2])
          : bb.max;
        const rad = Math.max(min.length(), max.length());
        const vol = Math.max(
          0.01,
          (max.x - min.x) * (max.y - min.y) * (max.z - min.z)
        );
        qTmp.set(...q.quaternion);
        boxInfo.set(q.id, {
          min,
          max,
          invQ: qTmp.clone().invert(),
          rad,
          vol,
          geom: g,
        });
        const posVec = new THREE.Vector3(...q.position);
        for (let ci = 0; ci < 8; ci++) {
          cornerTmp
            .set(ci & 1 ? max.x : min.x, ci & 2 ? max.y : min.y, ci & 4 ? max.z : min.z)
            .applyQuaternion(qTmp)
            .add(posVec);
          worldBox.expandByPoint(
            cornerTmp.set(cornerTmp.x - 0.3, cornerTmp.y - 0.3, cornerTmp.z - 0.3)
          );
          worldBox.expandByPoint(
            cornerTmp.set(cornerTmp.x + 0.6, cornerTmp.y + 0.6, cornerTmp.z + 0.6)
          );
        }
      }
    }
    const x0 = Math.floor(worldBox.min.x / CELL);
    const x1 = Math.floor(worldBox.max.x / CELL);
    const y0 = Math.floor(worldBox.min.y / CELL);
    const y1 = Math.floor(worldBox.max.y / CELL);
    const z0 = Math.floor(worldBox.min.z / CELL);
    const z1 = Math.floor(worldBox.max.z / CELL);
    for (let ix = x0; ix <= x1; ix++) {
      for (let iy = y0; iy <= y1; iy++) {
        for (let iz = z0; iz <= z1; iz++) {
          const key = `${ix},${iy},${iz}`;
          const bucket = partGrid.get(key);
          if (bucket) bucket.push(q);
          else partGrid.set(key, [q]);
        }
      }
    }
  }

  const tmpLocal = new THREE.Vector3();
  const pointToPartBox = (pt: Vec3, q: PartInstance, centerDist: number): number => {
    const info = boxInfo.get(q.id);
    if (!info || centerDist > info.rad + 0.35) return centerDist;
    tmpLocal
      .set(pt[0] - q.position[0], pt[1] - q.position[1], pt[2] - q.position[2])
      .applyQuaternion(info.invQ);
    const dx = Math.max(info.min.x - tmpLocal.x, 0, tmpLocal.x - info.max.x);
    const dy = Math.max(info.min.y - tmpLocal.y, 0, tmpLocal.y - info.max.y);
    const dz = Math.max(info.min.z - tmpLocal.z, 0, tmpLocal.z - info.max.z);
    return Math.hypot(dx, dy, dz);
  };
  const pointToPartVertices = (pt: Vec3, q: PartInstance): number => {
    const info = boxInfo.get(q.id);
    const pos = info?.geom.getAttribute('position');
    if (!info || !pos) return Infinity;
    tmpLocal
      .set(pt[0] - q.position[0], pt[1] - q.position[1], pt[2] - q.position[2])
      .applyQuaternion(info.invQ);
    const sx = q.scale ? q.scale[0] : 1;
    const sy = q.scale ? q.scale[1] : 1;
    const sz = q.scale ? q.scale[2] : 1;
    let bestSq = Infinity;
    const stride = pos.count > 600 ? Math.max(3, Math.floor(pos.count / 240)) : 3;
    for (let i = 0; i < pos.count; i += stride) {
      const dx = pos.getX(i) * sx - tmpLocal.x;
      const dy = pos.getY(i) * sy - tmpLocal.y;
      const dz = pos.getZ(i) * sz - tmpLocal.z;
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq < bestSq) bestSq = dSq;
    }
    return Math.sqrt(bestSq);
  };

  const links: Array<[string, string]> = [];
  const attached = new Set<string>();

  // A clip holds the bar it grips: a skeleton arm clipped on a handle and on a bar (42232 brake
  // calipers), a flag clip on a bar. It rides on the smallest part around its bar axis point
  // (the bar or handle, rather than the wheel whose box also covers it).
  const tmpClip = new THREE.Vector3();
  for (const p of unlinked) {
    const clips = matePartById?.get(p.id)?.connectors.filter((c) => c.kind === 'clip') ?? [];
    if (clips.length === 0) continue;
    const q = new THREE.Quaternion(...p.quaternion);
    const posVec = new THREE.Vector3(...p.position);
    for (const c of clips) {
      tmpClip.set(...c.origin).applyQuaternion(q).add(posVec);
      const pt: Vec3 = [tmpClip.x, tmpClip.y, tmpClip.z];
      const cellKey = `${Math.floor(pt[0] / CELL)},${Math.floor(pt[1] / CELL)},${Math.floor(pt[2] / CELL)}`;
      let holder: PartInstance | null = null;
      let smallest = Infinity;
      for (const h of partGrid.get(cellKey) ?? []) {
        if (h === p || excludeIds?.has(h.id)) continue;
        const info = boxInfo.get(h.id);
        if (!info) continue;
        const centerDist = Math.hypot(h.position[0] - pt[0], h.position[1] - pt[1], h.position[2] - pt[2]);
        if (pointToPartBox(pt, h, centerDist) > 0.05) continue;
        const volume = info.vol;
        if (volume < smallest || (Math.abs(volume - smallest) <= 1e-6 && holder && comparePartSpatial(h, holder) < 0)) {
          smallest = volume;
          holder = h;
        }
      }
      if (!holder) continue;
      links.push([holder.id, p.id]);
      attached.add(p.id);
      // The held part still finds its own place below (a bar on the pin it sits in)
      linked.add(holder.id);
    }
  }
  for (const id of attached) linked.add(id);

  for (let pass = 0; pass < 32; pass++) {
    let added = false;
    const newlyLinked: PartInstance[] = [];
    for (const p of unlinked) {
      if (attached.has(p.id)) continue;
      const cellKey = `${Math.floor(p.position[0] / CELL)},${Math.floor(p.position[1] / CELL)},${Math.floor(p.position[2] / CELL)}`;
      const candidates = partGrid.get(cellKey);
      if (!candidates || candidates.length === 0) continue;

      const conns = matePartById?.get(p.id)?.connectors;
      // Inline flexible axles carry no axle_shaft connectors; an unlinked sleeve with an axle bore
      // (such as 59443 joining flex axles on 42232's hood) rides on every touching __inline flex part.
      if (conns?.some((c) => c.kind === 'axle_bore')) {
        const flexHits: PartInstance[] = [];
        for (const q of candidates) {
          if (q === p || !linked.has(q.id) || !q.partId.endsWith('__inline') || excludeIds?.has(q.id)) continue;
          const centerDist = Math.hypot(
            q.position[0] - p.position[0],
            q.position[1] - p.position[1],
            q.position[2] - p.position[2]
          );
          if (pointToPartBox(p.position, q, centerDist) < 0.25 && pointToPartVertices(p.position, q) < 0.25) {
            flexHits.push(q);
          }
        }
        if (flexHits.length > 0) {
          for (const q of flexHits) links.push([q.id, p.id]);
          attached.add(p.id);
          newlyLinked.push(p);
          added = true;
          continue;
        }
      }

      const useBox = isConnectorless(p.id);
      const pIsGear = hasGear(p.id);
      const pHasSpecificSub = Boolean(p.submodel && specificSubmodels.has(p.submodel));
      let best: PartInstance | null = null;
      let bestTier = 2;
      let bestScore = Infinity;

      for (const q of candidates) {
        if (q === p || !linked.has(q.id)) continue;
        const centerDist = Math.hypot(
          q.position[0] - p.position[0],
          q.position[1] - p.position[1],
          q.position[2] - p.position[2]
        );
        const sameSpecificSub = pHasSpecificSub && q.submodel === p.submodel;
        const tier = sameSpecificSub ? 0 : 1;
        if (tier > bestTier) continue;

        let score = Infinity;
        if (centerDist < PROXIMITY_LINK_DISTANCE) {
          score = centerDist;
        } else if (!pIsGear) {
          const boxGap = pointToPartBox(p.position, q, centerDist);
          if (useBox && boxGap < 0.25) {
            score = 0.75 + boxGap * 0.5 + centerDist * 0.01;
          } else if (
            boxGap < 0.12 &&
            (sameSpecificSub || pointToPartVertices(p.position, q) < 0.3)
          ) {
            const qVol = boxInfo.get(q.id)?.vol ?? 10;
            score = 1.0 + boxGap * 0.5 + Math.min(qVol, 100) * 0.001 + centerDist * 0.01;
          }
        }
        if (!Number.isFinite(score)) continue;
        if (
          tier < bestTier ||
          score < bestScore - 1e-6 ||
          (Math.abs(score - bestScore) <= 1e-6 && best !== null && comparePartSpatial(q, best) < 0)
        ) {
          bestTier = tier;
          bestScore = score;
          best = q;
        }
      }
      if (best) {
        links.push([best.id, p.id]);
        attached.add(p.id);
        newlyLinked.push(p);
        added = true;
      }
    }
    if (!added) break;
    for (const p of newlyLinked) linked.add(p.id);
  }
  return links;
}

/** A differential casing (65414) clips onto the bevel or spur gear that closes it. */
const DIFFERENTIAL_CASING = /^Technic Differential Casing\b/i;
const CASING_GEAR_REACH = 2.5;

/**
 * The 2020+ differential is two parts: casing 65414 holds the planet gears on molded pins and
 * clips rigidly onto a gear with a peghole on the same axis (28T 65413, 22T bevel 69761). Both
 * only carry round holes, so no connector joins them: weld the casing to the nearest coaxial gear.
 */
export function differentialCasingLinks(
  parts: PartInstance[],
  matePartById: Map<string, MatePart>
): Array<[string, string]> {
  const links: Array<[string, string]> = [];
  const worldDir = (q: Quat, v: Vec3): THREE.Vector3 => new THREE.Vector3(...v).applyQuaternion(new THREE.Quaternion(...q));
  const worldPoint = (p: PartInstance, v: Vec3): THREE.Vector3 => worldDir(p.quaternion, v).add(new THREE.Vector3(...p.position));
  for (const casing of parts) {
    if (!DIFFERENTIAL_CASING.test(getPartDefinition(casing.partId)?.name ?? casing.name ?? '')) continue;
    const axis = worldDir(casing.quaternion, [0, 0, 1]);
    const origin = new THREE.Vector3(...casing.position);
    let best: string | null = null;
    let bestAlong = Infinity;
    for (const other of parts) {
      if (other === casing) continue;
      const conns = matePartById.get(other.id)?.connectors ?? [];
      // The casing clips onto a gear with a peghole; the side gears inside it sit on axles
      if (!conns.some((c) => c.kind === 'pin_hole')) continue;
      for (const c of conns) {
        if (c.kind !== 'gear') continue;
        if (Math.abs(worldDir(other.quaternion, c.axis).dot(axis)) < 0.99) continue;
        const d = worldPoint(other, c.origin).sub(origin);
        const along = d.dot(axis);
        if (d.clone().addScaledVector(axis, -along).length() > 0.15) continue;
        if (Math.abs(along) > CASING_GEAR_REACH || Math.abs(along) >= bestAlong) continue;
        bestAlong = Math.abs(along);
        best = other.id;
      }
    }
    if (best) links.push([casing.id, best]);
  }
  return links;
}

/** How deep (in studs) a stud may sit inside the face of the part it plugs into: a stud is 0.2 tall. */
const STUD_ENGAGE_DEPTH = 0.3;
const STUD_BOX_TOLERANCE = 0.03;

/** Local bounding box of a part's LDraw geometry (scaled), or null when unknown. */
function localPartBox(part: PartInstance): THREE.Box3 | null {
  const def = getPartDefinition(part.partId);
  const g = def?.geometrySpec.kind === 'ldraw' ? getCachedLDrawGeometry(def.geometrySpec.ldrawId) : null;
  if (!g) return null;
  if (!g.boundingBox) g.computeBoundingBox();
  const bb = g.boundingBox;
  if (!bb || bb.isEmpty()) return null;
  if (!part.scale) return bb.clone();
  const s = new THREE.Vector3(...part.scale);
  return new THREE.Box3(bb.min.clone().multiply(s), bb.max.clone().multiply(s));
}

/** Studless Technic shells (panels, fairings, mudguards) have hollow bounding boxes that must not catch adjacent System studs. */
const STUDLESS_TECHNIC_SHELL = /^Technic (Panel|Fairing|Mudguard|Wheel Arch)\b/i;

/**
 * Stud-and-tube (clutch) joints: a stud of one part pushed into the underside of another
 * holds the two rigidly, whatever other connectors they have (Technic bricks stacked on
 * plates, plates on bricks...). Connects direct `stud` ↔ `anti_stud` connectors first (catching
 * recessed anti-studs inside sloped/curved bricks), then falls back to bounding-box face
 * entry for non-shell parts. Parts that already share a moving joint or carry gear teeth are never welded.
 */
export function studLinks(
  parts: PartInstance[],
  matePartById: Map<string, MatePart>,
  mates: Mate[]
): Array<[string, string]> {
  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const movingPairs = new Set<string>();
  for (const m of mates) {
    if (m.joint === 'prismatic') continue;
    movingPairs.add(pairKey(m.partAId, m.partBId));
  }
  const hasGear = (id: string) => matePartById.get(id)?.connectors.some((c) => c.kind === 'gear') ?? false;

  const links: Array<[string, string]> = [];
  const linked = new Set<string>();
  const CELL = 2;
  const q = new THREE.Quaternion();
  const p = new THREE.Vector3();
  const d = new THREE.Vector3();

  // Pass 1: direct stud <-> anti_stud connector matching (handles recessed anti-studs on slopes/curves)
  interface WorldAntiStud {
    partId: string;
    pos: THREE.Vector3;
    axis: THREE.Vector3;
  }
  const antiStudGrid = new Map<string, WorldAntiStud[]>();
  for (const part of parts) {
    if (hasGear(part.id)) continue;
    const antiStuds = matePartById.get(part.id)?.connectors.filter((c) => c.kind === 'anti_stud') ?? [];
    if (antiStuds.length === 0) continue;
    q.set(...part.quaternion);
    const basePos = new THREE.Vector3(...part.position);
    for (const c of antiStuds) {
      const pos = new THREE.Vector3(...c.origin).applyQuaternion(q).add(basePos);
      const axis = new THREE.Vector3(...c.axis).applyQuaternion(q).normalize();
      const key = `${Math.floor(pos.x / CELL)},${Math.floor(pos.y / CELL)},${Math.floor(pos.z / CELL)}`;
      const bucket = antiStudGrid.get(key);
      const entry: WorldAntiStud = { partId: part.id, pos, axis };
      if (bucket) bucket.push(entry);
      else antiStudGrid.set(key, [entry]);
    }
  }

  const delta = new THREE.Vector3();
  if (antiStudGrid.size > 0) {
    for (const part of parts) {
      const studs = matePartById.get(part.id)?.connectors.filter((c) => c.kind === 'stud') ?? [];
      if (studs.length === 0 || hasGear(part.id)) continue;
      q.set(...part.quaternion);
      for (const stud of studs) {
        p.set(...stud.origin).applyQuaternion(q).add(new THREE.Vector3(...part.position));
        d.set(...stud.axis).applyQuaternion(q).normalize();
        const x0 = Math.floor((p.x - 0.35) / CELL);
        const x1 = Math.floor((p.x + 0.35) / CELL);
        const y0 = Math.floor((p.y - 0.35) / CELL);
        const y1 = Math.floor((p.y + 0.35) / CELL);
        const z0 = Math.floor((p.z - 0.35) / CELL);
        const z1 = Math.floor((p.z + 0.35) / CELL);
        for (let cx = x0; cx <= x1; cx++) {
          for (let cy = y0; cy <= y1; cy++) {
            for (let cz = z0; cz <= z1; cz++) {
              for (const as of antiStudGrid.get(`${cx},${cy},${cz}`) ?? []) {
                if (as.partId === part.id) continue;
                const k = pairKey(part.id, as.partId);
                if (linked.has(k) || movingPairs.has(k)) continue;
                if (Math.abs(d.dot(as.axis)) < 0.95) continue;
                delta.copy(as.pos).sub(p);
                const along = delta.dot(d);
                if (Math.abs(along) > 0.35) continue;
                if (delta.addScaledVector(d, -along).length() > 0.08) continue;
                linked.add(k);
                links.push([part.id, as.partId]);
              }
            }
          }
        }
      }
    }
  }

  // Pass 2: bounding-box face entry fallback for parts without extracted anti-studs
  interface Receiver {
    part: PartInstance;
    box: THREE.Box3;
    invQ: THREE.Quaternion;
  }
  const grid = new Map<string, Receiver[]>();
  const corner = new THREE.Vector3();
  for (const part of parts) {
    if (hasGear(part.id) || STUDLESS_TECHNIC_SHELL.test(partTitle(part))) continue;
    const box = localPartBox(part);
    if (!box) continue;
    q.set(...part.quaternion);
    const world = new THREE.Box3();
    for (let i = 0; i < 8; i++) {
      corner
        .set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z)
        .applyQuaternion(q)
        .add(new THREE.Vector3(...part.position));
      world.expandByPoint(corner);
    }
    const rec: Receiver = { part, box, invQ: q.clone().invert() };
    const lo = world.min.divideScalar(CELL).floor();
    const hi = world.max.divideScalar(CELL).floor();
    for (let x = lo.x; x <= hi.x; x++) {
      for (let y = lo.y; y <= hi.y; y++) {
        for (let z = lo.z; z <= hi.z; z++) {
          const key = `${x},${y},${z}`;
          const bucket = grid.get(key);
          if (bucket) bucket.push(rec);
          else grid.set(key, [rec]);
        }
      }
    }
  }

  const local = new THREE.Vector3();
  const localDir = new THREE.Vector3();
  for (const part of parts) {
    const mp = matePartById.get(part.id);
    const studs = mp?.connectors.filter((c) => c.kind === 'stud') ?? [];
    if (studs.length === 0 || hasGear(part.id)) continue;
    q.set(...part.quaternion);
    for (const stud of studs) {
      p.set(...stud.origin).applyQuaternion(q).add(new THREE.Vector3(...part.position));
      d.set(...stud.axis).applyQuaternion(q).normalize();
      const key = `${Math.floor(p.x / CELL)},${Math.floor(p.y / CELL)},${Math.floor(p.z / CELL)}`;
      for (const rec of grid.get(key) ?? []) {
        const other = rec.part;
        if (other.id === part.id) continue;
        const k = pairKey(part.id, other.id);
        if (linked.has(k) || movingPairs.has(k)) continue;
        local.set(p.x - other.position[0], p.y - other.position[1], p.z - other.position[2]).applyQuaternion(rec.invQ);
        const { min, max } = rec.box;
        const t = STUD_BOX_TOLERANCE;
        if (
          local.x < min.x - t || local.x > max.x + t ||
          local.y < min.y - t || local.y > max.y + t ||
          local.z < min.z - t || local.z > max.z + t
        ) {
          continue;
        }
        // The stud must enter through a face of the receiving part and stop just behind it
        localDir.copy(d).applyQuaternion(rec.invQ);
        const comps = [localDir.x, localDir.y, localDir.z];
        const axisIdx = comps.reduce((best, v, i) => (Math.abs(v) > Math.abs(comps[best]) ? i : best), 0);
        if (Math.abs(comps[axisIdx]) < 0.95) continue;
        const coord = [local.x, local.y, local.z][axisIdx];
        const depth =
          comps[axisIdx] > 0 ? coord - [min.x, min.y, min.z][axisIdx] : [max.x, max.y, max.z][axisIdx] - coord;
        if (depth < -t || depth > STUD_ENGAGE_DEPTH) continue;
        linked.add(k);
        links.push([part.id, other.id]);
      }
    }
  }
  return links;
}

function worldBoxOf(part: PartInstance, local: THREE.Box3): THREE.Box3 {
  const q = new THREE.Quaternion(...part.quaternion);
  const pos = new THREE.Vector3(...part.position);
  const out = new THREE.Box3();
  const corner = new THREE.Vector3();
  for (let i = 0; i < 8; i++) {
    corner
      .set(i & 1 ? local.max.x : local.min.x, i & 2 ? local.max.y : local.min.y, i & 4 ? local.max.z : local.min.z)
      .applyQuaternion(q)
      .add(pos);
    out.expandByPoint(corner);
  }
  return out;
}

/**
 * A steering rack with towballs (6574 and similar) is not pinned to anything: it lies in a
 * channel of plates and bricks and only slides along its teeth. Without that guide it would
 * float on its pinion and tie rods. When a rack has no bearing mate at all, it gets a sliding
 * (prismatic) guide on the structural part it rests in, along its travel direction.
 *
 * The same holds for a rack carriage: a rack pinned to a beam that carries the tie rod towballs
 * (42232) is held to nothing but its pinion and the ball joints. When the parts joined to the
 * rack (gears and ball joints aside) close off by themselves, with no slide along the rack to
 * the rest of the model, the carriage gets that guide on the part it rests on.
 */
export function rackGuideMates(
  parts: PartInstance[],
  matePartById: Map<string, MatePart>,
  mates: Mate[]
): Mate[] {
  const guides: Mate[] = [];
  const partnersOf = new Map<string, Set<string>>();
  const bearing = new Set<string>();
  for (const m of mates) {
    (partnersOf.get(m.partAId) ?? (partnersOf.set(m.partAId, new Set()), partnersOf.get(m.partAId)!)).add(m.partBId);
    (partnersOf.get(m.partBId) ?? (partnersOf.set(m.partBId, new Set()), partnersOf.get(m.partBId)!)).add(m.partAId);
    if (m.joint === 'revolute' || m.joint === 'cylindrical' || m.joint === 'prismatic') {
      bearing.add(m.partAId);
      bearing.add(m.partBId);
    }
  }
  const hasGear = (id: string) => matePartById.get(id)?.connectors.some((c) => c.kind === 'gear') ?? false;
  const worldBoxes = new Map<string, THREE.Box3>();
  for (const p of parts) {
    const local = localPartBox(p);
    if (local) worldBoxes.set(p.id, worldBoxOf(p, local));
  }

  const partById = new Map(parts.map((p) => [p.id, p]));
  for (const rack of parts) {
    const rackConn = matePartById.get(rack.id)?.connectors.find((c) => c.kind === 'gear' && c.gear?.type === 'rack');
    if (!rackConn) continue;
    const q = new THREE.Quaternion(...rack.quaternion);
    const axis = new THREE.Vector3(...rackConn.axis).applyQuaternion(q).normalize();
    const carriage = bearing.has(rack.id) ? unguidedRackCarriage(rack.id, axis, mates, partById) : new Set([rack.id]);
    if (!carriage) continue;
    let support: PartInstance | null = null;
    let bestOverlap = 0;
    for (const member of carriage) {
      const memberBox = worldBoxes.get(member);
      if (!memberBox) continue;
      const touch = memberBox.clone().expandByScalar(0.15);
      const partners = partnersOf.get(member) ?? new Set<string>();
      for (const p of parts) {
        if (carriage.has(p.id) || partners.has(p.id) || hasGear(p.id)) continue;
        const box = worldBoxes.get(p.id);
        if (!box || !box.intersectsBox(touch)) continue;
        const inter = box.clone().intersect(touch);
        const size = inter.getSize(new THREE.Vector3());
        // Contact area of the touching faces (the thinnest extent is the gap direction)
        const dims = [size.x, size.y, size.z].sort((a, b) => b - a);
        const overlap = dims[0] * dims[1];
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          support = p;
        }
      }
    }
    if (!support) continue;
    const point = new THREE.Vector3(...rackConn.origin).applyQuaternion(q).add(new THREE.Vector3(...rack.position));
    guides.push({
      id: `rack-guide-${guides.length}`,
      joint: 'prismatic',
      partAId: rack.id,
      connectorAId: 'guide',
      partBId: support.id,
      connectorBId: 'guide',
      point: [point.x, point.y, point.z],
      axis: [axis.x, axis.y, axis.z],
      overlap: 1,
      freeSlide: true,
    });
  }
  return guides;
}

/** Most parts a rack carriage may hold before it is taken to be part of the chassis. */
const RACK_CARRIAGE_MAX_PARTS = 40;

/**
 * The parts joined to a rack by anything but gears and ball joints, when they close off by
 * themselves and none of them slides along the rack's travel on the rest of the model (a guide
 * axle, a slot): such a carriage is held only by its pinion and tie rods. Null otherwise.
 */
function unguidedRackCarriage(
  rackId: string,
  travel: THREE.Vector3,
  mates: Mate[],
  partById: Map<string, PartInstance>
): Set<string> | null {
  const adj = new Map<string, Mate[]>();
  for (const m of mates) {
    if (m.joint === 'gear' || m.joint === 'spherical') continue;
    (adj.get(m.partAId) ?? (adj.set(m.partAId, []), adj.get(m.partAId)!)).push(m);
    (adj.get(m.partBId) ?? (adj.set(m.partBId, []), adj.get(m.partBId)!)).push(m);
  }
  const slides: Mate[] = [];
  const carriage = new Set([rackId]);
  const queue = [rackId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (partById.get(cur)?.mechanical?.fixed) return null;
    for (const m of adj.get(cur) ?? []) {
      // A slide along the travel is not crossed: it may be the guide the carriage runs on
      if ((m.joint === 'prismatic' || m.joint === 'cylindrical') && Math.abs(new THREE.Vector3(...m.axis).dot(travel)) > 0.99) {
        slides.push(m);
        continue;
      }
      const next = m.partAId === cur ? m.partBId : m.partAId;
      if (carriage.has(next)) continue;
      carriage.add(next);
      if (carriage.size > RACK_CARRIAGE_MAX_PARTS) return null;
      queue.push(next);
    }
  }
  // ...and it is one when it leads off the carriage
  if (slides.some((m) => carriage.has(m.partAId) !== carriage.has(m.partBId))) return null;
  return carriage;
}

/**
 * A driving ring always rides on a splined hub (6538 / 6538b) that joins the two axle ends it
 * covers. Some models leave that hub out (8466: two of the three rings sit straight on the axle
 * ends): such a ring is taken to hold every axle it covers, so the shafts it joins and the clutch
 * gears it engages when shifted still turn together.
 */
export function impliedRingHubMates(
  parts: PartInstance[],
  matePartById: Map<string, MatePart>,
  mates: Mate[]
): Mate[] {
  // A ring already on a real hub (a clutch_female part that is not itself a clutch gear) needs none
  const isHub = (id: string) => {
    const conns = matePartById.get(id)?.connectors ?? [];
    return conns.some((c) => c.kind === 'clutch_female') && !conns.some((c) => c.kind === 'gear');
  };
  const hubbed = new Set<string>();
  for (const m of mates) {
    if (isHub(m.partAId)) hubbed.add(m.partBId);
    if (isHub(m.partBId)) hubbed.add(m.partAId);
  }
  const world = (mp: MatePart, c: ExtractedConnector) => {
    const q = new THREE.Quaternion(...mp.quaternion);
    return {
      o: new THREE.Vector3(...c.origin).applyQuaternion(q).add(new THREE.Vector3(...mp.position)),
      a: new THREE.Vector3(...c.axis).applyQuaternion(q).normalize(),
    };
  };
  const hubs: Mate[] = [];
  for (const ring of parts) {
    if (hubbed.has(ring.id)) continue;
    const rmp = matePartById.get(ring.id);
    const ringConn = rmp?.connectors.find((c) => c.kind === 'clutch_male');
    if (!rmp || !ringConn) continue;
    const { o: ro, a: ra } = world(rmp, ringConn);
    const half = ringConn.length / 2;
    for (const p of parts) {
      if (p.id === ring.id) continue;
      const mp = matePartById.get(p.id);
      for (const c of mp?.connectors ?? []) {
        if (c.kind !== 'axle_shaft') continue;
        const { o, a } = world(mp!, c);
        if (Math.abs(a.dot(ra)) < MATE_TOLERANCE.parallelCos) continue;
        const d = o.clone().sub(ro);
        const t = d.dot(ra);
        if (d.addScaledVector(ra, -t).length() > MATE_TOLERANCE.axisDistance) continue;
        const lo = Math.max(t - c.length / 2, -half);
        const hi = Math.min(t + c.length / 2, half);
        if (hi - lo < MATE_TOLERANCE.minOverlap) continue;
        const point = ro.clone().addScaledVector(ra, (lo + hi) / 2);
        hubs.push({
          id: `ring-hub-${hubs.length}`,
          joint: 'prismatic',
          partAId: p.id,
          connectorAId: c.id,
          partBId: ring.id,
          connectorBId: ringConn.id,
          point: [point.x, point.y, point.z],
          axis: [ra.x, ra.y, ra.z],
          overlap: hi - lo,
        });
      }
    }
  }
  return hubs;
}

/**
 * When a model has no explicit `fixed` part, identifies the lower undercarriage side of any
 * vertical-axis turntable (hub + ring gear) so the lower chassis anchors and the upper
 * superstructure revolves above it.
 */
function findTurntableGroundPartIds(
  parts: PartInstance[],
  matePartById: Map<string, MatePart>,
  mates: Mate[]
): Set<string> {
  if (parts.some((p) => p.mechanical?.fixed)) return new Set();
  const partById = new Map(parts.map((p) => [p.id, p]));
  const isTurntableHub = (id: string): boolean => {
    const conns = matePartById.get(id)?.connectors ?? [];
    return (
      conns.some((c) => c.kind === 'pin_male' && c.friction === false && Boolean(c.stops)) &&
      conns.some((c) => c.kind === 'pin_hole')
    );
  };
  const isTurntableRing = (id: string): boolean => {
    const conns = matePartById.get(id)?.connectors ?? [];
    return conns.some((c) => c.kind === 'pin_hole') && conns.some((c) => c.kind === 'gear');
  };

  const groundIds = new Set<string>();
  for (const m of mates) {
    if (m.joint !== 'revolute' || Math.abs(m.axis[1]) <= 0.9) continue;
    let ringId: string | null = null;
    if (isTurntableHub(m.partAId) && isTurntableRing(m.partBId)) ringId = m.partBId;
    else if (isTurntableHub(m.partBId) && isTurntableRing(m.partAId)) ringId = m.partAId;
    if (!ringId) continue;

    // Build structural graph removing the direct turntable bearing mates and ring gear meshes
    const adj = new Map<string, string[]>();
    for (const cm of mates) {
      const samePair =
        (cm.partAId === m.partAId && cm.partBId === m.partBId) ||
        (cm.partAId === m.partBId && cm.partBId === m.partAId);
      if (samePair) continue;
      if (cm.joint === 'gear' && (cm.partAId === ringId || cm.partBId === ringId)) continue;
      (adj.get(cm.partAId) ?? (adj.set(cm.partAId, []), adj.get(cm.partAId)!)).push(cm.partBId);
      (adj.get(cm.partBId) ?? (adj.set(cm.partBId, []), adj.get(cm.partBId)!)).push(cm.partAId);
    }

    const bfs = (seed: string): Set<string> => {
      const seen = new Set<string>([seed]);
      const q = [seed];
      for (let i = 0; i < q.length; i++) {
        for (const nb of adj.get(q[i]) ?? []) {
          if (!seen.has(nb)) {
            seen.add(nb);
            q.push(nb);
          }
        }
      }
      return seen;
    };

    const sideA = bfs(m.partAId);
    if (sideA.has(m.partBId)) continue;
    const sideB = bfs(m.partBId);
    if (sideA.size < 4 || sideB.size < 4) continue;

    const meanY = (ids: Set<string>): number => {
      let sum = 0;
      for (const id of ids) sum += partById.get(id)?.position[1] ?? 0;
      return sum / ids.size;
    };
    const yA = meanY(sideA);
    const yB = meanY(sideB);
    if (Math.abs(yA - yB) > 1.0) {
      groundIds.add(yA < yB ? m.partAId : m.partBId);
    }
  }
  return groundIds;
}

export interface SceneMobilityReport {
  analysis: MechanismAnalysis;
  mobility: MobilityResult;
  mates: Mate[];
  mateWarnings: MateWarning[];
  /** Milliseconds spent detecting mates and solving. */
  timings: { mates: number; solve: number };
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function formatRatios(ratios: number[]): string {
  const unique: number[] = [];
  for (const r of ratios) {
    if (!unique.some((u) => Math.abs(u - r) < 0.005)) unique.push(r);
  }
  unique.sort((a, b) => b - a);
  const shown = unique.slice(0, 4).map((r) => `${r.toFixed(2)}x`);
  return unique.length > 4 ? `${shown.join(' · ')} …` : shown.join(' · ');
}

function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/**
 * Adds virtual `chain` gear mates between all sprockets touched by the same chain loop
 * so driving one sprocket (e.g. crankshaft) drives the other sprocket (e.g. rear axle).
 */
function injectChainCouplingMates(
  rawLoops: PartInstance[][],
  mateParts: MatePart[],
  mates: Mate[]
): void {
  if (rawLoops.length === 0) return;
  const tmpV = new THREE.Vector3();
  const tmpRadial = new THREE.Vector3();

  // Collect all gear connectors in world space
  const gears: Array<{
    partId: string;
    center: THREE.Vector3;
    axis: THREE.Vector3;
    teeth: number;
    pitchRadius: number;
  }> = [];
  for (const mp of mateParts) {
    const q = new THREE.Quaternion(...mp.quaternion);
    const p = new THREE.Vector3(...mp.position);
    for (const c of mp.connectors) {
      if (c.kind !== 'gear' || !c.gear || c.gear.type === 'rack' || c.gear.type === 'knob') continue;
      const center = new THREE.Vector3(...c.origin).applyQuaternion(q).add(p);
      const axis = new THREE.Vector3(...c.axis).applyQuaternion(q).normalize();
      gears.push({
        partId: mp.id,
        center,
        axis,
        teeth: c.gear.teeth,
        pitchRadius: c.gear.pitchRadius,
      });
    }
  }

  rawLoops.forEach((loop, loopIdx) => {
    const touched: typeof gears = [];
    for (const g of gears) {
      const hits = loop.some((link) => {
        tmpV.set(link.position[0], link.position[1], link.position[2]).sub(g.center);
        const axial = Math.abs(tmpV.dot(g.axis));
        if (axial > 1.1) return false;
        tmpRadial.copy(tmpV).addScaledVector(g.axis, -tmpV.dot(g.axis));
        return Math.abs(tmpRadial.length() - g.pitchRadius) <= Math.max(0.65, g.pitchRadius * 0.35);
      });
      if (hits) touched.push(g);
    }
    if (touched.length < 2) return;

    const primary = touched[0];
    for (let k = 1; k < touched.length; k++) {
      const sec = touched[k];
      if (sec.partId === primary.partId) continue;
      if (Math.abs(primary.axis.dot(sec.axis)) < 0.95) continue;
      mates.push({
        id: `chain-couple-${loopIdx}-${k}`,
        joint: 'gear',
        partAId: primary.partId,
        partBId: sec.partId,
        connectorAId: 'chain',
        connectorBId: 'chain',
        point: [primary.center.x, primary.center.y, primary.center.z],
        axis: [primary.axis.x, primary.axis.y, primary.axis.z],
        overlap: 0,
        gear: {
          kind: 'chain',
          teethA: primary.teeth,
          teethB: sec.teeth,
          tangent: [primary.axis.x, primary.axis.y, primary.axis.z],
        },
      });
    }
  });
}

/**
 * Couples each closed chain loop to the nearest rotating sprocket in `assemblies`.
 */
function detectChainLoops(
  rawLoops: PartInstance[][],
  partById: Map<string, PartInstance>,
  matePartById: Map<string, MatePart>,
  assemblies: MechanismAssembly[]
): Array<{ loop: ChainLoop; assembly: MechanismAssembly }> {
  if (rawLoops.length === 0) return [];

  // Candidate rotating gear members in detected assemblies
  interface GearCandidate {
    assembly: MechanismAssembly;
    modeId: string;
    partId: string;
    ratio: number;
    center: THREE.Vector3;
    axis: THREE.Vector3;
    pitchRadius: number;
  }
  const gearCandidates: GearCandidate[] = [];
  for (const assembly of assemblies) {
    for (const mode of assembly.modes ?? []) {
      for (const member of mode.members) {
        if (member.mode !== 'rotate' || Math.abs(member.ratio) < 1e-6) continue;
        const mp = matePartById.get(member.partId);
        const gearPart = partById.get(member.partId);
        const gear = mp?.connectors.find((c) => c.kind === 'gear' && c.gear?.type !== 'knob');
        if (!gear || !gearPart) continue;
        const pitchRadius = gear.gear?.pitchRadius ?? (gear.gear?.teeth ? gear.gear.teeth / 16 : 1.0);
        const gearCenter = new THREE.Vector3(...gear.origin)
          .applyQuaternion(new THREE.Quaternion(...gearPart.quaternion))
          .add(new THREE.Vector3(...gearPart.position));
        gearCandidates.push({
          assembly,
          modeId: mode.id,
          partId: member.partId,
          ratio: member.ratio,
          center: gearCenter,
          axis: new THREE.Vector3(...member.axis).normalize(),
          pitchRadius,
        });
      }
    }
  }

  const results: Array<{ loop: ChainLoop; assembly: MechanismAssembly }> = [];
  const tmpV = new THREE.Vector3();
  const tmpRadial = new THREE.Vector3();
  const tmpTan = new THREE.Vector3();
  const tmpSeg = new THREE.Vector3();

  rawLoops.forEach((ordered, idx) => {
    let bestGear: GearCandidate | null = null;
    let bestScore = Infinity;
    let bestLinkIdx = 0;

    for (const cand of gearCandidates) {
      for (let i = 0; i < ordered.length; i++) {
        const p = ordered[i].position;
        tmpV.set(p[0], p[1], p[2]).sub(cand.center);
        const axial = Math.abs(tmpV.dot(cand.axis));
        if (axial > 1.1) continue;
        tmpRadial.copy(tmpV).addScaledVector(cand.axis, -tmpV.dot(cand.axis));
        const radial = tmpRadial.length();
        const radialErr = Math.abs(radial - cand.pitchRadius);
        if (radialErr > Math.max(0.65, cand.pitchRadius * 0.35)) continue;
        const score = radialErr + axial;
        if (score < bestScore) {
          bestScore = score;
          bestGear = cand;
          bestLinkIdx = i;
        }
      }
    }

    if (!bestGear) return;

    const n = ordered.length;
    const prevPos = ordered[(bestLinkIdx - 1 + n) % n].position;
    const nextPos = ordered[(bestLinkIdx + 1) % n].position;
    const linkPos = ordered[bestLinkIdx].position;
    tmpV.set(linkPos[0], linkPos[1], linkPos[2]).sub(bestGear.center);
    tmpRadial.copy(tmpV).addScaledVector(bestGear.axis, -tmpV.dot(bestGear.axis));
    tmpTan.crossVectors(bestGear.axis, tmpRadial);
    tmpSeg.set(nextPos[0] - prevPos[0], nextPos[1] - prevPos[1], nextPos[2] - prevPos[2]);
    const directionSign: 1 | -1 = tmpTan.dot(tmpSeg) >= 0 ? 1 : -1;

    const arcLengths: number[] = [0];
    for (let i = 1; i < n; i++) {
      arcLengths.push(arcLengths[i - 1] + dist3(ordered[i - 1].position, ordered[i].position));
    }
    const totalLength = arcLengths[n - 1] + dist3(ordered[n - 1].position, ordered[0].position);

    const drivers: Array<{ modeId: string; ratio: number }> = [];
    for (const mode of bestGear.assembly.modes ?? []) {
      const m = mode.members.find((x) => x.partId === bestGear!.partId && x.mode === 'rotate');
      if (!m || Math.abs(m.ratio) < 1e-6) continue;
      const mAxis = new THREE.Vector3(...m.axis).normalize();
      const dotAx = mAxis.dot(bestGear.axis);
      if (Math.abs(dotAx) > 0.95) {
        drivers.push({ modeId: mode.id, ratio: m.ratio * (dotAx >= 0 ? 1 : -1) });
      }
    }

    results.push({
      assembly: bestGear.assembly,
      loop: {
        id: `chain-${idx + 1}`,
        links: ordered.map((p) => ({
          partId: p.id,
          position: p.position,
          quaternion: p.quaternion,
        })),
        arcLengths,
        totalLength,
        modeId: bestGear.modeId,
        driverPartId: bestGear.partId,
        driverRatio: bestGear.ratio,
        drivers,
        pitchRadius: bestGear.pitchRadius,
        directionSign,
      },
    });
  });

  return results;
}

/** How far a changeover drum's axis may sit from the ring's (studs): the fork spans the gap. */
const DRUM_RING_MIN_GAP = 2.5;
const DRUM_RING_MAX_GAP = 5;
/** The towball in a drum's groove: its pin sits this far from the drum axis (drum radius 1.5). */
const DRUM_FOLLOWER_MIN_R = 1.2;
const DRUM_FOLLOWER_MAX_R = 2.6;

/**
 * The changeover drum that shifts a driving ring, if any: a drum with a cam groove on an axis
 * parallel to the ring's, level with it, and a towball (the follower) between the two whose pin
 * sits just off the drum surface. The follower drags its fork, the parts hinged or fixed to it.
 */
function findShiftDrum(
  ringId: string,
  ringO: THREE.Vector3,
  ringAx: THREE.Vector3,
  parts: PartInstance[],
  mates: Mate[]
): GearboxSelectorSpec['drum'] | undefined {
  const perp = (v: THREE.Vector3, axis: THREE.Vector3) => v.clone().addScaledVector(axis, -v.dot(axis));
  let best: { drum: PartInstance; profile: ShiftDrumProfile; axis: THREE.Vector3; gap: number } | null = null;
  for (const d of parts) {
    const profile = getShiftDrumProfile(d.partId);
    if (!profile) continue;
    const axis = new THREE.Vector3(0, 0, 1).applyQuaternion(new THREE.Quaternion(...d.quaternion));
    if (Math.abs(axis.dot(ringAx)) < 0.98) continue;
    const rel = new THREE.Vector3(...d.position).sub(ringO);
    if (Math.abs(rel.dot(ringAx)) > 1.2) continue;
    const gap = perp(rel, ringAx).length();
    if (gap < DRUM_RING_MIN_GAP || gap > DRUM_RING_MAX_GAP) continue;
    if (!best || gap < best.gap) best = { drum: d, profile, axis, gap };
  }
  if (!best) return undefined;
  const drumO = new THREE.Vector3(...best.drum.position);

  // The towball: off the drum surface, within the drum's length, between drum and ring
  let follower: PartInstance | null = null;
  let followerDist = Infinity;
  for (const f of parts) {
    if (f.id === ringId || f.id === best.drum.id || f.mechanical?.fixed) continue;
    const rel = new THREE.Vector3(...f.position).sub(drumO);
    if (Math.abs(rel.dot(best.axis)) > 1.1) continue;
    const r = perp(rel, best.axis).length();
    if (r < DRUM_FOLLOWER_MIN_R || r > DRUM_FOLLOWER_MAX_R) continue;
    const toRing = perp(new THREE.Vector3(...f.position).sub(ringO), ringAx).length();
    if (toRing >= best.gap) continue;
    if (r < followerDist) {
      followerDist = r;
      follower = f;
    }
  }
  if (!follower) return undefined;

  // The fork: everything hinged or fixed to the towball (not the rails it slides on)
  const followers = new Set<string>([follower.id]);
  for (const m of mates) {
    if (m.joint === 'prismatic' || m.joint === 'cylindrical' || m.joint === 'gear') continue;
    const other = m.partAId === follower.id ? m.partBId : m.partBId === follower.id ? m.partAId : null;
    if (other && other !== ringId && other !== best.drum.id) followers.add(other);
  }

  const local = new THREE.Vector3(...follower.position)
    .sub(drumO)
    .applyQuaternion(new THREE.Quaternion(...best.drum.quaternion).invert());
  const followerAngle = Math.atan2(local.y, local.x);
  return {
    drumPartId: best.drum.id,
    followerPartIds: [...followers],
    axis: [best.axis.x, best.axis.y, best.axis.z],
    followerAngle,
    restOffset: grooveOffsetAt(best.profile, followerAngle),
    samples: best.profile.samples,
  };
}

function detectGearboxSelectors(
  parts: PartInstance[],
  matePartById: Map<string, MatePart>,
  mates: Mate[],
  restClutch: Map<string, string> = new Map()
): GearboxSelectorSpec[] {
  const partById = new Map(parts.map((p) => [p.id, p]));
  const worldConn = (mp: MatePart, c: ExtractedConnector) => {
    const q = new THREE.Quaternion(...mp.quaternion);
    const o = new THREE.Vector3(...c.origin).applyQuaternion(q).add(new THREE.Vector3(...mp.position));
    const a = new THREE.Vector3(...c.axis).applyQuaternion(q).normalize();
    return { o, a };
  };

  // Pre-collect parts with both clutch_female and gear connectors (clutch gears like 6542b)
  const clutchGears: Array<{ partId: string; o: THREE.Vector3; a: THREE.Vector3 }> = [];
  for (const mp of matePartById.values()) {
    const cf = mp.connectors.find((c) => c.kind === 'clutch_female');
    const hasGear = mp.connectors.some((c) => c.kind === 'gear');
    if (!cf || !hasGear) continue;
    const { o, a } = worldConn(mp, cf);
    clutchGears.push({ partId: mp.id, o, a });
  }
  if (clutchGears.length === 0) return [];

  // Prismatic adjacency for collecting rigid changeover lever clusters
  const prismaticAdj = new Map<string, string[]>();
  const cylOrRevAdj = new Map<string, Mate[]>();
  const prismMatesByPart = new Map<string, Mate[]>();
  for (const m of mates) {
    if (m.joint === 'prismatic' && !m.freeSlide) {
      (prismaticAdj.get(m.partAId) ?? (prismaticAdj.set(m.partAId, []), prismaticAdj.get(m.partAId)!)).push(m.partBId);
      (prismaticAdj.get(m.partBId) ?? (prismaticAdj.set(m.partBId, []), prismaticAdj.get(m.partBId)!)).push(m.partAId);
      (prismMatesByPart.get(m.partAId) ?? (prismMatesByPart.set(m.partAId, []), prismMatesByPart.get(m.partAId)!)).push(m);
      (prismMatesByPart.get(m.partBId) ?? (prismMatesByPart.set(m.partBId, []), prismMatesByPart.get(m.partBId)!)).push(m);
    } else if ((m.joint === 'cylindrical' || m.joint === 'revolute') && !m.freeSlide) {
      (cylOrRevAdj.get(m.partAId) ?? (cylOrRevAdj.set(m.partAId, []), cylOrRevAdj.get(m.partAId)!)).push(m);
      (cylOrRevAdj.get(m.partBId) ?? (cylOrRevAdj.set(m.partBId, []), cylOrRevAdj.get(m.partBId)!)).push(m);
    }
  }

  const rings: Array<{ partId: string; o: THREE.Vector3; a: THREE.Vector3; length: number }> = [];
  for (const p of parts) {
    const mp = matePartById.get(p.id);
    const ringConn = mp?.connectors.find((c) => c.kind === 'clutch_male');
    if (mp && ringConn) rings.push({ partId: p.id, ...worldConn(mp, ringConn), length: ringConn.length });
  }
  const clutchGearsAround = (ring: (typeof rings)[number]) => {
    let negGearPartId: string | undefined;
    let posGearPartId: string | undefined;
    let negAbsS = Infinity;
    let posAbsS = Infinity;
    for (const g of clutchGears) {
      if (g.partId === ring.partId) continue;
      if (Math.abs(g.a.dot(ring.a)) < 0.98) continue;
      const delta = g.o.clone().sub(ring.o);
      const s = delta.dot(ring.a);
      const radial = delta.addScaledVector(ring.a, -s).length();
      if (radial > 0.15 || Math.abs(s) < 0.7 || Math.abs(s) > 2.2) continue;
      if (s < 0 && Math.abs(s) < negAbsS) {
        negAbsS = Math.abs(s);
        negGearPartId = g.partId;
      } else if (s > 0 && Math.abs(s) < posAbsS) {
        posAbsS = Math.abs(s);
        posGearPartId = g.partId;
      }
    }
    return { negGearPartId, posGearPartId, negAbsS, posAbsS };
  };
  const pushRings = rings.filter((r) => {
    const around = clutchGearsAround(r);
    return !around.negGearPartId && !around.posGearPartId;
  });

  const rawSelectors: Array<{ spec: GearboxSelectorSpec; sortPos: Vec3 }> = [];
  for (const ring of rings) {
    const p = partById.get(ring.partId)!;
    const { o: ringO, a: ringAx } = ring;
    const { negGearPartId, posGearPartId, negAbsS, posAbsS } = clutchGearsAround(ring);
    if (!negGearPartId && !posGearPartId) continue;
    // A driving ring with no clutch gear of its own, end to end with this one on its axis, pushes it
    // (a driving ring and a ring extension): the catch may grip either
    const pushers = pushRings.filter((q) => {
      if (Math.abs(q.a.dot(ringAx)) < 0.98) return false;
      const delta = q.o.clone().sub(ringO);
      const s = delta.dot(ringAx);
      return delta.addScaledVector(ringAx, -s).length() < 0.15 && Math.abs(Math.abs(s) - (q.length + ring.length) / 2) < 0.15;
    });

    const restGear = restClutch.get(p.id);
    const restState: -1 | 1 | undefined =
      restGear && restGear === negGearPartId ? -1 : restGear && restGear === posGearPartId ? 1 : undefined;
    // Ring travel from neutral into a gear: the gap beyond full engagement (half the ring's length), or for a ring
    // built in gear, the driving ring's standard half-stud stroke
    const minAbsS = Math.min(negAbsS, posAbsS);
    const shiftDistance = restState
      ? 0.5
      : Number(Math.min(0.55, Math.max(0.35, minAbsS - ring.length / 2)).toFixed(3));

    // A changeover drum beside the ring shifts it through a fork; otherwise look for a lever
    const drum = findShiftDrum(p.id, ringO, ringAx, parts, mates);

    // Discover optional pivoted changeover catch lever perpendicular to ringAx
    let catchCluster: GearboxSelectorSpec['catchCluster'] | undefined;
    let gripPusherId: string | undefined;
    let bestPivotScore = Infinity;
    for (const cp of drum ? [] : parts) {
      if (cp.id === p.id || cp.mechanical?.fixed) continue;
      const cmp = matePartById.get(cp.id);
      if (!cmp) continue;
      for (const bore of cmp.connectors) {
        if (bore.kind !== 'axle_bore') continue;
        const { o: pivot, a: cAx } = worldConn(cmp, bore);
        if (Math.abs(cAx.dot(ringAx)) > 0.15) continue;
        // Confirm this bore sits on a pivotal axle that rotates relative to something else
        const prismMatch = (prismMatesByPart.get(cp.id) ?? []).find((pm) => {
          const otherId = pm.partAId === cp.id ? pm.partBId : pm.partAId;
          return (
            Math.abs(pm.axis[0] * cAx.x + pm.axis[1] * cAx.y + pm.axis[2] * cAx.z) > 0.98 &&
            (cylOrRevAdj.get(otherId)?.length ?? 0) > 0
          );
        });
        if (!prismMatch) continue;

        for (const grip of [null, ...pushers]) {
          const toRing = (grip?.o ?? ringO).clone().sub(pivot);
          const axialOff = Math.abs(toRing.dot(ringAx));
          if (axialOff > 0.6) continue;
          const rPerp = toRing.clone().addScaledVector(cAx, -toRing.dot(cAx));
          const rLen = rPerp.length();
          if (rLen < 1.0 || rLen > 3.5) continue;
          const tang = new THREE.Vector3().crossVectors(cAx, rPerp);
          const denom = tang.lengthSq();
          if (denom < 0.25 || Math.abs(tang.dot(ringAx)) < 0.5) continue;

          const score = (grip?.o ?? ringO).distanceTo(pivot);
          if (score < bestPivotScore) {
            bestPivotScore = score;
            gripPusherId = grip?.partId;
            const sinA = Math.max(-0.85, Math.min(0.85, (tang.dot(ringAx) * shiftDistance) / denom));
            const clusterSet = new Set<string>([cp.id]);
            const queue = [cp.id];
            while (queue.length > 0 && clusterSet.size < 16) {
              const cur = queue.shift()!;
              for (const nb of prismaticAdj.get(cur) ?? []) {
                if (clusterSet.has(nb)) continue;
                if (partById.get(nb)?.mechanical?.fixed) continue;
                clusterSet.add(nb);
                queue.push(nb);
              }
            }
            catchCluster = {
              partIds: Array.from(clusterSet),
              pivot: [pivot.x, pivot.y, pivot.z],
              axis: [cAx.x, cAx.y, cAx.z],
              angleForPosShift: Math.asin(sinA),
            };
          }
        }
      }
    }


    rawSelectors.push({
      sortPos: p.position,
      spec: {
        id: `selector-${p.id}`,
        label: '',
        ringPartId: p.id,
        slideAxis: [ringAx.x, ringAx.y, ringAx.z],
        shiftDistance,
        ...(restState ? { restState } : {}),
        ...(negGearPartId ? { negGearPartId } : {}),
        ...(posGearPartId ? { posGearPartId } : {}),
        ...(catchCluster ? { catchCluster } : {}),
        ...(catchCluster && gripPusherId ? { pusherPartId: gripPusherId } : {}),
        ...(drum ? { drum } : {}),
      },
    });
  }

  rawSelectors.sort(
    (a, b) => a.sortPos[2] - b.sortPos[2] || a.sortPos[0] - b.sortPos[0] || a.sortPos[1] - b.sortPos[1]
  );
  return rawSelectors.map((entry, idx) => ({
    ...entry.spec,
    label: rawSelectors.length > 1 ? `Selector cutii #${idx + 1}` : 'Selector cutie',
  }));
}

export function isRotaryMotorPart(
  part: PartInstance,
  connectors?: ExtractedConnector[]
): boolean {
  if (part.mechanical?.rpm !== undefined) return true;
  const def = getPartDefinition(part.partId);
  if (def?.category !== 'Motors') return false;
  if (/actuator|piston|bracket|holder/i.test(def.name)) return false;
  if (
    connectors?.some(
      (c) => c.kind === 'slider' || c.kind === 'slider_bore' || c.kind === 'lead_screw' || c.kind === 'screw_nut'
    )
  ) {
    return false;
  }
  return true;
}

function describeClutchBranch(
  gearPartId: string,
  ringPartId: string,
  allModes: AssemblyMode[],
  partById: Map<string, PartInstance>,
  matePartById: Map<string, MatePart>,
  /** Rings and clutch gears of every gearbox selector: a branch carrying another's is a gearbox shaft. */
  shiftedPartIds: Set<string>
): string | undefined {
  let best: AssemblyMode | null = null;
  for (const m of allModes) {
    let hasGear = false;
    let hasRing = false;
    for (const mem of m.members) {
      if (mem.partId === gearPartId) hasGear = true;
      if (mem.partId === ringPartId) {
        hasRing = true;
        break;
      }
    }
    if (!hasGear || hasRing) continue;
    if (!best || m.members.length < best.members.length) best = m;
  }
  if (!best) return undefined;

  let hasActuator = false;
  let hasMiniActuator = false;
  let hasClawOrBucket = false;
  let hasWheelOrTread = false;
  let hasEngine = false;
  let hasDifferential = false;
  let hasOtherShift = false;
  for (const mem of best.members) {
    if (mem.partId !== gearPartId && shiftedPartIds.has(mem.partId)) hasOtherShift = true;
    const p = partById.get(mem.partId);
    const conns = matePartById.get(mem.partId)?.connectors ?? [];
    if (conns.some((c) => c.kind === 'slider' || c.kind === 'lead_screw' || c.kind === 'screw_nut')) {
      hasActuator = true;
      if (p && /mini|4\s*x\s*1/i.test(p.name)) hasMiniActuator = true;
    }
    if (p && /claw|grabber|bucket|shovel|scoop|blade|gripper/i.test(p.name)) hasClawOrBucket = true;
    if (p && /wheel|tire|tyre|tread|sprocket/i.test(p.name)) hasWheelOrTread = true;
    // Pistons slide, but on a crankshaft they are an engine, not an actuator
    if (p && /engine (crank|piston)/i.test(p.name)) hasEngine = true;
    if (p && /differential/i.test(p.name)) hasDifferential = true;
  }

  let roleLabel = 'Mecanism';
  if (hasEngine) roleLabel = 'Motor cu pistoane';
  else if (hasDifferential) roleLabel = 'Diferențial';
  else if (hasClawOrBucket && best.members.length < 100) roleLabel = 'Gheară';
  else if (hasMiniActuator) roleLabel = 'Mini-Actuator';
  else if (hasActuator && best.members.length >= 180) roleLabel = 'Braț / Actuator';
  else if (hasActuator) roleLabel = 'Actuator';
  else if (hasWheelOrTread) roleLabel = 'Roți / Tracțiune';
  else if (hasOtherShift) roleLabel = 'Cutie de viteze';

  return `${roleLabel} (${best.members.length}p)`;
}

const partTitle = (p: PartInstance): string => getPartDefinition(p.partId)?.name ?? p.name ?? '';
/** Rim offset of the Technic Engine Crank Disk (4368): 4 LDU towards its local +Y (LDraw -Y). */
const CRANK_DISK_ECCENTRICITY = 0.2;

/**
 * Engine pistons (4369) whose line passes through a crank disk's (4368) centre, in its plane:
 * the rounded tip rides the disk's eccentric rim.
 */
export function detectCamFollowers(parts: PartInstance[]): CamFollowerSpec[] {
  const cams = parts.filter((p) => /Technic Engine Crank Disk/i.test(partTitle(p)));
  const pistons = parts.filter((p) => /Technic Engine Piston with Stud/i.test(partTitle(p)));
  if (cams.length === 0 || pistons.length === 0) return [];
  const specs = new Map<string, CamFollowerSpec>();
  for (const piston of pistons) {
    const q = new THREE.Quaternion(...piston.quaternion);
    const u = new THREE.Vector3(1, 0, 0).applyQuaternion(q).normalize();
    let best: { cam: PartInstance; d: number; axis: THREE.Vector3 } | null = null;
    for (const cam of cams) {
      const axis = new THREE.Vector3(0, 0, 1).applyQuaternion(new THREE.Quaternion(...cam.quaternion)).normalize();
      if (Math.abs(axis.dot(u)) > 0.1) continue;
      const v = new THREE.Vector3(...piston.position).sub(new THREE.Vector3(...cam.position));
      if (Math.abs(v.dot(axis)) > 0.3) continue;
      const d = v.dot(u);
      if (d < 1 || d > 4.5) continue;
      if (v.clone().addScaledVector(u, -d).length() > 0.3) continue;
      if (!best || d < best.d) best = { cam, d, axis };
    }
    if (!best) continue;
    const { cam, d, axis } = best;
    let spec = specs.get(cam.id);
    if (!spec) {
      const ecc = new THREE.Vector3(0, 1, 0).applyQuaternion(new THREE.Quaternion(...cam.quaternion)).normalize();
      spec = {
        camPartId: cam.id,
        followerPartIds: [],
        centre: [...cam.position] as Vec3,
        axis: [axis.x, axis.y, axis.z],
        followerDirs: [],
        restDistances: [],
        eccentricity: CRANK_DISK_ECCENTRICITY,
        restEccDir: [ecc.x, ecc.y, ecc.z],
        radii: [],
      };
      specs.set(cam.id, spec);
    }
    const e = spec.eccentricity;
    const k = u.dot(new THREE.Vector3(...spec.restEccDir));
    spec.followerPartIds.push(piston.id);
    spec.followerDirs.push([u.x, u.y, u.z]);
    spec.restDistances.push(d);
    spec.radii.push(Math.sqrt((d - e * k) ** 2 + e * e * (1 - k * k)));
  }
  return [...specs.values()];
}

/** Distance from the cam centre to its rim along `dir` once the cam has turned by `turn`. */
export function camRimDistance(cam: CamFollowerSpec, index: number, turn: number): number {
  const ecc = new THREE.Vector3(...cam.restEccDir).applyAxisAngle(new THREE.Vector3(...cam.axis).normalize(), turn);
  const k = ecc.dot(new THREE.Vector3(...cam.followerDirs[index]));
  const e = cam.eccentricity;
  const r = cam.radii[index];
  return e * k + Math.sqrt(Math.max(0, r * r - e * e * (1 - k * k)));
}

function enrichGearboxSelectors(
  selectors: GearboxSelectorSpec[],
  assemblies: MechanismAssembly[],
  partById: Map<string, PartInstance>,
  matePartById: Map<string, MatePart>
): void {
  if (selectors.length === 0) return;
  const allModes = assemblies.flatMap((a) => a.modes ?? []);
  const shiftedPartIds = new Set(
    selectors.flatMap((s) => [s.ringPartId, s.negGearPartId, s.posGearPartId].filter((id): id is string => !!id))
  );
  for (const sel of selectors) {
    if (sel.catchCluster && sel.catchCluster.partIds.length > 0) {
      const catchSet = new Set(sel.catchCluster.partIds);
      const primaryId = sel.catchCluster.partIds[0];
      let bestCatch: AssemblyMode | null = null;
      // The catch's own motion: it may carry the lever that tilts it, never a shifted ring or gear
      for (const m of allModes) {
        if (!m.members.some((x) => x.partId === primaryId)) continue;
        if (m.members.some((x) => !catchSet.has(x.partId) && shiftedPartIds.has(x.partId))) continue;
        if (!bestCatch || m.members.length < bestCatch.members.length) bestCatch = m;
      }
      if (bestCatch) {
        const mem = bestCatch.members.find((x) => x.partId === primaryId);
        const ax = mem?.axis ?? sel.catchCluster.axis;
        const dot =
          ax[0] * sel.catchCluster.axis[0] +
          ax[1] * sel.catchCluster.axis[1] +
          ax[2] * sel.catchCluster.axis[2];
        const sign = dot * (mem?.ratio ?? 1);
        sel.catchCluster.modeId = bestCatch.id;
        sel.catchCluster.modeAxisSign = Math.abs(sign) > 1e-4 ? sign : 1;
      }
    }
    if (sel.drum) {
      const drumId = sel.drum.drumPartId;
      let bestDrum: { mode: AssemblyMode; sign: number } | null = null;
      for (const m of allModes) {
        const mem = m.members.find((x) => x.partId === drumId && x.mode === 'rotate');
        if (!mem || Math.abs(mem.ratio) < 1e-6) continue;
        if (bestDrum && m.members.length >= bestDrum.mode.members.length) continue;
        const a = sel.drum.axis;
        const sign = mem.ratio * (mem.axis[0] * a[0] + mem.axis[1] * a[1] + mem.axis[2] * a[2]);
        bestDrum = { mode: m, sign };
      }
      if (bestDrum) {
        sel.drum.modeId = bestDrum.mode.id;
        sel.drum.modeAxisSign = bestDrum.sign;
      }
    }
    if (sel.negGearPartId) {
      const lbl = describeClutchBranch(sel.negGearPartId, sel.ringPartId, allModes, partById, matePartById, shiftedPartIds);
      if (lbl) sel.negLabel = lbl;
    }
    if (sel.posGearPartId) {
      const lbl = describeClutchBranch(sel.posGearPartId, sel.ringPartId, allModes, partById, matePartById, shiftedPartIds);
      if (lbl) sel.posLabel = lbl;
    }
  }
}

export function analyzeSceneMobility(
  parts: PartInstance[],
  mobilityOptions: MobilityOptions = {}
): SceneMobilityReport {
  const t0 = now();
  const partById = new Map(parts.map((p) => [p.id, p]));
  const { mateParts, mates: rawMates, warnings: mateWarnings } = detectSceneMatesCached(parts, true);
  const matePartById = new Map(mateParts.map((mp) => [mp.id, mp]));
  // Only true rotary motors spin their output axle freely; linear actuators & brackets keep axial locks intact.
  const isMotor = (id: string): boolean => {
    const p = partById.get(id);
    return Boolean(p && isRotaryMotorPart(p, matePartById.get(id)?.connectors));
  };
  // A driving ring in a clutch gear is a gear the box is shifted into, not structure: every ring is
  // analysed in neutral and the gear it was built in becomes its rest state
  const connKind = (partId: string, connId: string) =>
    matePartById.get(partId)?.connectors.find((c) => c.id === connId)?.kind;
  const isClutchGear = (id: string) => {
    const conns = matePartById.get(id)?.connectors ?? [];
    return conns.some((c) => c.kind === 'clutch_female') && conns.some((c) => c.kind === 'gear');
  };
  const restClutch = new Map<string, string>();
  const mates = rawMates
    .filter((m) => {
      const ringIsA = connKind(m.partAId, m.connectorAId) === 'clutch_male';
      const ringIsB = connKind(m.partBId, m.connectorBId) === 'clutch_male';
      const gearId = ringIsA ? m.partBId : ringIsB ? m.partAId : null;
      if (!gearId || !isClutchGear(gearId)) return true;
      restClutch.set(ringIsA ? m.partAId : m.partBId, gearId);
      return false;
    })
    .map((m) =>
      m.joint === 'prismatic' && (isMotor(m.partAId) || isMotor(m.partBId))
        ? { ...m, joint: 'revolute' as const }
        : m
    );
  mates.push(...rackGuideMates(parts, matePartById, mates));
  mates.push(...impliedRingHubMates(parts, matePartById, mates));
  // Allow linear guide rails on rack carriages to slide freely along the rack tangent
  const rackTangents: Vec3[] = [];
  const rackSeeds = new Set<string>();
  const isRackPart = (id: string) => {
    const idx = parts.findIndex((p) => p.id === id);
    return idx >= 0 && mateParts[idx].connectors.some((c) => c.kind === 'gear' && c.gear?.type === 'rack');
  };
  for (const m of mates) {
    if (m.joint === 'gear' && m.gear?.kind === 'rack') {
      rackTangents.push(m.gear.tangent);
      if (isRackPart(m.partAId)) rackSeeds.add(m.partAId);
      if (isRackPart(m.partBId)) rackSeeds.add(m.partBId);
    }
  }
  if (rackSeeds.size > 0) {
    const isAlignedWithRack = (axis: Vec3) =>
      rackTangents.some(
        (t) => Math.abs(axis[0] * t[0] + axis[1] * t[1] + axis[2] * t[2]) > 0.99
      );
    const carriage = new Set<string>(rackSeeds);
    const depthByPart = new Map<string, number>();
    for (const seed of rackSeeds) depthByPart.set(seed, 0);

    const adj = new Map<string, string[]>();
    for (const m of mates) {
      if (m.joint === 'gear' || m.joint === 'spherical') continue;
      // Do not cross the sliding guide rail itself into the stationary chassis
      if ((m.joint === 'prismatic' || m.joint === 'cylindrical') && isAlignedWithRack(m.axis)) {
        continue;
      }
      if (!partById.get(m.partAId)?.mechanical?.fixed && !partById.get(m.partBId)?.mechanical?.fixed) {
        (adj.get(m.partAId) ?? (adj.set(m.partAId, []), adj.get(m.partAId)!)).push(m.partBId);
        (adj.get(m.partBId) ?? (adj.set(m.partBId, []), adj.get(m.partBId)!)).push(m.partAId);
      }
    }
    // A carriage that closes off by itself (bounded only by slides along the rack, gears and ball
    // joints) is taken whole, however deep its guide axle sits (8466: rack -> pins -> beams ->
    // guide axle in a round hole). If the search leaks into the chassis, fall back to the
    // near neighbourhood of the rack.
    const closedCarriage = new Set<string>(rackSeeds);
    const fullQueue = [...rackSeeds];
    while (fullQueue.length > 0 && closedCarriage.size <= CLOSED_CARRIAGE_MAX_PARTS) {
      for (const nxt of adj.get(fullQueue.shift()!) ?? []) {
        if (closedCarriage.has(nxt)) continue;
        closedCarriage.add(nxt);
        fullQueue.push(nxt);
      }
    }
    const queue = closedCarriage.size <= CLOSED_CARRIAGE_MAX_PARTS ? [] : [...rackSeeds];
    if (queue.length === 0) for (const id of closedCarriage) carriage.add(id);
    while (queue.length > 0 && carriage.size < 12) {
      const cur = queue.shift()!;
      const curDepth = depthByPart.get(cur) ?? 0;
      if (curDepth >= 2) continue;
      for (const nxt of adj.get(cur) ?? []) {
        if (!carriage.has(nxt)) {
          carriage.add(nxt);
          depthByPart.set(nxt, curDepth + 1);
          if (carriage.size >= 12) break;
          queue.push(nxt);
        }
      }
    }
    for (const m of mates) {
      if (m.joint !== 'prismatic' && m.joint !== 'cylindrical') continue;
      if (!carriage.has(m.partAId) && !carriage.has(m.partBId)) continue;
      if (isAlignedWithRack(m.axis)) m.freeSlide = true;
    }
  }
  const leverSlides = mobilityOptions.shiftLeverSlideMateIds;
  if (leverSlides) {
    for (let i = 0; i < mates.length; i++) {
      if (leverSlides.has(mates[i].id)) mates[i] = { ...mates[i], freeSlide: true };
    }
  }
  const rawChainLoops = findClosedLinkLoops(parts, mateParts);
  const chainLoopPartIds = new Set<string>(rawChainLoops.flatMap((loop) => loop.map((p) => p.id)));
  injectChainCouplingMates(rawChainLoops, mateParts, mates);
  const t1 = now();

  const turntableGroundIds = findTurntableGroundPartIds(parts, matePartById, mates);
  // A rubber band is a spring between the parts it loops (rubberBands.ts), never a rigid link:
  // it stays out of the rigid graph and is posed from its anchors during preview
  const bandIds = new Set(parts.filter(isRubberBandPart).map((p) => p.id));
  const mobilityParts = parts.map((p, i) => {
    const mp = describePart(p, mateParts[i].connectors);
    return turntableGroundIds.has(p.id) || bandIds.has(p.id) ? { ...mp, fixed: true } : mp;
  });
  const sLinks = studLinks(parts, matePartById, mates);
  const excludeProxIds = new Set([...chainLoopPartIds, ...bandIds]);
  const tipSeedIds = new Set<string>();
  for (const [a, b] of sLinks) {
    tipSeedIds.add(a);
    tipSeedIds.add(b);
  }
  const tipLinks = axleTipLinks(parts, matePartById, mates, excludeProxIds, tipSeedIds);
  const proxSeedIds = new Set<string>(tipSeedIds);
  for (const [a, b] of tipLinks) {
    proxSeedIds.add(a);
    proxSeedIds.add(b);
  }
  const proxLinks = proximityLinks(parts, mates, excludeProxIds, matePartById, proxSeedIds);
  const seriesFrictionLinks = frictionPinLinks(mates);
  const diffCasingLinks = differentialCasingLinks(parts, matePartById);
  const baseRigidLinks: Array<[string, string]> = [
    ...(mobilityOptions.rigidLinks ?? []),
    ...proxLinks,
    ...tipLinks,
    ...sLinks,
    ...seriesFrictionLinks,
    ...diffCasingLinks,
  ];
  const freeIds = mobilityOptions.freeFrictionPinIds;
  const selectiveFriction = selectiveFrictionPinLinks(parts, mates, baseRigidLinks, matePartById, {
    policy: mobilityOptions.frictionPinPolicy,
    freeFrictionPinIds: freeIds,
  });
  const frictionPinMates: Array<[string, string]> = [];
  for (const m of mates) {
    if (m.joint !== 'revolute' || !m.friction) continue;
    if (freeIds && (freeIds.has(m.id) || freeIds.has(m.partAId) || freeIds.has(m.partBId))) continue;
    frictionPinMates.push([m.partAId, m.partBId]);
  }
  const mobility = analyzeMobility(mobilityParts, mates, {
    ...mobilityOptions,
    rigidLinks: [...baseRigidLinks, ...selectiveFriction],
    frictionPinMates,
  });
  const t2 = now();
  const nameOf = (id: string): string => partById.get(id)?.name ?? id;
  const weightOf = new Map(mobilityParts.map((p) => [p.id, p.weight ?? 1]));

  // Motions that share moving parts form one assembly; it is listed once, with all its parts
  const byComponent = new Map<number, Mechanism[]>();
  for (const m of mobility.mechanisms) {
    if (m.passive) continue;
    const list = byComponent.get(m.componentId) ?? [];
    list.push(m);
    byComponent.set(m.componentId, list);
  }

  const assemblies: MechanismAssembly[] = [];
  for (const [componentId, mechanisms] of byComponent) {
    mechanisms.sort((a, b) => b.partIds.length - a.partIds.length);
    const modes: AssemblyMode[] = mechanisms.map((m) => {
      const turning = m.members.filter((x) => x.mode === 'rotate').map((x) => x.ratio);
      const verb = m.driverKind === 'rotate' ? 'Rotire' : 'Translație';
      return {
        id: `mode-${m.id}`,
        name: `${verb}: ${nameOf(m.driverPartId)}`,
        driverPartId: m.driverPartId,
        members: m.members.map((x) => ({
          partId: x.partId,
          name: nameOf(x.partId),
          mode: x.mode,
          pivot: x.pivot as Vec3,
          axis: x.axis as Vec3,
          ratio: x.ratio,
        })),
        summary: [
          `${m.partIds.length} ${m.partIds.length === 1 ? 'piesă' : 'piese'}`,
          turning.length > 0 ? formatRatios(turning) : '',
          m.members.some((x) => x.mode === 'translate') ? 'translație' : '',
        ]
          .filter(Boolean)
          .join(' · '),
      };
    });

    const partIds = Array.from(new Set(mechanisms.flatMap((m) => m.partIds)));
    // Named after its largest part, which is what the user recognises in the model
    const mainPart = partIds.reduce((best, id) =>
      (weightOf.get(id) ?? 0) > (weightOf.get(best) ?? 0) ? id : best
    );
    const others = partIds.length - 1;
    assemblies.push({
      id: `asm-${componentId}`,
      name:
        others > 0
          ? `${nameOf(mainPart)} (+${others} ${others === 1 ? 'piesă' : 'piese'})`
          : nameOf(mainPart),
      kind: mechanisms.some((m) => m.hasGear) ? 'geartrain' : 'hinge',
      partIds,
      members: modes[0].members,
      gearRatioSummary: `${modes.length} DOF`,
      dof: modes.length,
      modes,
    });
  }
  assemblies.sort((a, b) => b.partIds.length - a.partIds.length);

  const assemblyByPartId = new Map<string, MechanismAssembly>();
  for (const assembly of assemblies) {
    for (const id of assembly.partIds) assemblyByPartId.set(id, assembly);
  }

  const anchoredIds = new Set(mobility.anchoredPartIds);
  const movableIds = new Set(mobility.movingPartIds);
  const detectedChains = detectChainLoops(rawChainLoops, partById, matePartById, assemblies);
  const chainLoops: ChainLoop[] = [];
  for (const { loop, assembly } of detectedChains) {
    chainLoops.push(loop);
    const existingIds = new Set(assembly.partIds);
    for (const link of loop.links) {
      anchoredIds.delete(link.partId);
      movableIds.add(link.partId);
      if (!existingIds.has(link.partId)) {
        assembly.partIds.push(link.partId);
        existingIds.add(link.partId);
      }
      assemblyByPartId.set(link.partId, assembly);
    }
  }

  // Discover slider-crank linkages purely from constraint topology:
  // spherical joint between rod & piston + freeSlide linear guide on piston + revolute/cylindrical crank pin on rod.
  const guideMateOf = (partId: string): Mate | undefined =>
    mates.find(
      (cm) =>
        cm.freeSlide &&
        (cm.joint === 'prismatic' || cm.joint === 'cylindrical') &&
        (cm.partAId === partId || cm.partBId === partId)
    );
  const crankMateOf = (rodId: string, exclude: Mate): Mate | undefined =>
    mates.find(
      (cm) =>
        cm !== exclude &&
        !cm.freeSlide &&
        (cm.joint === 'revolute' || cm.joint === 'cylindrical') &&
        (cm.partAId === rodId || cm.partBId === rodId)
    );

  const sliderCranks: SliderCrank[] = [];
  for (const m of mates) {
    if (m.joint !== 'spherical') continue;
    const guideA = guideMateOf(m.partAId);
    const guideB = guideMateOf(m.partBId);
    let pistonId: string | null = null;
    let rodId: string | null = null;
    let guideMate: Mate | undefined;
    let crankMate: Mate | undefined;

    if (guideA) {
      const candidateCrank = crankMateOf(m.partBId, m);
      if (candidateCrank) {
        pistonId = m.partAId;
        rodId = m.partBId;
        guideMate = guideA;
        crankMate = candidateCrank;
      }
    }
    if (!pistonId && guideB) {
      const candidateCrank = crankMateOf(m.partAId, m);
      if (candidateCrank) {
        pistonId = m.partBId;
        rodId = m.partAId;
        guideMate = guideB;
        crankMate = candidateCrank;
      }
    }
    if (!pistonId || !rodId || !guideMate || !crankMate) continue;

    const cylAxis = new THREE.Vector3(...guideMate.axis).normalize();
    sliderCranks.push({
      rodPartId: rodId,
      pistonPartId: pistonId,
      crankPartId: crankMate.partAId === rodId ? crankMate.partBId : crankMate.partAId,
      crankPinRest: crankMate.point,
      pistonBallRest: m.point,
      cylinderAxis: [cylAxis.x, cylAxis.y, cylAxis.z],
    });
    anchoredIds.delete(pistonId);
    movableIds.add(pistonId);
    const rodAsm = assemblyByPartId.get(rodId);
    if (rodAsm) {
      if (!rodAsm.partIds.includes(pistonId)) rodAsm.partIds.push(pistonId);
      assemblyByPartId.set(pistonId, rodAsm);
    }
  }

  const gearboxSelectors = detectGearboxSelectors(parts, matePartById, mates, restClutch);
  enrichGearboxSelectors(gearboxSelectors, assemblies, partById, matePartById);

  const camFollowers = detectCamFollowers(parts);
  for (const cam of camFollowers) {
    const allModes = assemblies.flatMap((a) => a.modes ?? []);
    let best: { mode: AssemblyMode; sign: number } | null = null;
    for (const m of allModes) {
      const mem = m.members.find((x) => x.partId === cam.camPartId && x.mode === 'rotate');
      if (!mem || Math.abs(mem.ratio) < 1e-6) continue;
      if (best && m.members.length >= best.mode.members.length) continue;
      const a = cam.axis;
      best = { mode: m, sign: mem.ratio * (mem.axis[0] * a[0] + mem.axis[1] * a[1] + mem.axis[2] * a[2]) };
    }
    if (!best) continue;
    cam.modeId = best.mode.id;
    cam.modeAxisSign = best.sign;
    // The pistons move with the cam: they belong to its assembly
    const camAsm = assemblyByPartId.get(cam.camPartId);
    for (const id of cam.followerPartIds) {
      anchoredIds.delete(id);
      movableIds.add(id);
      if (camAsm && !camAsm.partIds.includes(id)) camAsm.partIds.push(id);
      if (camAsm) assemblyByPartId.set(id, camAsm);
    }
  }

  const report: SceneMobilityReport = {
    analysis: {
      anchoredIds,
      movableIds,
      passiveDof: mobility.passiveDof,
      assemblies,
      assemblyByPartId,
      mates,
      chainLoops: chainLoops.length > 0 ? chainLoops : undefined,
      sliderCranks: sliderCranks.length > 0 ? sliderCranks : undefined,
      kinematicComponents: mobility.components.length > 0 ? mobility.components : undefined,
      gearboxSelectors: gearboxSelectors.length > 0 ? gearboxSelectors : undefined,
      camFollowers: camFollowers.some((c) => c.modeId) ? camFollowers.filter((c) => c.modeId) : undefined,
    },
    mobility,
    mates,
    mateWarnings,
    timings: { mates: t1 - t0, solve: t2 - t1 },
  };
  if (leverSlides) return report;
  // An axle in a round hole is analysed without its slide (bushes and neighbours stop it), except
  // in a shift lever: a catch that nothing turns may be pushed by a part sliding along the shift
  // direction. Free those slides, then keep only the ones that end up turning a catch.
  const candidates = shiftLeverSlideCandidates(gearboxSelectors, mates, partById);
  if (candidates.size === 0) return report;
  const trial = analyzeSceneMobility(parts, { ...mobilityOptions, shiftLeverSlideMateIds: candidates });
  const kept = slidesTurningCatches(trial, candidates);
  if (kept.size === 0) return report;
  return kept.size === candidates.size
    ? trial
    : analyzeSceneMobility(parts, { ...mobilityOptions, shiftLeverSlideMateIds: kept });
}

/** Linkage depth searched from a stuck catch for the slide that pushes it. */
const SHIFT_LEVER_SEARCH_DEPTH = 3;

/**
 * Slides parallel to the shift direction near a catch that no motion turns: an axle in a round
 * hole there may be the lever that tilts it (42232 R/N/D: a lever slides along an axle and tilts
 * the catches through two posts).
 */
function shiftLeverSlideCandidates(
  selectors: GearboxSelectorSpec[],
  mates: Mate[],
  partById: Map<string, PartInstance>
): Set<string> {
  const stuck = selectors.filter((s) => s.catchCluster && !s.catchCluster.modeId);
  if (stuck.length === 0) return new Set();
  const matesByPart = new Map<string, Mate[]>();
  for (const m of mates) {
    if (m.joint === 'gear') continue;
    for (const id of [m.partAId, m.partBId]) (matesByPart.get(id) ?? (matesByPart.set(id, []), matesByPart.get(id)!)).push(m);
  }
  const out = new Set<string>();
  for (const sel of stuck) {
    const reached = new Set(sel.catchCluster!.partIds);
    let frontier = [...reached];
    for (let depth = 0; depth < SHIFT_LEVER_SEARCH_DEPTH && frontier.length > 0; depth++) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const m of matesByPart.get(id) ?? []) {
          const a = sel.slideAxis;
          if (m.joint === 'cylindrical' && !m.freeSlide && Math.abs(m.axis[0] * a[0] + m.axis[1] * a[1] + m.axis[2] * a[2]) > 0.99) {
            out.add(m.id);
          }
          const other = m.partAId === id ? m.partBId : m.partAId;
          if (reached.has(other) || partById.get(other)?.mechanical?.fixed) continue;
          reached.add(other);
          next.push(other);
        }
      }
      frontier = next;
    }
  }
  return out;
}

/** The freed slides whose parts move in the motion that now turns a catch. */
function slidesTurningCatches(report: SceneMobilityReport, freed: Set<string>): Set<string> {
  const modeById = new Map(report.analysis.assemblies.flatMap((a) => a.modes ?? []).map((m) => [m.id, m]));
  const moving = new Set<string>();
  for (const sel of report.analysis.gearboxSelectors ?? []) {
    const mode = sel.catchCluster?.modeId ? modeById.get(sel.catchCluster.modeId) : undefined;
    for (const mem of mode?.members ?? []) moving.add(mem.partId);
  }
  return new Set(
    report.mates.filter((m) => freed.has(m.id) && (moving.has(m.partAId) || moving.has(m.partBId))).map((m) => m.id)
  );
}
