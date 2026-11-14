import * as THREE from 'three';
import type { PartInstance, Quat, Vec3 } from '../core/types';
import { getPartDefinition } from '../parts/library';
import { getCachedLDrawGeometry } from '../ldraw/ldrawLoader';
import type { Mate } from './mateDetector';

export interface OBB {
  center: THREE.Vector3;
  axes: [THREE.Vector3, THREE.Vector3, THREE.Vector3];
  half: THREE.Vector3;
  radius: number;
}

export interface LocalSubBox {
  center: Vec3;
  half: Vec3;
}

export interface CollisionContext {
  localHalfById: Map<string, THREE.Vector3>;
  localCenterById: Map<string, THREE.Vector3>;
  localSubBoxesById: Map<string, LocalSubBox[]>;
  matedPairs: Set<string>;
  restOverlaps: Set<string>;
  restObbs: Map<string, OBB>;
}

export interface CollisionResult {
  count: number;
  collidingPartIds: Set<string>;
  movingCollidingIds?: Set<string>;
  obstacleCollidingIds?: Set<string>;
  collidingPairs?: Set<string>;
}

export interface BoundaryCollisionProbe {
  movingIds: string[];
  obstacleIds: string[];
  ghostUpdates: Array<{ id: string; position: Vec3; quaternion: Quat }>;
}

export interface MotionLimits {
  minRad: number;
  maxRad: number;
  boundedNeg: boolean;
  boundedPos: boolean;
}

const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

const geometrySubBoxCache = new WeakMap<THREE.BufferGeometry, LocalSubBox[]>();

/**
 * Decomposes a BufferGeometry into merged occupied voxel boxes in part-local space
 * so concave parts (L-beams, T-beams, curved panels) and rounded beam ends do not
 * trigger false collisions in empty bounding-box corners.
 */
