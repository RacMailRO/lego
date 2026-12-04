import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractConnectors, parseLDCadSnapLine, type ExtractedConnector } from './connectorExtractor';

/** A quad spanning the given Y range: enough for the extractor to measure a primitive's length. */
const quadY = (y0: number, y1: number) => `4 16 -6 ${y0} -6 6 ${y0} -6 6 ${y1} 6 -6 ${y1} 6`;

const PRIMITIVES: Record<string, string> = {
  'beamhole.dat': `0 Technic Beam Hole\n${quadY(-10, 10)}`,
  'confric.dat': `0 Technic Friction Pin 1.0 with Base Collar\n${quadY(-20, 0)}`,
  'connect2.dat': `0 Technic Pin 1.0 without Base Collar\n${quadY(-20, 0)}`,
  'axlehol8.dat': `0 Technic Axle Perimeter\n${quadY(0, 1)}`,
  'axl2hol8.dat': `0 Technic Axle Hole Reduced Perimeter\n${quadY(0, 1)}`,
};

function readerFor(parts: Record<string, string>) {
  const files: Record<string, string> = { ...PRIMITIVES, ...parts };
  return (name: string) => files[name] ?? null;
}

const ofKind = (list: ExtractedConnector[], kind: string) => list.filter((c) => c.kind === kind);

