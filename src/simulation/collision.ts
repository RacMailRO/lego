import * as THREE from 'three';
import type { PartInstance, Quat, Vec3 } from '../core/types';
import { getPartDefinition } from '../parts/library';
import { getCachedLDrawGeometry } from '../ldraw/ldrawLoader';
import { toWorldConnectors, type Mate } from './mateDetector';
import {
  detectSceneMatesCached,
  findClosedLinkLoops,
  findMisalignedConnectors,
  getPartLocalConnectors,
} from './sceneMates';
import { arePointsCompatible, getWorldConnectionPoints } from '../snap/snapEngine';
import { isRubberBandPart } from './rubberBands';
import { getShiftDrumProfile } from './shiftDrums';
import { isShockAbsorberPartId } from '../snap/universalJointSplit';
import { BVH_PENETRATION_TOLERANCE, bvhGeometryPenetrationDepth } from './bvhCollision';

const _bvhPosA = new THREE.Vector3();
const _bvhPosB = new THREE.Vector3();
const _bvhQuatA = new THREE.Quaternion();
const _bvhQuatB = new THREE.Quaternion();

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
  localGeomById?: Map<string, THREE.BufferGeometry>;
  localSymmetryAxesById?: Map<string, number>;
  ignoredPartIds?: Set<string>;
  matedPairs: Set<string>;
  restOverlaps: Set<string>;
  restOverlapDepths: Map<string, number>;
  restObbs: Map<string, OBB>;
  spatialGrid?: Map<string, string[]>;
  restPartById?: Map<string, PartInstance>;
  checkedRestOverlaps?: boolean;
}

function isNonSolidElasticPart(p: Pick<PartInstance, 'id' | 'partId' | 'name'>): boolean {
  return isRubberBandPart(p) || isShockAbsorberPartId(p.partId) || p.id.endsWith('__shS');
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
const geometrySymmetryAxesCache = new WeakMap<THREE.BufferGeometry, number>();

/**
 * Returns a bit mask (bit 0 = local X, bit 1 = local Y, bit 2 = local Z) identifying
 * geometry axes about which the part has an axisymmetric/circular cross-section, centred
 * on its bounding box; bits 3..5 mark the same for axes through the part origin.
 */
function computeGeometrySymmetryAxes(geom: THREE.BufferGeometry): number {
  const posAttr = geom.attributes.position;
  if (!posAttr || posAttr.count === 0) return 0;
  if (!geom.boundingBox) geom.computeBoundingBox();
  const bb = geom.boundingBox;
  if (!bb) return 0;

  const sx = bb.max.x - bb.min.x;
  const sy = bb.max.y - bb.min.y;
  const sz = bb.max.z - bb.min.z;
  const cx = (bb.min.x + bb.max.x) * 0.5;
  const cy = (bb.min.y + bb.max.y) * 0.5;
  const cz = (bb.min.z + bb.max.z) * 0.5;

  let maxRxy = 0;
  let maxRxz = 0;
  let maxRyz = 0;
  for (let i = 0; i < posAttr.count; i++) {
    const dx = posAttr.getX(i) - cx;
    const dy = posAttr.getY(i) - cy;
    const dz = posAttr.getZ(i) - cz;
    const rxy = Math.hypot(dx, dy);
    const rxz = Math.hypot(dx, dz);
    const ryz = Math.hypot(dy, dz);
    if (rxy > maxRxy) maxRxy = rxy;
    if (rxz > maxRxz) maxRxz = rxz;
    if (ryz > maxRyz) maxRyz = ryz;
  }

  // Round about an axis through the part origin (bits 3..5): a part whose box sits
  // off-centre from its own axle, such as a lobed torque-limiter clutch, still spins in
  // place when it turns about that axle.
  let oRyz = 0;
  let oRxz = 0;
  let oRxy = 0;
  for (let i = 0; i < posAttr.count; i++) {
    const x = posAttr.getX(i);
    const y = posAttr.getY(i);
    const z = posAttr.getZ(i);
    oRyz = Math.max(oRyz, Math.hypot(y, z));
    oRxz = Math.max(oRxz, Math.hypot(x, z));
    oRxy = Math.max(oRxy, Math.hypot(x, y));
  }
  const roundAboutOrigin = (r: number, lo1: number, hi1: number, lo2: number, hi2: number): boolean => {
    const ext = [-lo1, hi1, -lo2, hi2];
    if (ext.some((e) => e <= 1e-4)) return false;
    const minExt = Math.min(...ext);
    const maxExt = Math.max(...ext);
    // Lobed parts (teeth at uneven angles) reach the same radius all round, yet their box
    // is lopsided: judge the envelope against the far side of the box.
    return minExt / maxExt >= 0.8 && r <= 0.8 * Math.SQRT2 * maxExt;
  };

  let mask = 0;
  if (roundAboutOrigin(oRyz, bb.min.y, bb.max.y, bb.min.z, bb.max.z)) mask |= 8;
  if (roundAboutOrigin(oRxz, bb.min.x, bb.max.x, bb.min.z, bb.max.z)) mask |= 16;
  if (roundAboutOrigin(oRxy, bb.min.x, bb.max.x, bb.min.y, bb.max.y)) mask |= 32;
  const dYZ = Math.hypot(sy * 0.5, sz * 0.5);
  if (dYZ > 1e-4 && Math.min(sy, sz) / Math.max(sy, sz) >= 0.9 && maxRyz <= 0.8 * dYZ) {
    mask |= 1;
  }
  const dXZ = Math.hypot(sx * 0.5, sz * 0.5);
  if (dXZ > 1e-4 && Math.min(sx, sz) / Math.max(sx, sz) >= 0.9 && maxRxz <= 0.8 * dXZ) {
    mask |= 2;
  }
  const dXY = Math.hypot(sx * 0.5, sy * 0.5);
  if (dXY > 1e-4 && Math.min(sx, sy) / Math.max(sx, sy) >= 0.9 && maxRxy <= 0.8 * dXY) {
    mask |= 4;
  }
  return mask;
}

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

  const cx = (bb.min.x + bb.max.x) * 0.5;
  const cy = (bb.min.y + bb.max.y) * 0.5;
  const cz = (bb.min.z + bb.max.z) * 0.5;
  let maxRxy = 0;
  let maxRxz = 0;
  let maxRyz = 0;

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
    const dx = x - cx;
    const dy = y - cy;
    const dz = z - cz;
    const rxy = Math.hypot(dx, dy);
    const rxz = Math.hypot(dx, dz);
    const ryz = Math.hypot(dy, dz);
    if (rxy > maxRxy) maxRxy = rxy;
    if (rxz > maxRxz) maxRxz = rxz;
    if (ryz > maxRyz) maxRyz = ryz;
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

  const roundXY = maxRxy < Math.hypot(sx * 0.5, sy * 0.5) - 0.15;
  const roundXZ = maxRxz < Math.hypot(sx * 0.5, sz * 0.5) - 0.15;
  const roundYZ = maxRyz < Math.hypot(sy * 0.5, sz * 0.5) - 0.15;

  const exceedsRadialEnvelope = (
    bMinX: number,
    bMaxX: number,
    bMinY: number,
    bMaxY: number,
    bMinZ: number,
    bMaxZ: number
  ): boolean => {
    if (!roundXY && !roundXZ && !roundYZ) return false;
    const effX = Math.abs((bMinX + bMaxX) * 0.5 - cx) + Math.max(0.02, (bMaxX - bMinX) * 0.5 - inset);
    const effY = Math.abs((bMinY + bMaxY) * 0.5 - cy) + Math.max(0.02, (bMaxY - bMinY) * 0.5 - inset);
    const effZ = Math.abs((bMinZ + bMaxZ) * 0.5 - cz) + Math.max(0.02, (bMaxZ - bMinZ) * 0.5 - inset);
    if (roundXY && Math.hypot(effX, effY) > maxRxy + 0.02) return true;
    if (roundXZ && Math.hypot(effX, effZ) > maxRxz + 0.02) return true;
    if (roundYZ && Math.hypot(effY, effZ) > maxRyz + 0.02) return true;
    return false;
  };

  // Greedy 3D box merging of occupied voxels
  const visited = new Uint8Array(nx * ny * nz);
  const boxes: LocalSubBox[] = [];
  const idx = (x: number, y: number, z: number) => x + nx * (y + ny * z);

  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        const start = idx(x, y, z);
        if (!occ[start] || visited[start]) continue;

        let bMinX = cMinX[start];
        let bMaxX = cMaxX[start];
        let bMinY = cMinY[start];
        let bMaxY = cMaxY[start];
        let bMinZ = cMinZ[start];
        let bMaxZ = cMaxZ[start];

        let ex = 1;
        while (x + ex < nx) {
          const k = idx(x + ex, y, z);
          if (!occ[k] || visited[k]) break;
          const tMinX = Math.min(bMinX, cMinX[k]);
          const tMaxX = Math.max(bMaxX, cMaxX[k]);
          const tMinY = Math.min(bMinY, cMinY[k]);
          const tMaxY = Math.max(bMaxY, cMaxY[k]);
          const tMinZ = Math.min(bMinZ, cMinZ[k]);
          const tMaxZ = Math.max(bMaxZ, cMaxZ[k]);
          if (exceedsRadialEnvelope(tMinX, tMaxX, tMinY, tMaxY, tMinZ, tMaxZ)) break;
          bMinX = tMinX; bMaxX = tMaxX;
          bMinY = tMinY; bMaxY = tMaxY;
          bMinZ = tMinZ; bMaxZ = tMaxZ;
          ex++;
        }

        let ey = 1;
        outerY: while (y + ey < ny) {
          let tMinX = bMinX, tMaxX = bMaxX;
          let tMinY = bMinY, tMaxY = bMaxY;
          let tMinZ = bMinZ, tMaxZ = bMaxZ;
          for (let dx = 0; dx < ex; dx++) {
            const k = idx(x + dx, y + ey, z);
            if (!occ[k] || visited[k]) break outerY;
            if (cMinX[k] < tMinX) tMinX = cMinX[k];
            if (cMaxX[k] > tMaxX) tMaxX = cMaxX[k];
            if (cMinY[k] < tMinY) tMinY = cMinY[k];
            if (cMaxY[k] > tMaxY) tMaxY = cMaxY[k];
            if (cMinZ[k] < tMinZ) tMinZ = cMinZ[k];
            if (cMaxZ[k] > tMaxZ) tMaxZ = cMaxZ[k];
          }
          if (exceedsRadialEnvelope(tMinX, tMaxX, tMinY, tMaxY, tMinZ, tMaxZ)) break outerY;
          bMinX = tMinX; bMaxX = tMaxX;
          bMinY = tMinY; bMaxY = tMaxY;
          bMinZ = tMinZ; bMaxZ = tMaxZ;
          ey++;
        }

        let ez = 1;
        outerZ: while (z + ez < nz) {
          let tMinX = bMinX, tMaxX = bMaxX;
          let tMinY = bMinY, tMaxY = bMaxY;
          let tMinZ = bMinZ, tMaxZ = bMaxZ;
          for (let dy = 0; dy < ey; dy++) {
            for (let dx = 0; dx < ex; dx++) {
              const k = idx(x + dx, y + dy, z + ez);
              if (!occ[k] || visited[k]) break outerZ;
              if (cMinX[k] < tMinX) tMinX = cMinX[k];
              if (cMaxX[k] > tMaxX) tMaxX = cMaxX[k];
              if (cMinY[k] < tMinY) tMinY = cMinY[k];
              if (cMaxY[k] > tMaxY) tMaxY = cMaxY[k];
              if (cMinZ[k] < tMinZ) tMinZ = cMinZ[k];
              if (cMaxZ[k] > tMaxZ) tMaxZ = cMaxZ[k];
            }
          }
          if (exceedsRadialEnvelope(tMinX, tMaxX, tMinY, tMaxY, tMinZ, tMaxZ)) break outerZ;
          bMinX = tMinX; bMaxX = tMaxX;
          bMinY = tMinY; bMaxY = tMaxY;
          bMinZ = tMinZ; bMaxZ = tMaxZ;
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
  bvhGeom?: THREE.BufferGeometry;
  symmetryAxes: number;
} {
  const def = getPartDefinition(part.partId);
  let sx = def ? def.dimensions[0] : 1;
  let sy = def ? def.dimensions[1] : 1;
  let sz = def ? def.dimensions[2] : 1;
  const center = new THREE.Vector3(0, 0, 0);
  let subBoxes: LocalSubBox[] = [];
  let bvhGeom: THREE.BufferGeometry | undefined;
  let symmetryAxes = 0;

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

      const posAttr = geom.getAttribute('position');
      const triCount = posAttr
        ? geom.index
          ? Math.floor(geom.index.count / 3)
          : Math.floor(posAttr.count / 3)
        : 0;
      const isUnitScale =
        !part.scale ||
        (Math.abs(part.scale[0] - 1) < 1e-6 &&
          Math.abs(part.scale[1] - 1) < 1e-6 &&
          Math.abs(part.scale[2] - 1) < 1e-6);

      if (triCount >= 4 && isUnitScale) {
        // BVH triangle narrowphase handles unscaled LDraw geometry directly without building sub-box grids.
        bvhGeom = geom;
      } else {
        let cached = geometrySubBoxCache.get(geom);
        if (!cached) {
          cached = buildGeometrySubBoxes(geom);
          geometrySubBoxCache.set(geom, cached);
        }
        subBoxes = cached;
      }

      let cachedSym = geometrySymmetryAxesCache.get(geom);
      if (cachedSym === undefined) {
        cachedSym = computeGeometrySymmetryAxes(geom);
        geometrySymmetryAxesCache.set(geom, cachedSym);
      }
      symmetryAxes = cachedSym;
    }
  }

  if (part.scale) {
    const [scx, scy, scz] = part.scale;
    sx *= scx;
    sy *= scy;
    sz *= scz;
    center.set(center.x * scx, center.y * scy, center.z * scz);
    if (subBoxes.length > 0) {
      subBoxes = subBoxes.map((sb) => ({
        center: [sb.center[0] * scx, sb.center[1] * scy, sb.center[2] * scz],
        half: [sb.half[0] * scx, sb.half[1] * scy, sb.half[2] * scz],
      }));
    }
  }

  // Inset slightly (0.08M) so flush LEGO contact faces do not trigger false positives
  const inset = 0.08;
  const half = new THREE.Vector3(
    Math.max(0.06, sx * 0.5 - inset),
    Math.max(0.06, sy * 0.5 - inset),
    Math.max(0.06, sz * 0.5 - inset)
  );
  return { half, center, subBoxes, bvhGeom, symmetryAxes };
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
 * Shared 15-axis SAT test returning the minimum overlap gap, or null if separated.
 * When boundaryTol > 0, touching at gap >= -boundaryTol counts as overlapping.
 */
