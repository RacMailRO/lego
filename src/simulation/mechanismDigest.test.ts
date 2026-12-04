import { describe, expect, it } from 'vitest';
import type { PartInstance, Quat, Vec3 } from '../core/types';
import {
  computeMechanismDigest,
  formatBenchmarkComparison,
  shufflePartOrderAndIds,
  type BenchmarkSnapshot,
} from './mechanismDigest';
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

describe('mechanismDigest', () => {
  it('produces identical digestHash under UUID renaming and invariant counts under shuffle', () => {
    // 3673 pin & 3704 axle have local axis +X; rotate 90deg around Z so they align with +Y
    const qAxisY: Quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
    // Gears (3648, 3647) have local axis +Z; rotate +90deg around X so they align with +Y
    const qGearY: Quat = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
    // Rotate 32524 (1x7 beam along Z) 90deg around Y so holes run along X = [-3..+3]
    const qBeamX: Quat = [0, Math.SQRT1_2, 0, Math.SQRT1_2];
    const base = [
      part('b1', '32524', [0, 0, 0], qBeamX, true), // 1x7 liftarm fixed along X
      part('p1', '3673', [-3, 0.5, 0], qAxisY), // frictionless pin at x=-3
      part('arm', '32316', [-3, 1, 0], [0, 0, 0, 1]), // hinged 1x5 liftarm along Z at x=-3 (1 DOF)
      part('a1', '3704', [1, 0.5, 0], qAxisY), // 2M axle at x=1 (spins in round hole of b1, rigid in g1)
      part('g1', '3648', [1, 1, 0], qGearY), // 24T gear at x=1
      part('a2', '3704', [3, 0.5, 0], qAxisY), // 2M axle at x=3
      part('g2', '3647', [3, 1, 0], qGearY), // 8T gear at x=3 meshing 2 studs from g1 (1 DOF coupled)
    ];

    const h0 = computeMechanismDigest(base, analyzeSceneMobility(base));
    expect(h0.mateCount).toBeGreaterThanOrEqual(5);
    expect(h0.dof).toBe(2);
    for (const seed of [1, 42, 999]) {
      const renamedOnly = base.map((p, i) => ({ ...p, id: `uuid-${seed}-${i}` }));
      const hRenamed = computeMechanismDigest(renamedOnly, analyzeSceneMobility(renamedOnly));
      expect(hRenamed.digestHash).toBe(h0.digestHash);

      const shuffled = shufflePartOrderAndIds(base, seed);
      expect(shuffled.map((p) => p.id)).not.toEqual(base.map((p) => p.id));
      const hShuf = computeMechanismDigest(shuffled, analyzeSceneMobility(shuffled));
      expect(hShuf.bodyCount).toBe(h0.bodyCount);
      expect(hShuf.dof).toBe(h0.dof);
      expect(hShuf.mateCount).toBe(h0.mateCount);
      expect(hShuf.orphanCount).toBe(h0.orphanCount);
    }
  });

  it('tracks orphanCount accurately when an unattached floating part is added', () => {
    const qPinY: Quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
    const connected = [
      part('beamA', '32524', [0, 0, 0], [0, 0, 0, 1], true),
      part('pin', '3673', [0, 0.5, 0], qPinY),
      part('beamB', '32316', [0, 1, 0]),
    ];
    const dConnected = computeMechanismDigest(connected, analyzeSceneMobility(connected));
    expect(dConnected.mateCount).toBeGreaterThanOrEqual(2);
    expect(dConnected.orphanCount).toBe(0);

    const withOrphan = [...connected, part('floating', '32316', [20, 20, 20])];
    const dWithOrphan = computeMechanismDigest(withOrphan, analyzeSceneMobility(withOrphan));
    expect(dWithOrphan.orphanCount).toBe(1);
  });

  it('formats comparison delta table cleanly', () => {
    const emptyDigest = computeMechanismDigest([], analyzeSceneMobility([]));
    const snapA: BenchmarkSnapshot = {
      createdAt: 't0',
      models: [
        {
          file: 'm1.mpd',
          importMs: 10,
          matesMs: 5,
          solveMs: 20,
          digest: { ...emptyDigest, partCount: 100, mateCount: 80, orphanCount: 5, oversizedWarnings: 1 },
          limitScanMs: 50,
          totalTravelDeg: 90,
        },
      ],
    };
    const snapB: BenchmarkSnapshot = {
      createdAt: 't1',
      models: [
        {
          file: 'm1.mpd',
          importMs: 10,
          matesMs: 5,
          solveMs: 12,
          digest: { ...emptyDigest, partCount: 100, mateCount: 86, orphanCount: 1, oversizedWarnings: 0 },
          limitScanMs: 30,
          totalTravelDeg: 135,
        },
      ],
    };
    const out = formatBenchmarkComparison(snapA, snapB);
    expect(out).toContain('| m1.mpd | 100 | +6 | -4 | -1 | 0 | 0 | -8ms | +45° | -20ms |');
  });
});