describe('connector extraction (synthetic parts)', () => {
  it('builds one through-hole from two facing hole ends and the cylinder between them', async () => {
    const part = [
      '0 Test Beam 2',
      '1 16 0 -10 0 1 0 0 0 1 0 0 0 1 peghole.dat',
      '1 16 0 10 0 1 0 0 0 -1 0 0 0 1 peghole.dat',
      '0 BFC INVERTNEXT',
      '1 16 0 -8 0 6 0 0 0 16 0 0 0 6 4-4cyli.dat',
      '1 16 0 0 20 1 0 0 0 1 0 0 0 1 beamhole.dat',
    ].join('\n');
    const { description, connectors } = await extractConnectors('beam.dat', readerFor({ 'beam.dat': part }));

    expect(description).toBe('Test Beam 2');
    const holes = ofKind(connectors, 'pin_hole');
    expect(holes).toHaveLength(2);
    // LDraw Z = +20 LDU becomes Studio Z = -1 (axes flipped, 20 LDU per stud)
    expect(holes.map((h) => h.origin)).toEqual([
      [0, 0, -1],
      [0, 0, 0],
    ]);
    for (const h of holes) {
      expect(h.axis).toEqual([0, 1, 0]);
      expect(h.length).toBe(1);
    }
  });

  it('ignores a pin-radius cylinder that is not inverted (a solid shaft, not a hole)', async () => {
    const part = '0 Test Rod\n1 16 0 -8 0 6 0 0 0 16 0 0 0 6 4-4cyli.dat';
    const { connectors } = await extractConnectors('rod.dat', readerFor({ 'rod.dat': part }));
    expect(connectors).toHaveLength(0);
  });

  it('keeps the two halves of a pin separate and reads friction and collar', async () => {
    const part = [
      '0 Test Pin',
      '1 16 0 0 0 0 1 0 0 0 1 1 0 0 confric.dat',
      '1 16 0 0 0 0 -1 0 0 0 1 1 0 0 connect2.dat',
    ].join('\n');
    const { connectors } = await extractConnectors('pin.dat', readerFor({ 'pin.dat': part }));
    const pins = ofKind(connectors, 'pin_male');

    expect(pins).toHaveLength(2);
    expect(pins.map((p) => p.length)).toEqual([1, 1]);
    // Each half points away from the shared base at the part origin
    expect(pins.map((p) => p.origin[0] * p.axis[0])).toEqual([0.5, 0.5]);
    const friction = pins.find((p) => p.friction);
    const smooth = pins.find((p) => !p.friction);
    expect(friction?.stops).toEqual({ neg: true, pos: false });
    expect(smooth?.stops).toEqual({ neg: false, pos: false });
  });

  it('treats an axle perimeter as a shaft, and as a bore when drawn inverted', async () => {
    const shaft = '0 Test Axle\n1 16 0 -20 0 1 0 0 0 40 0 0 0 1 axlehol8.dat';
    const bore = '0 Test Sleeve\n0 BFC INVERTNEXT\n1 16 0 -20 0 1 0 0 0 40 0 0 0 1 axlehol8.dat';
    const reader = readerFor({ 'shaft.dat': shaft, 'bore.dat': bore });

    const a = (await extractConnectors('shaft.dat', reader)).connectors;
    const b = (await extractConnectors('bore.dat', reader)).connectors;
    expect(a.map((c) => [c.kind, c.length])).toEqual([['axle_shaft', 2]]);
    expect(b.map((c) => [c.kind, c.length])).toEqual([['axle_bore', 2]]);
  });

  it('reads a reduced axle-hole perimeter as a bore even when it is not inverted', async () => {
    const socket = '0 Test Socket\n1 16 0 -20 0 1 0 0 0 19 0 0 0 1 axl2hol8.dat';
    const { connectors } = await extractConnectors('socket.dat', readerFor({ 'socket.dat': socket }));
    expect(connectors.map((c) => [c.kind, c.length])).toEqual([['axle_bore', 0.95]]);
  });

  it('recognises primitives embedded in an official model under a "<set> - " prefix', async () => {
    const part = [
      '0 44874',
      '1 16 10 0 0 0 -1 0 -1 0 0 0 0 -1 42122 - confric.dat',
      '1 16 -10 0 0 0 1 0 -1 0 0 0 0 1 42122 - confric.dat',
    ].join('\n');
    const reader = readerFor({ '42122 - 44874.dat': part, '42122 - confric.dat': PRIMITIVES['confric.dat'] });
    const { connectors } = await extractConnectors('42122 - 44874.dat', reader);
    expect(connectors.map((c) => [c.kind, c.friction, c.length])).toEqual([
      ['pin_male', true, 1],
      ['pin_male', true, 1],
    ]);
  });

  it('propagates inversion through sub-files', async () => {
    const inner = '0 Inner\n1 16 0 -20 0 1 0 0 0 40 0 0 0 1 axlehol8.dat';
    const outer = '0 Outer\n0 BFC INVERTNEXT\n1 16 0 0 0 1 0 0 0 1 0 0 0 1 s/inner.dat';
    const reader = readerFor({ 's/inner.dat': inner, 'outer.dat': outer });
    const { connectors } = await extractConnectors('outer.dat', reader);
    expect(connectors.map((c) => c.kind)).toEqual(['axle_bore']);
  });

  it('counts teeth placed on a ring and derives the pitch radius', async () => {
    const lines = ['0 Test Gear 8 Tooth'];
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      const c = Math.cos(a).toFixed(4);
      const s = Math.sin(a).toFixed(4);
      // Tooth rotated about Z and moved 7 LDU out along its own Y axis
      lines.push(`1 16 ${(-7 * Math.sin(a)).toFixed(4)} ${(7 * Math.cos(a)).toFixed(4)} 0 ${c} ${-s} 0 ${s} ${c} 0 0 0 1 tooth8.dat`);
    }
    const { connectors } = await extractConnectors('gear.dat', readerFor({ 'gear.dat': lines.join('\n') }));
    const gears = ofKind(connectors, 'gear');

    expect(gears).toHaveLength(1);
    expect(gears[0].gear).toEqual({ teeth: 8, type: 'spur', pitchRadius: 0.5 });
    expect(gears[0].axis).toEqual([0, 0, 1]);
    expect(gears[0].origin).toEqual([0, 0, 0]);
    // No bore primitive: a bore is assumed on the gear axis
    expect(ofKind(connectors, 'axle_bore').map((c) => c.source)).toEqual(['description']);
  });

  it('reports sub-files that cannot be read', async () => {
    const part = '0 Broken\n1 16 0 0 0 1 0 0 0 1 0 0 0 1 s/nothere.dat';
    const result = await extractConnectors('broken.dat', readerFor({ 'broken.dat': part }));
    expect(result.connectors).toHaveLength(0);
    expect(result.missing).toEqual(['s/nothere.dat']);
  });

  it('parses !LDCAD SNAP_CYL, SNAP_CLP, and deduplicates against existing primitive connectors', async () => {
    const cyl = parseLDCadSnapLine(
      '0 !LDCAD SNAP_CYL [gender=F] [secs=R 6 20] [pos=0 -10 0] [ori=1 0 0 0 1 0 0 0 1]'
    );
    expect(cyl).toMatchObject({
      kind: 'pin_hole',
      origin: [0, 0, 0],
      axis: [0, 1, 0],
      length: 1,
    });

    const clp = parseLDCadSnapLine(
      '0 !LDCAD SNAP_CLP [gender=F] [pos=20 0 -10] [ori=1 0 0 0 0 1 0 -1 0] [length=8]'
    );
    expect(clp).toMatchObject({
      kind: 'clip',
      origin: [1, 0, 0.5],
      axis: [0, 0, 1],
      length: 0.4,
    });

    const part = [
      '0 Test Beam With Shadow',
      '1 16 0 0 0 1 0 0 0 1 0 0 0 1 beamhole.dat',
      // Duplicate at origin + new hole at x = +20 LDU + clip at x = -20 LDU
      '0 !LDCAD SNAP_CYL [gender=F] [secs=R 6 20] [pos=0 -10 0] [ori=1 0 0 0 1 0 0 0 1]',
      '0 !LDCAD SNAP_CYL [gender=F] [secs=R 6 20] [pos=20 -10 0] [ori=1 0 0 0 1 0 0 0 1]',
      '0 !LDCAD SNAP_CLP [gender=F] [pos=-20 0 0] [ori=1 0 0 0 1 0 0 0 1] [length=8]',
    ].join('\n');
    const res = await extractConnectors('snap.dat', readerFor({ 'snap.dat': part }));
    expect(ofKind(res.connectors, 'pin_hole')).toHaveLength(2);
    expect(ofKind(res.connectors, 'clip')).toHaveLength(1);
  });
});