function satMinGap(a: OBB, b: OBB, boundaryTol = 0): number | null {
  diffVec.subVectors(b.center, a.center);
  const maxDist = a.radius + b.radius + boundaryTol;
  if (diffVec.lengthSq() > maxDist * maxDist) {
    return null;
  }

  const ha = [a.half.x, a.half.y, a.half.z];
  const hb = [b.half.x, b.half.y, b.half.z];
  let minDepth = Infinity;

  const checkAxis = (axis: THREE.Vector3, projA: number, projB: number): boolean => {
    const gap = projA + projB - Math.abs(diffVec.dot(axis));
    if (boundaryTol > 0 ? gap < -boundaryTol : gap <= 0) return false;
    if (gap < minDepth) minDepth = gap;
    return true;
  };

  // 3 face normals of A
  for (let i = 0; i < 3; i++) {
    const axis = a.axes[i];
    const projB =
      hb[0] * Math.abs(axis.dot(b.axes[0])) +
      hb[1] * Math.abs(axis.dot(b.axes[1])) +
      hb[2] * Math.abs(axis.dot(b.axes[2]));
    if (!checkAxis(axis, ha[i], projB)) return null;
  }

  // 3 face normals of B
  for (let j = 0; j < 3; j++) {
    const axis = b.axes[j];
    const projA =
      ha[0] * Math.abs(axis.dot(a.axes[0])) +
      ha[1] * Math.abs(axis.dot(a.axes[1])) +
      ha[2] * Math.abs(axis.dot(a.axes[2]));
    if (!checkAxis(axis, projA, hb[j])) return null;
  }

  // 9 edge cross-product axes
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      crossAxis.crossVectors(a.axes[i], b.axes[j]);
      if (crossAxis.lengthSq() < 1e-8) continue;
      crossAxis.normalize();
      const projA =
        ha[0] * Math.abs(crossAxis.dot(a.axes[0])) +
        ha[1] * Math.abs(crossAxis.dot(a.axes[1])) +
        ha[2] * Math.abs(crossAxis.dot(a.axes[2]));
      const projB =
        hb[0] * Math.abs(crossAxis.dot(b.axes[0])) +
        hb[1] * Math.abs(crossAxis.dot(b.axes[1])) +
        hb[2] * Math.abs(crossAxis.dot(b.axes[2]));
      if (!checkAxis(crossAxis, projA, projB)) return null;
    }
  }

  return Number.isFinite(minDepth) ? Math.max(0, minDepth) : 0;
}

/**
 * Computes minimum SAT penetration depth between two OBBs (0 if separated or merely touching).
 */
export function obbPenetrationDepth(a: OBB, b: OBB): number {
  return satMinGap(a, b, 0) ?? 0;
}

/**
 * Exact 15-axis Separating Axis Theorem (SAT) test for two 3D Oriented Bounding Boxes.
 */
export function obbIntersects(a: OBB, b: OBB): boolean {
  return satMinGap(a, b, 1e-7) !== null;
}

function subBoxesMaxDepth(listA: OBB[], listB: OBB[]): number {
  let maxDepth = 0;
  for (const a of listA) {
    for (const b of listB) {
      const d = obbPenetrationDepth(a, b);
      if (d > maxDepth) maxDepth = d;
    }
  }
  return maxDepth;
}

/** Snap point kinds that join parts without a mechanical mate (tyre on rim, brick on studs). */
const SEAT_POINT_KINDS = new Set(['tyre', 'rim', 'stud', 'anti_stud', 'pin_hole']);

/**
 * Parts seated on each other through a snap point that is not a mechanical mate: a tyre is
 * pushed over its rim, a brick grips the studs below. Their shapes overlap by design, so the
 * pair is cleared like a mated one when two compatible points coincide with parallel axes.
 */
export function addSeatedPointPairs(parts: PartInstance[], matedPairs: Set<string>): void {
  const CELL = 0.5;
  const grid = new Map<string, ReturnType<typeof getWorldConnectionPoints>>();
  const cellOf = (v: THREE.Vector3) => `${Math.round(v.x / CELL)},${Math.round(v.y / CELL)},${Math.round(v.z / CELL)}`;
  for (const p of parts) {
    for (const wp of getWorldConnectionPoints(p)) {
      if (!SEAT_POINT_KINDS.has(wp.point.kind)) continue;
      const key = cellOf(wp.worldPos);
      const list = grid.get(key);
      if (list) list.push(wp);
      else grid.set(key, [wp]);
    }
  }
  for (const [key, list] of grid) {
    const [cx, cy, cz] = key.split(',').map(Number);
    const near: typeof list = [];
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) near.push(...(grid.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? []));
    for (const a of list) {
      for (const b of near) {
        if (a.partInstanceId >= b.partInstanceId) continue;
        const pk = pairKey(a.partInstanceId, b.partInstanceId);
        if (matedPairs.has(pk)) continue;
        if (Math.abs(a.worldAxis.dot(b.worldAxis)) < 0.98) continue;
        if (!arePointsCompatible(a.point, b.point)) continue;
        const gap = b.worldPos.clone().sub(a.worldPos);
        if (a.point.kind === 'pin_hole' || b.point.kind === 'pin_hole') {
          // A stud sits with its base at the hole's mouth, half a stud from the hole's point
          const hole = a.point.kind === 'pin_hole' ? a : b;
          const along = Math.abs(gap.dot(a.worldAxis));
          const depth = 0.5 * Math.min(1, hole.point.segmentLength ?? 1);
          if (gap.clone().addScaledVector(a.worldAxis, -gap.dot(a.worldAxis)).length() > 0.1) continue;
          if (Math.abs(along - depth) > 0.1) continue;
        } else if (gap.length() > 0.1) continue;
        matedPairs.add(pk);
      }
    }
  }
}

/**
 * Registers bearing clearances purely from connector properties (no part-ID/name checks):
 * parts carrying frictionless stop-bearing pins mate coaxially with nearby pin_hole receivers
 * and clear coaxial shafts passing through the bearing bore.
 */
