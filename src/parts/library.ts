import { TECHNIC_COLORS, TECHNIC_UNITS } from '../core/constants';
import type { ConnectionPoint, PartDefinition } from '../core/types';
import { getLegoDesignName, getPartDescription } from '../ldraw/connectorRegistry';
import { getLegoPrimitiveMass } from '../ldraw/legoPrimitiveRegistry';
import { LDRAW_TECHNIC_PARTS } from './ldrawCatalog';

function makeBeamConnectionPoints(holes: number): ConnectionPoint[] {
  const { PITCH } = TECHNIC_UNITS;
  const points: ConnectionPoint[] = [];
  for (let i = 0; i < holes; i++) {
    const x = (i - (holes - 1) / 2) * PITCH;
    points.push({
      id: `hole-${i}`,
      label: `Hole ${i + 1}`,
      kind: 'pin_hole',
      defaultConnectionType: 'pin',
      position: [x, 0, 0],
      axis: [0, 0, 1],
      up: [0, 1, 0],
      bidirectional: true,
    });
  }
  return points;
}

function makeAxleConnectionPoints(length: number): ConnectionPoint[] {
  const { PITCH } = TECHNIC_UNITS;
  const points: ConnectionPoint[] = [];
  for (let i = 0; i < length; i++) {
    const z = (i - (length - 1) / 2) * PITCH;
    points.push({
      id: `axle-${i}`,
      label: `Stud ${i + 1}`,
      kind: 'axle_shaft',
      defaultConnectionType: 'axial',
      position: [0, 0, z],
      axis: [0, 0, 1],
      up: [0, 1, 0],
      bidirectional: true,
    });
  }
  return points;
}

