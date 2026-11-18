import * as THREE from 'three';

const WELD_TOL = 0.0025; // 0.05 LDU in studs
const WELD_INV = 1 / WELD_TOL;
const PLANE_DIST_TOL = 0.004; // studs
const LINE_DIST_TOL = 0.004; // studs
const OVERLAP_MIN = 0.005; // studs
const COPLANAR_DOT_TOL = 0.99; // ~8 deg flat-plane check
const FLIPPED_COPLANAR_DOT = -0.995; // thin back-to-back coplanar faces
const OUTWARD_PROBE_EPS = 0.005; // studs step across candidate boundary edge
const TRI_GRID_CELL = 0.18; // studs spatial cell for Pass B neighbor lookup

interface TriData {
  ax: number; ay: number; az: number;
  bx: number; by: number; bz: number;
  cx: number; cy: number; cz: number;
  nx: number; ny: number; nz: number;
  va: number; vb: number; vc: number;
  minX: number; minY: number; minZ: number;
  maxX: number; maxY: number; maxZ: number;
}

interface WeldedEdge {
  u: number;
  v: number;
  tris: number[];
}

const cleanEdgesCache = new WeakMap<THREE.BufferGeometry, Map<number, THREE.BufferGeometry>>();

function pointInTriOrNearEdge3D(
  px: number,
  py: number,
  pz: number,
  t: TriData,
  tol = 0.0025
): boolean {
  // Check distance to triangle plane first
  const planeDist = Math.abs((px - t.ax) * t.nx + (py - t.ay) * t.ny + (pz - t.az) * t.nz);
  if (planeDist > PLANE_DIST_TOL) return false;

  // Test signed edge half-spaces using triangle normal: point P must be inside all 3 edges within `tol`
  const edges: Array<[number, number, number, number, number, number]> = [
    [t.ax, t.ay, t.az, t.bx, t.by, t.bz],
    [t.bx, t.by, t.bz, t.cx, t.cy, t.cz],
    [t.cx, t.cy, t.cz, t.ax, t.ay, t.az],
  ];

  for (let i = 0; i < 3; i++) {
    const [x0, y0, z0, x1, y1, z1] = edges[i];
    const ex = x1 - x0;
    const ey = y1 - y0;
    const ez = z1 - z0;
    const eLen = Math.hypot(ex, ey, ez);
    if (eLen < 1e-8) return false;
    // Inward normal in triangle plane: n x edge
    const ix = (t.ny * ez - t.nz * ey) / eLen;
    const iy = (t.nz * ex - t.nx * ez) / eLen;
    const iz = (t.nx * ey - t.ny * ex) / eLen;
    const signedDist = (px - x0) * ix + (py - y0) * iy + (pz - z0) * iz;
    if (signedDist < -tol) return false;
  }
  return true;
}

function collinearOverlap2Pt(
  p0x: number, p0y: number, p0z: number,
  ux: number, uy: number, uz: number,
  edgeLen: number,
  q0x: number, q0y: number, q0z: number,
  q1x: number, q1y: number, q1z: number
): boolean {
  const dx0 = q0x - p0x;
  const dy0 = q0y - p0y;
  const dz0 = q0z - p0z;
  const t0 = dx0 * ux + dy0 * uy + dz0 * uz;
  const px0 = dx0 - t0 * ux;
  const py0 = dy0 - t0 * uy;
  const pz0 = dz0 - t0 * uz;
  if (px0 * px0 + py0 * py0 + pz0 * pz0 > LINE_DIST_TOL * LINE_DIST_TOL) return false;

  const dx1 = q1x - p0x;
  const dy1 = q1y - p0y;
  const dz1 = q1z - p0z;
  const t1 = dx1 * ux + dy1 * uy + dz1 * uz;
  const px1 = dx1 - t1 * ux;
  const py1 = dy1 - t1 * uy;
  const pz1 = dz1 - t1 * uz;
  if (px1 * px1 + py1 * py1 + pz1 * pz1 > LINE_DIST_TOL * LINE_DIST_TOL) return false;

  const lo = Math.min(t0, t1);
  const hi = Math.max(t0, t1);
  const overlap = Math.min(edgeLen, hi) - Math.max(0, lo);
  return overlap > Math.min(OVERLAP_MIN, edgeLen * 0.3);
}

/**
 * Extracts clean CAD silhouette and crease edges between distinct surfaces (`angle >= thresholdDeg`),
 * welding LDraw primitive rounding seams (`< 0.05 LDU`) and filtering coplanar T-junction seams
 * inside flat surfaces so internal tessellation lines are not drawn.
 */
