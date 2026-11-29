import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  computeSnapForSpecificPoints,
  computeSnapToTargetPoint,
  getCompatibleSourcePoints,
  getWorldConnectionPoints,
  hasNonCollinearAnchorPoints,
} from './snapEngine';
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

describe('snapEngine multi-anchor & orientation controls', () => {
  const makePin = (id = 'target-pin'): PartInstance => {
    const qPinY = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    return {
      id,
      partId: 'ldraw-2780',
      name: 'Pin',
      color: '#111827',
      position: [2, 1, -1],
      quaternion: [qPinY.x, qPinY.y, qPinY.z, qPinY.w],
      lockedAxes: { x: false, y: false, z: false },
      groupId: null,
    };
  };

  const makeLBeam = (): PartInstance => ({
    id: 'l-beam-1',
    partId: 'ldraw-32526',
    name: 'Beam 3x5 L',
    color: '#9ca3af',
    position: [10, 4, 8],
    quaternion: [0, 0, 0, 1],
    lockedAxes: { x: false, y: false, z: false },
    groupId: null,
  });

  it('lists all 7 holes of ldraw-32526 in natural order', () => {
    const lBeam = makeLBeam();
    const targetPin = makePin();
    const pinTip = getWorldConnectionPoints(targetPin).find((p) => p.point.kind === 'pin_male')!;
    expect(pinTip).toBeDefined();

    const compat = getCompatibleSourcePoints(lBeam, pinTip);
    expect(compat.map((c) => c.point.id)).toEqual([
      'pin_hole-0',
      'pin_hole-1',
      'pin_hole-2',
      'pin_hole-3',
      'pin_hole-4',
      'pin_hole-5',
      'pin_hole-6',
    ]);
  });

  it('places any caller-chosen hole of ldraw-32526 onto target pin and supports rollDeg + flipAxis', () => {
    const lBeam = makeLBeam();
    const targetPin = makePin();
    const pinTip = getWorldConnectionPoints(targetPin).find((p) => p.point.kind === 'pin_male')!;
    const compat = getCompatibleSourcePoints(lBeam, pinTip);

    for (const holeId of ['pin_hole-0', 'pin_hole-2', 'pin_hole-6']) {
      const mPt = compat.find((p) => p.point.id === holeId)!;
      const cand = computeSnapForSpecificPoints(lBeam, mPt, pinTip)!;
      expect(cand).not.toBeNull();
      expect(cand.movingPointId).toBe(holeId);

      const placed: PartInstance = {
        ...lBeam,
        position: cand.targetPosition,
        quaternion: cand.targetQuaternion,
      };
      const placedPt = getWorldConnectionPoints(placed).find((p) => p.point.id === holeId)!;
      expect(placedPt.worldPos.distanceTo(pinTip.worldPos)).toBeLessThan(1e-5);
    }

    const chosenPt = compat.find((p) => p.point.id === 'pin_hole-0')!;
    const base = computeSnapForSpecificPoints(lBeam, chosenPt, pinTip)!;
    const rolled = computeSnapForSpecificPoints(lBeam, chosenPt, pinTip, { rollDeg: 90 })!;
    const flipped = computeSnapForSpecificPoints(lBeam, chosenPt, pinTip, { flipAxis: true })!;

    // Chosen hole stays pinned at pinTip.worldPos after both 90° roll and 180° flip
    for (const variant of [rolled, flipped]) {
      const inst: PartInstance = {
        ...lBeam,
        position: variant.targetPosition,
        quaternion: variant.targetQuaternion,
      };
      const pt = getWorldConnectionPoints(inst).find((p) => p.point.id === 'pin_hole-0')!;
      expect(pt.worldPos.distanceTo(pinTip.worldPos)).toBeLessThan(1e-5);
    }

    // rollDeg: 90 rotates by exact 90° around target axis relative to base
    const qBase = new THREE.Quaternion(...base.targetQuaternion);
    const qRoll = new THREE.Quaternion(...rolled.targetQuaternion);
    const qDeltaRoll = qRoll.clone().multiply(qBase.clone().invert());
    const rollAngle = 2 * Math.acos(Math.min(1, Math.abs(qDeltaRoll.w)));
    expect(rollAngle).toBeCloseTo(Math.PI / 2, 4);

    // flipAxis: true flips by 180° relative to base
    const qFlip = new THREE.Quaternion(...flipped.targetQuaternion);
    const qDeltaFlip = qFlip.clone().multiply(qBase.clone().invert());
    const flipAngle = 2 * Math.acos(Math.min(1, Math.abs(qDeltaFlip.w)));
    expect(flipAngle).toBeCloseTo(Math.PI, 4);
  });

  it('hasNonCollinearAnchorPoints distinguishes L-beams from collinear pins', () => {
    const lBeam = makeLBeam();
    const pin = makePin();
    expect(hasNonCollinearAnchorPoints(lBeam, 'pin_hole-0')).toBe(true);
    expect(hasNonCollinearAnchorPoints(pin, 'pin_male-0')).toBe(false);
  });
});
