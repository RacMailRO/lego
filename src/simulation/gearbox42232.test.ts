import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractConnectors } from '../ldraw/connectorExtractor';
import { extractShiftDrumProfile, getShiftDrumProfile, grooveOffsetAt } from './shiftDrums';

const root = path.resolve(process.cwd(), 'public', 'ldraw');
function readLDrawFile(name: string): string | null {
  const n = name.replace(/\\/g, '/').toLowerCase();
  const candidates = n.startsWith('s/') ? [path.join(root, 'parts', n)] : [path.join(root, 'parts', n), path.join(root, 'p', n)];
  const all = [...candidates, ...candidates.map((c) => path.join(root, 'unofficial', path.relative(root, c)))];
  for (const file of all) if (fs.existsSync(file)) return fs.readFileSync(file, 'latin1');
  return null;
}
const gearOf = async (id: string) =>
  (await extractConnectors(`${id}.dat`, readLDrawFile)).connectors.find((c) => c.kind === 'gear');
const hasPart = (id: string) => readLDrawFile(`${id}.dat`) !== null;

describe('42232 gearbox: shift drums, differential and bevels', () => {
  it.skipIf(!hasPart('7445'))('reads the cam groove of a changeover drum: three shift steps per turn on 7445', () => {
    const profile = extractShiftDrumProfile(readLDrawFile('7445.dat')!)!;
    expect(profile.samples).toHaveLength(72);
    // Plateaus at the centre and about half a stud along the axis (the driving ring's travel)
    const shifted = profile.samples.map((v) => v > 0.35);
    const steps = shifted.filter((v, i) => v && !shifted[(i + 71) % 72]).length;
    expect(steps).toBe(3);
    expect(Math.max(...profile.samples)).toBeGreaterThan(0.4);
    expect(Math.min(...profile.samples)).toBeGreaterThan(-0.1);
    // The stored table matches the mesh
    expect(getShiftDrumProfile('ldraw-7445')?.samples).toEqual(profile.samples);
  });

  it('interpolates the groove between samples and wraps round the turn', () => {
    const profile = { samples: [0, 1, 0, -1] };
    expect(grooveOffsetAt(profile, Math.PI / 4)).toBeCloseTo(0);
    expect(grooveOffsetAt(profile, (3 * Math.PI) / 4)).toBeCloseTo(1);
    expect(grooveOffsetAt(profile, Math.PI / 2)).toBeCloseTo(0.5);
    expect(grooveOffsetAt(profile, (3 * Math.PI) / 4 + 2 * Math.PI)).toBeCloseTo(1);
  });

  it('whole-ring tooth primitives make a gear about their shared axis, not a rack (4143, 65413)', async () => {
    expect(await gearOf('4143')).toMatchObject({ axis: [0, 0, 1], gear: { teeth: 14, type: 'bevel' } });
    expect(await gearOf('65413')).toMatchObject({ axis: [0, 0, 1], gear: { teeth: 28, type: 'double_bevel' } });
  });

  it('the 2023+ 14T and 22T bevels mesh 1.25 and 2 studs from the partner axis', async () => {
    expect((await gearOf('69762'))?.gear?.pitchRadius).toBeCloseTo(1.25);
    expect((await gearOf('69761'))?.gear?.pitchRadius).toBeCloseTo(1.96, 1);
  });
});
