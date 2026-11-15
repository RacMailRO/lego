import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { computeSnapToTargetPoint, getWorldConnectionPoints } from './snapEngine';
import type { PartInstance } from '../core/types';

describe('snapEngine computeSnapToTargetPoint', () => {
  it.each(['ldraw-6558', 'ldraw-42924'])(
    'rotates %s pin (along X) to align with ldraw-64178 crossbar hole (along Z)',
    (pinPartId) => {
      const pin: PartInstance = {
        id: 'pin-1',
        partId: pinPartId,
        name: 'Pin 3L',
        color: '#0055bf',
        position: [4, 0, 4],
        quaternion: [0, 0, 0, 1],
        lockedAxes: { x: false, y: false, z: false },
        groupId: null,
      };
    const frame: PartInstance = {
      id: 'frame-1',
      partId: 'ldraw-64178',
      name: 'Frame 11x5',
      color: '#585c62',
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      lockedAxes: { x: false, y: false, z: false },
      groupId: null,
    };

    const framePts = getWorldConnectionPoints(frame);
    const midHole = framePts.find((p) => p.point.id === 'pin_hole-22');
    expect(midHole).toBeDefined();

    const cand = computeSnapToTargetPoint(pin, midHole!);
    expect(cand).not.toBeNull();

    const q = new THREE.Quaternion(...cand!.targetQuaternion);
    const pinAxisAfter = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
      // Pin's local X axis must now be parallel to the hole's Z axis (|z| ≈ 1, |x| ≈ 0)
      expect(Math.abs(pinAxisAfter.z)).toBeGreaterThan(0.99);
      expect(Math.abs(pinAxisAfter.x)).toBeLessThan(0.01);
    }
  );
});
