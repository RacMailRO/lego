import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { extractConnectors } from './connectorExtractor';
import { printedVariantBase } from './ldrawLoader';
import { antiStudPoints, connectorsToConnectionPoints, getPartConnectors, tubePinHolePoints } from './connectorRegistry';
import { areConnectorsCompatible, arePointsCompatible } from '../snap/snapEngine';
import type { ConnectionPoint } from '../core/types';

const root = path.resolve(process.cwd(), 'public', 'ldraw');
function readLDrawFile(name: string): string | null {
  const n = name.replace(/\\/g, '/').toLowerCase();
  const candidates = n.startsWith('s/')
    ? [path.join(root, 'parts', n)]
    : [path.join(root, 'parts', n), path.join(root, 'p', n)];
  const all = [...candidates, ...candidates.map((c) => path.join(root, 'unofficial', path.relative(root, c)))];
  for (const file of all) if (fs.existsSync(file)) return fs.readFileSync(file, 'latin1');
  return null;
}

async function pointsOf(id: string): Promise<{ points: ConnectionPoint[]; description: string }> {
  const res = await extractConnectors(`${id}.dat`, readLDrawFile);
  return {
    // As resolveConnectionPoints: footprint anti-studs from the geometry win over the description rule
    points: [
      ...connectorsToConnectionPoints(res.connectors),
      ...(res.connectors.some((c) => c.kind === 'anti_stud') ? [] : antiStudPoints(res.description)),
    ],
    description: res.description,
  };
}

describe('stud snap points', () => {
  it('a plate stacks on a plate: anti-studs sit one plate height under the studs, facing them', async () => {
    const { points, description } = await pointsOf('3022');
    expect(description).toMatch(/Plate\s+2\s+x\s+2/);
    const studs = points.filter((p) => p.kind === 'stud');
    const anti = points.filter((p) => p.kind === 'anti_stud');
    expect(studs).toHaveLength(4);
    expect(anti).toHaveLength(4);
    expect(areConnectorsCompatible('stud', 'anti_stud')).toBe('rigid');
    for (const s of studs) {
      expect(s.axis[1]).toBeCloseTo(1, 5);
      expect(s.position[1]).toBeCloseTo(0, 3);
      // Each stud has an anti-stud right below it, 8 LDU (0.4 stud) down
      const below = anti.find((a) => Math.abs(a.position[0] - s.position[0]) < 1e-3 && Math.abs(a.position[2] - s.position[2]) < 1e-3);
      expect(below).toBeDefined();
      expect(below!.position[1]).toBeCloseTo(-0.4, 3);
      expect(below!.axis[1]).toBeCloseTo(-1, 5);
    }
  });

  it('a 1x2 grille tile has two anti-studs along its length; a 1x1 round plate has one', async () => {
    const grille = await pointsOf('2412b');
    const anti = grille.points.filter((p) => p.kind === 'anti_stud');
    expect(anti).toHaveLength(2);
    expect(Math.abs(anti[0].position[0] - anti[1].position[0])).toBeCloseTo(1, 3);
    expect(anti[0].position[2]).toBeCloseTo(anti[1].position[2], 3);
    const round = await pointsOf('6141');
    expect(round.points.filter((p) => p.kind === 'anti_stud')).toHaveLength(1);
  });

  it('a Technic pin offers a stud at each free tip, pointing outward', async () => {
    const res = await extractConnectors('2780.dat', readLDrawFile);
    const tips = connectorsToConnectionPoints(res.connectors).filter((p) => p.kind === 'stud');
    expect(tips.length).toBeGreaterThanOrEqual(2);
    for (const t of tips) {
      const pos = new THREE.Vector3(...t.position);
      const axis = new THREE.Vector3(...t.axis);
      // Outward: the tip lies further along the axis than the stud base
      expect(pos.clone().add(axis.clone().multiplyScalar(0.2)).length()).toBeGreaterThan(pos.length());
      expect(pos.length()).toBeGreaterThan(0.5);
    }
  });

  it('the description rule covers only System plates, tiles and bricks', () => {
    expect(antiStudPoints('Technic Beam  1 x  9 Thick')).toHaveLength(0);
    expect(antiStudPoints('Technic Brick  1 x  4 with Holes')).toHaveLength(0);
    expect(antiStudPoints('Brick  2 x  4')).toHaveLength(8);
    expect(antiStudPoints('Brick  2 x  4')[0].position[1]).toBeCloseTo(-1.2, 5);
  });

  it('Type 2 pins (no connect*.dat shaft) get the same two pin halves as the classic pin', async () => {
    const classic = await extractConnectors('2780.dat', readLDrawFile);
    const type2 = await extractConnectors('61332.dat', readLDrawFile);
    const halves = (r: typeof classic) =>
      r.connectors.filter((c) => c.kind === 'pin_male').map((c) => [c.origin[0], c.length, c.friction]).sort();
    expect(halves(type2)).toEqual(halves(classic));
    // Long pin: a 1L half and a 2L half on either side of the collar
    const long = await extractConnectors('42924.dat', readLDrawFile);
    expect(long.connectors.filter((c) => c.kind === 'pin_male').map((c) => c.length).sort()).toEqual([1, 2]);
  });

  it('slopes, curved slopes (even with a cut-out) and Technic bricks get footprint anti-studs', async () => {
    for (const [id, n] of [['11477', 2], ['54200', 1], ['15068', 4], ['29120', 2], ['3701', 4]] as const) {
      const { points } = await pointsOf(id);
      expect(points.filter((p) => p.kind === 'anti_stud'), id).toHaveLength(n);
    }
    // Technic Brick 1 x 4: receptacles 24 LDU (1.2 studs) under the top, one stud apart
    const anti = (await pointsOf('3701')).points.filter((p) => p.kind === 'anti_stud');
    for (const a of anti) expect(a.position[1]).toBeCloseTo(-1.2, 3);
    // Technic panels are studless
    expect((await pointsOf('2438')).points.some((p) => p.kind === 'anti_stud')).toBe(false);
  });

  it('a tyre seats on a wheel rim, coaxially', async () => {
    const tyre = (await pointsOf('30699')).points.find((p) => p.kind === 'tyre');
    const rim = (await pointsOf('56145')).points.find((p) => p.kind === 'rim');
    expect(tyre && rim).toBeTruthy();
    expect(areConnectorsCompatible('tyre', 'rim')).toBe('rigid');
    expect(Math.abs(tyre!.axis[2])).toBeCloseTo(1, 5);
    expect(Math.abs(rim!.axis[2])).toBeCloseTo(1, 5);
  });

  it('a plain bar plugs in like a stud at both ends', async () => {
    const ends = (await pointsOf('87994')).points.filter((p) => p.kind === 'stud');
    expect(ends).toHaveLength(2);
    expect(ends[0].axis[1] * ends[1].axis[1]).toBeCloseTo(-1, 5);
  });

  it('unofficial parts load, and the stud piston gets no false ball socket', async () => {
    const piston = await extractConnectors('4369.dat', readLDrawFile);
    expect(piston.description).toMatch(/Piston with Stud/);
    expect(piston.connectors.some((c) => c.kind === 'ball_socket')).toBe(false);
    const disk = await extractConnectors('4368.dat', readLDrawFile);
    expect(disk.connectors.some((c) => c.kind === 'axle_bore')).toBe(true);
  });

  it('a printed variant LDraw lacks falls back to its plain base part', () => {
    expect(printedVariantBase('3069bpr9905')).toBe('3069b');
    expect(printedVariantBase('2457pr0001.dat')).toBe('2457');
    expect(printedVariantBase('3022')).toBeNull();
  });
});

