import * as THREE from 'three';
import { CENTER, MeshBVH } from 'three-mesh-bvh';

/**
 * 1 LDU = 0.05 studs. Real LEGO technic/System seams routinely touch or graze
 * by up to 1 LDU (snap tolerances, chamfered edges, axle collars). Penetration
 * depths at or below this threshold are treated as clear contact, not blocking
 * collisions.
 */
export const BVH_PENETRATION_TOLERANCE = 0.05;

const TRI_EPS = 1e-5;
const PARALLEL_COS_LIMIT = 1 - 1e-6;

const bvhCache = new WeakMap<THREE.BufferGeometry, MeshBVH | null>();

// Pre-allocated scratch vectors to avoid GC pressure inside hot bvhcast loops.
const _e1 = new THREE.Vector3();
const _e2 = new THREE.Vector3();
const _n1 = new THREE.Vector3();
const _n2 = new THREE.Vector3();
const _diff = new THREE.Vector3();
const _lineDir = new THREE.Vector3();

const _invMatA = new THREE.Matrix4();
const _matA = new THREE.Matrix4();
const _matB = new THREE.Matrix4();
const _matBToA = new THREE.Matrix4();
const _unitScale = new THREE.Vector3(1, 1, 1);

/**
 * Lazily build and cache a MeshBVH for a BufferGeometry without mutating the
 * source geometry's index buffer or material groups.
 */
export function getOrBuildMeshBVH(geom: THREE.BufferGeometry): MeshBVH | null {
  if (bvhCache.has(geom)) {
    return bvhCache.get(geom) ?? null;
  }

  const posAttr = geom.getAttribute('position');
  if (!posAttr || posAttr.count < 3) {
    bvhCache.set(geom, null);
    return null;
  }

  const triCount = geom.index ? Math.floor(geom.index.count / 3) : Math.floor(posAttr.count / 3);
  if (triCount < 1) {
    bvhCache.set(geom, null);
    return null;
  }

  try {
    // MeshBVH reorders geometry.index in place; clone the index buffer so shared
    // render geometries and multi-material groups remain completely untouched.
    const isolated = new THREE.BufferGeometry();
    isolated.setAttribute('position', posAttr);
    if (geom.index) {
      isolated.setIndex(geom.index.clone());
    }
    const bvh = new MeshBVH(isolated, {
      strategy: CENTER,
      maxLeafTris: 10,
      setBoundingBox: false,
    });
    bvhCache.set(geom, bvh);
    return bvh;
  } catch {
    bvhCache.set(geom, null);
    return null;
  }
}

function projectEdgeInterval(
  v0: THREE.Vector3,
  d0: number,
  v1: THREE.Vector3,
  d1: number,
  v2: THREE.Vector3,
  d2: number,
  dir: THREE.Vector3,
): [number, number] | null {
  const p0 = dir.dot(v0);
  const p1 = dir.dot(v1);
  const p2 = dir.dot(v2);

  let minT = Infinity;
  let maxT = -Infinity;
  let count = 0;

  const addCrossing = (pa: number, da: number, pb: number, db: number) => {
    if ((da > 0 && db > 0) || (da < 0 && db < 0)) return;
    if (da === db) {
      if (da === 0) {
        if (pa < minT) minT = pa;
        if (pa > maxT) maxT = pa;
        if (pb < minT) minT = pb;
        if (pb > maxT) maxT = pb;
        count += 2;
      }
      return;
    }
    const t = da / (da - db);
    const pt = pa + (pb - pa) * t;
    if (pt < minT) minT = pt;
    if (pt > maxT) maxT = pt;
    count++;
  };

  addCrossing(p0, d0, p1, d1);
  addCrossing(p1, d1, p2, d2);
  addCrossing(p2, d2, p0, d0);

  return count > 0 ? [minT, maxT] : null;
}

/**
 * Compute triangle-triangle strict crossing penetration depth using Möller plane
 * distance checks + 1D intersection-line interval overlap.
 *
 * Returns 0 when triangles do not cross, are coplanar, or merely kiss along an
 * edge or vertex without straddling both planes' interiors.
 */
