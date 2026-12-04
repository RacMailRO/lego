import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { Quat, Vec3 } from '../core/types';
import {
  computeLiveMemberAxisAndPivot,
  computePartDirectionCues,
} from './directionArrowsMath';
import type { AssemblyMember, AssemblyMode, GearboxSelectorSpec } from './mechanismGraph';

const IDENTITY_QUAT: Quat = [0, 0, 0, 1];

function makeMode(
  id: string,
  member: AssemblyMember,
): { mode: AssemblyMode; ratio: number; member: AssemblyMember } {
  return {
    mode: {
      id,
      name: 'Test Motion',
      driverPartId: member.partId,
      members: [member],
      summary: 'test',
    },
    ratio: member.ratio,
    member,
  };
}

describe('directionArrowsMath (3D mechanical movement & rotation cues)', () => {
  it('produces an off-axis curved rotate-arc cue with orthogonal tangent aligned to signed ratio', () => {
    const restPart = { position: [5, 2, 0] as Vec3, quaternion: IDENTITY_QUAT };
    const picked = makeMode('mode-door', {
      partId: 'door-1',
      name: 'Door',
      mode: 'rotate',
      pivot: [0, 2, 0],
      axis: [0, 1, 0],
      ratio: -2, // negative ratio flips signedAxis to (0, -1, 0)
    });

    const cues = computePartDirectionCues({
      restPart,
      localHitOffset: [1, 0, 0], // world anchor = (6, 2, 0) -> radius = 6 around pivot (0, 2, 0)
      partRadius: 2.5,
      picked,
    });

    expect(cues).toHaveLength(1);
    const cue = cues[0];
    expect(cue.kind).toBe('rotate-arc');
    expect(cue.localAxis).toEqual([0, -1, 0]);
    expect(cue.localRadial[0]).toBeCloseTo(1, 5);
    expect(cue.localRadial[1]).toBeCloseTo(0, 5);
    expect(cue.localRadial[2]).toBeCloseTo(0, 5);
    // signedAxis (0,-1,0) x radial (1,0,0) = (0, 0, +1)
    expect(cue.localTangentPos[0]).toBeCloseTo(0, 5);
    expect(cue.localTangentPos[1]).toBeCloseTo(0, 5);
    expect(cue.localTangentPos[2]).toBeCloseTo(1, 5);
    expect(cue.radius).toBeCloseTo(6.18, 4);
    expect(cue.arcHalfAngle).toBeGreaterThanOrEqual(0.24);
    expect(cue.arcHalfAngle).toBeLessThanOrEqual(0.68);
  });

  it('produces a centered rotate-ring cue when the hit lies near the rotation axis', () => {
    const restPart = { position: [0, 3, 4] as Vec3, quaternion: IDENTITY_QUAT };
    const picked = makeMode('mode-gear', {
      partId: 'gear-1',
      name: '24T Gear',
      mode: 'rotate',
      pivot: [0, 3, 4],
      axis: [1, 0, 0],
      ratio: 1,
    });

    const cues = computePartDirectionCues({
      restPart,
      localHitOffset: [0.1, 0.1, 0], // rPerp = 0.1 < 0.45 -> rotate-ring
      partRadius: 2,
      picked,
    });

    expect(cues).toHaveLength(1);
    const cue = cues[0];
    expect(cue.kind).toBe('rotate-ring');
    expect(cue.radius).toBeCloseTo(Math.max(2 * 0.72, 0.95), 5);

    const ax = new THREE.Vector3(...cue.localAxis);
    const rad = new THREE.Vector3(...cue.localRadial);
    const tan = new THREE.Vector3(...cue.localTangentPos);
    expect(ax.dot(rad)).toBeCloseTo(0, 5);
    expect(ax.dot(tan)).toBeCloseTo(0, 5);
    expect(rad.dot(tan)).toBeCloseTo(0, 5);
  });

  it('produces prismatic translate cues and both slide + rotate cues on gearbox sliding shafts', () => {
    const restPart = { position: [0, 0, 0] as Vec3, quaternion: IDENTITY_QUAT };
    const picked = makeMode('mode-spin', {
      partId: 'axle-1',
      name: 'Axle',
      mode: 'rotate',
      pivot: [0, 0, 0],
      axis: [1, 0, 0],
      ratio: 1,
    });

    const dualCues = computePartDirectionCues({
      restPart,
      localHitOffset: null,
      partRadius: 2,
      picked,
      isSlidingPart: true,
    });

    expect(dualCues).toHaveLength(2);
    expect(dualCues[0].kind).toBe('translate');
    expect(dualCues[0].isSlidingGearbox).toBe(true);
    expect(dualCues[0].localAxis).toEqual([1, 0, 0]);
    expect(dualCues[1].kind).toBe('rotate-ring');

    const selector: GearboxSelectorSpec = {
      id: 'sel-1',
      label: 'Selector 1',
      ringPartId: 'ring-1',
      slideAxis: [0, 0, 1],
      shiftDistance: 0.5,
      catchCluster: {
        partIds: ['ring-1'],
        pivot: [0, 0, 0],
        axis: [0, 1, 0],
        angleForPosShift: 0.5,
        modeId: 'mode-sel',
      },
    };
    const selCues = computePartDirectionCues({
      restPart,
      localHitOffset: null,
      partRadius: 2,
      picked,
      matchedSelector: selector,
    });
    expect(selCues).toHaveLength(1);
    expect(selCues[0].kind).toBe('translate');
    expect(selCues[0].localAxis).toEqual([0, 0, 1]);
  });

  it('transforms rest-pose axis and pivot into live pose and flags saturated limits', () => {
    const rot90Y = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
    const { liveAxis, livePivot } = computeLiveMemberAxisAndPivot(
      { axis: [1, 0, 0], pivot: [2, 1, 0] },
      { position: [0, 1, 0], quaternion: IDENTITY_QUAT },
      { position: [10, 1, 0], quaternion: [rot90Y.x, rot90Y.y, rot90Y.z, rot90Y.w] },
    );

    expect(liveAxis[0]).toBeCloseTo(0, 5);
    expect(liveAxis[1]).toBeCloseTo(0, 5);
    expect(liveAxis[2]).toBeCloseTo(-1, 5);
    expect(livePivot[0]).toBeCloseTo(10, 5);
    expect(livePivot[1]).toBeCloseTo(1, 5);
    expect(livePivot[2]).toBeCloseTo(-2, 5);

    const restPart = { position: [3, 0, 0] as Vec3, quaternion: IDENTITY_QUAT };
    const picked = makeMode('mode-slide', {
      partId: 'rack-1',
      name: 'Rack',
      mode: 'translate',
      pivot: [0, 0, 0],
      axis: [1, 0, 0],
      ratio: 1,
    });

    const atMax = computePartDirectionCues({
      restPart,
      localHitOffset: null,
      partRadius: 2,
      picked,
      modeValue: 1.0,
      limits: { minRad: -1.0, maxRad: 1.0, boundedNeg: true, boundedPos: true },
    });
    expect(atMax[0].canMovePos).toBe(false);
    expect(atMax[0].canMoveNeg).toBe(true);

    const atMin = computePartDirectionCues({
      restPart,
      localHitOffset: null,
      partRadius: 2,
      picked,
      modeValue: -1.0,
      limits: { minRad: -1.0, maxRad: 1.0, boundedNeg: true, boundedPos: true },
    });
    expect(atMin[0].canMovePos).toBe(true);
    expect(atMin[0].canMoveNeg).toBe(false);
  });
});