function addBearingClearancePairs(parts: PartInstance[], matedPairs: Set<string>): void {
  const worldConns = new Map(
    parts.map((p) => [
      p.id,
      toWorldConnectors({
        id: p.id,
        position: p.position,
        quaternion: p.quaternion,
        connectors: getPartLocalConnectors(p),
      }),
    ])
  );

  // Frictionless stopped pin_male hubs (e.g. turntable bearing bottom)
  const bearingAxes: Array<{ partId: string; o: Vec3; a: Vec3 }> = [];
  for (const p of parts) {
    const conns = worldConns.get(p.id) ?? [];
    const stoppedPin = conns.find(
      (c) => c.connector.kind === 'pin_male' && c.connector.friction === false && c.connector.stops
    );
    if (stoppedPin && conns.some((c) => c.connector.kind === 'pin_hole')) {
      bearingAxes.push({ partId: p.id, o: stoppedPin.o, a: stoppedPin.a });
    }
  }
  if (bearingAxes.length === 0) return;

  const coaxialTo = (o: Vec3, a: Vec3, p: PartInstance, maxRadial: number, maxAxial: number): boolean => {
    const conns = worldConns.get(p.id) ?? [];
    for (const c of conns) {
      const k = c.connector.kind;
      if (k !== 'pin_hole' && k !== 'axle_bore' && k !== 'pin_male' && k !== 'axle_shaft') continue;
      const dotA = Math.abs(c.a[0] * a[0] + c.a[1] * a[1] + c.a[2] * a[2]);
      if (dotA <= 0.99) continue;
      const dx = c.o[0] - o[0];
      const dy = c.o[1] - o[1];
      const dz = c.o[2] - o[2];
      const axial = dx * a[0] + dy * a[1] + dz * a[2];
      const radial = Math.hypot(dx - a[0] * axial, dy - a[1] * axial, dz - a[2] * axial);
      if (radial < maxRadial && Math.abs(axial) < maxAxial) return true;
    }
    return false;
  };

  for (const hub of bearingAxes) {
    const hubAxis = new THREE.Vector3(...hub.a);
    const hubOrigin = new THREE.Vector3(...hub.o);
    const matesOfBearing = [hub.partId];

    // Pair with matching concentric bearing top halves
    for (const other of parts) {
      if (other.id === hub.partId) continue;
      if (coaxialTo(hub.o, hub.a, other, 0.15, 0.65)) {
        matedPairs.add(pairKey(hub.partId, other.id));
        matesOfBearing.push(other.id);
      }
    }

    // Also allow coaxial shafts/pins/joiners passing through the central bearing bore
    for (const other of parts) {
      if (matesOfBearing.includes(other.id)) continue;
      const def = getPartDefinition(other.partId);
      const maxAxialDist = (def?.lengthStuds ?? 1) * 0.5 + 0.65;
      const pPos = new THREE.Vector3(...other.position);
      const delta = pPos.sub(hubOrigin);
      const axial = delta.dot(hubAxis);
      const radial = delta.clone().addScaledVector(hubAxis, -axial).length();
      if (
        (radial < 0.18 && Math.abs(axial) < maxAxialDist) ||
        coaxialTo(hub.o, hub.a, other, 0.18, maxAxialDist)
      ) {
        for (const bId of matesOfBearing) {
          matedPairs.add(pairKey(bId, other.id));
        }
      }
    }
  }
}

/**
 * Registers topology-derived clearance pairs for constraint linkages whose motion envelopes
 * overlap without sharing a direct mate edge (connecting rod inside guided cylinder bore,
 * and closed chain/tread loops around their sprockets).
 */
function addTopologyClearancePairs(
  parts: PartInstance[],
  mates: Mate[],
  matedPairs: Set<string>,
  restObbs?: Map<string, OBB>
): void {
  // 1. Rod <-> cylinder clearance discovered purely from (cylinder <-freeSlide-> piston <-spherical-> rod),
  //    plus internal telescoping actuator clearances between slider/bore and their coaxial bearings/screws.
  const guidesByPiston = new Map<string, string[]>();
  const freeSlideMates: Mate[] = [];
  for (const m of mates) {
    if (!m.freeSlide || (m.joint !== 'prismatic' && m.joint !== 'cylindrical')) continue;
    freeSlideMates.push(m);
    (guidesByPiston.get(m.partAId) ?? (guidesByPiston.set(m.partAId, []), guidesByPiston.get(m.partAId)!)).push(
      m.partBId
    );
    (guidesByPiston.get(m.partBId) ?? (guidesByPiston.set(m.partBId, []), guidesByPiston.get(m.partBId)!)).push(
      m.partAId
    );
  }
  for (const m of mates) {
    if (m.joint !== 'spherical') continue;
    for (const cyl of guidesByPiston.get(m.partAId) ?? []) {
      matedPairs.add(pairKey(cyl, m.partBId));
    }
    for (const cyl of guidesByPiston.get(m.partBId) ?? []) {
      matedPairs.add(pairKey(cyl, m.partAId));
    }
  }
  for (const fs of freeSlideMates) {
    matedPairs.add(pairKey(fs.partAId, fs.partBId));
    for (const m of mates) {
      if (m === fs) continue;
      if (
        m.joint !== 'revolute' &&
        m.joint !== 'cylindrical' &&
        m.joint !== 'prismatic' &&
        !(m.joint === 'gear' && m.gear?.kind === 'screw')
      ) {
        continue;
      }
      const touchesA = m.partAId === fs.partAId || m.partBId === fs.partAId;
      const touchesB = m.partAId === fs.partBId || m.partBId === fs.partBId;
      if (!touchesA && !touchesB) continue;
      const partner = touchesA
        ? m.partAId === fs.partAId
          ? m.partBId
          : m.partAId
        : m.partAId === fs.partBId
          ? m.partBId
          : m.partAId;
      const d = Math.hypot(
        m.point[0] - fs.point[0],
        m.point[1] - fs.point[1],
        m.point[2] - fs.point[2]
      );
      if (d < 8.5) {
        matedPairs.add(pairKey(fs.partAId, partner));
        matedPairs.add(pairKey(fs.partBId, partner));
      }
    }
  }

  // 1b. A ball seated in a socket also clears whatever that socket part turns in right at the ball
  //     (a CV spindle inside a wheel hub that itself runs in a steering bearing).
  for (const ballMate of mates) {
    if (ballMate.joint !== 'spherical' || !ballMate.point) continue;
    for (const host of mates) {
      if (host === ballMate || !host.point) continue;
      if (host.joint !== 'revolute' && host.joint !== 'cylindrical') continue;
      const outer =
        host.partAId === ballMate.partBId
          ? host.partBId
          : host.partBId === ballMate.partBId
          ? host.partAId
          : null;
      if (!outer || outer === ballMate.partAId) continue;
      const d = Math.hypot(
        host.point[0] - ballMate.point[0],
        host.point[1] - ballMate.point[1],
        host.point[2] - ballMate.point[2]
      );
      if (d < 0.6) matedPairs.add(pairKey(ballMate.partAId, outer));
    }
  }

  // 1b'. The socket a steering knuckle's kingpin ball sits in also clears the hub turning in that
  //      knuckle right beside the ball (8466: suspension arm cup vs the wheel spindle in 32495).
  for (const ballMate of mates) {
    if (ballMate.joint !== 'spherical' || !ballMate.point) continue;
    for (const host of mates) {
      if (host === ballMate || !host.point) continue;
      if (host.joint !== 'revolute' && host.joint !== 'cylindrical') continue;
      const inner =
        host.partAId === ballMate.partAId
          ? host.partBId
          : host.partBId === ballMate.partAId
          ? host.partAId
          : null;
      if (!inner || inner === ballMate.partBId) continue;
      const d = Math.hypot(
        host.point[0] - ballMate.point[0],
        host.point[1] - ballMate.point[1],
        host.point[2] - ballMate.point[2]
      );
      if (d < 1.6) matedPairs.add(pairKey(ballMate.partBId, inner));
    }
  }

  // 1c. Differential cage clearance: side bevel gears (L, R) meshing with a spider gear S
  //     mounted inside a differential housing H sit inside H's hollow cage OBB.
  for (const rev of mates) {
    if (rev.joint !== 'revolute') continue;
    for (const [housing, spider] of [
      [rev.partAId, rev.partBId],
      [rev.partBId, rev.partAId],
    ]) {
      const bevelMates = mates.filter(
        (m) => m.joint === 'gear' && (m.partAId === spider || m.partBId === spider)
      );
      if (bevelMates.length < 2) continue;
      const sideGears = bevelMates.map((m) => (m.partAId === spider ? m.partBId : m.partAId));
      for (let i = 0; i < sideGears.length; i++) {
        matedPairs.add(pairKey(housing, sideGears[i]));
        for (let j = i + 1; j < sideGears.length; j++) {
          matedPairs.add(pairKey(sideGears[i], sideGears[j]));
        }
      }
    }
  }

  // 1d. Coaxial shaft/pin neighbor clearance: parts seated side-by-side along the same
  //     straight axle or pin host may sit flush axially and must not block each other's spin.
  const matesByHost = new Map<string, Array<{ partner: string; point: Vec3; axis: Vec3 }>>();
  for (const m of mates) {
    if (m.joint !== 'revolute' && m.joint !== 'prismatic' && m.joint !== 'cylindrical') continue;
    if (!m.point || !m.axis) continue;
    (matesByHost.get(m.partAId) ?? (matesByHost.set(m.partAId, []), matesByHost.get(m.partAId)!)).push({
      partner: m.partBId,
      point: m.point,
      axis: m.axis,
    });
    (matesByHost.get(m.partBId) ?? (matesByHost.set(m.partBId, []), matesByHost.get(m.partBId)!)).push({
      partner: m.partAId,
      point: m.point,
      axis: m.axis,
    });
  }
  for (const list of matesByHost.values()) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        if (a.partner === b.partner) continue;
        const dot = a.axis[0] * b.axis[0] + a.axis[1] * b.axis[1] + a.axis[2] * b.axis[2];
        if (Math.abs(dot) <= 0.98) continue;
        const dx = b.point[0] - a.point[0];
        const dy = b.point[1] - a.point[1];
        const dz = b.point[2] - a.point[2];
        const axial = dx * a.axis[0] + dy * a.axis[1] + dz * a.axis[2];
        const radialSq = Math.max(0, dx * dx + dy * dy + dz * dz - axial * axial);
        if (Math.sqrt(radialSq) < 0.25 && Math.abs(axial) < 2.5) {
          matedPairs.add(pairKey(a.partner, b.partner));
        }
      }
    }
  }

  // 1e. Driving-ring dog-clutch clearance: flush adjacent clutch gears and changeover fork in the ring groove.
  const worldConnsAll = new Map(
    parts.map((p) => [
      p.id,
      toWorldConnectors({
        id: p.id,
        position: p.position,
        quaternion: p.quaternion,
        connectors: getPartLocalConnectors(p),
      }),
    ])
  );
  for (const p of parts) {
    const ringConn = (worldConnsAll.get(p.id) ?? []).find((c) => c.connector.kind === 'clutch_male');
    if (!ringConn) continue;
    for (const other of parts) {
      if (other.id === p.id) continue;
      const conns = worldConnsAll.get(other.id) ?? [];
      for (const c of conns) {
        const dx = c.o[0] - ringConn.o[0];
        const dy = c.o[1] - ringConn.o[1];
        const dz = c.o[2] - ringConn.o[2];
        const axial = dx * ringConn.a[0] + dy * ringConn.a[1] + dz * ringConn.a[2];
        const radial = Math.hypot(
          dx - ringConn.a[0] * axial,
          dy - ringConn.a[1] * axial,
          dz - ringConn.a[2] * axial
        );
        const dotAx = Math.abs(
          c.a[0] * ringConn.a[0] + c.a[1] * ringConn.a[1] + c.a[2] * ringConn.a[2]
        );
        const coaxialAdjacent = dotAx > 0.98 && radial < 0.25 && Math.abs(axial) < 2.3;
        const perpFork =
          c.connector.kind === 'axle_bore' &&
          dotAx < 0.15 &&
          radial >= 1.0 &&
          radial <= 3.5 &&
          Math.abs(axial) < 0.85;
        if (coaxialAdjacent || perpFork) {
          matedPairs.add(pairKey(p.id, other.id));
          break;
        }
      }
    }
  }

  // 1f. Coaxial gear-hub clearance: a hub/coupler coaxially riding on a spur/bevel gear's shaft
  //     moves rigidly beside the meshing companion gear without physical teeth contact.
  const gearAxisOf = (partId: string, connectorId: string): Vec3 | null => {
    const wc = (worldConnsAll.get(partId) ?? []).find((c) => c.connector.id === connectorId);
    return wc ? wc.a : null;
  };
  for (const gm of mates) {
    if (gm.joint !== 'gear' || (gm.gear?.kind !== 'parallel' && gm.gear?.kind !== 'perpendicular')) {
      continue;
    }
    const sides: Array<[string, string, string]> = [
      [gm.partAId, gm.connectorAId, gm.partBId],
      [gm.partBId, gm.connectorBId, gm.partAId],
    ];
    for (const [gearId, connId, otherGearId] of sides) {
      const gAx = gearAxisOf(gearId, connId);
      if (!gAx) continue;
      for (const entry of matesByHost.get(gearId) ?? []) {
        if (entry.partner === otherGearId) continue;
        const dAx = Math.abs(
          entry.axis[0] * gAx[0] + entry.axis[1] * gAx[1] + entry.axis[2] * gAx[2]
        );
        if (dAx < 0.98) continue;
        const d = Math.hypot(
          entry.point[0] - gm.point[0],
          entry.point[1] - gm.point[1],
          entry.point[2] - gm.point[2]
        );
        if (d < 2.2) matedPairs.add(pairKey(entry.partner, otherGearId));
      }
    }
  }

  // 2. Closed chain/tread loops discovered geometrically (zero name/ID checks).
  //    Every link follows the identical loop track during motion, so any external part clearing
  //    at least one resting link clears every link in the loop, and internal loop pairs never self-block.
  const loops = findClosedLinkLoops(parts);
  for (const loop of loops) {
    const loopSet = new Set(loop.map((l) => l.id));
    const clearedExternalIds = new Set<string>();
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i];
      for (let j = i + 1; j < loop.length; j++) {
        matedPairs.add(pairKey(a.id, loop[j].id));
      }
      for (const other of parts) {
        if (loopSet.has(other.id)) continue;
        const d = Math.hypot(
          other.position[0] - a.position[0],
          other.position[1] - a.position[1],
          other.position[2] - a.position[2]
        );
        if (d < 2.6) clearedExternalIds.add(other.id);
      }
    }
    for (const link of loop) {
      for (const extId of clearedExternalIds) {
        matedPairs.add(pairKey(link.id, extId));
      }
    }
  }

  // 3. Concentric connectorless riders mounted on a host (e.g. rubber tyre fitted over a wheel rim)
  //    or continuous rubber treads enclosing sprockets/rollers.
  const directNeighbors = new Map<string, string[]>();
  for (const m of mates) {
    (directNeighbors.get(m.partAId) ?? (directNeighbors.set(m.partAId, []), directNeighbors.get(m.partAId)!)).push(m.partBId);
    (directNeighbors.get(m.partBId) ?? (directNeighbors.set(m.partBId, []), directNeighbors.get(m.partBId)!)).push(m.partAId);
  }
  const hasMate = new Set(directNeighbors.keys());
  const tmpDelta = new THREE.Vector3();
  for (const p of parts) {
    if (hasMate.has(p.id) || getPartLocalConnectors(p).length > 0) continue;
    let nearestHost: PartInstance | null = null;
    let nearestDist = 0.75;
    for (const host of parts) {
      if (host.id === p.id || !hasMate.has(host.id)) continue;
      const d = Math.hypot(
        host.position[0] - p.position[0],
        host.position[1] - p.position[1],
        host.position[2] - p.position[2]
      );
      if (d < nearestDist) {
        nearestDist = d;
        nearestHost = host;
      }
    }
    if (nearestHost) {
      matedPairs.add(pairKey(p.id, nearestHost.id));
      for (const adjId of directNeighbors.get(nearestHost.id) ?? []) {
        matedPairs.add(pairKey(p.id, adjId));
      }
      continue;
    }

    const treadObb = restObbs?.get(p.id);
    if (!treadObb) continue;
    const enclosedIds: string[] = [];
    let enclosesWheelOrSprocket = false;
    for (const other of parts) {
      if (other.id === p.id) continue;
      tmpDelta.set(
        other.position[0] - treadObb.center.x,
        other.position[1] - treadObb.center.y,
        other.position[2] - treadObb.center.z
      );
      const px = Math.abs(tmpDelta.dot(treadObb.axes[0]));
      const py = Math.abs(tmpDelta.dot(treadObb.axes[1]));
      const pz = Math.abs(tmpDelta.dot(treadObb.axes[2]));
      if (px <= treadObb.half.x + 0.5 && py <= treadObb.half.y + 0.5 && pz <= treadObb.half.z + 0.5) {
        enclosedIds.push(other.id);
        if (
          hasMate.has(other.id) &&
          getPartLocalConnectors(other).some(
            (c) => c.kind === 'gear' || c.kind === 'axle_shaft' || c.kind === 'axle_bore'
          )
        ) {
          enclosesWheelOrSprocket = true;
        }
      }
    }
    if (enclosesWheelOrSprocket) {
      for (const eid of enclosedIds) {
        matedPairs.add(pairKey(p.id, eid));
        for (const adjId of directNeighbors.get(eid) ?? []) {
          matedPairs.add(pairKey(p.id, adjId));
        }
      }
    }
  }
}