export function buildCleanEdgesGeometry(
  geom: THREE.BufferGeometry,
  thresholdDeg = 28
): THREE.BufferGeometry {
  const out = new THREE.BufferGeometry();
  const posAttr = geom.getAttribute('position');
  if (!posAttr || posAttr.count < 3) {
    out.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(0), 3));
    return out;
  }

  const index = geom.getIndex();
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(posAttr.count / 3);
  const cosThreshold = Math.cos((thresholdDeg * Math.PI) / 180);

  // Vertex welder using hashed neighborhood search so nearby LDraw seams share IDs
  const vertX: number[] = [];
  const vertY: number[] = [];
  const vertZ: number[] = [];
  const vertGrid = new Map<string, number[]>();
  const weldTolSq = WELD_TOL * WELD_TOL;

  const weldVertex = (x: number, y: number, z: number): number => {
    const gx = Math.round(x * WELD_INV);
    const gy = Math.round(y * WELD_INV);
    const gz = Math.round(z * WELD_INV);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = vertGrid.get(`${gx + dx},${gy + dy},${gz + dz}`);
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            const vid = bucket[i];
            const ddx = x - vertX[vid];
            const ddy = y - vertY[vid];
            const ddz = z - vertZ[vid];
            if (ddx * ddx + ddy * ddy + ddz * ddz <= weldTolSq) {
              return vid;
            }
          }
        }
      }
    }
    const vid = vertX.length;
    vertX.push(x);
    vertY.push(y);
    vertZ.push(z);
    const key = `${gx},${gy},${gz}`;
    const bucket = vertGrid.get(key);
    if (bucket) bucket.push(vid);
    else vertGrid.set(key, [vid]);
    return vid;
  };

  const tris: TriData[] = [];
  const edgeMap = new Map<string, WeldedEdge>();

  const registerEdge = (u: number, v: number, triIdx: number) => {
    if (u === v) return;
    const a = u < v ? u : v;
    const b = u < v ? v : u;
    const key = `${a}|${b}`;
    let entry = edgeMap.get(key);
    if (!entry) {
      entry = { u: a, v: b, tris: [triIdx] };
      edgeMap.set(key, entry);
    } else {
      entry.tris.push(triIdx);
    }
  };

  for (let i = 0; i < triCount; i++) {
    const i0 = index ? index.getX(i * 3) : i * 3;
    const i1 = index ? index.getX(i * 3 + 1) : i * 3 + 1;
    const i2 = index ? index.getX(i * 3 + 2) : i * 3 + 2;

    const ax = posAttr.getX(i0), ay = posAttr.getY(i0), az = posAttr.getZ(i0);
    const bx = posAttr.getX(i1), by = posAttr.getY(i1), bz = posAttr.getZ(i1);
    const cx = posAttr.getX(i2), cy = posAttr.getY(i2), cz = posAttr.getZ(i2);

    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen < 1e-10) continue;

    const va = weldVertex(ax, ay, az);
    const vb = weldVertex(bx, by, bz);
    const vc = weldVertex(cx, cy, cz);
    if (va === vb || vb === vc || vc === va) continue;

    const triIdx = tris.length;
    tris.push({
      ax, ay, az, bx, by, bz, cx, cy, cz,
      nx: nx / nLen, ny: ny / nLen, nz: nz / nLen,
      va, vb, vc,
      minX: Math.min(ax, bx, cx),
      minY: Math.min(ay, by, cy),
      minZ: Math.min(az, bz, cz),
      maxX: Math.max(ax, bx, cx),
      maxY: Math.max(ay, by, cy),
      maxZ: Math.max(az, bz, cz),
    });

    registerEdge(va, vb, triIdx);
    registerEdge(vb, vc, triIdx);
    registerEdge(vc, va, triIdx);
  }

  const outCoords: number[] = [];
  const openEdges: Array<{ u: number; v: number; triIdx: number }> = [];

  for (const edge of edgeMap.values()) {
    const tList = edge.tris;
    if (tList.length >= 2) {
      let hasCrease = false;
      for (let i = 0; i < tList.length && !hasCrease; i++) {
        const ti = tris[tList[i]];
        for (let j = i + 1; j < tList.length; j++) {
          const tj = tris[tList[j]];
          const dot = ti.nx * tj.nx + ti.ny * tj.ny + ti.nz * tj.nz;
          if (dot <= cosThreshold && dot >= FLIPPED_COPLANAR_DOT) {
            hasCrease = true;
            break;
          }
        }
      }
      if (hasCrease) {
        outCoords.push(
          vertX[edge.u], vertY[edge.u], vertZ[edge.u],
          vertX[edge.v], vertY[edge.v], vertZ[edge.v]
        );
      }
    } else if (tList.length === 1) {
      openEdges.push({ u: edge.u, v: edge.v, triIdx: tList[0] });
    }
  }

  if (openEdges.length > 0) {
    // Spatial index over triangles for O(1) Pass B neighbor lookups
    const triGrid = new Map<string, number[]>();
    const pad = 0.01;
    const invGrid = 1 / TRI_GRID_CELL;
    for (let ti = 0; ti < tris.length; ti++) {
      const t = tris[ti];
      const x0 = Math.floor((t.minX - pad) * invGrid);
      const x1 = Math.floor((t.maxX + pad) * invGrid);
      const y0 = Math.floor((t.minY - pad) * invGrid);
      const y1 = Math.floor((t.maxY + pad) * invGrid);
      const z0 = Math.floor((t.minZ - pad) * invGrid);
      const z1 = Math.floor((t.maxZ + pad) * invGrid);
      for (let gx = x0; gx <= x1; gx++) {
        for (let gy = y0; gy <= y1; gy++) {
          for (let gz = z0; gz <= z1; gz++) {
            const key = `${gx},${gy},${gz}`;
            const bucket = triGrid.get(key);
            if (bucket) bucket.push(ti);
            else triGrid.set(key, [ti]);
          }
        }
      }
    }

    const triSeenStamp = new Int32Array(tris.length);
    let stamp = 0;
    const candidateBuf: number[] = [];
    const sampleFracs = [0.25, 0.5, 0.75];

    for (const oe of openEdges) {
      const t1 = tris[oe.triIdx];
      const p0x = vertX[oe.u], p0y = vertY[oe.u], p0z = vertZ[oe.u];
      const p1x = vertX[oe.v], p1y = vertY[oe.v], p1z = vertZ[oe.v];
      const edx = p1x - p0x, edy = p1y - p0y, edz = p1z - p0z;
      const edgeLen = Math.hypot(edx, edy, edz);
      if (edgeLen < 1e-5) continue;
      const ux = edx / edgeLen, uy = edy / edgeLen, uz = edz / edgeLen;

      // Third vertex of t1 (to orient outward perpendicular in t1's plane)
      const thirdVert =
        t1.va !== oe.u && t1.va !== oe.v
          ? t1.va
          : t1.vb !== oe.u && t1.vb !== oe.v
            ? t1.vb
            : t1.vc;
      let ox = uy * t1.nz - uz * t1.ny;
      let oy = uz * t1.nx - ux * t1.nz;
      let oz = ux * t1.ny - uy * t1.nx;
      const oLen = Math.hypot(ox, oy, oz);
      if (oLen < 1e-8) continue;
      ox /= oLen; oy /= oLen; oz /= oLen;
      if ((vertX[thirdVert] - p0x) * ox + (vertY[thirdVert] - p0y) * oy + (vertZ[thirdVert] - p0z) * oz > 0) {
        ox = -ox; oy = -oy; oz = -oz;
      }

      // Collect candidate triangles overlapping this edge's padded AABB
      stamp++;
      candidateBuf.length = 0;
      const ex0 = Math.floor((Math.min(p0x, p1x) - pad) * invGrid);
      const ex1 = Math.floor((Math.max(p0x, p1x) + pad) * invGrid);
      const ey0 = Math.floor((Math.min(p0y, p1y) - pad) * invGrid);
      const ey1 = Math.floor((Math.max(p0y, p1y) + pad) * invGrid);
      const ez0 = Math.floor((Math.min(p0z, p1z) - pad) * invGrid);
      const ez1 = Math.floor((Math.max(p0z, p1z) + pad) * invGrid);
      for (let gx = ex0; gx <= ex1; gx++) {
        for (let gy = ey0; gy <= ey1; gy++) {
          for (let gz = ez0; gz <= ez1; gz++) {
            const bucket = triGrid.get(`${gx},${gy},${gz}`);
            if (!bucket) continue;
            for (let b = 0; b < bucket.length; b++) {
              const ti = bucket[b];
              if (ti !== oe.triIdx && triSeenStamp[ti] !== stamp) {
                triSeenStamp[ti] = stamp;
                candidateBuf.push(ti);
              }
            }
          }
        }
      }

      // Check 1 & collect coplanar / smooth continuation candidates across E
      let meetsAngledWall = false;
      let meetsSmoothContinuationEdge = false;
      const coplanarNeighbors: number[] = [];
      for (let c = 0; c < candidateBuf.length; c++) {
        const ti = candidateBuf[c];
        const t2 = tris[ti];
        const dot = t1.nx * t2.nx + t1.ny * t2.ny + t1.nz * t2.nz;
        if (dot <= cosThreshold && dot >= FLIPPED_COPLANAR_DOT) {
          if (
            collinearOverlap2Pt(p0x, p0y, p0z, ux, uy, uz, edgeLen, t2.ax, t2.ay, t2.az, t2.bx, t2.by, t2.bz) ||
            collinearOverlap2Pt(p0x, p0y, p0z, ux, uy, uz, edgeLen, t2.bx, t2.by, t2.bz, t2.cx, t2.cy, t2.cz) ||
            collinearOverlap2Pt(p0x, p0y, p0z, ux, uy, uz, edgeLen, t2.cx, t2.cy, t2.cz, t2.ax, t2.ay, t2.az)
          ) {
            meetsAngledWall = true;
            break;
          }
        } else {
          // Smooth (< thresholdDeg) T-junction edge continuation across the outside of E
          if (
            !meetsSmoothContinuationEdge &&
            (collinearOverlap2Pt(p0x, p0y, p0z, ux, uy, uz, edgeLen, t2.ax, t2.ay, t2.az, t2.bx, t2.by, t2.bz) ||
              collinearOverlap2Pt(p0x, p0y, p0z, ux, uy, uz, edgeLen, t2.bx, t2.by, t2.bz, t2.cx, t2.cy, t2.cz) ||
              collinearOverlap2Pt(p0x, p0y, p0z, ux, uy, uz, edgeLen, t2.cx, t2.cy, t2.cz, t2.ax, t2.ay, t2.az))
          ) {
            const maxOut = Math.max(
              (t2.ax - p0x) * ox + (t2.ay - p0y) * oy + (t2.az - p0z) * oz,
              (t2.bx - p0x) * ox + (t2.by - p0y) * oy + (t2.bz - p0z) * oz,
              (t2.cx - p0x) * ox + (t2.cy - p0y) * oy + (t2.cz - p0z) * oz
            );
            if (maxOut > WELD_TOL) {
              meetsSmoothContinuationEdge = true;
            }
          }
          if (Math.abs(dot) > COPLANAR_DOT_TOL) {
            // Verify triangle t2 lies in the exact same plane as t1
            const dA = Math.abs((t2.ax - p0x) * t1.nx + (t2.ay - p0y) * t1.ny + (t2.az - p0z) * t1.nz);
            const dB = Math.abs((t2.bx - p0x) * t1.nx + (t2.by - p0y) * t1.ny + (t2.bz - p0z) * t1.nz);
            const dC = Math.abs((t2.cx - p0x) * t1.nx + (t2.cy - p0y) * t1.ny + (t2.cz - p0z) * t1.nz);
            if (dA <= PLANE_DIST_TOL && dB <= PLANE_DIST_TOL && dC <= PLANE_DIST_TOL) {
              coplanarNeighbors.push(ti);
            }
          }
        }
      }

      if (meetsAngledWall) {
        outCoords.push(p0x, p0y, p0z, p1x, p1y, p1z);
        continue;
      }

      // Check 2: if no angled wall meets E, check whether the surface continues on the outside of E
      if (meetsSmoothContinuationEdge) {
        continue;
      }
      let coveredSamples = 0;
      if (coplanarNeighbors.length > 0) {
        for (let s = 0; s < sampleFracs.length; s++) {
          const frac = sampleFracs[s];
          const mx = p0x + edx * frac + ox * OUTWARD_PROBE_EPS;
          const my = p0y + edy * frac + oy * OUTWARD_PROBE_EPS;
          const mz = p0z + edz * frac + oz * OUTWARD_PROBE_EPS;
          for (let c = 0; c < coplanarNeighbors.length; c++) {
            if (pointInTriOrNearEdge3D(mx, my, mz, tris[coplanarNeighbors[c]])) {
              coveredSamples++;
              break;
            }
          }
        }
      }

      if (coveredSamples < 2) {
        outCoords.push(p0x, p0y, p0z, p1x, p1y, p1z);
      }
    }
  }

  out.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(outCoords), 3));
  out.computeBoundingSphere();
  return out;
}

/**
 * Returns a cached clean edges BufferGeometry for `geom` at `thresholdDeg` (default 28°).
 */
export function getCleanEdgesGeometry(
  geom: THREE.BufferGeometry,
  thresholdDeg = 28
): THREE.BufferGeometry {
  let byThreshold = cleanEdgesCache.get(geom);
  if (!byThreshold) {
    byThreshold = new Map<number, THREE.BufferGeometry>();
    cleanEdgesCache.set(geom, byThreshold);
  }
  let cached = byThreshold.get(thresholdDeg);
  if (!cached) {
    cached = buildCleanEdgesGeometry(geom, thresholdDeg);
    byThreshold.set(thresholdDeg, cached);
  }
  return cached;
}