describe('Technic pins into System tubes and piston bodies', () => {
  it('a 2x2 plate takes a pin in its centre tube, flush under the plate', async () => {
    const holes = tubePinHolePoints(antiStudPoints('Plate  2 x  2'));
    expect(holes).toHaveLength(1);
    expect(holes[0].kind).toBe('pin_hole');
    expect(holes[0].position[0]).toBeCloseTo(0, 5);
    expect(holes[0].position[2]).toBeCloseTo(0, 5);
    // centre of a 1-stud pin whose base touches the bottom face (0.4 below the top)
    expect(holes[0].position[1]).toBeCloseTo(0.1, 5);
    expect(areConnectorsCompatible('pin_male', 'pin_hole')).not.toBeNull();
    // the grille's two pins are 2 studs apart: they find tubes in a 2x4 plate or two 2x2 plates
    expect(tubePinHolePoints(antiStudPoints('Plate  2 x  4')).map((p) => p.position[0]).sort()).toEqual([-1, 0, 1]);
    expect(tubePinHolePoints(antiStudPoints('Brick  2 x  2'))).toHaveLength(1);
    expect(tubePinHolePoints(antiStudPoints('Plate  1 x  4'))).toHaveLength(0);
  });

  it('the engine piston 4369 has a pin-sized body that goes into a pin hole', () => {
    const body = getPartConnectors('4369').find((c) => c.kind === 'pin_male');
    expect(body).toMatchObject({ axis: [-1, 0, 0], friction: false });
    expect(connectorsToConnectionPoints(getPartConnectors('4369')).some((p) => p.kind === 'pin_male')).toBe(true);
  });
});

describe('studs in pin holes', () => {
  const hole: ConnectionPoint = {
    id: 'pin_hole-0', label: '', kind: 'pin_hole', defaultConnectionType: 'pin',
    position: [0, 0, 0], axis: [0, 0, 1], up: [1, 0, 0], bidirectional: true, segmentLength: 1,
  };
  it('a stud (round 1x1 plate, piston stud) goes into a pin hole, a pin tip stud does not', async () => {
    const round = await pointsOf('6141');
    const stud = round.points.find((p) => p.kind === 'stud')!;
    expect(arePointsCompatible(stud, hole)).toBe('rotational');
    expect(arePointsCompatible(hole, stud)).toBe('rotational');
    const pin = connectorsToConnectionPoints(getPartConnectors('2780'));
    const tip = pin.find((p) => p.id.endsWith('@tip'))!;
    expect(tip.kind).toBe('stud');
    expect(arePointsCompatible(tip, hole)).toBeNull();
  });
});