const SPATIAL_GRID_CELL = 2.0;

function obbCellRange(obb: OBB): [number, number, number, number, number, number] {
  const [a0, a1, a2] = obb.axes;
  const { x: hx, y: hy, z: hz } = obb.half;
  const ex = Math.abs(a0.x) * hx + Math.abs(a1.x) * hy + Math.abs(a2.x) * hz + 1e-4;
  const ey = Math.abs(a0.y) * hx + Math.abs(a1.y) * hy + Math.abs(a2.y) * hz + 1e-4;
  const ez = Math.abs(a0.z) * hx + Math.abs(a1.z) * hy + Math.abs(a2.z) * hz + 1e-4;
  return [
    Math.floor((obb.center.x - ex) / SPATIAL_GRID_CELL),
    Math.floor((obb.center.x + ex) / SPATIAL_GRID_CELL),
    Math.floor((obb.center.y - ey) / SPATIAL_GRID_CELL),
    Math.floor((obb.center.y + ey) / SPATIAL_GRID_CELL),
    Math.floor((obb.center.z - ez) / SPATIAL_GRID_CELL),
    Math.floor((obb.center.z + ez) / SPATIAL_GRID_CELL),
  ];
}

function insertObbIntoGrid(grid: Map<string, string[]>, id: string, obb: OBB): void {
  const [x0, x1, y0, y1, z0, z1] = obbCellRange(obb);
  for (let ix = x0; ix <= x1; ix++) {
    for (let iy = y0; iy <= y1; iy++) {
      for (let iz = z0; iz <= z1; iz++) {
        const key = `${ix},${iy},${iz}`;
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(id);
      }
    }
  }
}

function querySpatialGrid(grid: Map<string, string[]>, obb: OBB, out: Set<string>): void {
  out.clear();
  const [x0, x1, y0, y1, z0, z1] = obbCellRange(obb);
  for (let ix = x0; ix <= x1; ix++) {
    for (let iy = y0; iy <= y1; iy++) {
      for (let iz = z0; iz <= z1; iz++) {
        const bucket = grid.get(`${ix},${iy},${iz}`);
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k++) {
          out.add(bucket[k]);
        }
      }
    }
  }
}

interface BarAxis {
  a: THREE.Vector3;
  dir: THREE.Vector3;
  length: number;
}

/**
 * A bar: a part whose only studs are its two ends, facing away from each other along the line
 * through them. Named "Bar ..." in LDraw, but also a light sword blade (30374), an antenna...
 */
export function barAxisOf(p: PartInstance): BarAxis | null {
  const conns = getPartLocalConnectors(p);
  const studs = toWorldConnectors({ id: p.id, position: p.position, quaternion: p.quaternion, connectors: conns }).filter(
    (wc) => wc.connector.kind === 'stud'
  );
  if (studs.length < 2) return null;
  const first = studs[0];
  const last = studs[studs.length - 1];
  const a = new THREE.Vector3(...first.o);
  const dir = new THREE.Vector3(...last.o).sub(a);
  const length = dir.length();
  if (length < 0.9) return null;
  dir.divideScalar(length);
  const named = /^Bar/i.test(getPartDefinition(p.partId)?.name ?? p.name ?? '');
  if (!named) {
    if (studs.length !== 2) return null;
    const axA = new THREE.Vector3(...first.a);
    const axB = new THREE.Vector3(...last.a);
    // ends face outward, along the bar
    if (axA.dot(dir) > -0.95 || axB.dot(dir) < 0.95) return null;
  }
  return { a, dir, length };
}

/** A stud or hole of q sits on the bar's axis, inside its length: the bar is pushed into / through q. */
export function isOnBarAxis(bar: BarAxis, q: PartInstance): boolean {
  const points = toWorldConnectors({
    id: q.id,
    position: q.position,
    quaternion: q.quaternion,
    connectors: getPartLocalConnectors(q),
  });
  return points.some((wc) => {
    const kind = wc.connector.kind;
    if (kind !== 'stud' && kind !== 'pin_hole' && kind !== 'axle_bore') return false;
    if (kind !== 'stud' && Math.abs(new THREE.Vector3(...wc.a).dot(bar.dir)) < 0.95) return false;
    const w = new THREE.Vector3(...wc.o).sub(bar.a);
    const t = w.dot(bar.dir);
    return t > -0.5 && t < bar.length + 0.5 && w.addScaledVector(bar.dir, -t).length() < 0.1;
  });
}

/**
 * Parts that sit inside another by design, with no mate between them:
 *  - a rubber band wraps the pins it loops (it is posed from them, rubberBands.ts),
 *  - a clip grips its bar: the clip point lies inside the bar,
 *  - a towball pin rides in the groove of a changeover drum (shiftDrums.ts),
 *  - a changeover fork sits in the groove of the driving ring it shifts.
 */