export function buildGeometrySubBoxes(
  geom: THREE.BufferGeometry,
  cellSize = 0.25,
  inset = 0.06
): LocalSubBox[] {
  const posAttr = geom.attributes.position;
  if (!posAttr || posAttr.count === 0) return [];
  if (!geom.boundingBox) geom.computeBoundingBox();
  const bb = geom.boundingBox;
  if (!bb) return [];

  const sx = bb.max.x - bb.min.x;
  const sy = bb.max.y - bb.min.y;
  const sz = bb.max.z - bb.min.z;
  const maxDim = Math.max(sx, sy, sz);
  if (maxDim < 1e-4) return [];

  // Keep total voxel count bounded (<= 4096) for fast per-part-type decomposition
  let step = cellSize;
  while (Math.ceil(sx / step) * Math.ceil(sy / step) * Math.ceil(sz / step) > 4096) {
    step *= 1.25;
  }

  const nx = Math.max(1, Math.ceil(sx / step));
  const ny = Math.max(1, Math.ceil(sy / step));
  const nz = Math.max(1, Math.ceil(sz / step));
  const total = nx * ny * nz;
  const occ = new Uint8Array(total);
  const cMinX = new Float32Array(total).fill(Infinity);
  const cMinY = new Float32Array(total).fill(Infinity);
  const cMinZ = new Float32Array(total).fill(Infinity);
  const cMaxX = new Float32Array(total).fill(-Infinity);
  const cMaxY = new Float32Array(total).fill(-Infinity);
  const cMaxZ = new Float32Array(total).fill(-Infinity);

  const markPoint = (x: number, y: number, z: number) => {
    const ix = Math.min(nx - 1, Math.max(0, Math.floor((x - bb.min.x) / step)));
    const iy = Math.min(ny - 1, Math.max(0, Math.floor((y - bb.min.y) / step)));
    const iz = Math.min(nz - 1, Math.max(0, Math.floor((z - bb.min.z) / step)));
    const c = ix + nx * (iy + ny * iz);
    occ[c] = 1;
    if (x < cMinX[c]) cMinX[c] = x;
    if (y < cMinY[c]) cMinY[c] = y;
    if (z < cMinZ[c]) cMinZ[c] = z;
    if (x > cMaxX[c]) cMaxX[c] = x;
    if (y > cMaxY[c]) cMaxY[c] = y;
    if (z > cMaxZ[c]) cMaxZ[c] = z;
  };

  const index = geom.index;
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(posAttr.count / 3);
  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

    const x0 = posAttr.getX(i0), y0 = posAttr.getY(i0), z0 = posAttr.getZ(i0);
    const x1 = posAttr.getX(i1), y1 = posAttr.getY(i1), z1 = posAttr.getZ(i1);
    const x2 = posAttr.getX(i2), y2 = posAttr.getY(i2), z2 = posAttr.getZ(i2);

    const e01 = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
    const e12 = Math.hypot(x2 - x1, y2 - y1, z2 - z1);
    const e20 = Math.hypot(x0 - x2, y0 - y2, z0 - z2);
    const maxEdge = Math.max(e01, e12, e20);
    const samples = Math.min(12, Math.max(1, Math.ceil(maxEdge / (step * 0.75))));

    for (let a = 0; a <= samples; a++) {
      const u = a / samples;
      for (let b = 0; b <= samples - a; b++) {
        const v = b / samples;
        const w = 1 - u - v;
        markPoint(
          w * x0 + u * x1 + v * x2,
          w * y0 + u * y1 + v * y2,
          w * z0 + u * z1 + v * z2
        );
      }
    }
  }

  // Greedy 3D box merging of occupied voxels
  const visited = new Uint8Array(nx * ny * nz);
  const boxes: LocalSubBox[] = [];
  const idx = (x: number, y: number, z: number) => x + nx * (y + ny * z);

  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const start = idx(x, y, z);
        if (!occ[start] || visited[start]) continue;

        let ex = 1;
        while (x + ex < nx && occ[idx(x + ex, y, z)] && !visited[idx(x + ex, y, z)]) ex++;

        let ey = 1;
        outerY: while (y + ey < ny) {
          for (let dx = 0; dx < ex; dx++) {
            const k = idx(x + dx, y + ey, z);
            if (!occ[k] || visited[k]) break outerY;
          }
          ey++;
        }

        let ez = 1;
        outerZ: while (z + ez < nz) {
          for (let dy = 0; dy < ey; dy++) {
            for (let dx = 0; dx < ex; dx++) {
              const k = idx(x + dx, y + dy, z + ez);
              if (!occ[k] || visited[k]) break outerZ;
            }
          }
          ez++;
        }

        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (let dz = 0; dz < ez; dz++) {
          for (let dy = 0; dy < ey; dy++) {
            for (let dx = 0; dx < ex; dx++) {
              const c = idx(x + dx, y + dy, z + dz);
              visited[c] = 1;
              if (cMinX[c] < minX) minX = cMinX[c];
              if (cMinY[c] < minY) minY = cMinY[c];
              if (cMinZ[c] < minZ) minZ = cMinZ[c];
              if (cMaxX[c] > maxX) maxX = cMaxX[c];
              if (cMaxY[c] > maxY) maxY = cMaxY[c];
              if (cMaxZ[c] > maxZ) maxZ = cMaxZ[c];
            }
          }
        }

        boxes.push({
          center: [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5],
          half: [
            Math.max(0.02, (maxX - minX) * 0.5 - inset),
            Math.max(0.02, (maxY - minY) * 0.5 - inset),
            Math.max(0.02, (maxZ - minZ) * 0.5 - inset),
          ],
        });
      }
    }
  }

  return boxes;
}

function getPartCollisionShape(part: PartInstance): {
  half: THREE.Vector3;
  center: THREE.Vector3;
  subBoxes: LocalSubBox[];
} {
  const def = getPartDefinition(part.partId);
  let sx = def ? def.dimensions[0] : 1;
  let sy = def ? def.dimensions[1] : 1;
  let sz = def ? def.dimensions[2] : 1;
  const center = new THREE.Vector3(0, 0, 0);
  let subBoxes: LocalSubBox[] = [];

  if (def?.geometrySpec.kind === 'ldraw') {
    const geom = getCachedLDrawGeometry(def.geometrySpec.ldrawId);
    if (geom) {
      if (!geom.boundingBox) geom.computeBoundingBox();
      const bb = geom.boundingBox;
      if (bb) {
        sx = bb.max.x - bb.min.x;
        sy = bb.max.y - bb.min.y;
        sz = bb.max.z - bb.min.z;
        bb.getCenter(center);
      }
      let cached = geometrySubBoxCache.get(geom);
      if (!cached) {
        cached = buildGeometrySubBoxes(geom);
        geometrySubBoxCache.set(geom, cached);
      }
      subBoxes = cached;
    }
  }

  // Inset slightly (0.08M) so flush LEGO contact faces do not trigger false positives
  const inset = 0.08;
  const half = new THREE.Vector3(
    Math.max(0.06, sx * 0.5 - inset),
    Math.max(0.06, sy * 0.5 - inset),
    Math.max(0.06, sz * 0.5 - inset)
  );
  return { half, center, subBoxes };
}

