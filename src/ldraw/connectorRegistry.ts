/**
 * Runtime access to the physical connectors of LDraw parts.
 *
 * - Parts listed in technicPartsIndex.json come from the pre-generated connectors.json
 *   (see scripts/extractConnectors.ts).
 * - Other parts (not in the index, or embedded in an imported .mpd) are extracted on demand
 *   with the same extractor, reading the library over HTTP.
 *
 * Connectors and rendered LDraw geometries share the same LDraw-origin frame relative
 * to `PartInstance.position`.
 */
import type { ConnectionPoint, ConnectionType, ConnectorKind, PartDefinition, Vec3 } from '../core/types';
import connectorData from './connectors.json';
import overrideData from './connectorOverrides.json';
import {
  createConnectorExtractor,
  type ExtractedConnector,
  type ExtractedConnectorKind,
} from './connectorExtractor';
import { getLegoPrimitive, getLegoPrimitiveConnectors } from './legoPrimitiveRegistry';
import { fetchLDrawDatText, preloadLDrawDatBatch, printedVariantBase } from './ldrawLoader';

interface StoredPart {
  description: string;
  connectors: ExtractedConnector[];
}

const MIRROR_SUFFIX = '__mirror_x';

const stored = connectorData as unknown as Record<string, StoredPart>;
/** Parts extracted at runtime, keyed by lower-case LDraw id. An empty list means "tried, none found". */
const runtimeParts = new Map<string, StoredPart>();
const embeddedSources = new Map<string, string>();
const pointsCache = new Map<string, ConnectionPoint[]>();

const cleanId = (ldrawId: string): string => ldrawId.replace(/\.dat$/i, '').toLowerCase();

/** Hand-written connectors for parts whose joints are not modelled with LDraw primitives. */
const overrides = overrideData as unknown as Record<
  string,
  { note?: string; add: Array<Omit<ExtractedConnector, 'id' | 'source'>> }
>;
const mergedCache = new Map<string, StoredPart>();

const LP_SUPPLEMENT_KINDS = new Set<ExtractedConnectorKind>([
  'pin_hole',
  'axle_bore',
  'pin_male',
  'axle_shaft',
  'ball_stud',
  'ball_socket',
  'clip',
  'anti_stud',
]);

function sameConnectorFamily(a: ExtractedConnectorKind, b: ExtractedConnectorKind): boolean {
  if (a === b) return true;
  if ((a === 'pin_hole' || a === 'axle_bore') && (b === 'pin_hole' || b === 'axle_bore')) return true;
  if ((a === 'pin_male' || a === 'axle_shaft') && (b === 'pin_male' || b === 'axle_shaft')) return true;
  return false;
}

function isCoveredByExisting(c: ExtractedConnector, existing: ExtractedConnector[]): boolean {
  for (const e of existing) {
    if (!sameConnectorFamily(c.kind, e.kind)) continue;
    const dx = c.origin[0] - e.origin[0];
    const dy = c.origin[1] - e.origin[1];
    const dz = c.origin[2] - e.origin[2];
    if (Math.hypot(dx, dy, dz) <= 0.18) return true;
    if (e.length > 0) {
      const dotAx = Math.abs(c.axis[0] * e.axis[0] + c.axis[1] * e.axis[1] + c.axis[2] * e.axis[2]);
      if (dotAx > 0.96) {
        const along = dx * e.axis[0] + dy * e.axis[1] + dz * e.axis[2];
        const radial = Math.hypot(dx - e.axis[0] * along, dy - e.axis[1] * along, dz - e.axis[2] * along);
        if (radial <= 0.15 && Math.abs(along) <= e.length * 0.5 + 0.12) return true;
      }
    }
  }
  return false;
}

const supplementedCache = new Map<string, StoredPart>();

