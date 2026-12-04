import { describe, expect, it } from 'vitest';
import connectorData from './connectors.json';
import { getPartConnectors, resolveConnectionPoints } from './connectorRegistry';
import {
  getLegoPrimitive,
  getLegoPrimitiveAliases,
  getLegoPrimitiveConnectors,
  getLegoPrimitiveCount,
  getLegoPrimitiveMass,
} from './legoPrimitiveRegistry';
import { LDRAW_TECHNIC_PARTS, matchesPartSearch } from '../parts/ldrawCatalog';
import { ensureLDrawPartRegistered, getPartDefinition } from '../parts/library';

describe('legoPrimitiveRegistry', () => {
  it('loads all 394 unique Design IDs extracted from LEGO Builder BrickGeometryAsset bundles', () => {
    expect(getLegoPrimitiveCount()).toBe(394);
  });

  it('provides official LEGO massGrams on catalog and dynamically registered LDraw parts', () => {
    expect(getLegoPrimitiveMass('3024')).toBeCloseTo(0.18, 4);
    expect(getLegoPrimitiveMass('2780')).toBeCloseTo(0.2, 4);
    expect(getLegoPrimitiveMass('32524')).toBeCloseTo(1.73, 4);

    expect(getPartDefinition('ldraw-32524')?.massGrams).toBeCloseTo(1.73, 4);
    expect(ensureLDrawPartRegistered('3024').massGrams).toBeCloseTo(0.18, 4);
  });

  it('resolves official Design ID aliases and exposes them in part search', () => {
    const prim = getLegoPrimitive('30008');
    expect(prim?.designName).toBe('PLATE 1X1');
    expect(getLegoPrimitiveAliases('3024')).toContain('30008');
    expect(getLegoPrimitiveAliases('2723')).toContain('52901');

    const disc = LDRAW_TECHNIC_PARTS.find((p) => p.id === 'ldraw-2723');
    expect(disc).toBeDefined();
    expect(matchesPartSearch(disc!, '52901')).toBe(true);
  });

  it('aligns converted connectors to LDraw/Studio space within <= 0.05 studs on benchmark parts', () => {
    const stored = connectorData as unknown as Record<
      string,
      { connectors: Array<{ kind: string; origin: [number, number, number] }> }
    >;

    for (const partId of ['2780', '32524', '32062', '3703', '41239']) {
      const lpConns = getLegoPrimitiveConnectors(partId).filter(
        (c) => c.kind !== 'stud' && c.kind !== 'anti_stud'
      );
      const ldConns = stored[partId].connectors.filter(
        (c) => c.kind !== 'stud' && c.kind !== 'anti_stud'
      );
      expect(lpConns.length).toBeGreaterThan(0);

      for (const lp of lpConns) {
        const minDist = Math.min(
          ...ldConns.map((ld) =>
            Math.hypot(
              lp.origin[0] - ld.origin[0],
              lp.origin[1] - ld.origin[1],
              lp.origin[2] - ld.origin[2]
            )
          )
        );
        expect(minDist).toBeLessThanOrEqual(0.05);
      }
    }
  });

  it('provides fallback connectors and snap points for parts missing from connectors.json', () => {
    const conns = getPartConnectors('10247');
    expect(conns.length).toBe(7);
    expect(conns.every((c) => c.source === 'lego_primitive')).toBe(true);
    expect(conns.some((c) => c.kind === 'pin_hole')).toBe(true);
    expect(conns.some((c) => c.kind === 'stud')).toBe(true);
    expect(conns.some((c) => c.kind === 'anti_stud')).toBe(true);

    const def = ensureLDrawPartRegistered('10247');
    const snapPoints = resolveConnectionPoints(def);
    expect(snapPoints.some((p) => p.kind === 'pin_hole')).toBe(true);
    expect(snapPoints.some((p) => p.kind === 'stud')).toBe(true);
    expect(snapPoints.some((p) => p.kind === 'anti_stud')).toBe(true);
  });

  it('supplements missing structural connectors from legoPrimitives without duplicating covered axes', () => {
    // 59443 already has a 2-stud axle_bore in connectors.json; supplementing must NOT duplicate it into extra bores
    const c59443 = getPartConnectors('59443');
    expect(c59443.filter((c) => c.kind === 'axle_bore')).toHaveLength(1);

    // 35186 (rotary catch) gets its missing pin_hole supplemented from legoPrimitives without adding extra gears
    const c35186 = getPartConnectors('35186');
    expect(c35186.some((c) => c.kind === 'pin_hole' && c.source === 'lego_primitive')).toBe(true);
    expect(c35186.filter((c) => c.kind === 'gear').length).toBeLessThanOrEqual(1);
  });
});
