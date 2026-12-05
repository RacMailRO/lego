import { describe, expect, it } from 'vitest';
import { engagedDriveTrain, engageSelectors, type GearboxBranchLink, type GearboxCouplingTable } from './gearboxCoupling';

/** Two-stage box: input A, layshaft B, output C; ring r1/r2 join A-B at 2 or 3, ring r3 joins B-C at 0.5. */
function table(): GearboxCouplingTable {
  const link = (selectorId: string, drive: string, branch: string, ratio: number): GearboxBranchLink => ({
    selectorId,
    side: -1,
    ringPartId: `${selectorId}-ring`,
    gearPartId: `${selectorId}-gear`,
    driveModeId: drive,
    branchModeId: branch,
    ratioToBranch: ratio,
    label: selectorId,
  });
  const links = [link('r1', 'A', 'B', 2), link('r2', 'A', 'B', 3), link('r3', 'B', 'C', 0.5)];
  const group = (key: (l: GearboxBranchLink) => string) => {
    const m = new Map<string, GearboxBranchLink[]>();
    for (const l of links) m.set(key(l), [...(m.get(key(l)) ?? []), l]);
    return m;
  };
  return {
    byDriveMode: group((l) => l.driveModeId),
    byBranchMode: group((l) => l.branchModeId),
    bySelectorSide: new Map(links.map((l) => [`${l.selectorId}:-1`, l])),
    catchBySelectorId: new Map(),
  };
}

describe('engagedDriveTrain', () => {
  it('chains engaged rings through every stage, in either direction', () => {
    const t = engagedDriveTrain(table(), { r1: -1, r3: -1 }, 'A')!;
    expect(t.get('B')).toBeCloseTo(2);
    expect(t.get('C')).toBeCloseTo(1);
    const back = engagedDriveTrain(table(), { r1: -1, r3: -1 }, 'C')!;
    expect(back.get('A')).toBeCloseTo(1);
  });

  it('leaves a shaft out when its ring is in neutral', () => {
    expect([...engagedDriveTrain(table(), { r3: -1 }, 'A')!.keys()]).toEqual(['A']);
  });

  it('locks when two engaged rings demand different turns of one shaft', () => {
    expect(engagedDriveTrain(table(), { r1: -1, r2: -1 }, 'A')).toBeNull();
  });
});

describe('engageSelectors', () => {
  it('lets a ring into a gear only once the ring holding that shaft has let go', () => {
    const t = table();
    // r2 reaches its gear while r1 still grips the layshaft at another ratio: it waits in neutral
    const mid = engageSelectors(t, { r1: -1, r2: 0, r3: -1 }, { r2: -1 });
    expect(mid).toEqual({ r1: -1, r2: 0, r3: -1 });
    // once r1 lets go, r2 engages and the train runs at its ratio
    const done = engageSelectors(t, mid, { r1: 0, r2: -1 });
    expect(done).toEqual({ r1: 0, r2: -1, r3: -1 });
    expect(engagedDriveTrain(t, done, 'A')?.get('C')).toBeCloseTo(1.5);
  });
});
