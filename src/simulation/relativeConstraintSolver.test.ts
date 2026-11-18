import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { PartInstance } from '../core/types';
import { splitShockAbsorbersInScene } from '../snap/universalJointSplit';
import {
  getPartLocalAxis,
  measureRelativeAngleDeg,
  measureRelativeDistance,
  solveRelativeConstraint,
} from './relativeConstraintSolver';

function makePart(
  id: string,
  partId: string,
  position: [number, number, number],
  quaternion: [number, number, number, number] = [0, 0, 0, 1]
): PartInstance {
  return {
    id,
    partId,
    name: id,
    color: '#9ca3af',
    position,
    quaternion,
    groupId: null,
    lockedAxes: { x: false, y: false, z: false },
  };
}

function applyTransforms(
  parts: PartInstance[],
  transforms: Map<string, { position: [number, number, number]; quaternion: [number, number, number, number] }>
): PartInstance[] {
  return parts.map((p) => {
    const t = transforms.get(p.id);
    return t ? { ...p, position: t.position, quaternion: t.quaternion } : p;
  });
}

describe('relativeConstraintSolver', () => {
  const qPinY = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
  const pinQuatY: [number, number, number, number] = [qPinY.x, qPinY.y, qPinY.z, qPinY.w];

  it('rotates a hinged beam to 90°, 45°, 0°, and 180° while keeping the anchored beam fixed', () => {
    // Two 7L beams (holes along Y), stacked in Y, joined by a pin along Y at origin
    const beamA = makePart('beamA', 'ldraw-32524', [0, 0, 0]);
    const qStart = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.35);
    const beamB = makePart('beamB', 'ldraw-32524', [0, 1, 0], [qStart.x, qStart.y, qStart.z, qStart.w]);
    const pin = makePart('pin', 'ldraw-2780', [0, 0.5, 0], pinQuatY);

    const parts = [beamA, beamB, pin];
    const axisA = getPartLocalAxis(beamA, 'auto');
    const axisB = getPartLocalAxis(beamB, 'auto');

    for (const targetDeg of [90, 45, 0, 180]) {
      const res = solveRelativeConstraint({
        parts,
        connections: [],
        goal: {
          kind: 'angle',
          partAId: 'beamA',
          localAxisA: axisA,
          partBId: 'beamB',
          localAxisB: axisB,
          targetAngleRad: (targetDeg * Math.PI) / 180,
        },
        extraAnchoredIds: new Set(['beamA']),
      });

      expect(res.ok).toBe(true);
      if (!res.ok) continue;

      const updated = applyTransforms(parts, res.transforms);
      const uA = updated.find((p) => p.id === 'beamA')!;
      const uB = updated.find((p) => p.id === 'beamB')!;

      // Anchored beamA must not move
      expect(uA.position).toEqual(beamA.position);
      expect(uA.quaternion).toEqual(beamA.quaternion);

      const angle = measureRelativeAngleDeg(uA, 'auto', uB, 'auto');
      expect(Math.abs(angle - targetDeg)).toBeLessThan(0.2);
      expect(res.residual).toBeLessThan(0.01);
    }
  });

  it('slides an axle inside a beam bore to satisfy a relative distance constraint', () => {
    const beam = makePart('beam', 'ldraw-32524', [0, 0, 0]);
    const axle = makePart('axle', 'ldraw-3705', [0, 0.5, 0], pinQuatY);
    const parts = [beam, axle];

    const res = solveRelativeConstraint({
      parts,
      connections: [],
      goal: {
        kind: 'distance',
        partAId: 'beam',
        localA: new THREE.Vector3(),
        partBId: 'axle',
        localB: new THREE.Vector3(),
        targetDistance: 1.5,
      },
      extraAnchoredIds: new Set(['beam']),
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const updated = applyTransforms(parts, res.transforms);
    const uBeam = updated.find((p) => p.id === 'beam')!;
    const uAxle = updated.find((p) => p.id === 'axle')!;
    expect(measureRelativeDistance(uBeam, uAxle)).toBeCloseTo(1.5, 2);
  });

  it('returns an error when two parts are rigidly locked by two pins', () => {
    const beamA = makePart('beamA', 'ldraw-32524', [0, 0, 0]);
    const beamB = makePart('beamB', 'ldraw-32524', [0, 1, 0]);
    const pin1 = makePart('pin1', 'ldraw-2780', [0, 0.5, -1], pinQuatY);
    const pin2 = makePart('pin2', 'ldraw-2780', [0, 0.5, 1], pinQuatY);
    const parts = [beamA, beamB, pin1, pin2];

    const res = solveRelativeConstraint({
      parts,
      connections: [],
      goal: {
        kind: 'angle',
        partAId: 'beamA',
        localAxisA: getPartLocalAxis(beamA, 'auto'),
        partBId: 'beamB',
        localAxisB: getPartLocalAxis(beamB, 'auto'),
        targetAngleRad: Math.PI / 2,
      },
      extraAnchoredIds: new Set(['beamA']),
    });

    expect(res.ok).toBe(false);
  });

  it('auto-anchors the chassis during IK pose drag when no part is explicitly pinned', () => {
    const beamA = makePart('beamA', 'ldraw-32524', [0, 0, 0]);
    const beamB = makePart('beamB', 'ldraw-32524', [0, 1, 0]);
    const pin = makePart('pin', 'ldraw-2780', [0, 0.5, 0], pinQuatY);
    const parts = [beamA, beamB, pin];

    const res = solveRelativeConstraint({
      parts,
      connections: [],
      goal: {
        kind: 'pose',
        partId: 'beamB',
        targetPosition: new THREE.Vector3(0, 1, 0),
        targetQuaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 4),
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // beamA was auto-anchored and must not appear in transforms
    expect(res.transforms.get('beamA')).toBeUndefined();
    expect(res.transforms.get('beamB')).toBeDefined();
  });

  it('splits 76537 shock absorber into articulated cylinder + piston + spring and compresses when suspension moves up', () => {
    // 32524 rotated 90° around X has pin_holes along Z; 2780 rotated 90° around Y has pin_male along Z
    const qX90 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
    const qY90 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
    const beamQuatZ: [number, number, number, number] = [qX90.x, qX90.y, qX90.z, qX90.w];
    const pinQuatZ: [number, number, number, number] = [qY90.x, qY90.y, qY90.z, qY90.w];

    const chassis = makePart('chassis', 'ldraw-32524', [0, 5.5, 1], beamQuatZ);
    const topPin = makePart('topPin', 'ldraw-2780', [0, 5.5, 0.5], pinQuatZ);
    const shock = makePart('shock', 'ldraw-76537', [0, 5.5, 0]);
    const botPin = makePart('botPin', 'ldraw-2780', [0, 0, 0.5], pinQuatZ);
    const arm = makePart('arm', 'ldraw-32524', [0, 0, 1], beamQuatZ);

    const split = splitShockAbsorbersInScene([chassis, topPin, shock, botPin, arm], []);
    expect(split.changed).toBe(true);
    const shC = split.parts.find((p) => p.id === 'shock__shC');
    const shP = split.parts.find((p) => p.id === 'shock__shP');
    const shS = split.parts.find((p) => p.id === 'shock__shS');
    expect(shC?.partId).toBe('ldraw-4255');
    expect(shP?.partId).toBe('ldraw-4254');
    expect(shS?.partId).toBe('ldraw-22977');

    // Drag arm upward by 1.2 studs while keeping chassis anchored
    const res = solveRelativeConstraint({
      parts: split.parts,
      connections: split.connections,
      goal: {
        kind: 'pose',
        partId: 'arm',
        targetPosition: new THREE.Vector3(0, 1.2, 1),
        targetQuaternion: qX90,
      },
      extraAnchoredIds: new Set(['chassis']),
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const cPos = new THREE.Vector3(...(res.transforms.get('shock__shC')?.position ?? shC!.position));
    const pPos = new THREE.Vector3(...(res.transforms.get('shock__shP')?.position ?? shP!.position));
    const compressedLength = cPos.distanceTo(pPos);
    expect(compressedLength).toBeLessThan(5.0);
    expect(compressedLength).toBeGreaterThan(3.8);
    expect(res.transforms.get('chassis')).toBeUndefined();
  });
});