export function createOBB(pos: Vec3, quat: Quat, half: THREE.Vector3, localCenter?: THREE.Vector3): OBB {
  const q = new THREE.Quaternion(quat[0], quat[1], quat[2], quat[3]);
  const ax0 = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
  const ax1 = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
  const ax2 = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
  const center = new THREE.Vector3(pos[0], pos[1], pos[2]);
  if (localCenter && (localCenter.x !== 0 || localCenter.y !== 0 || localCenter.z !== 0)) {
    center.add(localCenter.clone().applyQuaternion(q));
  }
  return {
    center,
    axes: [ax0, ax1, ax2],
    half,
    radius: half.length(),
  };
}

function transformSubBoxes(pos: Vec3, quat: Quat, subs: LocalSubBox[]): OBB[] {
  const q = new THREE.Quaternion(quat[0], quat[1], quat[2], quat[3]);
  const ax0 = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
  const ax1 = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
  const ax2 = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
  return subs.map((s) => {
    const center = new THREE.Vector3(s.center[0], s.center[1], s.center[2])
      .applyQuaternion(q)
      .add(new THREE.Vector3(pos[0], pos[1], pos[2]));
    const half = new THREE.Vector3(s.half[0], s.half[1], s.half[2]);
    return {
      center,
      axes: [ax0, ax1, ax2],
      half,
      radius: half.length(),
    };
  });
}

const diffVec = new THREE.Vector3();
const crossAxis = new THREE.Vector3();

/**
 * Exact 15-axis Separating Axis Theorem (SAT) test for two 3D Oriented Bounding Boxes.
 */
export function obbIntersects(a: OBB, b: OBB): boolean {
  diffVec.subVectors(b.center, a.center);
  if (diffVec.lengthSq() > (a.radius + b.radius) * (a.radius + b.radius)) {
    return false;
  }

  const ha = [a.half.x, a.half.y, a.half.z];
  const hb = [b.half.x, b.half.y, b.half.z];

  // 3 face normals of A
  for (let i = 0; i < 3; i++) {
    const axis = a.axes[i];
    const dist = Math.abs(diffVec.dot(axis));
    const proj =
      ha[i] +
      hb[0] * Math.abs(axis.dot(b.axes[0])) +
      hb[1] * Math.abs(axis.dot(b.axes[1])) +
      hb[2] * Math.abs(axis.dot(b.axes[2]));
    if (dist > proj) return false;
  }

  // 3 face normals of B
  for (let j = 0; j < 3; j++) {
    const axis = b.axes[j];
    const dist = Math.abs(diffVec.dot(axis));
    const proj =
      hb[j] +
      ha[0] * Math.abs(axis.dot(a.axes[0])) +
      ha[1] * Math.abs(axis.dot(a.axes[1])) +
      ha[2] * Math.abs(axis.dot(a.axes[2]));
    if (dist > proj) return false;
  }

  // 9 edge cross-product axes
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      crossAxis.crossVectors(a.axes[i], b.axes[j]);
      if (crossAxis.lengthSq() < 1e-8) continue;
      crossAxis.normalize();
      const dist = Math.abs(diffVec.dot(crossAxis));
      const projA =
        ha[0] * Math.abs(crossAxis.dot(a.axes[0])) +
        ha[1] * Math.abs(crossAxis.dot(a.axes[1])) +
        ha[2] * Math.abs(crossAxis.dot(a.axes[2]));
      const projB =
        hb[0] * Math.abs(crossAxis.dot(b.axes[0])) +
        hb[1] * Math.abs(crossAxis.dot(b.axes[1])) +
        hb[2] * Math.abs(crossAxis.dot(b.axes[2]));
      if (dist > projA + projB) return false;
    }
  }

  return true;
}

