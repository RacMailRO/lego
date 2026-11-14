import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  buildCollisionContext,
  createOBB,
  detectPoseCollisions,
  findMotionLimits,
  obbIntersects,
} from './collision';
import type { PartInstance, Quat, Vec3 } from '../core/types';

function makeBeamPart(id: string, pos: Vec3, quat: Quat = [0, 0, 0, 1]): PartInstance {
  return {
    id,
    partId: 'beam-5m',
    name: id,
    position: pos,
    quaternion: quat,
    color: '#ffffff',
    lockedAxes: { x: false, y: false, z: false },
  };
}

describe('collision (Stage 5 OBB SAT & automatic travel limits)', () => {
  it('detects intersecting vs separated rotated OBBs via 15-axis SAT', () => {
    const half = new THREE.Vector3(2, 0.4, 0.4);
    const q45 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 4);
    const q: Quat = [q45.x, q45.y, q45.z, q45.w];

    const a = createOBB([0, 0, 0], q, half);
    const bHit = createOBB([1.5, 1.5, 0], [0, 0, 0, 1], half);
    const bMiss = createOBB([3.5, 3.5, 0], [0, 0, 0, 1], half);

    expect(obbIntersects(a, bHit)).toBe(true);
    expect(obbIntersects(a, bMiss)).toBe(false);
  });

  it('automatically finds collision-free angular travel limits for a swinging arm', () => {
    // Arm of length 5M pivoted at origin (0, 0, 0), initially horizontal along +X
    // Obstacle beam placed at (0, 2.2, 0) so swinging upward (+Z rotation) hits it around ~30°
    const arm = makeBeamPart('arm', [2.0, 0, 0]);
    const obstacle = makeBeamPart('obstacle', [2.0, 2.2, 0]);
    const parts = [arm, obstacle];
    const anchoredIds = new Set(['obstacle']);

    const ctx = buildCollisionContext(parts, []);

    const evalUpdates = (angleRad: number) => {
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), angleRad);
      const pos = new THREE.Vector3(2.0, 0, 0).applyQuaternion(q);
      return [
        {
          id: 'arm',
          position: [pos.x, pos.y, pos.z] as Vec3,
          quaternion: [q.x, q.y, q.z, q.w] as Quat,
        },
      ];
    };

    const limits = findMotionLimits(evalUpdates, parts, ctx, anchoredIds, Math.PI);

    expect(limits.boundedPos).toBe(true);
    expect(limits.maxRad).toBeGreaterThan(0.15);
    expect(limits.maxRad).toBeLessThan(0.9);
    // At the discovered maxRad, there must be zero collisions
    expect(detectPoseCollisions(evalUpdates(limits.maxRad), parts, ctx, anchoredIds).count).toBe(0);
    // Slightly past maxRad, a collision is detected
    expect(
      detectPoseCollisions(evalUpdates(limits.maxRad + 0.15), parts, ctx, anchoredIds).count
    ).toBeGreaterThan(0);
  });
});