export function trianglePairPenetrationDepth(t1: THREE.Triangle, t2: THREE.Triangle): number {
  const a1 = t1.a;
  const b1 = t1.b;
  const c1 = t1.c;
  const a2 = t2.a;
  const b2 = t2.b;
  const c2 = t2.c;

  _e1.subVectors(b1, a1);
  _e2.subVectors(c1, a1);
  _n1.crossVectors(_e1, _e2);
  const lenSq1 = _n1.lengthSq();
  if (lenSq1 < 1e-14) return 0;
  _n1.multiplyScalar(1 / Math.sqrt(lenSq1));

  const du0 = _n1.dot(_diff.subVectors(a2, a1));
  const du1 = _n1.dot(_diff.subVectors(b2, a1));
  const du2 = _n1.dot(_diff.subVectors(c2, a1));
  const minDu = Math.min(du0, du1, du2);
  const maxDu = Math.max(du0, du1, du2);
  if (minDu >= -TRI_EPS || maxDu <= TRI_EPS) return 0;

  _e1.subVectors(b2, a2);
  _e2.subVectors(c2, a2);
  _n2.crossVectors(_e1, _e2);
  const lenSq2 = _n2.lengthSq();
  if (lenSq2 < 1e-14) return 0;
  _n2.multiplyScalar(1 / Math.sqrt(lenSq2));

  if (Math.abs(_n1.dot(_n2)) > PARALLEL_COS_LIMIT) return 0;

  const dv0 = _n2.dot(_diff.subVectors(a1, a2));
  const dv1 = _n2.dot(_diff.subVectors(b1, a2));
  const dv2 = _n2.dot(_diff.subVectors(c1, a2));
  const minDv = Math.min(dv0, dv1, dv2);
  const maxDv = Math.max(dv0, dv1, dv2);
  if (minDv >= -TRI_EPS || maxDv <= TRI_EPS) return 0;

  _lineDir.crossVectors(_n1, _n2);
  const lineLenSq = _lineDir.lengthSq();
  if (lineLenSq < 1e-14) return 0;
  _lineDir.multiplyScalar(1 / Math.sqrt(lineLenSq));

  const iv1 = projectEdgeInterval(a1, dv0, b1, dv1, c1, dv2, _lineDir);
  if (!iv1) return 0;
  const iv2 = projectEdgeInterval(a2, du0, b2, du1, c2, du2, _lineDir);
  if (!iv2) return 0;

  const overlap = Math.min(iv1[1], iv2[1]) - Math.max(iv1[0], iv2[0]);
  if (overlap <= TRI_EPS) return 0;

  const cross1 = Math.min(maxDu, -minDu);
  const cross2 = Math.min(maxDv, -minDv);
  return Math.min(cross1, cross2);
}

/**
 * Compute maximum triangle-triangle crossing penetration depth (in studs)
 * between two unscaled geometries placed at rigid poses (posA, quatA) and (posB, quatB).
 *
 * When `stopThreshold` is finite, exits early as soon as a depth exceeding
 * `stopThreshold` is observed.
 */
export function bvhGeometryPenetrationDepth(
  geomA: THREE.BufferGeometry,
  posA: THREE.Vector3,
  quatA: THREE.Quaternion,
  geomB: THREE.BufferGeometry,
  posB: THREE.Vector3,
  quatB: THREE.Quaternion,
  stopThreshold = Infinity,
): number {
  const bvhA = getOrBuildMeshBVH(geomA);
  const bvhB = getOrBuildMeshBVH(geomB);
  if (!bvhA || !bvhB) return 0;

  _matA.compose(posA, quatA, _unitScale);
  _matB.compose(posB, quatB, _unitScale);
  _invMatA.copy(_matA).invert();
  _matBToA.multiplyMatrices(_invMatA, _matB);

  let maxDepth = 0;
  bvhA.bvhcast(bvhB, _matBToA, {
    intersectsTriangles(triA: THREE.Triangle, triB: THREE.Triangle): boolean {
      const depth = trianglePairPenetrationDepth(triA, triB);
      if (depth > maxDepth) {
        maxDepth = depth;
        if (maxDepth > stopThreshold) return true;
      }
      return false;
    },
  });

  return maxDepth;
}