function subBoxesIntersect(listA: OBB[], listB: OBB[]): boolean {
  for (const a of listA) {
    for (const b of listB) {
      if (obbIntersects(a, b)) return true;
    }
  }
  return false;
}

function isTurntablePart(p: PartInstance): boolean {
  const def = getPartDefinition(p.partId);
  return /99009|99010|turntable/i.test(`${p.partId} ${def?.name ?? ''}`);
}

function isPassThroughShaftPart(p: PartInstance): boolean {
  const def = getPartDefinition(p.partId);
  if (def?.category === 'axles' || def?.category === 'pins') return true;
  return /axle|joiner|bush|pin|universal|u-?joint|59443|6538|62462|18654|3713|32123|4265/i.test(
    `${p.partId} ${def?.name ?? ''}`
  );
}

/**
 * Registers mated/bearing clearance pairs for Technic Turntables (e.g. 99009 + 99010):
 * 1. Top & bottom halves of the same turntable rotate freely relative to each other.
 * 2. Coaxial shafts, axle joiners (e.g. 59443), pins, and bushes passing through the
 *    1-stud center bore rotate freely without triggering false voxel-corner hits.
 */
function addTurntableClearancePairs(parts: PartInstance[], matedPairs: Set<string>): void {
  const turntables = parts.filter(isTurntablePart);
  if (turntables.length === 0) return;

  for (const tt of turntables) {
    const ttQuat = new THREE.Quaternion(...tt.quaternion);
    const ttAxis = new THREE.Vector3(0, 1, 0).applyQuaternion(ttQuat).normalize();
    const ttPos = new THREE.Vector3(...tt.position);

    for (const p of parts) {
      if (p.id === tt.id) continue;
      if (isTurntablePart(p)) {
        const pAxis = new THREE.Vector3(0, 1, 0)
          .applyQuaternion(new THREE.Quaternion(...p.quaternion))
          .normalize();
        const pPos = new THREE.Vector3(...p.position);
        if (Math.abs(ttAxis.dot(pAxis)) > 0.99 && ttPos.distanceTo(pPos) < 0.6) {
          matedPairs.add(pairKey(tt.id, p.id));
        }
        continue;
      }

      if (!isPassThroughShaftPart(p)) continue;
      const def = getPartDefinition(p.partId);
      const connectors = def?.connectionPoints ?? [];
      const pPos = new THREE.Vector3(...p.position);
      const pQuat = new THREE.Quaternion(...p.quaternion);
      const maxAxialDist = (def?.lengthStuds ?? 1) * 0.5 + 0.6;

      let passesThrough = false;
      for (const c of connectors) {
        if (
          c.kind !== 'axle_shaft' &&
          c.kind !== 'axle_bore' &&
          c.kind !== 'pin_male' &&
          c.kind !== 'pin_hole'
        ) {
          continue;
        }
        const cAxis = new THREE.Vector3(...c.axis).applyQuaternion(pQuat).normalize();
        if (Math.abs(ttAxis.dot(cAxis)) <= 0.99) continue;
        const cOrigin = new THREE.Vector3(...c.position).applyQuaternion(pQuat).add(pPos);
        const delta = cOrigin.clone().sub(ttPos);
        const axial = delta.dot(ttAxis);
        const radial = delta.clone().addScaledVector(ttAxis, -axial).length();
        if (radial < 0.18 && Math.abs(axial) < maxAxialDist) {
          passesThrough = true;
          break;
        }
      }

      if (passesThrough) {
        matedPairs.add(pairKey(tt.id, p.id));
      }
    }
  }
}

/**
 * Allows engine pistons (2851) and connecting rods (2852) to move freely inside
 * nearby Technic engine cylinders (2850 / 2850a / 2850b) without false OBB hits.
 */
function addEngineCylinderClearancePairs(parts: PartInstance[], matedPairs: Set<string>): void {
  const cylinders = parts.filter((p) => {
    const def = getPartDefinition(p.partId);
    return /2850|engine cylinder/i.test(`${p.partId} ${def?.name ?? p.name}`);
  });
  if (cylinders.length === 0) return;

  const internals = parts.filter((p) => {
    const def = getPartDefinition(p.partId);
    return /2851|2852|engine piston|connecting rod/i.test(`${p.partId} ${def?.name ?? p.name}`);
  });

  for (const cyl of cylinders) {
    const cp = cyl.position;
    for (const part of internals) {
      const pp = part.position;
      const d = Math.hypot(pp[0] - cp[0], pp[1] - cp[1], pp[2] - cp[2]);
      if (d < 4.0) {
        matedPairs.add(pairKey(cyl.id, part.id));
      }
    }
  }
}

