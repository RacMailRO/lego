import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  BVH_PENETRATION_TOLERANCE,
  bvhGeometryPenetrationDepth,
  getOrBuildMeshBVH,
  trianglePairPenetrationDepth,
} from './bvhCollision';

function buildLShapedGeometry(): THREE.BufferGeometry {
  // Concatenate two boxes into an L-shape with an empty quadrant whose OBB covers (0..3, 0..3).
  const armX = new THREE.BoxGeometry(3, 1, 1);
  armX.translate(1.5, 0.5, 0);
  const armY = new THREE.BoxGeometry(1, 3, 1);
  armY.translate(0.5, 1.5, 0);

  const g1 = armX.toNonIndexed();
  const g2 = armY.toNonIndexed();
  const p1 = g1.getAttribute('position').array as Float32Array;
  const p2 = g2.getAttribute('position').array as Float32Array;
  const combined = new Float32Array(p1.length + p2.length);
  combined.set(p1, 0);
  combined.set(p2, p1.length);

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(combined, 3));
  out.computeBoundingBox();
  return out;
}

describe('bvhCollision (triangle-accurate three-mesh-bvh narrowphase)', () => {
  it('measures strict crossing depth cleanly while rejecting parallel, separated, and kissing triangles', () => {
    const triA = new THREE.Triangle(
      new THREE.Vector3(-1, 0, -1),
      new THREE.Vector3(1, 0, -1),
      new THREE.Vector3(0, 0, 1),
    );
    const triCrossing = new THREE.Triangle(
      new THREE.Vector3(0, -0.2, -0.5),
      new THREE.Vector3(0, -0.2, 0.5),
      new THREE.Vector3(0, 0.8, 0),
    );
    expect(trianglePairPenetrationDepth(triA, triCrossing)).toBeCloseTo(0.2, 5);

    const triCoplanar = new THREE.Triangle(
      new THREE.Vector3(-0.5, 0, -0.5),
      new THREE.Vector3(0.5, 0, -0.5),
      new THREE.Vector3(0, 0, 0.5),
    );
    expect(trianglePairPenetrationDepth(triA, triCoplanar)).toBe(0);

    const triKissing = new THREE.Triangle(
      new THREE.Vector3(0, 0, -0.5),
      new THREE.Vector3(0, 0, 0.5),
      new THREE.Vector3(0, 1, 0),
    );
    expect(trianglePairPenetrationDepth(triA, triKissing)).toBe(0);

    const triSeparated = new THREE.Triangle(
      new THREE.Vector3(0, 0.1, -0.5),
      new THREE.Vector3(0, 0.1, 0.5),
      new THREE.Vector3(0, 1, 0),
    );
    expect(trianglePairPenetrationDepth(triA, triSeparated)).toBe(0);
  });

  it('does not trigger inside the hollow void of an L-shaped part and detects true solid intersection', () => {
    const lGeom = buildLShapedGeometry();
    const blockGeom = new THREE.BoxGeometry(1, 1, 1);

    const idQuat = new THREE.Quaternion();
    const lPos = new THREE.Vector3(0, 0, 0);

    // Block sits well inside the L-shape bounding box void at x=2, y=2 (clear of x<=1 and y<=1 arms)
    const voidPos = new THREE.Vector3(2.1, 2.1, 0);
    expect(
      bvhGeometryPenetrationDepth(lGeom, lPos, idQuat, blockGeom, voidPos, idQuat),
    ).toBe(0);

    // Block intersects the vertical arm with a rotated corner > BVH_PENETRATION_TOLERANCE
    const rotatedQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.2, 0.3, 0.4));
    const hitPos = new THREE.Vector3(1.2, 2.0, 0);
    expect(
      bvhGeometryPenetrationDepth(lGeom, lPos, idQuat, blockGeom, hitPos, rotatedQuat),
    ).toBeGreaterThan(BVH_PENETRATION_TOLERANCE);
  });

  it('respects the 1-LDU (0.05 stud) graze tolerance via early-exit stopThreshold', () => {
    const wedgeA = new THREE.BoxGeometry(2, 1, 2);
    const wedgeB = new THREE.BoxGeometry(1, 2, 1);

    const posA = new THREE.Vector3(0, 0, 0);
    const quatA = new THREE.Quaternion();
    const quatB = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.15, 0, 0));

    // Grazes top of wedgeA by ~0.0335 studs (< BVH_PENETRATION_TOLERANCE = 0.05)
    const posGraze = new THREE.Vector3(0, 1.53, 0);
    const grazeDepth = bvhGeometryPenetrationDepth(
      wedgeA,
      posA,
      quatA,
      wedgeB,
      posGraze,
      quatB,
      BVH_PENETRATION_TOLERANCE,
    );
    expect(grazeDepth).toBeGreaterThan(0);
    expect(grazeDepth).toBeLessThanOrEqual(BVH_PENETRATION_TOLERANCE);

    // Deeply pierces top of wedgeA by > 0.05 studs
    const posHit = new THREE.Vector3(0, 1.2, 0);
    const hitDepth = bvhGeometryPenetrationDepth(
      wedgeA,
      posA,
      quatA,
      wedgeB,
      posHit,
      quatB,
      BVH_PENETRATION_TOLERANCE,
    );
    expect(hitDepth).toBeGreaterThan(BVH_PENETRATION_TOLERANCE);
  });

  it('never mutates the source geometry index buffer or material groups when building MeshBVH', () => {
    const geom = new THREE.BoxGeometry(1, 1, 1);
    const origIndex = Array.from(geom.index!.array);
    const origGroupCount = geom.groups.length;
    expect(origGroupCount).toBeGreaterThan(0);

    const bvh = getOrBuildMeshBVH(geom);
    expect(bvh).not.toBeNull();
    expect(Array.from(geom.index!.array)).toEqual(origIndex);
    expect(geom.groups).toHaveLength(origGroupCount);
    expect(geom.boundsTree).toBeUndefined();
  });
});
