import { describe, expect, it } from 'vitest';
import type { PartInstance, Vec3 } from '../core/types';
import { addSeatedPointPairs } from './collision';

const part = (id: string, ldraw: string, position: Vec3): PartInstance => ({
  id,
  partId: `ldraw-${ldraw}`,
  name: id,
  position,
  quaternion: [0, 0, 0, 1],
  color: '#ffffff',
  groupId: null,
  lockedAxes: { x: false, y: false, z: false },
});

describe('parts seated through snap points are cleared like mated ones', () => {
  it('a tyre pushed onto its rim, but not one beside it', () => {
    // 574 tyre seat at z 0.275, 6248 rim seat at z 0.075: the tyre sits 0.2 lower when seated
    const parts = [
      part('rim', '6248', [0, 0, 0]),
      part('tyre', '574', [0, 0, -0.2]),
      part('rim2', '6248', [5, 0, 0]),
      part('tyre2', '574', [5, 0.3, -0.2]),
    ];
    const pairs = new Set<string>();
    addSeatedPointPairs(parts, pairs);
    expect([...pairs]).toEqual(['rim|tyre']);
  });

  it('a brick standing on the studs of a plate', () => {
    // 3022 plate 2x2 (studs at its top, y 0) and a 3003 brick 2x2 (1.2 high) standing on it
    const parts = [part('plate', '3022', [0, 0, 0]), part('brick', '3003', [0, 1.2, 0]), part('far', '3003', [0, 3, 0])];
    const pairs = new Set<string>();
    addSeatedPointPairs(parts, pairs);
    expect([...pairs]).toEqual(['brick|plate']);
  });
});