/**
 * Allows chain/tread links (3711, 14696) to travel around nearby sprockets and adjacent parts
 * without triggering false OBB hits at rest.
 */
function addChainClearancePairs(parts: PartInstance[], matedPairs: Set<string>): void {
  const links = parts.filter((p) => {
    const def = getPartDefinition(p.partId);
    return /3711|14696|chain\s+link/i.test(`${p.partId} ${def?.name ?? p.name}`);
  });
  if (links.length === 0) return;

  for (const link of links) {
    const lp = link.position;
    for (const other of parts) {
      if (other.id === link.id) continue;
      const op = other.position;
      const d = Math.hypot(op[0] - lp[0], op[1] - lp[1], op[2] - lp[2]);
      if (d < 2.2) {
        matedPairs.add(pairKey(link.id, other.id));
      }
    }
  }
}

export function buildCollisionContext(
  parts: PartInstance[],
  mates: Mate[] = [],
  options: { checkRestOverlaps?: boolean } = {}
): CollisionContext {
  const { checkRestOverlaps = true } = options;
  const localHalfById = new Map<string, THREE.Vector3>();
  const localCenterById = new Map<string, THREE.Vector3>();
  const localSubBoxesById = new Map<string, LocalSubBox[]>();
  const restObbs = new Map<string, OBB>();
  const matedPairs = new Set<string>();
  const restOverlaps = new Set<string>();

  for (const m of mates) {
    matedPairs.add(pairKey(m.partAId, m.partBId));
  }

  addTurntableClearancePairs(parts, matedPairs);
  addEngineCylinderClearancePairs(parts, matedPairs);
  addChainClearancePairs(parts, matedPairs);

  for (const p of parts) {
    const { half, center, subBoxes } = getPartCollisionShape(p);
    localHalfById.set(p.id, half);
    localCenterById.set(p.id, center);
    if (subBoxes.length > 0) {
      localSubBoxesById.set(p.id, subBoxes);
    }
    restObbs.set(p.id, createOBB(p.position, p.quaternion, half, center));
  }

  // Only run O(N^2) rest-overlap detection when explicitly requested (e.g. model creation/save),
  // never during live loading or preview simulation.
  if (checkRestOverlaps) {
    const cachedRestSubs = new Map<string, OBB[]>();
    const getRestSubs = (p: PartInstance, obb: OBB): OBB[] => {
      let cached = cachedRestSubs.get(p.id);
      if (!cached) {
        const subs = localSubBoxesById.get(p.id);
        cached = subs && subs.length > 0 ? transformSubBoxes(p.position, p.quaternion, subs) : [obb];
        cachedRestSubs.set(p.id, cached);
      }
      return cached;
    };

    for (let i = 0; i < parts.length; i++) {
      const pA = parts[i];
      const obbA = restObbs.get(pA.id)!;
      for (let j = i + 1; j < parts.length; j++) {
        const pB = parts[j];
        const key = pairKey(pA.id, pB.id);
        if (matedPairs.has(key)) continue;
        const obbB = restObbs.get(pB.id)!;
        if (!obbIntersects(obbA, obbB)) continue;
        const hasSubs = localSubBoxesById.has(pA.id) || localSubBoxesById.has(pB.id);
        if (!hasSubs || subBoxesIntersect(getRestSubs(pA, obbA), getRestSubs(pB, obbB))) {
          restOverlaps.add(key);
        }
      }
    }
  }

  return { localHalfById, localCenterById, localSubBoxesById, matedPairs, restOverlaps, restObbs };
}

