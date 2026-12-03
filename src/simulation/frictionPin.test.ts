import { describe, expect, it } from 'vitest';
import type { Mate } from './mateDetector';
import type { PartInstance, Quat, Vec3 } from '../core/types';
import { frictionPinLinks } from './sceneMobility';
import { structuralValidator } from './simulationInterface';

const Y: Vec3 = [0, 1, 0];
const mate = (id: string, joint: Mate['joint'], a: string, b: string, point: Vec3, friction?: boolean): Mate => ({
  id,
  joint,
  partAId: a,
  connectorAId: `${a}-c`,
  partBId: b,
  connectorBId: `${b}-c`,
  point,
  axis: Y,
  overlap: 1,
  ...(friction !== undefined ? { friction } : {}),
});

describe('friction pins', () => {
  it('a friction pin in series with a free coaxial joint holds its partner (42233 steering)', () => {
    // axle-pin: friction pin end in the wheel block, axle end turning in a round hole of the chassis
    const mates = [
      mate('m1', 'revolute', 'axlePin', 'wheelBlock', [0, -0.5, 0], true),
      mate('m2', 'cylindrical', 'axlePin', 'chassis', [0, 1, 0]),
    ];
    expect(frictionPinLinks(mates)).toEqual([['axlePin', 'wheelBlock']]);
  });

  it('a friction pin with no free joint on its axis keeps turning', () => {
    const lone = [mate('m1', 'revolute', 'pin', 'liftarm', [0, 0, 0], true), mate('m2', 'revolute', 'pin', 'beam', [0, 1, 0], true)];
    expect(frictionPinLinks(lone)).toEqual([]);
    // a free joint off the pin axis is not in series with it
    const offAxis = [
      mate('m1', 'revolute', 'axlePin', 'wheelBlock', [0, 0, 0], true),
      mate('m2', 'cylindrical', 'axlePin', 'chassis', [1, 1, 0]),
    ];
    expect(frictionPinLinks(offAxis)).toEqual([]);
  });
});

const part = (id: string, ldraw: string, position: Vec3, quaternion: Quat = [0, 0, 0, 1]): PartInstance => ({
  id,
  partId: `ldraw-${ldraw}`,
  name: id,
  position,
  quaternion,
  color: '#ffffff',
  groupId: null,
  lockedAxes: { x: false, y: false, z: false },
});

describe('unconnected parts', () => {
  it('a part placed by hand onto an axle counts as connected', () => {
    // 42233 step 6: the cross block was slid onto the axle by hand, 0.006 stud off the snap grid
    const q: Quat = [0.5, 0.5, -0.5, 0.5];
    const axle = part('axle', '3705', [1.146, 0.961, -0.0125], q);
    const bush = part('bush', '6536', [1.146, 0.961, -0.0181], q);
    const loose = part('loose', '3705', [0, 5, 0]);
    const issues = structuralValidator.validateAssembly([axle, bush, loose], [
      { id: 'c', type: 'axial', partAId: 'axle', pointAId: 'x', partBId: loose.id, pointBId: 'y' },
    ]);
    // the cross block has no stored connection but sits on the axle
    expect(issues.flatMap((i) => i.partIds)).toEqual([]);
    const none = structuralValidator.validateAssembly([axle, bush, loose], [
      { id: 'c', type: 'axial', partAId: 'axle', pointAId: 'x', partBId: 'axle', pointBId: 'y' },
    ]);
    expect(none.flatMap((i) => i.partIds)).toEqual(['loose']);
  });
});

