import { TECHNIC_COLORS, type PartCategory } from '../core/constants';
import type { PartDefinition } from '../core/types';
import technicIndex from '../ldraw/technicPartsIndex.json';

interface RawLDrawEntry {
  id: string;
  name: string;
}

function classifyLDrawPart(name: string): PartCategory {
  const n = name.toLowerCase();

  if (n.includes('differential')) return 'Differential';
  if (n.includes('turntable')) return 'Turntables';
  if (n.includes('universal joint') || n.includes('cv joint')) return 'Universal Joints';
  if (n.includes('motor') || n.includes('battery') || n.includes('hub') || n.includes('actuator'))
    return 'Motors';
  if (n.includes('steering') || n.includes('rack')) return 'Steering Components';
  if (
    n.includes('shock') ||
    n.includes('suspension') ||
    n.includes('spring') ||
    n.includes('wishbone') ||
    n.includes('ball joint')
  )
    return 'Suspension Components';
  if (n.includes('tire') || n.includes('tyre')) return 'Tires';
  if (n.includes('wheel') || n.includes('rim') || n.includes('hubcap')) return 'Wheels';
  if (n.includes('gear') || n.includes('worm') || n.includes('clutch')) return 'Gears';
  if (n.includes('bush')) return 'Bushings';
  if (n.includes('pin') && !n.includes('connector') && !n.includes('beam')) return 'Pins';
  if (n.includes('axle') && !n.includes('connector') && !n.includes('pin')) return 'Axles';
  if (n.includes('panel') || n.includes('fairing') || n.includes('mudguard')) return 'Panels';
  if (n.includes('frame')) return 'Frames';
  if (n.includes('liftarm') && !n.includes('beam')) return 'Liftarms';
  if (n.includes('beam') || (n.includes('brick') && n.includes('hole'))) return 'Technic Beams';
  if (n.includes('connector') || n.includes('angle') || n.includes('cross block'))
    return 'Connectors';

  return 'Mechanical Components';
}

function extractLengthStuds(name: string): number {
  const m = name.match(/\b(\d+(?:\.\d+)?)\s*(?:M|L)\b/i);
  if (m) return Math.round(parseFloat(m[1]));
  const numMatch = name.match(/(?:beam|axle|liftarm)\s+(\d+)/i);
  if (numMatch) return parseInt(numMatch[1], 10);
  return 1;
}

function extractHoleCount(name: string, category: PartCategory, lengthStuds: number): number {
  const m = name.match(/(\d+)\s+holes?/i);
  if (m) return parseInt(m[1], 10);
  if (category === 'Technic Beams' || category === 'Liftarms') return Math.max(1, lengthStuds);
  return 0;
}

function defaultColorForCategory(category: PartCategory): string {
  switch (category) {
    case 'Pins':
    case 'Axles':
    case 'Tires':
      return TECHNIC_COLORS[2].hex; // Black
    case 'Gears':
    case 'Differential':
    case 'Bushings':
      return TECHNIC_COLORS[1].hex; // Light Bluish Gray
    case 'Panels':
      return TECHNIC_COLORS[4].hex; // Red
    case 'Connectors':
      return TECHNIC_COLORS[6].hex; // Blue
    default:
      return TECHNIC_COLORS[0].hex; // Dark Bluish Gray
  }
}

export const LDRAW_TECHNIC_PARTS: PartDefinition[] = (technicIndex as RawLDrawEntry[]).map(
  (entry) => {
    const category = classifyLDrawPart(entry.name);
    const lengthStuds = extractLengthStuds(entry.name);
    const holeCount = extractHoleCount(entry.name, category, lengthStuds);

    return {
      id: `ldraw-${entry.id}`,
      name: `${entry.name} (${entry.id})`,
      category,
      dimensions: [lengthStuds, 1, 1],
      lengthStuds,
      holeCount,
      functionality: [category.toLowerCase(), 'ldraw'],
      massGrams: Math.max(0.3, lengthStuds * 0.45),
      defaultColor: defaultColorForCategory(category),
      supportedConnections: ['pin', 'axial', 'rotational', 'rigid'],
      rotationAxes: [[0, 0, 1]],
      // Base center connection point so LDraw parts can also snap to other parts
      connectionPoints: [
        {
          id: 'center-0',
          label: 'Centru Piesă',
          kind: category === 'Pins' ? 'pin_male' : category === 'Axles' ? 'axle_shaft' : 'pin_hole',
          defaultConnectionType: category === 'Axles' ? 'axial' : 'pin',
          position: [0, 0, 0],
          axis: [0, 0, 1],
          up: [0, 1, 0],
          bidirectional: true,
        },
      ],
      geometrySpec: { kind: 'ldraw', ldrawId: entry.id },
    };
  }
);