export const PARTS_LIBRARY: PartDefinition[] = [
  {
    id: 'beam-3m',
    name: 'Technic Beam 3M',
    category: 'Technic Beams',
    dimensions: [3, 0.9, 0.96],
    lengthStuds: 3,
    holeCount: 3,
    functionality: ['structural', 'liftarm', 'frame'],
    massGrams: 1.4,
    defaultColor: TECHNIC_COLORS[0].hex,
    supportedConnections: ['pin', 'rigid', 'rotational'],
    rotationAxes: [[0, 0, 1]],
    connectionPoints: makeBeamConnectionPoints(3),
    geometrySpec: { kind: 'beam', holes: 3 },
  },
  {
    id: 'beam-5m',
    name: 'Technic Beam 5M',
    category: 'Technic Beams',
    dimensions: [5, 0.9, 0.96],
    lengthStuds: 5,
    holeCount: 5,
    functionality: ['structural', 'liftarm', 'frame'],
    massGrams: 2.3,
    defaultColor: TECHNIC_COLORS[1].hex,
    supportedConnections: ['pin', 'rigid', 'rotational'],
    rotationAxes: [[0, 0, 1]],
    connectionPoints: makeBeamConnectionPoints(5),
    geometrySpec: { kind: 'beam', holes: 5 },
  },
  {
    id: 'beam-7m',
    name: 'Technic Beam 7M',
    category: 'Technic Beams',
    dimensions: [7, 0.9, 0.96],
    lengthStuds: 7,
    holeCount: 7,
    functionality: ['structural', 'liftarm', 'frame'],
    massGrams: 3.2,
    defaultColor: TECHNIC_COLORS[4].hex,
    supportedConnections: ['pin', 'rigid', 'rotational'],
    rotationAxes: [[0, 0, 1]],
    connectionPoints: makeBeamConnectionPoints(7),
    geometrySpec: { kind: 'beam', holes: 7 },
  },
  {
    id: 'beam-11m',
    name: 'Technic Beam 11M',
    category: 'Technic Beams',
    dimensions: [11, 0.9, 0.96],
    lengthStuds: 11,
    holeCount: 11,
    functionality: ['structural', 'liftarm', 'chassis'],
    massGrams: 5.1,
    defaultColor: TECHNIC_COLORS[5].hex,
    supportedConnections: ['pin', 'rigid', 'rotational'],
    rotationAxes: [[0, 0, 1]],
    connectionPoints: makeBeamConnectionPoints(11),
    geometrySpec: { kind: 'beam', holes: 11 },
  },
  {
    id: 'pin-2m',
    name: 'Technic Pin 2M',
    category: 'Pins',
    dimensions: [0.75, 0.75, 2],
    lengthStuds: 2,
    holeCount: 0,
    functionality: ['fastener', 'pivot', 'connector'],
    massGrams: 0.25,
    defaultColor: TECHNIC_COLORS[2].hex,
    supportedConnections: ['pin', 'rotational', 'rigid'],
    rotationAxes: [[0, 0, 1]],
    connectionPoints: [
      {
        id: 'pin-neg',
        label: 'Pin End A',
        kind: 'pin_male',
        defaultConnectionType: 'pin',
        position: [0, 0, -0.5],
        axis: [0, 0, -1],
        up: [0, 1, 0],
        bidirectional: true,
      },
      {
        id: 'pin-pos',
        label: 'Pin End B',
        kind: 'pin_male',
        defaultConnectionType: 'pin',
        position: [0, 0, 0.5],
        axis: [0, 0, 1],
        up: [0, 1, 0],
        bidirectional: true,
      },
    ],
    geometrySpec: { kind: 'pin', length: 2 },
  },
  {
    id: 'axle-4m',
    name: 'Technic Axle 4M',
    category: 'Axles',
    dimensions: [0.59, 0.59, 4],
    lengthStuds: 4,
    holeCount: 0,
    functionality: ['shaft', 'transmission', 'rotational'],
    massGrams: 0.7,
    defaultColor: TECHNIC_COLORS[2].hex,
    supportedConnections: ['axial', 'rotational', 'sliding'],
    rotationAxes: [[0, 0, 1]],
    connectionPoints: makeAxleConnectionPoints(4),
    geometrySpec: { kind: 'axle', length: 4 },
  },
  {
    id: 'axle-6m',
    name: 'Technic Axle 6M',
    category: 'Axles',
    dimensions: [0.59, 0.59, 6],
    lengthStuds: 6,
    holeCount: 0,
    functionality: ['shaft', 'transmission', 'rotational'],
    massGrams: 1.05,
    defaultColor: TECHNIC_COLORS[2].hex,
    supportedConnections: ['axial', 'rotational', 'sliding'],
    rotationAxes: [[0, 0, 1]],
    connectionPoints: makeAxleConnectionPoints(6),
    geometrySpec: { kind: 'axle', length: 6 },
  },
  {
    id: 'bush-1m',
    name: 'Technic Bush 1M',
    category: 'Bushings',
    dimensions: [0.92, 0.92, 0.94],
    lengthStuds: 1,
    holeCount: 1,
    functionality: ['spacer', 'retainer', 'axial'],
    massGrams: 0.3,
    defaultColor: TECHNIC_COLORS[1].hex,
    supportedConnections: ['axial', 'sliding', 'rigid'],
    rotationAxes: [[0, 0, 1]],
    connectionPoints: [
      {
        id: 'bore-0',
        label: 'Axle Bore',
        kind: 'axle_bore',
        defaultConnectionType: 'axial',
        position: [0, 0, 0],
        axis: [0, 0, 1],
        up: [0, 1, 0],
        bidirectional: true,
      },
    ],
    geometrySpec: { kind: 'bush', length: 1 },
  },
  {
    id: 'connector-perp-2m',
    name: 'Perp. Connector 2M',
    category: 'Connectors',
    dimensions: [1.9, 0.96, 0.96],
    lengthStuds: 2,
    holeCount: 2,
    functionality: ['connector', 'angle', 'structural'],
    massGrams: 1.1,
    defaultColor: TECHNIC_COLORS[6].hex,
    supportedConnections: ['pin', 'axial', 'rigid'],
    rotationAxes: [
      [0, 0, 1],
      [0, 1, 0],
    ],
    connectionPoints: [
      {
        id: 'hole-z',
        label: 'Pin Hole (Z)',
        kind: 'pin_hole',
        defaultConnectionType: 'pin',
        position: [-0.5, 0, 0],
        axis: [0, 0, 1],
        up: [0, 1, 0],
        bidirectional: true,
      },
      {
        id: 'bore-y',
        label: 'Axle/Pin Bore (Y)',
        kind: 'axle_bore',
        defaultConnectionType: 'axial',
        position: [0.5, 0, 0],
        axis: [0, 1, 0],
        up: [0, 0, 1],
        bidirectional: true,
      },
    ],
    geometrySpec: { kind: 'connector_perp' },
    asymmetric: true,
  },
  {
    id: 'motor-m',
    name: 'Technic M-Motor',
    category: 'Motors',
    defaultColor: '#6C6E68',
    dimensions: [5, 3, 3],
    lengthStuds: 5,
    holeCount: 1,
    functionality: ['motor', 'rotational'],
    massGrams: 34,
    supportedConnections: ['axial', 'rotational'],
    rotationAxes: [[1, 0, 0]],
    connectionPoints: [
      {
        id: 'motor-output',
        label: 'Axle Output (+X)',
        kind: 'axle_bore',
        defaultConnectionType: 'axial',
        position: [2.4, 0, 0],
        axis: [1, 0, 0],
        up: [0, 1, 0],
        bidirectional: true,
      },
    ],
    geometrySpec: { kind: 'motor' },
    asymmetric: true,
  },
  ...LDRAW_TECHNIC_PARTS,
];

