import { describe, expect, it } from 'vitest';
import { remainingOf, usedByKey } from './usePdfBuildStore';

describe('pieces left in the set inventory', () => {
  const inventory = [
    { ldraw_part: '3022', ldraw_color: 0, quantity: 1 },
    { ldraw_part: '6141', ldraw_color: 47, quantity: 2 },
    { ldraw_part: '3713', ldraw_color: 4, quantity: 3 },
  ];
  const scene = [
    { id: 'a', partId: 'ldraw-3022' },
    { id: 'b', partId: 'ldraw-6141' },
    { id: 'c', partId: 'ldraw-3713' },
    { id: 'd', partId: 'ldraw-3713' },
  ];
  const colors = { a: 0, b: 47, c: 4, d: 4, gone: 4 };

  it('counts pieces built in over all steps, once each, ignoring parts deleted from the scene', () => {
    const used = usedByKey({ step_011: ['a', 'b', 'gone'], step_012: ['c', 'd', 'c'] }, colors, scene);
    expect(remainingOf(inventory, used, '3022', 0)).toBe(0);
    expect(remainingOf(inventory, used, '6141', 47)).toBe(1);
    expect(remainingOf(inventory, used, '3713', 4)).toBe(1);
  });

  it('matches on colour too, and has no limit for parts the set does not list', () => {
    const used = usedByKey({ s: ['c'] }, { c: 1 }, scene);
    expect(remainingOf(inventory, used, '3713', 4)).toBe(3);
    expect(remainingOf(inventory, used, '3713', 1)).toBeNull();
  });
});