function lookup(baseId: string): StoredPart | undefined {
  const ldrawBase = stored[baseId] ?? runtimeParts.get(baseId);
  let base = ldrawBase;
  const lp = getLegoPrimitive(baseId);
  if (!base || base.connectors.length === 0) {
    const lpConnectors = getLegoPrimitiveConnectors(baseId);
    if (lpConnectors.length > 0) {
      base = {
        description: base?.description ?? '',
        connectors: lpConnectors,
      };
    }
  } else if (lp?.hasLDrawTransform) {
    let cachedSup = supplementedCache.get(baseId);
    if (!cachedSup) {
      const lpConnectors = getLegoPrimitiveConnectors(baseId).filter(
        (c) => LP_SUPPLEMENT_KINDS.has(c.kind) && !isCoveredByExisting(c, base!.connectors)
      );
      cachedSup =
        lpConnectors.length > 0
          ? {
              description: base.description,
              connectors: [...base.connectors, ...lpConnectors],
            }
          : base;
      if (ldrawBase) supplementedCache.set(baseId, cachedSup);
    }
    base = cachedSup;
  }
  const extra = overrides[baseId];
  if (!extra) return base;

  let merged = mergedCache.get(baseId);
  if (!merged) {
    merged = {
      description: base?.description ?? '',
      connectors: [
        // A hand-written gear replaces one guessed from the part's name
        ...(base?.connectors ?? []).filter(
          (c) => !(c.kind === 'gear' && c.source === 'description' && extra.add.some((a) => a.kind === 'gear'))
        ),
        ...extra.add.map((c, i) => ({ ...c, id: `${c.kind}-o${i}`, source: 'override' as const })),
      ],
    };
    // Runtime extraction may still be pending for this part; only cache once the LDraw base is known
    if (ldrawBase) mergedCache.set(baseId, merged);
  }
  return merged;
}

function mirrorX(c: ExtractedConnector): ExtractedConnector {
  return {
    ...c,
    origin: [-c.origin[0], c.origin[1], c.origin[2]],
    axis: [-c.axis[0], c.axis[1], c.axis[2]],
    ...(c.up ? { up: [-c.up[0], c.up[1], c.up[2]] as Vec3 } : {}),
  };
}

/** Returns true if pre-generated or runtime-cached connector data already exists for `ldrawId`. */
export function hasStoredConnectors(ldrawId: string): boolean {
  let id = cleanId(ldrawId);
  if (id.endsWith(MIRROR_SUFFIX)) id = id.slice(0, -MIRROR_SUFFIX.length);
  return Boolean(stored[id] || runtimeParts.has(id));
}

/** Connectors in the part's LDraw-origin frame (Studio units). Empty when none are known. */
export function getPartConnectors(ldrawId: string): ExtractedConnector[] {
  const id = cleanId(ldrawId);
  if (id.endsWith(MIRROR_SUFFIX)) {
    const base = lookup(id.slice(0, -MIRROR_SUFFIX.length));
    return base ? base.connectors.map(mirrorX) : [];
  }
  return lookup(id)?.connectors ?? [];
}

/** LDraw header description of the part ("Technic Gear 24 Tooth"), if known. */
export function getPartDescription(ldrawId: string): string | undefined {
  const id = cleanId(ldrawId);
  const baseId = id.endsWith(MIRROR_SUFFIX) ? id.slice(0, -MIRROR_SUFFIX.length) : id;
  return lookup(baseId)?.description || undefined;
}

/** LEGO's own name of the part ("CORNER PLATE 1X2X2"): a last resort when LDraw names none. */
export function getLegoDesignName(ldrawId: string): string | undefined {
  return getLegoPrimitive(cleanId(ldrawId))?.designName;
}

/**
 * Connectors relative to `PartInstance.position` (identical to the LDraw-origin frame).
 * Retained for compatibility with callers expecting the legacy name.
 */
export function getCenteredConnectors(ldrawId: string): ExtractedConnector[] {
  return getPartConnectors(ldrawId);
}

const SNAP_KINDS: Partial<
  Record<ExtractedConnectorKind, { kind: ConnectorKind; type: ConnectionType; label: string }>
> = {
  pin_hole: { kind: 'pin_hole', type: 'pin', label: 'Gaură pin' },
  axle_bore: { kind: 'axle_bore', type: 'axial', label: 'Alezaj ax' },
  pin_male: { kind: 'pin_male', type: 'pin', label: 'Pin' },
  axle_shaft: { kind: 'axle_shaft', type: 'axial', label: 'Ax' },
  ball_stud: { kind: 'ball_stud', type: 'ball', label: 'Bilă' },
  ball_socket: { kind: 'ball_socket', type: 'ball', label: 'Cupă bilă' },
};

const HALF_STEP_KINDS = new Set<ExtractedConnectorKind>(['axle_shaft', 'pin_male', 'axle_bore', 'pin_hole']);