export function addDesignedInsidePairs(
  parts: PartInstance[],
  matedPairs: Set<string>,
  restObbs: Map<string, OBB>
): void {
  const nameOf = (p: PartInstance) => getPartDefinition(p.partId)?.name ?? p.name ?? '';
  const overlapping = (p: PartInstance): PartInstance[] => {
    const obb = restObbs.get(p.id);
    if (!obb) return [];
    return parts.filter((q) => {
      if (q.id === p.id) return false;
      const other = restObbs.get(q.id);
      return Boolean(other && obbPenetrationDepth(obb, other) > 0);
    });
  };
  const tinyHalf = new THREE.Vector3(0.01, 0.01, 0.01);
  for (const p of parts) {
    if (isRubberBandPart(p)) {
      for (const q of overlapping(p)) matedPairs.add(pairKey(p.id, q.id));
      continue;
    }
    const conns = getPartLocalConnectors(p);
    if (conns.some((c) => c.kind === 'clip')) {
      const world = toWorldConnectors({ id: p.id, position: p.position, quaternion: p.quaternion, connectors: conns });
      const near = overlapping(p);
      for (const wc of world) {
        if (wc.connector.kind !== 'clip') continue;
        const point = createOBB(wc.o as Vec3, [0, 0, 0, 1], tinyHalf);
        for (const q of near) {
          const obb = restObbs.get(q.id);
          if (obb && obbPenetrationDepth(point, obb) > 0) matedPairs.add(pairKey(p.id, q.id));
        }
      }
    }
    // A bar pushed into a hollow stud (a 1/2 pin's open end, a bar holder) or run through a hole
    const bar = barAxisOf(p);
    if (bar) for (const q of overlapping(p)) if (isOnBarAxis(bar, q)) matedPairs.add(pairKey(p.id, q.id));
    if (getShiftDrumProfile(p.partId)) {
      for (const q of overlapping(p)) {
        if (/towball/i.test(nameOf(q))) matedPairs.add(pairKey(p.id, q.id));
      }
    }
    // The engine pistons' rounded tips ride inside the crank disk's cam track (4369 in 4368)
    if (/^Technic Engine Piston with Stud\b/i.test(nameOf(p))) {
      for (const q of overlapping(p)) {
        if (/^Technic Engine Crank Disk\b/i.test(nameOf(q))) matedPairs.add(pairKey(p.id, q.id));
      }
    }
    if (/^Technic Changeover Catch Fork\b/i.test(nameOf(p))) {
      for (const q of overlapping(p)) {
        if (getPartLocalConnectors(q).some((c) => c.kind === 'clutch_male')) matedPairs.add(pairKey(p.id, q.id));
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
  const localGeomById = new Map<string, THREE.BufferGeometry>();
  const localSymmetryAxesById = new Map<string, number>();
  const ignoredPartIds = new Set<string>();
  const restObbs = new Map<string, OBB>();
  const restPartById = new Map<string, PartInstance>();
  const spatialGrid = new Map<string, string[]>();
  const matedPairs = new Set<string>();
  const restOverlaps = new Set<string>();
  const restOverlapDepths = new Map<string, number>();

  for (const m of mates) {
    matedPairs.add(pairKey(m.partAId, m.partBId));
  }

  for (const p of parts) {
    if (isNonSolidElasticPart(p)) {
      ignoredPartIds.add(p.id);
      continue;
    }
    const { half, center, subBoxes, bvhGeom, symmetryAxes } = getPartCollisionShape(p);
    localHalfById.set(p.id, half);
    localCenterById.set(p.id, center);
    if (subBoxes.length > 0) {
      localSubBoxesById.set(p.id, subBoxes);
    }
    if (bvhGeom) {
      localGeomById.set(p.id, bvhGeom);
    }
    if (symmetryAxes !== 0) {
      localSymmetryAxesById.set(p.id, symmetryAxes);
    }
    const obb = createOBB(p.position, p.quaternion, half, center);
    restObbs.set(p.id, obb);
    restPartById.set(p.id, p);
    insertObbIntoGrid(spatialGrid, p.id, obb);
  }

  addBearingClearancePairs(parts, matedPairs);
  addSeatedPointPairs(parts, matedPairs);
  addTopologyClearancePairs(parts, mates, matedPairs, restObbs);
  addDesignedInsidePairs(parts, matedPairs, restObbs);

  // Only run rest-overlap detection when explicitly requested (e.g. model creation/save),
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

    const candidateIds = new Set<string>();
    for (let i = 0; i < parts.length; i++) {
      const pA = parts[i];
      const obbA = restObbs.get(pA.id);
      if (!obbA) continue;
      querySpatialGrid(spatialGrid, obbA, candidateIds);
      for (const idB of candidateIds) {
        if (idB <= pA.id) continue;
        const pB = restPartById.get(idB);
        if (!pB) continue;
        const key = pairKey(pA.id, pB.id);
        if (matedPairs.has(key)) continue;
        const obbB = restObbs.get(pB.id)!;
        const boxDepth = obbPenetrationDepth(obbA, obbB);
        if (boxDepth <= 0) continue;
        const geomA = localGeomById.get(pA.id);
        const geomB = localGeomById.get(pB.id);
        let depth: number;
        if (geomA && geomB) {
          _bvhPosA.set(pA.position[0], pA.position[1], pA.position[2]);
          _bvhQuatA.set(pA.quaternion[0], pA.quaternion[1], pA.quaternion[2], pA.quaternion[3]);
          _bvhPosB.set(pB.position[0], pB.position[1], pB.position[2]);
          _bvhQuatB.set(pB.quaternion[0], pB.quaternion[1], pB.quaternion[2], pB.quaternion[3]);
          depth = bvhGeometryPenetrationDepth(geomA, _bvhPosA, _bvhQuatA, geomB, _bvhPosB, _bvhQuatB);
        } else {
          const hasSubs = localSubBoxesById.has(pA.id) || localSubBoxesById.has(pB.id);
          depth = hasSubs ? subBoxesMaxDepth(getRestSubs(pA, obbA), getRestSubs(pB, obbB)) : boxDepth;
        }
        if (depth > 0.01) {
          restOverlaps.add(key);
          restOverlapDepths.set(key, depth);
        }
      }
    }
  }

  return {
    localHalfById,
    localCenterById,
    localSubBoxesById,
    localGeomById,
    localSymmetryAxesById,
    ignoredPartIds,
    matedPairs,
    restOverlaps,
    restOverlapDepths,
    restObbs,
    spatialGrid,
    restPartById,
    checkedRestOverlaps: checkRestOverlaps,
  };
}

type PoseUpdate = { id: string; position: Vec3; quaternion: Quat };

/** The part is still at its rest pose. */
function isUnmovedPose(u: PoseUpdate, context: CollisionContext): boolean {
  const restPart = context.restPartById?.get(u.id);
  if (!restPart) return false;
  const dx = Math.abs(u.position[0] - restPart.position[0]);
  const dy = Math.abs(u.position[1] - restPart.position[1]);
  const dz = Math.abs(u.position[2] - restPart.position[2]);
  const qDot = Math.abs(
    u.quaternion[0] * restPart.quaternion[0] +
      u.quaternion[1] * restPart.quaternion[1] +
      u.quaternion[2] * restPart.quaternion[2] +
      u.quaternion[3] * restPart.quaternion[3]
  );
  return dx < 1e-5 && dy < 1e-5 && dz < 1e-5 && qDot > 1 - 1e-6;
}

/** The part only turned about one of its own symmetry axes: its shape fills the same space. */
function spinsOnOwnSymmetryAxis(u: PoseUpdate, obb: OBB, context: CollisionContext): boolean {
  const symMask = context.localSymmetryAxesById?.get(u.id) ?? 0;
  const restPart = context.restPartById?.get(u.id);
  const restObb = context.restObbs.get(u.id);
  if (symMask === 0 || !restPart || !restObb) return false;
  const rq = restPart.quaternion;
  const qx = u.quaternion[0];
  const qy = u.quaternion[1];
  const qz = u.quaternion[2];
  const qw = u.quaternion[3];
  const rx = qw * -rq[0] + rq[3] * qx + (qy * -rq[2] - qz * -rq[1]);
  const ry = qw * -rq[1] + rq[3] * qy + (qz * -rq[0] - qx * -rq[2]);
  const rz = qw * -rq[2] + rq[3] * qz + (qx * -rq[1] - qy * -rq[0]);
  const vLenSq = rx * rx + ry * ry + rz * rz;
  if (vLenSq < 1e-10) return false;
  const vLen = Math.sqrt(vLenSq);
  const cx = obb.center.x - restObb.center.x;
  const cy = obb.center.y - restObb.center.y;
  const cz = obb.center.z - restObb.center.z;
  if (cx * cx + cy * cy + cz * cz <= 0.03 * 0.03) {
    for (let k = 0; k < 3; k++) {
      if ((symMask & (1 << k)) === 0) continue;
      const ax = restObb.axes[k];
      if (Math.abs(rx * ax.x + ry * ax.y + rz * ax.z) >= 0.999 * vLen) return true;
    }
  }
  const px = u.position[0] - restPart.position[0];
  const py = u.position[1] - restPart.position[1];
  const pz = u.position[2] - restPart.position[2];
  if (px * px + py * py + pz * pz <= 0.03 * 0.03) {
    for (let k = 0; k < 3; k++) {
      if ((symMask & (8 << k)) === 0) continue;
      const ax = restObb.axes[k];
      if (Math.abs(rx * ax.x + ry * ax.y + rz * ax.z) >= 0.999 * vLen) return true;
    }
  }
  return false;
}

/**
 * Whether a pose changes the space any part fills: false when every part is at rest or only
 * spins about its own symmetry axis (a wheel turning on its axle), so no collision can change.
 */
export function posesChangeOccupiedSpace(updates: PoseUpdate[], context: CollisionContext): boolean {
  for (const u of updates) {
    if (context.ignoredPartIds?.has(u.id) || isUnmovedPose(u, context)) continue;
    const half = context.localHalfById.get(u.id) ?? new THREE.Vector3(0.4, 0.4, 0.4);
    const obb = createOBB(u.position, u.quaternion, half, context.localCenterById.get(u.id));
    if (!spinsOnOwnSymmetryAxis(u, obb, context)) return true;
  }
  return false;
}

export function detectPoseCollisions(
  updates: Array<{ id: string; position: Vec3; quaternion: Quat }>,
  allParts: PartInstance[],
  context: CollisionContext,
  anchoredIds?: Set<string>,
  extraIgnoredPairs?: Set<string>,
  options?: { skipUnchanged?: boolean }
): CollisionResult {
  if (updates.length === 0) return { count: 0, collidingPartIds: new Set() };

  const skipUnchanged = options?.skipUnchanged ?? Boolean(context.checkedRestOverlaps);
  const skipAxisymmetricSpin = options?.skipUnchanged !== false;
  const movedIds = new Set<string>();
  const movedObbs: Array<{
    id: string;
    position: Vec3;
    quaternion: Quat;
    obb: OBB;
    subObbs: OBB[] | null;
  }> = [];

  for (const u of updates) {
    if (context.ignoredPartIds?.has(u.id)) continue;
    if (skipUnchanged && isUnmovedPose(u, context)) continue;
    const half = context.localHalfById.get(u.id) ?? new THREE.Vector3(0.4, 0.4, 0.4);
    const center = context.localCenterById.get(u.id);
    const obb = createOBB(u.position, u.quaternion, half, center);
    movedIds.add(u.id);
    if (skipAxisymmetricSpin && spinsOnOwnSymmetryAxis(u, obb, context)) continue;

    movedObbs.push({
      id: u.id,
      position: u.position,
      quaternion: u.quaternion,
      obb,
      subObbs: null,
    });
  }

  if (movedObbs.length === 0) return { count: 0, collidingPartIds: new Set() };

  const collidingPartIds = new Set<string>();
  const movingCollidingIds = new Set<string>();
  const obstacleCollidingIds = new Set<string>();
  const collidingPairs = new Set<string>();
  let count = 0;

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

  const testPair = (
    m: (typeof movedObbs)[number],
    p: PartInstance,
    staticObb: OBB
  ) => {
    const key = pairKey(m.id, p.id);
    if (context.matedPairs.has(key) || extraIgnoredPairs?.has(key)) {
      return;
    }
    const boxDepth = obbPenetrationDepth(m.obb, staticObb);
    if (boxDepth <= 0) return;

    const geomM = context.localGeomById?.get(m.id);
    const geomP = context.localGeomById?.get(p.id);
    const isRestOverlap = context.restOverlaps.has(key);

    if (geomM && geomP) {
      const restDepth = isRestOverlap ? (context.restOverlapDepths.get(key) ?? Infinity) : 0;
      if (isRestOverlap && restDepth === Infinity) return;
      const threshold = restDepth + BVH_PENETRATION_TOLERANCE;
      _bvhPosA.set(m.position[0], m.position[1], m.position[2]);
      _bvhQuatA.set(m.quaternion[0], m.quaternion[1], m.quaternion[2], m.quaternion[3]);
      _bvhPosB.set(p.position[0], p.position[1], p.position[2]);
      _bvhQuatB.set(p.quaternion[0], p.quaternion[1], p.quaternion[2], p.quaternion[3]);
      const curDepth = bvhGeometryPenetrationDepth(
        geomM,
        _bvhPosA,
        _bvhQuatA,
        geomP,
        _bvhPosB,
        _bvhQuatB,
        threshold,
      );
      if (curDepth <= threshold) return;
    } else {
      const subsM = context.localSubBoxesById.get(m.id);
      const hasSubs = Boolean(subsM && subsM.length > 0) || context.localSubBoxesById.has(p.id);
      let curDepth = boxDepth;
      if (hasSubs) {
        if (!m.subObbs) {
          m.subObbs =
            subsM && subsM.length > 0 ? transformSubBoxes(m.position, m.quaternion, subsM) : [m.obb];
        }
        curDepth = subBoxesMaxDepth(m.subObbs, getStaticSubs(p, staticObb));
        if (curDepth <= 0) return;
      }

      // Only suppress a rest-overlapping pair if its penetration depth has not grown during motion
      if (isRestOverlap) {
        const restDepth = context.restOverlapDepths.get(key) ?? Infinity;
        if (curDepth <= restDepth + 0.04) return;
      }
    }

    count++;
    collidingPartIds.add(m.id);
    collidingPartIds.add(p.id);
    movingCollidingIds.add(m.id);
    obstacleCollidingIds.add(p.id);
    collidingPairs.add(key);
  };

  if (context.spatialGrid && context.restPartById) {
    const candidateIds = new Set<string>();
    for (const m of movedObbs) {
      querySpatialGrid(context.spatialGrid, m.obb, candidateIds);
      for (const staticId of candidateIds) {
        if (movedIds.has(staticId)) continue;
        if (anchoredIds && !anchoredIds.has(staticId)) continue;
        const p = context.restPartById.get(staticId);
        const staticObb = context.restObbs.get(staticId);
        if (!p || !staticObb) continue;
        testPair(m, p, staticObb);
      }
    }
  } else {
    for (const p of allParts) {
      if (movedIds.has(p.id)) continue;
      if (anchoredIds && !anchoredIds.has(p.id)) continue;
      const staticObb = context.restObbs.get(p.id);
      if (!staticObb) continue;
      for (const m of movedObbs) {
        testPair(m, p, staticObb);
      }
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
  maxScanRad = Math.PI,
  isFeasible?: (angleRad: number) => boolean
): MotionLimits {
  // Record any pairs for this mode that already overlap at rest (0 rad) so deferred
  // checkRestOverlaps: false or sibling-DOF checks never lock a mechanism at 0°..0°.
  const baselineRes = detectPoseCollisions(
    evaluateUpdates(0),
    allParts,
    context,
    anchoredIds,
    undefined,
    { skipUnchanged: false }
  ) as CollisionResult & {
    collidingPairs?: Set<string>;
  };
  const baselineOverlaps = baselineRes.collidingPairs;

  const isFree = (rad: number): boolean => {
    const updates = evaluateUpdates(rad);
    if (isFeasible && !isFeasible(rad)) return false;
    return detectPoseCollisions(updates, allParts, context, anchoredIds, baselineOverlaps).count === 0;
  };

  const scanDirection = (sign: 1 | -1): { limit: number; bounded: boolean } => {
    const steps = Math.min(36, Math.max(12, Math.round((maxScanRad / Math.PI) * 12)));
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
  const baselineRes = detectPoseCollisions(
    evaluateUpdates(0),
    allParts,
    context,
    anchoredIds,
    undefined,
    { skipUnchanged: false }
  );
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

const geometryToothPhaseCache = new WeakMap<THREE.BufferGeometry, Map<string, number>>();

function wrapAngleNegPiToPi(rad: number): number {
  let a = (rad + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}

function wrapSignedPeriod(value: number, period: number): number {
  let v = (value + period * 0.5) % period;
  if (v < 0) v += period;
  return v - period * 0.5;
}

const WORM_THREAD_PITCH_STUDS = 0.4;

function orthonormalBasisPerpTo(axis: THREE.Vector3): { u0: THREE.Vector3; v0: THREE.Vector3 } {
  const ax = axis.clone().normalize();
  const ref = Math.abs(ax.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
  const v0 = new THREE.Vector3().crossVectors(ax, ref).normalize();
  const u0 = new THREE.Vector3().crossVectors(v0, ax).normalize();
  return { u0, v0 };
}

function extractGearToothLocalVector(
  part: PartInstance,
  localOrigin: Vec3,
  localAxis: Vec3,
  teeth: number
): THREE.Vector3 {
  const ax = new THREE.Vector3(...localAxis).normalize();
  const { u0, v0 } = orthonormalBasisPerpTo(ax);

  const def = getPartDefinition(part.partId);
  const geom =
    def?.geometrySpec.kind === 'ldraw' ? getCachedLDrawGeometry(def.geometrySpec.ldrawId) : null;
  if (!geom || teeth < 4) return u0;

  const key = `${ax.x.toFixed(2)},${ax.y.toFixed(2)},${ax.z.toFixed(2)}:${teeth}`;
  let perMap = geometryToothPhaseCache.get(geom);
  if (!perMap) {
    perMap = new Map<string, number>();
    geometryToothPhaseCache.set(geom, perMap);
  }
  let phi0 = perMap.get(key);
  if (phi0 === undefined) {
    const pos = geom.attributes.position;
    let maxR = 0;
    const ptsU: number[] = [];
    const ptsV: number[] = [];
    const ptsR: number[] = [];
    for (let i = 0; i < pos.count; i++) {
      const dx = pos.getX(i) - localOrigin[0];
      const dy = pos.getY(i) - localOrigin[1];
      const dz = pos.getZ(i) - localOrigin[2];
      const pz = dx * ax.x + dy * ax.y + dz * ax.z;
      if (Math.abs(pz) > 0.65) continue;
      const pu = dx * u0.x + dy * u0.y + dz * u0.z;
      const pv = dx * v0.x + dy * v0.y + dz * v0.z;
      const r = Math.hypot(pu, pv);
      if (r > maxR) maxR = r;
      ptsU.push(pu);
      ptsV.push(pv);
      ptsR.push(r);
    }

    phi0 = 0;
    if (maxR > 0.25) {
      const rTipCut = maxR * 0.92;
      let cTip = 0;
      let sTip = 0;
      let tipCount = 0;
      for (let i = 0; i < ptsR.length; i++) {
        if (ptsR[i] < rTipCut) continue;
        const theta = teeth * Math.atan2(ptsV[i], ptsU[i]);
        cTip += Math.cos(theta);
        sTip += Math.sin(theta);
        tipCount++;
      }
      if (tipCount > 0 && Math.hypot(cTip, sTip) > 1e-4) {
        phi0 = Math.atan2(sTip, cTip) / teeth;
      }
    }
    perMap.set(key, phi0);
  }

  return u0
    .clone()
    .multiplyScalar(Math.cos(phi0))
    .addScaledVector(v0, Math.sin(phi0))
    .normalize();
}

function signedAngleAroundAxis(
  from: THREE.Vector3,
  to: THREE.Vector3,
  axis: THREE.Vector3,
  crossScratch = new THREE.Vector3()
): number {
  crossScratch.crossVectors(from, to);
  return Math.atan2(axis.dot(crossScratch), from.dot(to));
}

/**
 * Aligns meshing gear tooth phases (`parallel`, `perpendicular` bevel, and `worm` screw meshes)
 * while rigidly co-rotating each gear's entire coaxial shaft cluster (`axle_shaft <-> axle_bore`
 * prismatic mates) around its shaft axis so gears and cross axles never intersect geometrically.
 */
export function autoAlignGearPhases(
  parts: PartInstance[],
  mates?: Mate[]
): { parts: PartInstance[]; alignedCount: number } {
  const resolvedMates = mates && mates.length > 0 ? mates : detectSceneMatesCached(parts).mates;
  const alignableGearMates = resolvedMates.filter(
    (m) =>
      m.joint === 'gear' &&
      (m.gear?.kind === 'parallel' || m.gear?.kind === 'perpendicular' || m.gear?.kind === 'worm')
  );
  if (alignableGearMates.length === 0) {
    return { parts, alignedCount: 0 };
  }

  const working = parts.map((p) => ({
    ...p,
    position: [...p.position] as Vec3,
    quaternion: [...p.quaternion] as Quat,
  }));
  const indexById = new Map<string, number>();
  for (let i = 0; i < working.length; i++) indexById.set(working[i].id, i);

  // Group rigidly coupled shaft members via non-sliding prismatic mates (axle_shaft <-> axle_bore)
  const prismaticAdj = new Map<string, string[]>();
  for (const m of resolvedMates) {
    if (m.joint !== 'prismatic' || m.freeSlide) continue;
    (prismaticAdj.get(m.partAId) ?? (prismaticAdj.set(m.partAId, []), prismaticAdj.get(m.partAId)!)).push(m.partBId);
    (prismaticAdj.get(m.partBId) ?? (prismaticAdj.set(m.partBId, []), prismaticAdj.get(m.partBId)!)).push(m.partAId);
  }

  const clusterIdByPart = new Map<string, number>();
  const clusterMembers = new Map<number, string[]>();
  const clusterSets = new Map<number, Set<string>>();
  let nextCid = 0;
  for (const p of working) {
    if (clusterIdByPart.has(p.id)) continue;
    const cid = nextCid++;
    const members: string[] = [];
    const queue = [p.id];
    clusterIdByPart.set(p.id, cid);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      members.push(cur);
      for (const nb of prismaticAdj.get(cur) ?? []) {
        if (!clusterIdByPart.has(nb)) {
          clusterIdByPart.set(nb, cid);
          queue.push(nb);
        }
      }
    }
    clusterMembers.set(cid, members);
    clusterSets.set(cid, new Set(members));
  }

  const isClusterRotatableAbout = (cid: number, pivot: THREE.Vector3, axis: THREE.Vector3): boolean => {
    const members = clusterMembers.get(cid);
    const memberSet = clusterSets.get(cid);
    if (!members || !memberSet) return false;
    for (const id of members) {
      const idx = indexById.get(id);
      if (idx === undefined || working[idx].mechanical?.fixed) return false;
    }
    for (const m of resolvedMates) {
      if (m.joint === 'gear') continue;
      const inA = memberSet.has(m.partAId);
      const inB = memberSet.has(m.partBId);
      if (inA === inB) continue;
      if (!m.axis || !m.point) return false;
      const dot = m.axis[0] * axis.x + m.axis[1] * axis.y + m.axis[2] * axis.z;
      if (Math.abs(dot) <= 0.98) return false;
      const dx = m.point[0] - pivot.x;
      const dy = m.point[1] - pivot.y;
      const dz = m.point[2] - pivot.z;
      const axial = dx * axis.x + dy * axis.y + dz * axis.z;
      const radialSq = Math.max(0, dx * dx + dy * dy + dz * dz - axial * axial);
      if (radialSq > 0.15 * 0.15) return false;
    }
    return true;
  };

  const rotateCluster = (cid: number, pivot: THREE.Vector3, axis: THREE.Vector3, deltaRad: number) => {
    const members = clusterMembers.get(cid);
    if (!members) return;
    const qDelta = new THREE.Quaternion().setFromAxisAngle(axis, deltaRad);
    const tmpPos = new THREE.Vector3();
    const tmpQuat = new THREE.Quaternion();
    for (const id of members) {
      const idx = indexById.get(id);
      if (idx === undefined) continue;
      const p = working[idx];
      tmpPos.set(...p.position).sub(pivot).applyQuaternion(qDelta).add(pivot);
      tmpQuat.set(...p.quaternion).premultiply(qDelta).normalize();
      working[idx] = {
        ...p,
        position: [tmpPos.x, tmpPos.y, tmpPos.z],
        quaternion: [tmpQuat.x, tmpQuat.y, tmpQuat.z, tmpQuat.w],
      };
    }
  };

  const gearEdgesByPart = new Map<string, Mate[]>();
  for (const m of alignableGearMates) {
    (gearEdgesByPart.get(m.partAId) ?? (gearEdgesByPart.set(m.partAId, []), gearEdgesByPart.get(m.partAId)!)).push(m);
    (gearEdgesByPart.get(m.partBId) ?? (gearEdgesByPart.set(m.partBId, []), gearEdgesByPart.get(m.partBId)!)).push(m);
  }

  // BFS from anchored / unrotatable gear clusters first so movable shafts adapt to fixed shafts
  const visitedGearMates = new Set<Mate>();
  const lockedClusters = new Set<number>();
  const seedParts = Array.from(gearEdgesByPart.keys()).sort((idA, idB) => {
    const fxA = working[indexById.get(idA)!]?.mechanical?.fixed ? 0 : 1;
    const fxB = working[indexById.get(idB)!]?.mechanical?.fixed ? 0 : 1;
    return fxA - fxB;
  });

  let alignedCount = 0;
  const crossTmp = new THREE.Vector3();

  for (const seed of seedParts) {
    const queue = [seed];
    const seedCid = clusterIdByPart.get(seed)!;
    if (!lockedClusters.has(seedCid)) lockedClusters.add(seedCid);

    while (queue.length > 0) {
      const curId = queue.shift()!;
      for (const m of gearEdgesByPart.get(curId) ?? []) {
        if (visitedGearMates.has(m)) continue;
        visitedGearMates.add(m);

        const partAId = curId;
        const partBId = m.partAId === curId ? m.partBId : m.partAId;
        const idxA = indexById.get(partAId);
        const idxB = indexById.get(partBId);
        if (idxA === undefined || idxB === undefined) continue;

        const pA = working[idxA];
        const pB = working[idxB];
        const connAId = m.partAId === curId ? m.connectorAId : m.connectorBId;
        const connBId = m.partAId === curId ? m.connectorBId : m.connectorAId;
        const connsA = getPartLocalConnectors(pA);
        const connsB = getPartLocalConnectors(pB);
        const cA =
          connsA.find((c) => c.id === connAId && c.kind === 'gear') ??
          connsA.find((c) => c.kind === 'gear');
        const cB =
          connsB.find((c) => c.id === connBId && c.kind === 'gear') ??
          connsB.find((c) => c.kind === 'gear');
        if (!cA?.gear || !cB?.gear) continue;

        const qA = new THREE.Quaternion(...pA.quaternion);
        const qB = new THREE.Quaternion(...pB.quaternion);
        const centerA = new THREE.Vector3(...cA.origin).applyQuaternion(qA).add(new THREE.Vector3(...pA.position));
        const centerB = new THREE.Vector3(...cB.origin).applyQuaternion(qB).add(new THREE.Vector3(...pB.position));
        const uAxisA = new THREE.Vector3(...cA.axis).applyQuaternion(qA).normalize();
        const uAxisB = new THREE.Vector3(...cB.axis).applyQuaternion(qB).normalize();
        const cidA = clusterIdByPart.get(partAId)!;
        const cidB = clusterIdByPart.get(partBId)!;

        if (m.gear?.kind === 'worm') {
          const wormOnA = cA.gear.type === 'worm';
          const pWheel = wormOnA ? pB : pA;
          const cWheel = wormOnA ? cB : cA;
          const qWorm = wormOnA ? qA : qB;
          const qWheel = wormOnA ? qB : qA;
          const wormPos = wormOnA ? centerA : centerB;
          const wheelPos = wormOnA ? centerB : centerA;
          const wormAxis = wormOnA ? uAxisA : uAxisB;
          const wheelAxis = wormOnA ? uAxisB : uAxisA;
          const cidWorm = wormOnA ? cidA : cidB;
          const cidWheel = wormOnA ? cidB : cidA;
          const teethWheel = cWheel.gear!.teeth;
          const pitchRadius = cWheel.gear!.pitchRadius || teethWheel / 16;

          const toWheel = wheelPos.clone().sub(wormPos);
          toWheel.addScaledVector(wormAxis, -toWheel.dot(wormAxis));
          if (toWheel.lengthSq() >= 1e-6 && teethWheel >= 4) {
            toWheel.normalize();
            const toWorm = toWheel.clone().negate();
            const localToWheel = toWheel.clone().applyQuaternion(qWorm.clone().invert());
            const thetaContact = Math.atan2(localToWheel.y, localToWheel.x);
            const zOnWorm = wheelPos.clone().sub(wormPos).dot(wormAxis);
            const zValley = (WORM_THREAD_PITCH_STUDS / (2 * Math.PI)) * thetaContact - 0.05;
            const dzValley = wrapSignedPeriod(zValley - zOnWorm, WORM_THREAD_PITCH_STUDS);

            const localToothWheel = extractGearToothLocalVector(pWheel, cWheel.origin, cWheel.axis, teethWheel);
            const worldToothWheel = localToothWheel.applyQuaternion(qWheel);
            worldToothWheel.addScaledVector(wheelAxis, -worldToothWheel.dot(wheelAxis)).normalize();

            const eTarget = toWorm.clone().multiplyScalar(pitchRadius).addScaledVector(wormAxis, dzValley).normalize();
            const period = (2 * Math.PI) / teethWheel;
            const angErr = wrapSignedPeriod(
              signedAngleAroundAxis(worldToothWheel, eTarget, wheelAxis, crossTmp),
              period
            );

            if (Math.abs(angErr) > 0.03) {
              if (!lockedClusters.has(cidWheel) && isClusterRotatableAbout(cidWheel, wheelPos, wheelAxis)) {
                rotateCluster(cidWheel, wheelPos, wheelAxis, angErr);
                alignedCount++;
              } else if (!lockedClusters.has(cidWorm) && isClusterRotatableAbout(cidWorm, wormPos, wormAxis)) {
                const angTooth = wrapSignedPeriod(
                  signedAngleAroundAxis(toWorm, worldToothWheel, wheelAxis, crossTmp),
                  period
                );
                const zToothOffset = toWorm
                  .clone()
                  .applyAxisAngle(wheelAxis, angTooth)
                  .multiplyScalar(pitchRadius)
                  .dot(wormAxis);
                const shiftZ = wrapSignedPeriod(zOnWorm + zToothOffset - zValley, WORM_THREAD_PITCH_STUDS);
                const deltaWorm = -((2 * Math.PI) / WORM_THREAD_PITCH_STUDS) * shiftZ;
                if (Math.abs(deltaWorm) > 0.04) {
                  rotateCluster(cidWorm, wormPos, wormAxis, deltaWorm);
                  alignedCount++;
                }
              }
            }
          }
          lockedClusters.add(cidA);
          lockedClusters.add(cidB);
          for (const nbId of clusterMembers.get(cidB) ?? [partBId]) {
            if (gearEdgesByPart.has(nbId)) queue.push(nbId);
          }
          continue;
        }

        const isPerp = m.gear?.kind === 'perpendicular';
        const teethA = cA.gear.teeth;
        const teethB = cB.gear.teeth;
        const eA = centerB.clone().sub(centerA);
        eA.addScaledVector(uAxisA, -eA.dot(uAxisA));
        if (eA.lengthSq() < 1e-6) continue;
        eA.normalize();

        let axisB = uAxisA;
        let eB: THREE.Vector3;
        if (isPerp) {
          axisB = uAxisB;
          eB = centerA.clone().sub(centerB);
          eB.addScaledVector(axisB, -eB.dot(axisB));
          if (eB.lengthSq() < 1e-6) continue;
          eB.normalize();
        } else {
          eB = eA.clone().negate();
        }

        const localToothA = extractGearToothLocalVector(pA, cA.origin, cA.axis, teethA);
        const localToothB = extractGearToothLocalVector(pB, cB.origin, cB.axis, teethB);
        const worldToothA = localToothA.applyQuaternion(qA);
        worldToothA.addScaledVector(uAxisA, -worldToothA.dot(uAxisA)).normalize();
        const worldToothB = localToothB.applyQuaternion(qB);
        worldToothB.addScaledVector(axisB, -worldToothB.dot(axisB)).normalize();

        const angA = signedAngleAroundAxis(worldToothA, eA, uAxisA, crossTmp);
        const angB = signedAngleAroundAxis(worldToothB, eB, axisB, crossTmp);
        const phaseA = teethA * angA;
        const phaseB = teethB * angB;
        const errPhase = wrapAngleNegPiToPi(phaseA + phaseB - Math.PI);

        if (Math.abs(errPhase) > 0.08) {
          if (!lockedClusters.has(cidB) && isClusterRotatableAbout(cidB, centerB, axisB)) {
            rotateCluster(cidB, centerB, axisB, errPhase / teethB);
            alignedCount++;
          } else if (!lockedClusters.has(cidA) && isClusterRotatableAbout(cidA, centerA, uAxisA)) {
            rotateCluster(cidA, centerA, uAxisA, errPhase / teethA);
            alignedCount++;
          }
        }
        lockedClusters.add(cidA);
        lockedClusters.add(cidB);
        for (const nbId of clusterMembers.get(cidB) ?? [partBId]) {
          if (gearEdgesByPart.has(nbId)) queue.push(nbId);
        }
      }
    }
  }

  return { parts: working, alignedCount };
}

/**
 * Attempts to resolve non-mated overlaps by first aligning meshing gear+axle phases
 * and then snapping nearby misaligned connectors into coaxial/ball engagement.
 */
export function autoResolvePartOverlaps(
  parts: PartInstance[],
  mates: Mate[] = []
): { parts: PartInstance[]; resolvedCount: number } {
  const phased = autoAlignGearPhases(parts, mates.length > 0 ? mates : undefined);
  const working = phased.parts.map((p) => ({
    ...p,
    position: [...p.position] as Vec3,
    quaternion: [...p.quaternion] as Quat,
  }));
  const activeMates = mates.length > 0 ? mates : detectSceneMatesCached(working).mates;
  let resolvedCount = phased.alignedCount;
  const matedCountByPart = new Map<string, number>();
  for (const m of activeMates) {
    matedCountByPart.set(m.partAId, (matedCountByPart.get(m.partAId) ?? 0) + 1);
    matedCountByPart.set(m.partBId, (matedCountByPart.get(m.partBId) ?? 0) + 1);
  }

  for (let pass = 0; pass < 3; pass++) {
    const ctx = buildCollisionContext(working, activeMates);
    if (ctx.restOverlaps.size === 0) break;

    const misaligned = findMisalignedConnectors(working, activeMates);
    if (misaligned.length === 0) break;

    let movedThisPass = false;
    for (const mc of misaligned) {
      const key = pairKey(mc.partAId, mc.partBId);
      if (!ctx.restOverlaps.has(key)) continue;

      const idxA = working.findIndex((p) => p.id === mc.partAId);
      const idxB = working.findIndex((p) => p.id === mc.partBId);
      if (idxA < 0 || idxB < 0) continue;

      const pA = working[idxA];
      const pB = working[idxB];
      const fixedA = Boolean(pA.mechanical?.fixed);
      const fixedB = Boolean(pB.mechanical?.fixed);
      if (fixedA && fixedB) continue;

      // Prefer shifting an unmated / lighter movable side along the exact connector offset
      const degA = matedCountByPart.get(pA.id) ?? 0;
      const degB = matedCountByPart.get(pB.id) ?? 0;
      const moveA = !fixedA && (fixedB || degA <= degB);
      const moveIdx = moveA ? idxA : idxB;
      const sign = moveA ? 1 : -1;
      const moving = working[moveIdx];
      const other = working[moveA ? idxB : idxA];

      const candPos: Vec3 = [
        moving.position[0] + mc.deltaA[0] * sign,
        moving.position[1] + mc.deltaA[1] * sign,
        moving.position[2] + mc.deltaA[2] * sign,
      ];
      const halfM = ctx.localHalfById.get(moving.id)!;
      const centerM = ctx.localCenterById.get(moving.id);
      const candObb = createOBB(candPos, moving.quaternion, halfM, centerM);
      const otherObb = ctx.restObbs.get(other.id)!;
      const oldDepth = ctx.restOverlapDepths.get(key) ?? 0;
      const subsM = ctx.localSubBoxesById.get(moving.id);
      const subsO = ctx.localSubBoxesById.get(other.id);
      const geomM = ctx.localGeomById?.get(moving.id);
      const geomO = ctx.localGeomById?.get(other.id);
      let newDepth = obbPenetrationDepth(candObb, otherObb);
      if (newDepth > 0 && geomM && geomO) {
        _bvhPosA.set(candPos[0], candPos[1], candPos[2]);
        _bvhQuatA.set(moving.quaternion[0], moving.quaternion[1], moving.quaternion[2], moving.quaternion[3]);
        _bvhPosB.set(other.position[0], other.position[1], other.position[2]);
        _bvhQuatB.set(other.quaternion[0], other.quaternion[1], other.quaternion[2], other.quaternion[3]);
        newDepth = bvhGeometryPenetrationDepth(geomM, _bvhPosA, _bvhQuatA, geomO, _bvhPosB, _bvhQuatB);
      } else if (newDepth > 0 && ((subsM && subsM.length > 0) || (subsO && subsO.length > 0))) {
        const listM = subsM && subsM.length > 0 ? transformSubBoxes(candPos, moving.quaternion, subsM) : [candObb];
        const listO = subsO && subsO.length > 0 ? transformSubBoxes(other.position, other.quaternion, subsO) : [otherObb];
        newDepth = subBoxesMaxDepth(listM, listO);
      }

      // Accept only if aligning the connector resolves or substantially reduces the overlap
      if (newDepth <= 0.01 || newDepth < oldDepth - 0.01) {
        working[moveIdx] = { ...moving, position: candPos };
        movedThisPass = true;
        resolvedCount++;
      }
    }
    if (!movedThisPass) break;
  }

  return { parts: working, resolvedCount };
}

/** Largest centre-distance error (studs) of a perpendicular bevel pair that is seated at load. */
const BEVEL_SEAT_MAX_ERROR = 0.2;
const BEVEL_SEAT_MIN_ERROR = 0.03;

/**
 * Perpendicular bevel gears that almost mesh (a CAD placement slid a little along the axle):
 * the gear sitting off its seat slides along its own axle until its centre lies at the bevel
 * mesh radius from the partner's axis (12T 6589: 0.5, 0.75 or 1 stud), so the teeth engage
 * instead of cutting through each other.
 */
export function seatNearMissBevelGears(parts: PartInstance[]): { parts: PartInstance[]; seatedCount: number } {
  type G = { idx: number; o: THREE.Vector3; a: THREE.Vector3; teeth: number; pitch: number; type: string };
  const gears: G[] = [];
  parts.forEach((p, idx) => {
    const cs = getPartLocalConnectors(p);
    const g = cs.find((c) => c.kind === 'gear' && c.gear && (c.gear.type === 'bevel' || c.gear.type === 'double_bevel'));
    if (!g?.gear || !cs.some((c) => c.kind === 'axle_bore')) return;
    const q = new THREE.Quaternion(...p.quaternion);
    gears.push({
      idx,
      o: new THREE.Vector3(...g.origin).applyQuaternion(q).add(new THREE.Vector3(...p.position)),
      a: new THREE.Vector3(...g.axis).applyQuaternion(q).normalize(),
      teeth: g.gear.teeth,
      pitch: g.gear.pitchRadius,
      type: g.gear.type,
    });
  });
  if (gears.length < 2) return { parts, seatedCount: 0 };
  const radiiOf = (g: G): number[] => {
    const inner = (g.teeth - 4) / 16;
    return g.type === 'bevel' ? [inner, g.pitch, inner + 0.5] : [inner, inner + 0.5];
  };
  // Signed position of a gear centre along its own axis from the point where the axes cross
  const offsetFromApex = (g: G, other: G) => {
    const n = new THREE.Vector3().crossVectors(g.a, other.a);
    if (n.lengthSq() < 0.99) return null;
    const d = other.o.clone().sub(g.o);
    if (Math.abs(d.dot(n.normalize())) > 0.05) return null;
    // apex on g's axis: the point closest to other's axis
    const t = d.dot(g.a);
    return -t; // g.o = apex + g.a * (-t)
  };
  const nearest = (value: number, options: number[]) =>
    options.reduce((best, r) => (Math.abs(Math.abs(value) - r) < Math.abs(Math.abs(value) - best) ? r : best), options[0]);

  const working = parts.slice();
  let seatedCount = 0;
  const moved = new Set<number>();
  for (let i = 0; i < gears.length; i++) {
    for (let j = 0; j < gears.length; j++) {
      if (i === j) continue;
      const g = gears[i];
      const other = gears[j];
      if (moved.has(g.idx) || Math.abs(g.a.dot(other.a)) > 0.035) continue;
      const sG = offsetFromApex(g, other);
      const sO = offsetFromApex(other, g);
      if (sG === null || sO === null) continue;
      // The partner must already sit on its seat; this gear is the one that is off
      const errO = Math.abs(Math.abs(sO) - nearest(sO, radiiOf(g)));
      const target = nearest(sG, radiiOf(other));
      const errG = Math.abs(sG) - target;
      if (errO > BEVEL_SEAT_MIN_ERROR) continue;
      if (Math.abs(errG) <= BEVEL_SEAT_MIN_ERROR || Math.abs(errG) > BEVEL_SEAT_MAX_ERROR) continue;
      const shift = g.a.clone().multiplyScalar(-Math.sign(sG) * errG);
      const p = working[g.idx];
      working[g.idx] = {
        ...p,
        position: [p.position[0] + shift.x, p.position[1] + shift.y, p.position[2] + shift.z] as Vec3,
      };
      g.o.add(shift);
      moved.add(g.idx);
      seatedCount++;
    }
  }
  return { parts: seatedCount > 0 ? working : parts, seatedCount };
}

/**
 * A part held by a single stud (a round 1x1 plate, a lamp 6141, a cone) that was saved just off
 * a Technic hole: its stud on the hole's axis but short of the mouth, or a hair beside the axis.
 * Slides it onto the hole's mouth, where addSeatedPointPairs counts it as seated. Parts already
 * seated or holding anything else are left where they are.
 */
export function seatNearMissStudsInHoles(parts: PartInstance[]): { parts: PartInstance[]; seatedCount: number } {
  const seatedPairs = new Set<string>();
  addSeatedPointPairs(parts, seatedPairs);
  const seatedIds = new Set<string>();
  for (const key of seatedPairs) for (const id of key.split('|')) seatedIds.add(id);

  const points = new Map(parts.map((p) => [p.id, getWorldConnectionPoints(p)]));
  const occupied = (target: THREE.Vector3, exceptId: string): boolean =>
    parts.some(
      (q) =>
        q.id !== exceptId &&
        (points.get(q.id) ?? []).some(
          (w) => (w.point.kind === 'stud' || w.point.kind === 'pin_male') && w.worldPos.distanceTo(target) < 0.15
        )
    );

  let seatedCount = 0;
  const out = parts.map((p) => {
    if (seatedIds.has(p.id)) return p;
    const own = points.get(p.id) ?? [];
    const studs = own.filter((w) => w.point.kind === 'stud');
    if (studs.length !== 1) return p;
    if (own.some((w) => w.point.kind === 'pin_male' || w.point.kind === 'axle_shaft' || w.point.kind === 'pin_hole'))
      return p;
    const stud = studs[0];
    const d = stud.worldAxis.clone().normalize();
    let best: { move: THREE.Vector3; cost: number } | null = null;
    for (const q of parts) {
      if (q.id === p.id) continue;
      for (const h of points.get(q.id) ?? []) {
        if (h.point.kind !== 'pin_hole' || h.point.id.includes('@')) continue;
        if (Math.abs(h.worldAxis.dot(d)) < 0.98) continue;
        const rel = h.worldPos.clone().sub(stud.worldPos);
        const along = rel.dot(d);
        const perp = rel.clone().addScaledVector(d, -along).length();
        const depth = 0.5 * Math.min(1, h.point.segmentLength ?? 1);
        // the hole lies ahead of the stud, from just inside the mouth to 1.5 studs short of it
        if (perp > 0.2 || along < depth - 0.3 || along > depth + 1.5) continue;
        const target = h.worldPos.clone().addScaledVector(d, -depth);
        if (occupied(target, p.id)) continue;
        const move = target.clone().sub(stud.worldPos);
        const cost = move.length();
        if (!best || cost < best.cost) best = { move, cost };
      }
    }
    if (!best || best.cost < 1e-4) return p;
    seatedCount++;
    const [x, y, z] = p.position;
    return { ...p, position: [x + best.move.x, y + best.move.y, z + best.move.z] as Vec3 };
  });
  return { parts: out, seatedCount };
}