const partsMap = new Map<string, PartDefinition>(PARTS_LIBRARY.map((p) => [p.id, p]));
const ldrawIdMap = new Map<string, PartDefinition>();
for (const p of PARTS_LIBRARY) {
  if (p.geometrySpec.kind === 'ldraw') {
    ldrawIdMap.set(p.geometrySpec.ldrawId.toLowerCase(), p);
  }
}

export function getPartDefinition(partId: string): PartDefinition | undefined {
  const existing = partsMap.get(partId);
  if (existing) return existing;
  if (partId.startsWith('ldraw-')) {
    return ensureLDrawPartRegistered(partId.slice(6));
  }
  return undefined;
}

export function ensureLDrawPartRegistered(ldrawId: string, fallbackName?: string): PartDefinition {
  const cleanId = ldrawId.replace(/\.dat$/i, '');
  const desc = getPartDescription(cleanId);
  const legoName = getLegoDesignName(cleanId);
  const resolvedName =
    desc && !/^~?Moved to\b/i.test(desc)
      ? `${desc} (${cleanId})`
      : fallbackName ?? (legoName ? `${legoName} (${cleanId})` : `LDraw Part (${cleanId})`);
  const existing = ldrawIdMap.get(cleanId.toLowerCase()) ?? partsMap.get(`ldraw-${cleanId}`);
  if (existing) {
    if (existing.name.startsWith('LDraw Part (') && !resolvedName.startsWith('LDraw Part (')) {
      existing.name = resolvedName;
    }
    return existing;
  }

  const def: PartDefinition = {
    id: `ldraw-${cleanId}`,
    name: resolvedName,
    category: 'Mechanical Components',
    dimensions: [1, 1, 1],
    lengthStuds: 1,
    holeCount: 0,
    functionality: ['ldraw'],
    massGrams: getLegoPrimitiveMass(cleanId) ?? 0.5,
    defaultColor: '#a0a5a9',
    supportedConnections: ['pin', 'axial', 'rotational', 'rigid'],
    rotationAxes: [[0, 0, 1]],
    connectionPoints: [
      {
        id: 'center-0',
        label: 'Centru Piesă',
        kind: 'pin_hole',
        defaultConnectionType: 'pin',
        position: [0, 0, 0],
        axis: [0, 0, 1],
        up: [0, 1, 0],
        bidirectional: true,
      },
    ],
    geometrySpec: { kind: 'ldraw', ldrawId: cleanId },
  };
  partsMap.set(def.id, def);
  ldrawIdMap.set(cleanId.toLowerCase(), def);
  return def;
}
