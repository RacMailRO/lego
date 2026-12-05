import { TECHNIC_COLORS, type PartCategory } from '../core/constants';
import type { PartDefinition } from '../core/types';
import { getLegoPrimitiveAliases, getLegoPrimitiveMass } from '../ldraw/legoPrimitiveRegistry';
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
  // Not "hub": every LDraw part named so is a wheel or steering hub, not a powered hub
  if (
    n.includes('motor') ||
    n.includes('battery') ||
    n.includes('actuator') ||
    n.includes('pneumatic')
  )
    return 'Motors';
  if (n.includes('steering') || n.includes('gear rack') || /\brack\b/.test(n))
    return 'Steering Components';
  if (
    n.includes('shock') ||
    n.includes('suspension') ||
    n.includes('spring') ||
    n.includes('wishbone') ||
    n.includes('ball joint')
  )
    return 'Suspension Components';
  if (n.includes('tire') || n.includes('tyre')) return 'Tires';
  if ((n.includes('wheel') && !n.includes('gearwheel')) || n.includes('rim') || n.includes('hubcap'))
    return 'Wheels';
  if (n.includes('gear') || n.includes('worm') || n.includes('clutch') || n.includes('sprocket'))
    return 'Gears';
  if (/\bbush/.test(n)) return 'Bushings';
  if (n.includes('panel') || n.includes('fairing') || n.includes('mudguard')) return 'Panels';
  if (n.includes('frame') || n.includes('open center') || n.includes('h-shaped')) return 'Frames';

  // Connectors before Pins/Axles so "Axle and Pin Connector" goes to Connectors
  if (
    n.includes('connector') ||
    n.includes('cross block') ||
    n.includes('toggle joint') ||
    n.includes('angle element') ||
    n.includes('axle extender') ||
    /\bjoiner\b/.test(n)
  )
    return 'Connectors';

  // Pins: only actual pin parts (not panels/gears/axles that merely mention "pin holes")
  if (
    /^technic\s+(axle\s+)?pin\b/.test(n) ||
    /\bpin\s+(with|without|long|double|1\/2|3l|2l|towball)\b/.test(n) ||
    /^technic\s+.*?\bpin$/.test(n)
  )
    return 'Pins';

  // Axles: only actual axle parts
  if (/^technic\s+axle\b/.test(n) || /\bflexible\s+axle\b/.test(n)) return 'Axles';

  // Half / Thin Beams
  if (
    (n.includes('beam') || n.includes('liftarm')) &&
    (n.includes('0.5') || /\bthin\b/.test(n) || /\bhalf\b/.test(n) || n.includes('triangle'))
  )
    return 'Half Beams';

  // Bent / Specialty Liftarms
  if (
    (n.includes('beam') || n.includes('liftarm')) &&
    (n.includes('bent') ||
      n.includes('c-shaped') ||
      n.includes('t-shaped') ||
      n.includes('l-shaped') ||
      n.includes('curved') ||
      n.includes('liftarm'))
  )
    return 'Liftarms';

  if (n.includes('beam') || (n.includes('brick') && n.includes('hole'))) return 'Technic Beams';

  return 'Mechanical Components';
}

function extractLengthStuds(name: string): number {
  const m = name.match(/\b(\d+(?:\.\d+)?)\s*(?:M|L)\b/i);
  if (m) return Math.round(parseFloat(m[1]));
  const numMatch = name.match(/(?:beam|axle|liftarm)\s+(\d+)/i);
  if (numMatch) return parseInt(numMatch[1], 10);
  const dimMatch = name.match(/\b(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)(?:\s*x\s*(\d+(?:\.\d+)?))?\b/i);
  if (dimMatch) {
    const a = parseFloat(dimMatch[1]);
    const b = parseFloat(dimMatch[2]);
    const c = dimMatch[3] ? parseFloat(dimMatch[3]) : 0;
    return Math.max(1, Math.round(Math.max(a, b, c)));
  }
  return 1;
}

const SEARCH_SYNONYMS: Record<string, string> = {
  axel: 'axle',
  axels: 'axle',
  axles: 'axle',
  pins: 'pin',
  beams: 'beam',
  gears: 'gear',
  holes: 'hole',
  gaura: 'hole',
  gauri: 'hole',
  pannel: 'panel',
  pannels: 'panel',
  panels: 'panel',
};

/**
 * Tokenizes a part search query with dimension normalization (e.g. "5 x 11" -> "5x11")
 * and common spelling synonyms (e.g. axel -> axle).
 */
export function tokenizePartSearchQuery(query: string): string[] {
  const normalizedQuery = query
    .trim()
    .toLowerCase()
    .replace(/(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)/g, '$1x$2')
    .replace(/(\d+(?:\.\d+)?x\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)/g, '$1x$2');

  return normalizedQuery
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => SEARCH_SYNONYMS[t] ?? t);
}

/**
 * Tokenized, order-independent part search with common spelling normalization (e.g. axel -> axle, 5x11 -> 5 x 11).
 */
export function matchesPartSearch(part: PartDefinition, query: string): boolean {
  const tokens = tokenizePartSearchQuery(query);
  if (tokens.length === 0) return true;
  const compactName = part.name.toLowerCase().replace(/\s*x\s*/g, 'x').replace(/\s+/g, ' ');
  const aliases =
    part.geometrySpec.kind === 'ldraw'
      ? getLegoPrimitiveAliases(part.geometrySpec.ldrawId).join(' ')
      : '';
  const hay = `${part.name} ${compactName} ${part.category} ${part.id} ${aliases} ${part.lengthStuds}m ${part.functionality.join(' ')}`
    .toLowerCase()
    .replace(/\s+/g, ' ');
  return tokens.every((tok) => hay.includes(tok));
}

function extractHoleCount(name: string, category: PartCategory, lengthStuds: number): number {
  const m = name.match(/(\d+)\s+holes?/i);
  if (m) return parseInt(m[1], 10);
  if (category === 'Technic Beams' || category === 'Half Beams' || category === 'Liftarms')
    return Math.max(1, lengthStuds);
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
      massGrams: getLegoPrimitiveMass(entry.id) ?? Math.max(0.3, lengthStuds * 0.45),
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
          axis: category === 'Pins' || category === 'Axles' ? [1, 0, 0] : [0, 0, 1],
          up: [0, 1, 0],
          bidirectional: true,
        },
      ],
      geometrySpec: { kind: 'ldraw', ldrawId: entry.id },
    };
  }
);
