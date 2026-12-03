import { describe, expect, it } from 'vitest';
import type { Quat, Vec3 } from '../core/types';
import { bandPose, bandStretch, isRubberBandPart, parseBandPathCircles, type RubberBandSpec } from './rubberBands';

const IDENTITY: Quat = [0, 0, 0, 1];
const pose = (position: Vec3, quaternion: Quat = IDENTITY) => ({ position, quaternion });

/** A band looped around two pins 2 studs apart, the band's frame at the first pin. */
function twoPinBand(): RubberBandSpec {
  return {
    bandId: 'band',
    rest: { position: [0, 0, 0], quaternion: IDENTITY, scale: [1, 1, 1] },
    points: [
      [0, 0, 0],
      [2, 0, 0],
    ],
    anchors: [
      { partId: 'fixedPin', local: [0, 0, 0] },
      { partId: 'leverPin', local: [0, 0, 0] },
    ],
    restLength: 4,
  };
}

describe('rubber bands', () => {
  it('reads the wrap circles of an LDCad band path in studs, LDraw y and z flipped', () => {
    const text = [
      '0 !LDCAD CONTENT [type=path] [looped=true]',
      '0 !LDCAD PATH_POINT [type=circle] [posOri=0 0 0 0 1 0 -1 0 0 0 0 1] [cirR=9]',
      '0 !LDCAD PATH_POINT [type=circle] [posOri=40 -20 2 0 1 0 -1 0 0 0 0 1] [cirR=2.5]',
      '0 !LDCAD PATH_POINT [type=bezier] [posOri=10 10 10 1 0 0 0 1 0 0 0 1]',
      '3 16 0 0 0 1 0 0 0 1 0',
    ].join('\n');
    const pts = parseBandPathCircles(text);
    expect(pts).toHaveLength(2);
    expect(pts[1][0]).toBeCloseTo(2);
    expect(pts[1][1]).toBeCloseTo(1);
    expect(pts[1][2]).toBeCloseTo(-0.1);
  });

  it('knows a rubber band by its part id or name', () => {
    expect(isRubberBandPart({ partId: 'ldraw-rubberbandround-hq-1__inline', name: 'x' })).toBe(true);
    expect(isRubberBandPart({ partId: 'ldraw-x', name: 'Rubber Band 2 x 2' })).toBe(true);
    expect(isRubberBandPart({ partId: 'ldraw-3001', name: 'Brick 2 x 4' })).toBe(false);
  });

  it('stretches when its anchors part and goes slack when they close in', () => {
    const spec = twoPinBand();
    const at = (x: number) => (id: string) => (id === 'leverPin' ? pose([x, 0, 0]) : pose([0, 0, 0]));
    expect(bandStretch(spec, at(2))).toBeCloseTo(0);
    expect(bandStretch(spec, at(3))).toBeCloseTo(2);
    expect(bandStretch(spec, at(1.5))).toBeLessThan(0);
  });

  it('is posed from its anchors: stretched along its length and swung with the lever', () => {
    const spec = twoPinBand();
    const rest = (id: string) => pose(id === 'leverPin' ? [2, 0, 0] : [0, 0, 0]);
    const stretched = bandPose(spec, (id) => (id === 'leverPin' ? pose([3, 0, 0]) : rest(id)), rest)!;
    expect(stretched.scale[0]).toBeCloseTo(1.5);
    expect(stretched.position[0]).toBeCloseTo(0);

    // The lever swings its pin up to (0, 2.5, 0): the band turns 90° and stretches to 2.5 studs
    const swung = bandPose(spec, (id) => (id === 'leverPin' ? pose([0, 2.5, 0]) : rest(id)), rest)!;
    const q = swung.quaternion;
    // its +x axis now points up +y
    const xAxis: Vec3 = [1 - 2 * (q[1] * q[1] + q[2] * q[2]), 2 * (q[0] * q[1] + q[3] * q[2]), 2 * (q[0] * q[2] - q[3] * q[1])];
    expect(xAxis[1]).toBeCloseTo(1);
    expect(swung.scale[0]).toBeCloseTo(1.25);
  });
});