export function detectPoseCollisions(
  updates: Array<{ id: string; position: Vec3; quaternion: Quat }>,
  allParts: PartInstance[],
  context: CollisionContext,
  anchoredIds?: Set<string>,
  extraIgnoredPairs?: Set<string>
): CollisionResult {
  if (updates.length === 0) return { count: 0, collidingPartIds: new Set() };

  const movedIds = new Set(updates.map((u) => u.id));
  const collidingPartIds = new Set<string>();
  const movingCollidingIds = new Set<string>();
  const obstacleCollidingIds = new Set<string>();
  const collidingPairs = new Set<string>();
  let count = 0;

  const movedObbs = updates.map((u) => {
    const half = context.localHalfById.get(u.id) ?? new THREE.Vector3(0.4, 0.4, 0.4);
    const center = context.localCenterById.get(u.id);
    return {
      id: u.id,
      position: u.position,
      quaternion: u.quaternion,
      obb: createOBB(u.position, u.quaternion, half, center),
      subObbs: null as OBB[] | null,
    };
  });

  const staticSubCache = new Map<string, OBB[]>();
  const getStaticSubs = (p: PartInstance, staticObb: OBB): OBB[] => {
    let cached = staticSubCache.get(p.id);
    if (!cached) {
      const subs = context.localSubBoxesById.get(p.id);
      cached = subs && subs.length > 0 ? transformSubBoxes(p.position, p.quaternion, subs) : [staticObb];
      staticSubCache.set(p.id, cached);
    }
    return cached;
  };

  for (const p of allParts) {
    if (movedIds.has(p.id)) continue;
    if (anchoredIds && !anchoredIds.has(p.id)) continue;
    const staticObb = context.restObbs.get(p.id);
    if (!staticObb) continue;

    for (const m of movedObbs) {
      const key = pairKey(m.id, p.id);
      if (context.matedPairs.has(key) || context.restOverlaps.has(key) || extraIgnoredPairs?.has(key)) {
        continue;
      }
      if (!obbIntersects(m.obb, staticObb)) continue;

      const subsM = context.localSubBoxesById.get(m.id);
      const hasSubs = Boolean(subsM && subsM.length > 0) || context.localSubBoxesById.has(p.id);
      if (hasSubs) {
        if (!m.subObbs) {
          m.subObbs =
            subsM && subsM.length > 0 ? transformSubBoxes(m.position, m.quaternion, subsM) : [m.obb];
        }
        if (!subBoxesIntersect(m.subObbs, getStaticSubs(p, staticObb))) {
          continue;
        }
      }

      count++;
      collidingPartIds.add(m.id);
      collidingPartIds.add(p.id);
      movingCollidingIds.add(m.id);
      obstacleCollidingIds.add(p.id);
      collidingPairs.add(key);
    }
  }

  return {
    count,
    collidingPartIds,
    movingCollidingIds,
    obstacleCollidingIds,
    collidingPairs,
  };
}

/**
 * Finds the collision-free travel range [minRad, maxRad] for a single motion mode
 * by scanning and binary-searching against the stationary chassis.
 */
export function findMotionLimits(
  evaluateUpdates: (angleRad: number) => Array<{ id: string; position: Vec3; quaternion: Quat }>,
  allParts: PartInstance[],
  context: CollisionContext,
  anchoredIds: Set<string>,
  maxScanRad = Math.PI
): MotionLimits {
  // Record any pairs for this mode that already overlap at rest (0 rad) so deferred
  // checkRestOverlaps: false never locks a mechanism at 0°..0°.
  const baselineRes = detectPoseCollisions(evaluateUpdates(0), allParts, context, anchoredIds) as CollisionResult & {
    collidingPairs?: Set<string>;
  };
  const baselineOverlaps = baselineRes.collidingPairs;

  const isFree = (rad: number): boolean => {
    const updates = evaluateUpdates(rad);
    return detectPoseCollisions(updates, allParts, context, anchoredIds, baselineOverlaps).count === 0;
  };

  const scanDirection = (sign: 1 | -1): { limit: number; bounded: boolean } => {
    const steps = 12;
    let lastFree = 0;
    let firstBlocked: number | null = null;

    for (let i = 1; i <= steps; i++) {
      const a = sign * (maxScanRad * (i / steps));
      if (isFree(a)) {
        lastFree = a;
      } else {
        firstBlocked = a;
        break;
      }
    }

    if (firstBlocked === null) {
      return { limit: sign * maxScanRad, bounded: false };
    }

    let lo = lastFree;
    let hi = firstBlocked;
    for (let iter = 0; iter < 8; iter++) {
      const mid = (lo + hi) * 0.5;
      if (isFree(mid)) lo = mid;
      else hi = mid;
    }
    return { limit: lo, bounded: true };
  };

  const pos = scanDirection(1);
  const neg = scanDirection(-1);
  return {
    minRad: neg.limit,
    maxRad: pos.limit,
    boundedNeg: neg.bounded,
    boundedPos: pos.bounded,
  };
}

