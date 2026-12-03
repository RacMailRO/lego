import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractConnectors } from './connectorExtractor';

const root = path.resolve(process.cwd(), 'public', 'ldraw');
function readLDrawFile(name: string): string | null {
  const n = name.replace(/\\/g, '/').toLowerCase();
  const candidates = n.startsWith('s/') ? [path.join(root, 'parts', n)] : [path.join(root, 'parts', n), path.join(root, 'p', n)];
  const all = [...candidates, ...candidates.map((c) => path.join(root, 'unofficial', path.relative(root, c)))];
  for (const file of all) if (fs.existsSync(file)) return fs.readFileSync(file, 'latin1');
  return null;
}
const connectors = async (id: string) => (await extractConnectors(`${id}.dat`, readLDrawFile)).connectors;
const has = (id: string) => fs.existsSync(path.join(root, 'unofficial', 'parts', `${id}.dat`));

describe('42232 front axle: suspension arms, steering bearing and wheel hub', () => {
  it.skipIf(!has('4423') || !has('7558'))('the 7 x 7 suspension arms hold a towball in a socket at their tip', async () => {
    for (const id of ['4423', '7558']) {
      const sockets = (await connectors(id)).filter((c) => c.kind === 'ball_socket');
      expect(sockets.map((c) => c.origin)).toEqual([[0, 0, 6]]);
    }
  });

  it.skipIf(!has('7169') || !has('7168'))('the wheel hub turns on its steering bearing: a smooth pin meets a round hole on one axis', async () => {
    const pin = (await connectors('7169')).find((c) => c.kind === 'pin_male');
    const hole = (await connectors('7168')).find((c) => c.kind === 'pin_hole' && c.origin[0] === 0 && c.origin[1] === 0);
    expect(pin).toMatchObject({ origin: [0, 0, 0.75], friction: false });
    expect(hole?.origin).toEqual([0, 0, -0.75]);
    // In the model the hub sits 1.5 studs along the bearing's spin axis: the two meet
    expect(pin!.origin[2] - hole!.origin[2]).toBeCloseTo(1.5);
    expect(Math.abs(pin!.axis[2])).toBeCloseTo(1);
  });

  it('a skeleton arm has a clip at each end, on the axis of the bar it grips', async () => {
    const clips = (await connectors('93609')).filter((c) => c.kind === 'clip');
    expect(clips).toHaveLength(2);
    expect(clips.some((c) => c.origin.every((v) => Math.abs(v) < 1e-6))).toBe(true);
  });
});
