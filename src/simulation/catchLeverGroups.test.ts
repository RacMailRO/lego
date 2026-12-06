import { describe, expect, it } from 'vitest';
import type { GearboxSelectorSpec } from './mechanismGraph';
import { catchLeverGroups } from './remoteControl';

const sel = (id: string, angle: number, rest: number, gears: { neg?: string; pos?: string }, label: string) =>
  ({
    id,
    ringPartId: `ring-${id}`,
    negGearPartId: gears.neg,
    posGearPartId: gears.pos,
    negLabel: gears.neg ? label : undefined,
    posLabel: gears.pos ? label : undefined,
    restState: rest,
    shiftDistance: 0.5,
    catchCluster: { modeId: 'lever', angleForPosShift: angle, modeAxisSign: 1 },
  }) as unknown as GearboxSelectorSpec;

describe('catchLeverGroups', () => {
  it('turns two rings on one catch axle (42232 R/N/D) into one lever with a safe neutral', () => {
    const [group] = catchLeverGroups([
      sel('d', 0.279, 0, { neg: 'g1' }, 'D'),
      sel('r', 0.253, 1, { pos: 'g2' }, 'R'),
    ]);
    expect(group.selectorIds).toEqual(['d', 'r']);
    expect(group.positions.map((p) => p.label)).toEqual(['D', 'Neutru', 'R']);
    // Neutral sits inside the window where both rings round to 0, not on D's half-step boundary
    const neutral = group.positions[1].value;
    expect(neutral).toBeGreaterThan(-0.279 / 2);
    expect(neutral).toBeLessThan(-0.253 / 2);
  });

  it('leaves a ring alone when it is the only one on its catch axle', () => {
    expect(catchLeverGroups([sel('a', 0.3, 0, { neg: 'g1', pos: 'g2' }, 'X')])).toEqual([]);
  });
});
