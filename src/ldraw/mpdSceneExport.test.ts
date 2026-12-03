import { describe, expect, it } from 'vitest';
import type { PartInstance, Quat, Vec3 } from '../core/types';
import { parseMPDText } from './mpdImporter';
import { exportPartsToSteppedMPD } from '../pdf/mpdExport';
import { exportSceneToMPD } from './mpdSceneExport';

const part = (id: string, partId: string, position: Vec3, extra: Partial<PartInstance> = {}): PartInstance => ({
  id,
  partId,
  name: id,
  position,
  quaternion: [0, 0, 0, 1] as Quat,
  color: '#05131d',
  groupId: null,
  lockedAxes: { x: false, y: false, z: false },
  ...extra,
});

describe('scene export to .mpd', () => {
  it('keeps the build steps of an imported model and makes editor parts a step each', async () => {
    const parts = [
      part('a', 'ldraw-3713', [0, 0, 0], { buildStep: 0 }),
      part('b', 'ldraw-3713', [1, 0, 0], { buildStep: 0 }),
      part('c', 'ldraw-32523', [0, 1, 0], { buildStep: 1 }),
      part('d', 'ldraw-2780', [2, 0, 0]),
      part('motor', 'motor-m', [3, 0, 0]),
    ];
    const res = await exportSceneToMPD(parts, 'Test model');
    expect(res.written).toBe(4);
    expect(res.skipped).toBe(1);
    const back = parseMPDText(res.text);
    expect(back.placements.map((p) => p.ldrawId)).toEqual(['3713', '3713', '32523', '2780']);
    expect(back.placements.map((p) => p.step)).toEqual([0, 0, 1, 2]);
    expect(back.placements[1].matrix.elements[12]).toBeCloseTo(20);
  });

  it('writes custom part files from an imported .mpd into the file', () => {
    const files = new Map([
      ['spring__inline.dat', '0 Arc amortizor\n0 Name: spring__inline.dat\n1 16 0 0 0 1 0 0 0 1 0 0 0 1 coil.dat'],
      ['coil.dat', '0 coil\n3 16 0 0 0 1 0 0 0 1 0'],
    ]);
    const text = exportPartsToSteppedMPD([part('s', 'ldraw-spring__inline', [0, 0, 0])], {
      title: 'm',
      steps: [{ partIds: ['s'] }],
      colorCodeFor: () => 16,
      embeddedFile: (n) => files.get(n.toLowerCase()) ?? null,
    });
    expect(text).toContain('0 FILE spring__inline.dat');
    expect(text).toContain('0 FILE coil.dat');
    const back = parseMPDText(text);
    expect(back.placements.map((p) => p.ldrawId)).toEqual(['spring__inline']);
    expect([...back.embeddedDatFiles.keys()].sort()).toEqual(['coil.dat', 'spring__inline.dat']);
  });
});