// The LDraw library is not in Git (see docs/PROGRESS_AND_ARCHITECTURE.md, section 6)
const ldrawRoot = path.resolve(process.cwd(), 'public', 'ldraw');
const hasLibrary = fs.existsSync(path.join(ldrawRoot, 'parts', '32524.dat'));

function readLibraryFile(name: string): string | null {
  const candidates = name.startsWith('s/')
    ? [path.join(ldrawRoot, 'parts', name)]
    : name.startsWith('48/') || name.startsWith('8/')
      ? [path.join(ldrawRoot, 'p', name)]
      : [path.join(ldrawRoot, 'parts', name), path.join(ldrawRoot, 'p', name)];
  for (const file of candidates) {
    if (fs.existsSync(file)) return fs.readFileSync(file, 'latin1');
  }
  return null;
}

describe.skipIf(!hasLibrary)('connector extraction (real LDraw library)', () => {
  const extract = async (id: string) => (await extractConnectors(`${id}.dat`, readLibraryFile)).connectors;

  it('32524 beam 7: seven holes one stud apart', async () => {
    const holes = ofKind(await extract('32524'), 'pin_hole');
    expect(holes).toHaveLength(7);
    expect(holes.map((h) => h.origin[2])).toEqual([-3, -2, -1, 0, 1, 2, 3]);
    expect(holes.every((h) => h.length === 1 && h.axis[1] === 1)).toBe(true);
  });

  it('2780 pin: two friction halves with a collar between them', async () => {
    const pins = await extract('2780');
    expect(pins.map((p) => p.kind)).toEqual(['pin_male', 'pin_male']);
    expect(pins.every((p) => p.friction && p.stops?.neg && p.length === 1)).toBe(true);
    expect(pins.map((p) => p.axis[0])).toEqual([-1, 1]);
  });

  it('3705 axle 4: one shaft four studs long', async () => {
    const all = await extract('3705');
    expect(all.map((c) => [c.kind, c.length])).toEqual([['axle_shaft', 4]]);
  });

  it('6536 cross block: one pin hole perpendicular to one axle bore', async () => {
    const all = await extract('6536');
    const hole = ofKind(all, 'pin_hole')[0];
    const bore = ofKind(all, 'axle_bore')[0];
    expect(all).toHaveLength(2);
    expect(hole.axis[0] * bore.axis[0] + hole.axis[1] * bore.axis[1] + hole.axis[2] * bore.axis[2]).toBe(0);
  });

  it('gears: tooth counts for 8T, 24T and 12T double bevel', async () => {
    const gearOf = async (id: string) => ofKind(await extract(id), 'gear')[0].gear;
    expect(await gearOf('3647')).toEqual({ teeth: 8, type: 'spur', pitchRadius: 0.5 });
    expect(await gearOf('3648b')).toEqual({ teeth: 24, type: 'spur', pitchRadius: 1.5 });
    expect(await gearOf('32270')).toEqual({ teeth: 12, type: 'double_bevel', pitchRadius: 0.75 });
  });

  it('6628 towball pin: a friction pin and a ball', async () => {
    const all = await extract('6628');
    expect(all.map((c) => c.kind)).toEqual(['pin_male', 'ball_stud']);
    expect(all[1].radius).toBe(0.4);
  });

  it('2739a steering link: two ball sockets at ±3 studs', async () => {
    const sockets = ofKind(await extract('2739a'), 'ball_socket');
    expect(sockets).toHaveLength(2);
  });

  it('6571 steering arm: two towball sockets and pin holes', async () => {
    const all = await extract('6571');
    const sockets = ofKind(all, 'ball_socket');
    expect(sockets).toHaveLength(2);
    expect(sockets.map((s) => s.origin[1]).sort((a, b) => a - b)).toEqual([-1, 1]);
  });

  it('2853 crankshaft: main axle bore extracted from axl5hol9/axlehol0', async () => {
    const all = await extract('2853a');
    const bores = ofKind(all, 'axle_bore');
    expect(bores.length).toBeGreaterThanOrEqual(1);
  });
});
