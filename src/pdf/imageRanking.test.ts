import { describe, expect, it } from 'vitest';
import type { PartInstance, Vec3 } from '../core/types';
import { preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import { hintTargets, rankByAutoView, rankByImage, type ProjectFn, type StepLayoutHint } from './imageRanking';
import type { PlacementSuggestion } from './placementSuggestions';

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

/** Front view: world x -> screen right, world y -> screen up */
const front: ProjectFn = (v) => ({ x: v.x / 10, y: v.y / 10 });

const suggestion = (x: number, score: number): PlacementSuggestion =>
  ({
    position: [x, 0, 0],
    quaternion: [0, 0, 0, 1],
    score,
    mates: 1,
    partnerIds: ['hub'],
    candidate: {},
  }) as unknown as PlacementSuggestion;

describe('picture-based ranking (M3)', () => {
  it('maps new-part boxes into the model box', () => {
    const hint: StepLayoutHint = {
      diagram_size: [400, 300],
      model_bbox: [100, 100, 300, 200],
      regions: [[250, 120, 300, 180]],
    };
    const [t] = hintTargets(hint);
    expect(t.u).toBeCloseTo(0.875);
    expect(t.v).toBeCloseTo(0.5);
    expect(hintTargets({ ...hint, model_bbox: null })).toEqual([]);
    // a part drawn beside the model body (in flight) is read as "on that side of the model"
    const [f] = hintTargets({ ...hint, body_bbox: [100, 100, 200, 200] });
    expect(f.u).toBe(1);
    expect(f.v).toBeCloseTo(0.5);
  });

  it('prefers the candidate on the side where the picture outlines the new part', async () => {
    const hub = part('hub', '27940', [0, 0, 0]);
    const bush = part('bush', '32123b', [9, 0, 0]);
    await preloadNodeProjectGeometries([hub, bush]);
    // equal connection scores, one candidate left of the hub, one right
    const left = suggestion(-1.25, 12);
    const right = suggestion(1.25, 12);
    // picture: model spans x 0..300, new part drawn at the right end
    const hint: StepLayoutHint = {
      diagram_size: [300, 100],
      model_bbox: [0, 0, 300, 100],
      regions: [[240, 20, 300, 80]],
    };

    const ranked = rankByImage([left, right], bush, [hub], front, hint);
    expect(ranked[0].position[0]).toBeCloseTo(1.25);
    expect(ranked[0].imageScore).toBeGreaterThan(ranked[1].imageScore);
    expect(ranked[0].baseScore).toBe(12);

    // without a hint the order and scores are unchanged
    const plain = rankByImage([left, right], bush, [hub], front, null);
    expect(plain.map((s) => s.imageScore)).toEqual([0, 0]);
  }, 60000);

  it('guesses the manual view when the model is not turned like the picture', async () => {
    // a 7-hole beam lies along z: from the side it is wide and flat, end-on it is narrow
    const beam = part('beam', '32524', [0, 0, 0]);
    const bush = part('bush', '32123b', [0, 5, 0]);
    await preloadNodeProjectGeometries([beam, bush]);
    const atEnd = { ...suggestion(0, 12), position: [0, 0, 3] as Vec3 };
    const atMiddle = suggestion(0, 12);
    // picture: a wide, flat model with the new part outlined at its right end
    const hint: StepLayoutHint = {
      diagram_size: [400, 120],
      model_bbox: [0, 40, 400, 80],
      regions: [[360, 40, 400, 80]],
    };
    const { ranked, view } = rankByAutoView([atMiddle, atEnd], bush, [beam], hint);
    expect(view).not.toBeNull();
    // the chosen view sees the beam from the side, where the end and the middle differ
    expect(ranked[0].imageScore).toBeGreaterThan(ranked[1].imageScore);
    expect(Math.abs(ranked[0].position[2])).toBeGreaterThan(1);
    expect(rankByAutoView([atMiddle, atEnd], bush, [beam], null).view).toBeNull();
  }, 60000);
});
