import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { measureMateResidual, solveClosedLoopPoses, type BodyPose } from './positionSolver';
import type { Mate } from './mateDetector';
import type { Quat, Vec3 } from '../core/types';

function makeRest(entries: Array<[string, Vec3]>): Map<string, { position: Vec3; quaternion: Quat }> {
  return new Map(entries.map(([id, pos]) => [id, { position: pos, quaternion: [0, 0, 0, 1] }]));
}

describe('positionSolver (Stage 4 closed-loop constraints)', () => {
  it('keeps a 4-bar linkage closed within < 0.01M at 30° and 45° input rotation', () => {
    // 4-bar parallelogram:
    // base: fixed between (-2, 0, 0) and (2, 0, 0)
    // left rocker: center (-2, 2, 0), pins at (-2, 0, 0) and (-2, 4, 0)
    // right rocker: center (2, 2, 0), pins at (2, 0, 0) and (2, 4, 0)
    // coupler: center (0, 4, 0), pins at (-2, 4, 0) and (2, 4, 0)
    const rest = makeRest([
      ['base', [0, 0, 0]],
      ['left', [-2, 2, 0]],
      ['right', [2, 2, 0]],
      ['coupler', [0, 4, 0]],
    ]);

    const mates: Mate[] = [
      {
        id: 'm1',
        partAId: 'base',
        partBId: 'left',
        connectorAId: 'bL',
        connectorBId: 'lB',
        joint: 'revolute',
        point: [-2, 0, 0],
        axis: [0, 0, 1],
        overlap: 0.8,
      },
      {
        id: 'm2',
        partAId: 'base',
        partBId: 'right',
        connectorAId: 'bR',
        connectorBId: 'rB',
        joint: 'revolute',
        point: [2, 0, 0],
        axis: [0, 0, 1],
        overlap: 0.8,
      },
      {
        id: 'm3',
        partAId: 'left',
        partBId: 'coupler',
        connectorAId: 'lT',
        connectorBId: 'cL',
        joint: 'revolute',
        point: [-2, 4, 0],
        axis: [0, 0, 1],
        overlap: 0.8,
      },
      {
        id: 'm4',
        partAId: 'right',
        partBId: 'coupler',
        connectorAId: 'rT',
        connectorBId: 'cR',
        joint: 'revolute',
        point: [2, 4, 0],
        axis: [0, 0, 1],
        overlap: 0.8,
      },
    ];

    const anchoredIds = new Set(['base']);
    const driven = new Set(['left']);

    for (const angleDeg of [30, 45]) {
      const theta = (angleDeg * Math.PI) / 180;
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), theta);
      const pivotL = new THREE.Vector3(-2, 0, 0);
      const posL = new THREE.Vector3(-2, 2, 0).sub(pivotL).applyQuaternion(q).add(pivotL);

      // Deliberately give coupler & right rocker a 1st-order tangent guess (which drifts at large angles)
      const dx = -4 * Math.sin(theta);
      const poses = new Map<string, BodyPose>([
        ['base', { position: new THREE.Vector3(0, 0, 0), quaternion: new THREE.Quaternion() }],
        ['left', { position: posL, quaternion: q.clone() }],
        ['right', { position: new THREE.Vector3(2, 2, 0), quaternion: new THREE.Quaternion() }],
        ['coupler', { position: new THREE.Vector3(dx, 4, 0), quaternion: new THREE.Quaternion() }],
      ]);

      const before = measureMateResidual(poses, mates, rest);
      expect(before).toBeGreaterThan(0.05);

      solveClosedLoopPoses(poses, mates, anchoredIds, rest, driven, 40);

      const after = measureMateResidual(poses, mates, rest);
      expect(after).toBeLessThan(0.01);
    }
  });

  it('aligns joint axes and projects freeSlide/cylindrical errors perpendicular to the axis without locking sliding', () => {
    const rest = makeRest([
      ['guide', [0, 0, 0]],
      ['slider', [0, 0, 0]],
    ]);
    const mates: Mate[] = [
      {
        id: 'cyl',
        partAId: 'guide',
        partBId: 'slider',
        connectorAId: 'g',
        connectorBId: 's',
        joint: 'cylindrical',
        freeSlide: true,
        point: [0, 0, 0],
        axis: [0, 1, 0],
        overlap: 1,
      },
    ];

    // Displace slider radially (x=0.5), along axis (y=1.8 -> must remain free!), and tilt axis by 20° around Z
    const tilt = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), (20 * Math.PI) / 180);
    const poses = new Map<string, BodyPose>([
      ['guide', { position: new THREE.Vector3(0, 0, 0), quaternion: new THREE.Quaternion() }],
      ['slider', { position: new THREE.Vector3(0.5, 1.8, 0), quaternion: tilt }],
    ]);

    solveClosedLoopPoses(poses, mates, new Set(['guide']), rest, new Set(), 40);

    const solved = poses.get('slider')!;
    // Radial separation zeroed out, axial sliding y preserved near 1.8, Y axis realigned
    expect(Math.hypot(solved.position.x, solved.position.z)).toBeLessThan(0.01);
    expect(solved.position.y).toBeGreaterThan(1.7);
    const solvedY = new THREE.Vector3(0, 1, 0).applyQuaternion(solved.quaternion);
    expect(solvedY.y).toBeGreaterThan(0.999);
    expect(measureMateResidual(poses, mates, rest)).toBeLessThan(0.01);
  });
});