/** Stud height in studs (4 LDU): how far a stud, or a pin tip used as one, enters a receptacle. */
const STUD_HEIGHT = 0.2;

/**
 * A Technic pin's free end has a stud's diameter, so it also takes a plate's underside (a 1x1
 * round plate as a headlight on a pin). The tip is the segment end farther from the part's origin.
 */
function pinTipStud(c: ExtractedConnector): ConnectionPoint | null {
  const h = c.length / 2;
  const e1: Vec3 = [c.origin[0] + c.axis[0] * h, c.origin[1] + c.axis[1] * h, c.origin[2] + c.axis[2] * h];
  const e2: Vec3 = [c.origin[0] - c.axis[0] * h, c.origin[1] - c.axis[1] * h, c.origin[2] - c.axis[2] * h];
  const n1 = Math.hypot(...e1);
  const n2 = Math.hypot(...e2);
  if (Math.abs(n1 - n2) < 0.05) return null; // no free end (a pin centred on its part's origin)
  const sign = n1 > n2 ? 1 : -1;
  const out: Vec3 = [c.axis[0] * sign, c.axis[1] * sign, c.axis[2] * sign];
  const tip = n1 > n2 ? e1 : e2;
  return {
    id: `${c.id}@tip`,
    label: 'Vârf pin (știft)',
    kind: 'stud',
    defaultConnectionType: 'rigid',
    position: [tip[0] - out[0] * STUD_HEIGHT, tip[1] - out[1] * STUD_HEIGHT, tip[2] - out[2] * STUD_HEIGHT],
    axis: out,
    up: perpendicular(out),
    bidirectional: false,
  };
}

/** Height (studs) of System parts by description prefix: plates and tiles 8 LDU, bricks 24 LDU. */
const SYSTEM_PART_HEIGHT: Record<string, number> = { Plate: 0.4, Tile: 0.4, Brick: 1.2 };

/**
 * Stud receptacles under a System plate, tile or brick, from its LDraw description
 * ("Plate  2 x  2", "Tile  1 x  2 Grille with Groove", "Plate  1 x  1 Round"): one per stud
 * cell, on the bottom face, facing down. "W x L" runs L along LDraw X and W along LDraw Z.
 * Studio frame is (x, -y, -z) of LDraw in studs, with the LDraw origin on the top face.
 */
export function antiStudPoints(description: string | undefined): ConnectionPoint[] {
  const m = description?.match(/^~?(Plate|Tile|Brick)\b[^\d]*?(\d+)\s*x\s*(\d+)/);
  if (!m) return [];
  const height = SYSTEM_PART_HEIGHT[m[1]];
  const w = Number(m[2]);
  const l = Number(m[3]);
  if (!(w >= 1 && l >= 1 && w * l <= 64)) return [];
  const points: ConnectionPoint[] = [];
  for (let i = 0; i < l; i++) {
    for (let j = 0; j < w; j++) {
      const x = i - (l - 1) / 2;
      const z = -(j - (w - 1) / 2);
      points.push({
        id: `anti_stud-${i}-${j}`,
        label: 'Locaș știft',
        kind: 'anti_stud',
        defaultConnectionType: 'rigid',
        position: [x, -height, z],
        axis: [0, -1, 0],
        up: [1, 0, 0],
        bidirectional: false,
      });
    }
  }
  return points;
}

/**
 * The round tubes under a System plate or brick at least 2 x 2 take a Technic pin (and an
 * axle): one pin hole per tube, in the middle of every 2 x 2 block of downward stud
 * receptacles. The point sits half a stud above the bottom face, so a 1-stud pin segment
 * centred on it leaves its part flush against the underside (as a Technic Grille with
 * 2 Pins does).
 */
export function tubePinHolePoints(points: ConnectionPoint[]): ConnectionPoint[] {
  const anti = points.filter((p) => p.kind === 'anti_stud' && p.axis[1] < -0.99);
  const near = (x: number, y: number, z: number) =>
    anti.some(
      (a) => Math.abs(a.position[0] - x) < 0.05 && Math.abs(a.position[1] - y) < 0.05 && Math.abs(a.position[2] - z) < 0.05
    );
  const holes: ConnectionPoint[] = [];
  for (const a of anti) {
    const [x, y, z] = a.position;
    if (!near(x + 1, y, z) || !near(x, y, z + 1) || !near(x + 1, y, z + 1)) continue;
    holes.push({
      id: `tube_pin_hole-${holes.length}`,
      label: 'Tub (gaură pin)',
      kind: 'pin_hole',
      defaultConnectionType: 'rotational',
      position: [x + 0.5, y + 0.5, z + 0.5],
      axis: [0, -1, 0],
      up: [1, 0, 0],
      bidirectional: false,
      segmentLength: 1,
    });
  }
  return holes;
}

