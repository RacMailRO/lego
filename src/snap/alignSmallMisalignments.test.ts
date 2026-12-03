import { describe, expect, it } from 'vitest';
import type { PartInstance, Quat, Vec3 } from '../core/types';
import { alignSmallMisalignments } from './dofConnectSolver';
import { detectSceneMatesCached, findMisalignedConnectors } from '../simulation/sceneMates';

const part = (id: string, ldraw: string, position: Vec3, quaternion: Quat): PartInstance => ({
  id,
  partId: `ldraw-${ldraw}`,
  name: id,
  position,
  quaternion,
  color: '#ffffff',
  groupId: null,
  lockedAxes: { x: false, y: false, z: false },
});

describe('closing near-miss joints', () => {
  // 42233 road roller as rebuilt from its saved steps: the steering axle-pin sits 0.07 stud off
  // the round hole of the chassis cross block, so it is not counted in it
  const parts = [
    part('axle', '3705', [1.1462, 0.9614, -0.0125], [0.5, 0.5, -0.5, 0.5]),
    part('block', '6536', [1.1462, 0.9614, -0.0181], [-0.5, -0.5, 0.5, -0.5]),
    part('wheelBlock', '92907', [0.1373, -0.0529, -0.0854], [-0.5, -0.5, -0.5, 0.5]),
    part('axlePin', '18651', [0.1373, 0.9471, -0.0854], [0.083651, 0.083651, 0.702141, 0.702141]),
  ];
  const seated = (ps: PartInstance[]) =>
    detectSceneMatesCached(ps).mates.some(
      (m) => [m.partAId, m.partBId].includes('axlePin') && [m.partAId, m.partBId].includes('block')
    );

  it('seats the axle-pin in the cross block hole', () => {
    expect(seated(parts)).toBe(false);
    expect(findMisalignedConnectors(parts, undefined, 0.1).length).toBe(1);
    const res = alignSmallMisalignments(parts);
    expect(res.aligned).toBe(1);
    expect(seated(res.parts)).toBe(true);
    expect(findMisalignedConnectors(res.parts, undefined, 0.1)).toEqual([]);
  });

  it('leaves larger gaps alone', () => {
    const far = parts.map((p) =>
      p.id === 'axlePin' || p.id === 'wheelBlock' ? { ...p, position: [p.position[0] + 0.3, p.position[1], p.position[2]] as Vec3 } : p
    );
    expect(alignSmallMisalignments(far).aligned).toBe(0);
  });
});
