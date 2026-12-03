/**
 * Runtime registry for official LEGO <LEGOPrimitive v2.0> metadata extracted from
 * LEGO Builder BrickGeometryAsset bundles (src/ldraw/legoPrimitives.json).
 *
 * Provides:
 * - Official LEGO part mass (`PhysicsAttributes.mass`)
 * - Official Design ID aliases (`Annotation.aliases`) for search & lookup
 * - LDraw-frame-aligned fallback connectors for parts missing from LDraw extraction
 */
import type { ExtractedConnector } from './connectorExtractor';
import primitiveData from './legoPrimitives.json';

export interface LegoPrimitiveEntry {
  designName: string;
  revision?: string;
  modifiedDate?: string;
  massGrams?: number;
  aliases?: string[];
  hasLDrawTransform: boolean;
  connectors?: Array<Omit<ExtractedConnector, 'id' | 'source'>>;
}

const MIRROR_SUFFIX = '__mirror_x';

const rawPrimitives = primitiveData as unknown as Record<string, LegoPrimitiveEntry>;
const byId = new Map<string, LegoPrimitiveEntry>();
const aliasToPrimary = new Map<string, string>();
const connectorsCache = new Map<string, ExtractedConnector[]>();

for (const [id, entry] of Object.entries(rawPrimitives)) {
  const key = id.toLowerCase();
  byId.set(key, entry);
}

for (const [id, entry] of byId) {
  if (!entry.aliases) continue;
  for (const alias of entry.aliases) {
    const aliasKey = alias.toLowerCase();
    if (!byId.has(aliasKey) && !aliasToPrimary.has(aliasKey)) {
      aliasToPrimary.set(aliasKey, id);
    }
  }
}

function normalizeId(ldrawId: string): { id: string; mirrored: boolean } {
  let clean = ldrawId.replace(/\.dat$/i, '').toLowerCase();
  let mirrored = false;
  if (clean.endsWith(MIRROR_SUFFIX)) {
    clean = clean.slice(0, -MIRROR_SUFFIX.length);
    mirrored = true;
  }
  return { id: clean, mirrored };
}

function mirrorX(c: ExtractedConnector): ExtractedConnector {
  return {
    ...c,
    origin: [-c.origin[0], c.origin[1], c.origin[2]],
    axis: [-c.axis[0], c.axis[1], c.axis[2]],
    ...(c.up ? { up: [-c.up[0], c.up[1], c.up[2]] as [number, number, number] } : {}),
  };
}

function resolvePrimaryKey(cleanId: string): string | undefined {
  if (byId.has(cleanId)) return cleanId;
  return aliasToPrimary.get(cleanId);
}

/** Number of unique Design IDs in the LEGO Builder primitive dataset. */
export function getLegoPrimitiveCount(): number {
  return byId.size;
}

/** Returns official LEGO primitive metadata for a part ID (or its Design ID alias). */
export function getLegoPrimitive(ldrawId: string): LegoPrimitiveEntry | undefined {
  const { id } = normalizeId(ldrawId);
  const key = resolvePrimaryKey(id);
  return key ? byId.get(key) : undefined;
}

/** Official LEGO mass in grams from `<PhysicsAttributes mass="..."/>`, if known. */
export function getLegoPrimitiveMass(ldrawId: string): number | undefined {
  return getLegoPrimitive(ldrawId)?.massGrams;
}

/** All known Design IDs / aliases associated with this part (excluding its own normalized ID). */
export function getLegoPrimitiveAliases(ldrawId: string): string[] {
  const { id } = normalizeId(ldrawId);
  const primary = resolvePrimaryKey(id);
  if (!primary) return [];
  const entry = byId.get(primary);
  if (!entry) return [];
  const all = new Set<string>([primary, ...(entry.aliases ?? [])]);
  all.delete(id);
  return Array.from(all);
}

/**
 * Fallback connectors in the part's LDraw-origin Studio frame (1 unit = 20 LDU).
 * Hydrated lazily with `source: 'lego_primitive'`.
 */
export function getLegoPrimitiveConnectors(ldrawId: string): ExtractedConnector[] {
  const { id, mirrored } = normalizeId(ldrawId);
  const primary = resolvePrimaryKey(id);
  if (!primary) return [];

  let base = connectorsCache.get(primary);
  if (!base) {
    const raw = byId.get(primary)?.connectors;
    base = raw
      ? raw.map((c, i) => ({
          ...c,
          id: `${c.kind}-lp${i}`,
          source: 'lego_primitive' as const,
        }))
      : [];
    connectorsCache.set(primary, base);
  }
  return mirrored ? base.map(mirrorX) : base;
}
