import { describe, expect, it } from 'vitest';
import type { PartInstance, Quat, Vec3 } from '../core/types';
import { analyzeMobility } from './mobility';
import { selectiveFrictionPinLinks } from './frictionPins';
import { detectSceneMatesCached } from './sceneMates';
import { analyzeSceneMobility } from './sceneMobility';

const part = (
  id: string,
  ldrawId: string,
  position: Vec3,
  quaternion: Quat = [0, 0, 0, 1],
  fixed = false
): PartInstance => ({
  id,
  partId: `ldraw-${ldrawId}`,
  name: id,
  position,
  quaternion,
  color: '#cbd5e1',
  groupId: null,
  lockedAxes: { x: false, y: false, z: false },
  ...(fixed ? { mechanical: { fixed: true } } : {}),
});

describe('selectiveFrictionPinLinks & oversized component rescue', () => {
  // 2780 friction pin has axis +X; rotate 90deg around Z so it aligns with beam hole axis +Y
  const qPinY: Quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2];

  it('locks decorative 1-2 part friction-pinned trim while keeping freeFrictionPinIds movable', () => {
    // 7-part scene (>6 threshold): fixed frame (b1 + b2 + b3 rigidized via pins) + 1 decorative trim beam on 1 friction pin
    const parts: PartInstance[] = [
      part('b1', '32524', [0, 0, 0], [0, 0, 0, 1], true),
      part('pA', '2780', [0, 0.5, -1], qPinY),
      part('pB', '2780', [0, 0.5, 1], qPinY),
      part('b2', '32524', [0, 1, 0]),
      part('b3', '32524', [0, -1, 0]),
      part('pC', '2780', [0, -0.5, -1], qPinY),
      part('pD', '2780', [0, -0.5, 1], qPinY),
      // Decorative 1-part trim pinned at z = +3 by a single friction pin
      part('fpin', '2780', [0, 1.5, 3], qPinY),
      part('trim', '32316', [0, 2, 3]),
    ];

    const reportAuto = analyzeSceneMobility(parts);
    expect(reportAuto.analysis.movableIds.has('trim')).toBe(false);
    expect(reportAuto.mobility.dof).toBe(0);

    // Explicitly freeing the pin on demand unlocks the trim DOF again
    const reportFreed = analyzeSceneMobility(parts, {
      freeFrictionPinIds: new Set(['fpin']),
    });
    expect(reportFreed.analysis.movableIds.has('trim')).toBe(true);
    expect(reportFreed.mobility.dof).toBe(1);
  });

  it('keeps multi-part articulated door assemblies (>2 parts) on friction pins movable', () => {
    const parts: PartInstance[] = [
      part('frame', '32524', [0, 0, 0], [0, 0, 0, 1], true),
      part('p1', '2780', [0, 0.5, 0], qPinY),
      // Door made of 4 sub-parts rigidly joined at y=1..3, aligned on integer Z holes
      part('doorBase', '32524', [0, 1, 0]),
      part('dPinA', '2780', [0, 1.5, 1], qPinY),
      part('dPinB', '2780', [0, 1.5, 2], qPinY),
      part('doorPanel', '32316', [0, 2, 2]),
      part('dPinC', '2780', [0, 2.5, 2], qPinY),
      part('dPinD', '2780', [0, 2.5, 3], qPinY),
      part('doorTop', '32316', [0, 3, 2]),
    ];

    const report = analyzeSceneMobility(parts);
    expect(report.analysis.movableIds.has('doorBase')).toBe(true);
    expect(report.analysis.movableIds.has('doorPanel')).toBe(true);
    expect(report.analysis.movableIds.has('doorTop')).toBe(true);
    expect(report.mobility.dof).toBeGreaterThanOrEqual(1);
  });

  it('keeps friction pins inside closed 4-bar linkages unlocked', () => {
    const { mateParts, mates } = detectSceneMatesCached([]);
    void mateParts;
    void mates;
    // Closed 4-bar loop: ground (b0) + crank (b1) + coupler (b2) + rocker (b3), one joint uses friction pin
    const parts: PartInstance[] = [
      part('b0', '32524', [0, 0, 0], [0, 0, 0, 1], true),
      part('b1', '32524', [0, 1, 0]),
      part('b2', '32524', [0, 2, 0]),
      part('b3', '32524', [0, 1, 3]),
      part('dummy1', '32524', [10, 0, 0]),
      part('dummy2', '32524', [11, 0, 0]),
      part('dummy3', '32524', [12, 0, 0]),
    ];
    const loopMates = [
      { id: 'm01', joint: 'revolute' as const, partAId: 'b0', connectorAId: 'c1', partBId: 'b1', connectorBId: 'c1', point: [0, 0.5, 0] as Vec3, axis: [0, 1, 0] as Vec3, overlap: 1, friction: false },
      { id: 'm12', joint: 'revolute' as const, partAId: 'b1', connectorAId: 'c2', partBId: 'b2', connectorBId: 'c1', point: [0, 1.5, 1] as Vec3, axis: [0, 1, 0] as Vec3, overlap: 1, friction: true },
      { id: 'm23', joint: 'revolute' as const, partAId: 'b2', connectorAId: 'c2', partBId: 'b3', connectorBId: 'c1', point: [0, 1.5, 3] as Vec3, axis: [0, 1, 0] as Vec3, overlap: 1, friction: false },
      { id: 'm30', joint: 'revolute' as const, partAId: 'b3', connectorAId: 'c2', partBId: 'b0', connectorBId: 'c2', point: [0, 0.5, 3] as Vec3, axis: [0, 1, 0] as Vec3, overlap: 1, friction: false },
    ];
    // Not a bridge edge, so selectiveFrictionPinLinks must leave m12 unlocked
    expect(selectiveFrictionPinLinks(parts, loopMates, [])).toEqual([]);
  });

  it('solves 150-body chains directly under raised MAX_UNKNOWNS and rescues an oversized (>400 body) chain via frictionPinMates', () => {
    const chain150Parts = Array.from({ length: 150 }, (_, i) => ({
      id: `m150-${i}`,
      position: [i * 2, 0, 0] as Vec3,
      fixed: i === 0,
      weight: i === 0 ? 10 : 1,
    }));
    const chain150Mates = Array.from({ length: 149 }, (_, i) => ({
      id: `m150e-${i}`,
      joint: 'revolute' as const,
      partAId: `m150-${i}`,
      connectorAId: 'cA',
      partBId: `m150-${i + 1}`,
      connectorBId: 'cB',
      point: [i * 2 + 1, 0, 0] as Vec3,
      axis: [0, 1, 0] as Vec3,
      overlap: 1,
    }));
    const solved150 = analyzeMobility(chain150Parts, chain150Mates);
    expect(solved150.warnings.some((w) => /prea mare/i.test(w))).toBe(false);

    // 410 independent rigid bodies in a chain exceeding MAX_UNKNOWNS/6 (400): 405 friction pins + 4 free hinges
    const count = 410;
    const mobParts = Array.from({ length: count }, (_, i) => ({
      id: `p-${i}`,
      position: [i * 2, 0, 0] as Vec3,
      fixed: i === 0,
      weight: i === 0 ? 10 : 1,
    }));
    const chainMates = Array.from({ length: count - 1 }, (_, i) => ({
      id: `m-${i}`,
      joint: 'revolute' as const,
      partAId: `p-${i}`,
      connectorAId: 'cA',
      partBId: `p-${i + 1}`,
      connectorBId: 'cB',
      point: [i * 2 + 1, 0, 0] as Vec3,
      axis: [0, 1, 0] as Vec3,
      overlap: 1,
      friction: i < count - 5,
    }));

    const withoutRescue = analyzeMobility(mobParts, chainMates);
    expect(withoutRescue.warnings.some((w) => /prea mare/i.test(w))).toBe(true);

    const frictionPinMates = chainMates
      .filter((m) => m.friction)
      .map((m) => [m.partAId, m.partBId] as [string, string]);
    const withRescue = analyzeMobility(mobParts, chainMates, { frictionPinMates });
    expect(withRescue.warnings.some((w) => /prea mare/i.test(w))).toBe(false);
    expect(withRescue.dof).toBeGreaterThanOrEqual(4);
  }, 15_000);
});
