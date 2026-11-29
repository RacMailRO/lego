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
import { fetchLDrawDatText, preloadLDrawDatBatch } from './ldrawLoader';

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

function lookup(baseId: string): StoredPart | undefined {
  const base = stored[baseId] ?? runtimeParts.get(baseId);
  const extra = overrides[baseId];
  if (!extra) return base;

  let merged = mergedCache.get(baseId);
  if (!merged) {
    merged = {
      description: base?.description ?? '',
      connectors: [
        ...(base?.connectors ?? []),
        ...extra.add.map((c, i) => ({ ...c, id: `${c.kind}-o${i}`, source: 'override' as const })),
      ],
    };
    // Runtime extraction may still be pending for this part; only cache once the base is known
    if (base) mergedCache.set(baseId, merged);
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
  return lookup(id.endsWith(MIRROR_SUFFIX) ? id.slice(0, -MIRROR_SUFFIX.length) : id)?.description;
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
  if (connectors.length === 0) return def.connectionPoints;
  const points = connectorsToConnectionPoints(connectors);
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
          const result = await runtimeExtractor!.extract(`${id}.dat`);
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