/**
 * Probes slightly past a bounded motion limit to identify the exact moving parts,
 * stationary obstacle parts, and ghost pose that trigger the collision.
 */
export function probeBoundaryCollisions(
  evaluateUpdates: (angleRad: number) => Array<{ id: string; position: Vec3; quaternion: Quat }>,
  boundaryRad: number,
  direction: 1 | -1,
  allParts: PartInstance[],
  context: CollisionContext,
  anchoredIds: Set<string>
): BoundaryCollisionProbe | null {
  const baselineRes = detectPoseCollisions(evaluateUpdates(0), allParts, context, anchoredIds);
  const baselineOverlaps = baselineRes.collidingPairs;

  const offsets = [0.02, 0.05, 0.12];
  for (const offset of offsets) {
    const probeRad = boundaryRad + direction * offset;
    const updates = evaluateUpdates(probeRad);
    const res = detectPoseCollisions(updates, allParts, context, anchoredIds, baselineOverlaps);
    if (res.count > 0 && res.movingCollidingIds && res.obstacleCollidingIds) {
      const movingIds = Array.from(res.movingCollidingIds);
      const obstacleIds = Array.from(res.obstacleCollidingIds);
      const movingSet = res.movingCollidingIds;
      const ghostUpdates = updates.filter((u) => movingSet.has(u.id));
      return { movingIds, obstacleIds, ghostUpdates };
    }
  }
  return null;
}

/**
 * Detects non-mated overlapping part pairs and separates movable parts along
 * the shortest axis-aligned clearance step (0.1M increments) until clear.
 */
export function autoResolvePartOverlaps(
  parts: PartInstance[],
  mates: Mate[] = []
): { parts: PartInstance[]; resolvedCount: number } {
  const working = parts.map((p) => ({
    ...p,
    position: [...p.position] as Vec3,
    quaternion: [...p.quaternion] as Quat,
  }));
  let resolvedCount = 0;

  for (let pass = 0; pass < 4; pass++) {
    const ctx = buildCollisionContext(working, mates);
    if (ctx.restOverlaps.size === 0) break;

    let movedThisPass = false;
    for (const key of ctx.restOverlaps) {
      const [idA, idB] = key.split('|');
      const idxA = working.findIndex((p) => p.id === idA);
      const idxB = working.findIndex((p) => p.id === idB);
      if (idxA < 0 || idxB < 0) continue;

      const pA = working[idxA];
      const pB = working[idxB];
      const fixedA = Boolean(pA.mechanical?.fixed);
      const fixedB = Boolean(pB.mechanical?.fixed);
      if (fixedA && fixedB) continue;

      const moveIdx = fixedA ? idxB : fixedB ? idxA : idxB;
      const anchorIdx = moveIdx === idxA ? idxB : idxA;
      const moving = working[moveIdx];
      const anchor = working[anchorIdx];
      const halfM = ctx.localHalfById.get(moving.id)!;
      const obbAnchor = ctx.restObbs.get(anchor.id)!;

      // Try minimal shifts along +/- X, Y, Z to clear the overlap
      let bestShift: Vec3 | null = null;
      let bestDist = Infinity;
      const dirs: Vec3[] = [
        [1, 0, 0], [-1, 0, 0],
        [0, 1, 0], [0, -1, 0],
        [0, 0, 1], [0, 0, -1],
      ];
      for (const dir of dirs) {
        for (let step = 0.1; step <= 2.0; step += 0.1) {
          const candPos: Vec3 = [
            moving.position[0] + dir[0] * step,
            moving.position[1] + dir[1] * step,
            moving.position[2] + dir[2] * step,
          ];
          const candObb = createOBB(candPos, moving.quaternion, halfM);
          if (!obbIntersects(candObb, obbAnchor)) {
            if (step < bestDist) {
              bestDist = step;
              bestShift = candPos;
            }
            break;
          }
        }
      }

      if (bestShift) {
        working[moveIdx] = { ...moving, position: bestShift };
        movedThisPass = true;
        resolvedCount++;
      }
    }
    if (!movedThisPass) break;
  }

  return { parts: working, resolvedCount };
}
