import { describe, expect, it } from 'vitest';
import type { PartInstance, Vec3 } from '../core/types';
import { preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import { suggestPlacements } from './placementSuggestions';

const part = (id: string, ldraw: string, position: Vec3): PartInstance => ({
  id,
  partId: `ldraw-${ldraw}`,
  name: id,
  position,
  quaternion: [0, 0, 0, 1],
  color: '#a0a5a9',
  groupId: null,
  lockedAxes: { x: false, y: false, z: false },
});

// Road Roller (42233) step 3: half bushes go on the axle stubs of the 27940 connector
describe('suggestPlacements', () => {
  it('offers collision-free poses on the axle stubs, and not the taken spot again', async () => {
    const hub = part('hub', '27940', [0, 0, 0]);
    const bush = part('bush', '32123b', [6, 0, 0]);
    await preloadNodeProjectGeometries([hub, bush]);

    const first = suggestPlacements(bush, [hub, bush], { maxResults: 10 });
    expect(first.length).toBeGreaterThan(0);
    for (const s of first) {
      expect(s.mates).toBeGreaterThan(0);
      expect(s.partnerIds).toEqual(['hub']);
    }
    // distinct positions (symmetric rolls collapsed)
    const keys = new Set(first.map((s) => s.position.map((v) => v.toFixed(2)).join(',')));
    expect(keys.size).toBe(first.length);

    // place the best one, then ask for a second half bush: the taken spot is not offered again
    const placed: PartInstance = {
      ...bush,
      id: 'bush1',
      position: first[0].position,
      quaternion: first[0].quaternion,
    };
    const bush2 = part('bush2', '32123b', [6, 0, 0]);
    const second = suggestPlacements(bush2, [hub, placed, bush2], { maxResults: 10 });
    expect(second.length).toBeGreaterThan(0);
    const taken = first[0].position;
    for (const s of second) {
      const d = Math.hypot(s.position[0] - taken[0], s.position[1] - taken[1], s.position[2] - taken[2]);
      expect(d).toBeGreaterThan(0.2);
    }
  }, 60000);
});
