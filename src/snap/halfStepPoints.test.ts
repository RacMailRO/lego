import { describe, expect, it } from 'vitest';
import { connectorsToConnectionPoints } from '../ldraw/connectorRegistry';
import { arePointsCompatible } from './snapEngine';

type Conn = Parameters<typeof connectorsToConnectionPoints>[0][number];

const conn = (id: string, kind: string, length: number): Conn =>
  ({ id, kind, origin: [0, 0, 0], axis: [1, 0, 0], length, source: 'test' }) as unknown as Conn;

describe('half-stud axle points', () => {
  // 27940 axle stub (~1 stud) and 32123b half bush bore (½ stud), 3713 full bush (1 stud)
  const stub = connectorsToConnectionPoints([conn('s', 'axle_shaft', 0.975)]);
  const [halfBush] = connectorsToConnectionPoints([conn('hb', 'axle_bore', 0.5)]);
  const [fullBush] = connectorsToConnectionPoints([conn('fb', 'axle_bore', 1)]);

  it('a 1-stud axle stub offers its centre plus two half-stud positions', () => {
    const whole = stub.filter((p) => !p.halfStep).map((p) => p.position[0]);
    const halves = stub
      .filter((p) => p.halfStep)
      .map((p) => p.position[0])
      .sort((a, b) => a - b);
    expect(whole).toEqual([0]);
    expect(halves).toEqual([-0.25, 0.25]);
  });

  it('half positions take a half bush but not a full bush', () => {
    const half = stub.find((p) => p.halfStep)!;
    const centre = stub.find((p) => !p.halfStep)!;
    expect(arePointsCompatible(halfBush, half)).toBe('axial');
    expect(arePointsCompatible(fullBush, half)).toBeNull();
    expect(arePointsCompatible(fullBush, centre)).toBe('axial');
    expect(arePointsCompatible(halfBush, centre)).toBe('axial');
  });

  it('pins and thick-beam holes get half positions too (thin liftarms, half pins)', () => {
    for (const kind of ['pin_male', 'pin_hole', 'axle_bore']) {
      const pts = connectorsToConnectionPoints([conn(kind, kind, 1)]);
      expect(pts.filter((p) => p.halfStep).map((p) => p.position[0]).sort((a, b) => a - b)).toEqual([-0.25, 0.25]);
    }
    // a ½-stud connector itself gets no extra points
    expect(connectorsToConnectionPoints([conn('thin', 'pin_hole', 0.5)]).some((p) => p.halfStep)).toBe(false);
  });

  it('a 3-stud axle gets half points between its whole-stud points, without duplicates', () => {
    const pts = connectorsToConnectionPoints([conn('a', 'axle_shaft', 3)]);
    const xs = pts.map((p) => p.position[0]).sort((a, b) => a - b);
    expect(xs).toEqual([-1.25, -1, -0.75, -0.25, 0, 0.25, 0.75, 1, 1.25]);
  });
});