function perpendicular(axis: Vec3): Vec3 {
  const ref: Vec3 = Math.abs(axis[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const d = ref[0] * axis[0] + ref[1] * axis[1] + ref[2] * axis[2];
  const v: Vec3 = [ref[0] - axis[0] * d, ref[1] - axis[1] * d, ref[2] - axis[2] * d];
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

/**
 * Converts connector segments into the editor's snap points: one point per stud of length
 * (a 4M axle or a 2M hole offers several mating positions).
 */
export function connectorsToConnectionPoints(connectors: ExtractedConnector[]): ConnectionPoint[] {
  const points: ConnectionPoint[] = [];
  for (const c of connectors) {
    if (c.kind === 'stud') {
      // Snap point at the stud's base (the surface a plate's underside rests on), facing out
      const h = c.length / 2;
      points.push({
        id: c.id,
        label: 'Știft',
        kind: 'stud',
        defaultConnectionType: 'rigid',
        position: [c.origin[0] - c.axis[0] * h, c.origin[1] - c.axis[1] * h, c.origin[2] - c.axis[2] * h],
        axis: c.axis,
        up: perpendicular(c.axis),
        bidirectional: false,
      });
      continue;
    }
    if (c.kind === 'anti_stud') {
      points.push({
        id: c.id,
        label: 'Locaș știft',
        kind: 'anti_stud',
        defaultConnectionType: 'rigid',
        position: c.origin,
        axis: c.axis,
        up: perpendicular(c.axis),
        bidirectional: false,
      });
      continue;
    }
    if (c.kind === 'tyre' || c.kind === 'rim') {
      // One seat at the centre: a tyre goes onto its rim from either side
      points.push({
        id: c.id,
        label: c.kind === 'tyre' ? 'Anvelopă' : 'Jantă',
        kind: c.kind,
        defaultConnectionType: 'rigid',
        position: c.origin,
        axis: c.axis,
        up: perpendicular(c.axis),
        bidirectional: true,
      });
      continue;
    }
    if (c.kind === 'pin_male') {
      const tip = pinTipStud(c);
      if (tip) points.push(tip);
    }
    const spec = SNAP_KINDS[c.kind];
    if (!spec) continue;
    const count = Math.max(1, Math.round(c.length));
    const up = perpendicular(c.axis);
    const at = (t: number): Vec3 => [
      c.origin[0] + c.axis[0] * t,
      c.origin[1] + c.axis[1] * t,
      c.origin[2] + c.axis[2] * t,
    ];
    const wholeOffsets: number[] = [];
    for (let i = 0; i < count; i++) {
      const t = i - (count - 1) / 2;
      wholeOffsets.push(t);
      points.push({
        id: count > 1 ? `${c.id}@${i}` : c.id,
        label: count > 1 ? `${spec.label} ${i + 1}/${count}` : spec.label,
        kind: spec.kind,
        defaultConnectionType: spec.type,
        position: at(t),
        axis: c.axis,
        up,
        bidirectional: c.kind !== 'pin_male',
        segmentLength: c.length,
      });
    }
    // Axles, pins and their holes also take ½-length parts (half bushes, thin liftarms,
    // half pins) at every half stud; these points are only offered to such thin parts.
    if (HALF_STEP_KINDS.has(c.kind)) {
      const halves = Math.round(c.length * 2);
      for (let i = 0; i < halves && halves >= 2; i++) {
        const t = (i - (halves - 1) / 2) * 0.5;
        if (wholeOffsets.some((w) => Math.abs(w - t) < 0.05)) continue;
        points.push({
          id: `${c.id}@h${i}`,
          label: `${spec.label} ½ ${i + 1}/${halves}`,
          kind: spec.kind,
          defaultConnectionType: spec.type,
          position: at(t),
          axis: c.axis,
          up,
          bidirectional: c.kind !== 'pin_male',
          segmentLength: c.length,
          halfStep: true,
        });
      }
    }
  }
  return points;
}

/**
 * Snap points for a part definition. LDraw parts use their real connectors once the geometry
 * is loaded; parametric parts, and LDraw parts without known connectors, keep the points
 * declared on the definition.
 */
export function resolveConnectionPoints(def: PartDefinition): ConnectionPoint[] {
  if (def.geometrySpec.kind !== 'ldraw') return def.connectionPoints;
  const ldrawId = def.geometrySpec.ldrawId;
  const cached = pointsCache.get(ldrawId);
  if (cached) return cached;

  const connectors = getPartConnectors(ldrawId);
  const description = getPartDescription(ldrawId);
  // Footprint anti-studs from the geometry win; the description rule covers older connector data
  const antiStuds = connectors.some((c) => c.kind === 'anti_stud') ? [] : antiStudPoints(description);
  if (ldrawId.endsWith(MIRROR_SUFFIX)) for (const p of antiStuds) p.position = [-p.position[0], p.position[1], p.position[2]];
  // Runtime extraction may still be pending: keep the definition's points until it is known
  if (connectors.length === 0 && antiStuds.length === 0) return def.connectionPoints;
  const points = [...connectorsToConnectionPoints(connectors), ...antiStuds];
  if (!connectors.some((c) => c.kind === 'pin_hole')) points.push(...tubePinHolePoints(points));
  const resolved = points.length > 0 ? points : def.connectionPoints;
  pointsCache.set(ldrawId, resolved);
  return resolved;
}

/** Registers .dat files embedded in an imported .mpd so they can be extracted on demand. */
export function registerEmbeddedConnectorSources(files: Map<string, string>): void {
  for (const [name, content] of files) {
    embeddedSources.set(name.replace(/\\/g, '/').toLowerCase(), content);
  }
}

async function fetchLDrawFile(name: string): Promise<string | null> {
  const embedded = embeddedSources.get(name);
  if (embedded != null) return embedded;
  return fetchLDrawDatText(name);
}

let runtimeExtractor: ReturnType<typeof createConnectorExtractor> | null = null;

/**
 * Makes sure connectors are available for the given LDraw ids, extracting any part that is
 * not in the pre-generated data concurrently from the shared .dat cache.
 * Returns the ids for which no connector could be found.
 */
export async function ensureConnectorsExtracted(ldrawIds: string[]): Promise<string[]> {
  const uniqueRaw = Array.from(new Set(ldrawIds));
  const missingByBase = new Map<string, string[]>();

  for (const rawId of uniqueRaw) {
    let id = cleanId(rawId);
    if (id.endsWith(MIRROR_SUFFIX)) id = id.slice(0, -MIRROR_SUFFIX.length);
    if (!stored[id] && !runtimeParts.has(id)) {
      const list = missingByBase.get(id) ?? [];
      list.push(rawId);
      missingByBase.set(id, list);
    }
  }

  if (missingByBase.size > 0) {
    runtimeExtractor ??= createConnectorExtractor(fetchLDrawFile);
    const missingIds = Array.from(missingByBase.keys());
    const unembeddedIds = missingIds.filter(
      (id) => !embeddedSources.has(`${id}.dat`) && !embeddedSources.has(id)
    );
    if (unembeddedIds.length > 0) {
      await preloadLDrawDatBatch(unembeddedIds);
    }

    await Promise.all(
      missingIds.map(async (id) => {
        try {
          let result = await runtimeExtractor!.extract(`${id}.dat`);
          const base = printedVariantBase(id);
          if (base && !result.description && result.connectors.length === 0) {
            await preloadLDrawDatBatch([base]);
            result = await runtimeExtractor!.extract(`${base}.dat`);
          }
          runtimeParts.set(id, { description: result.description, connectors: result.connectors });
        } catch {
          runtimeParts.set(id, { description: '', connectors: [] });
        }
        for (const rawId of missingByBase.get(id) ?? []) {
          pointsCache.delete(rawId);
        }
        pointsCache.delete(id);
        pointsCache.delete(`${id}${MIRROR_SUFFIX}`);
      })
    );
  }

  const without: string[] = [];
  for (const rawId of uniqueRaw) {
    let id = cleanId(rawId);
    if (id.endsWith(MIRROR_SUFFIX)) id = id.slice(0, -MIRROR_SUFFIX.length);
    if ((lookup(id)?.connectors.length ?? 0) === 0) without.push(rawId);
  }
  return without;
}
