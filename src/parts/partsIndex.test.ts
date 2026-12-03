import { afterEach, describe, expect, it } from 'vitest';
import { classifyDatHeader } from '../../scripts/partsIndex';
import { getPartConnectors } from '../ldraw/connectorRegistry';
import {
  searchExtendedLDrawParts,
  setAllLDrawPartsIndexForTest,
} from './allPartsCatalog';
import { LDRAW_TECHNIC_PARTS, matchesPartSearch } from './ldrawCatalog';
import { getPartDefinition } from './library';

afterEach(() => {
  setAllLDrawPartsIndexForTest(null);
});

describe('automatic LDraw parts indexing & search', () => {
  it('indexes unofficial Technic parts including 7944 with pre-extracted connectors', () => {
    const part7944 = LDRAW_TECHNIC_PARTS.find((p) => p.id === 'ldraw-7944');
    expect(part7944).toBeDefined();
    expect(matchesPartSearch(part7944!, '7944')).toBe(true);

    const conns = getPartConnectors('7944');
    expect(conns.some((c) => c.kind === 'pin_hole')).toBe(true);
    expect(conns.filter((c) => c.kind === 'axle_bore')).toHaveLength(2);
  });

  it('classifies official/unofficial .dat headers and filters obsolete or sub-part files', () => {
    expect(
      classifyDatHeader('0 Beam 1 x 3 Thin Special\n0 !CATEGORY Technic\n')
    ).toEqual({
      name: 'Beam 1 x 3 Thin Special',
      isTechnic: true,
      skip: false,
    });

    expect(classifyDatHeader('0 Technic Beam 3 x 0.5 Liftarm with Handle\n')).toEqual({
      name: 'Technic Beam 3 x 0.5 Liftarm with Handle',
      isTechnic: true,
      skip: false,
    });

    expect(classifyDatHeader('0 Plate 1 x 1\n0 !CATEGORY Plate\n')).toEqual({
      name: 'Plate 1 x 1',
      isTechnic: false,
      skip: false,
    });

    expect(classifyDatHeader('0 ~Moved to 12345\n').skip).toBe(true);
    expect(classifyDatHeader('0 _Subpart Helper\n').skip).toBe(true);
    expect(classifyDatHeader('0 =Shortcut Part\n').skip).toBe(true);
  });

  it('searches the lazy all-parts catalog by ID, name, and LEGO alias and registers parts on demand', () => {
    setAllLDrawPartsIndexForTest([
      ['3024', 'Plate  1 x  1'],
      ['3024p01', 'Plate  1 x  1 with Pattern'],
      ['32524', 'Technic Beam  7'],
    ]);

    const exclude = new Set<string>(['32524']);
    const byId = searchExtendedLDrawParts('3024', exclude);
    expect(byId.map((p) => p.geometrySpec.kind === 'ldraw' && p.geometrySpec.ldrawId)).toEqual([
      '3024',
      '3024p01',
    ]);
    expect(getPartDefinition('ldraw-3024')).toBeDefined();

    // Alias lookup via legoPrimitiveRegistry (30008 -> 3024)
    const byAlias = searchExtendedLDrawParts('30008', exclude);
    expect(byAlias.some((p) => p.id === 'ldraw-3024')).toBe(true);
  });
});
