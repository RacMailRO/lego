import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractConnectors } from './connectorExtractor';
import stored from './connectors.json';

const root = path.resolve(process.cwd(), 'public', 'ldraw');
function readLDrawFile(name: string): string | null {
  const n = name.replace(/\\/g, '/').toLowerCase();
  const candidates = n.startsWith('s/') ? [path.join(root, 'parts', n)] : [path.join(root, 'parts', n), path.join(root, 'p', n)];
  const all = [...candidates, ...candidates.map((c) => path.join(root, 'unofficial', path.relative(root, c)))];
  for (const file of all) if (fs.existsSync(file)) return fs.readFileSync(file, 'latin1');
  return null;
}
const antiStuds = async (id: string) =>
  (await extractConnectors(`${id}.dat`, readLDrawFile)).connectors
    .filter((c) => c.kind === 'anti_stud')
    .map((c) => c.origin);
const at = (list: number[][], x: number, z: number) => list.find((o) => Math.abs(o[0] - x) < 1e-3 && Math.abs(o[2] - z) < 1e-3)?.[1];

describe('anti-studs follow a stepped underside', () => {
  it('a 10° slope takes a plate under its thin end, one plate higher than under its thick end', async () => {
    const a = await antiStuds('4569');
    expect(a).toHaveLength(6);
    expect(at(a, 0, 2.5)).toBeCloseTo(-1.2, 3);
    expect(at(a, 0, -2.5)).toBeCloseTo(-0.8, 3);
  });

  it('a curved slope 3 x 1 x 2/3 steps up under its thin end', async () => {
    const a = await antiStuds('7302');
    expect(at(a, 0, 1)).toBeCloseTo(-0.8, 3);
    expect(at(a, 0, -1)).toBeCloseTo(-0.4, 3);
  });

  it('flat plates and bricks keep every anti-stud on their bottom face', async () => {
    for (const [id, h] of [['3710', -0.4], ['3020', -0.4], ['3001', -1.2], ['3039', -1.2]] as const) {
      const a = await antiStuds(id);
      expect(a.length).toBeGreaterThan(0);
      for (const o of a) expect(o[1]).toBeCloseTo(h, 3);
    }
  });

  it('connectors.json holds the anti-studs the extractor makes now (npm run extract:connectors)', async () => {
    const parts = ((stored as { parts?: unknown }).parts ?? stored) as Record<string, { connectors: Array<{ kind: string; source?: string; origin: number[] }> }>;
    const changed: string[] = [];
    for (const [id, e] of Object.entries(parts)) {
      const old = e.connectors.filter((c) => c.kind === 'anti_stud' && c.source === 'geometry').map((c) => c.origin);
      if (old.length === 0) continue;
      const now = await antiStuds(id);
      for (const o of old) {
        const y = at(now, o[0], o[2]);
        if (y === undefined || Math.abs(y - o[1]) > 1e-3) changed.push(`${id}@${o.join(',')}->${y}`);
      }
    }
    expect(changed).toEqual([]);
  });
});
