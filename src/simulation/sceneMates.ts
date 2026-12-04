/**
 * Bridges the scene (PartInstance / Connection) and the pure mate detector:
 * gathers each part's connectors, runs detection, and stores the result as Connections.
 */
import type { Connection, ConnectionType, PartInstance, Vec3 } from '../core/types';
import type { ExtractedConnector, ExtractedConnectorKind } from '../ldraw/connectorExtractor';
import { connectorsToConnectionPoints, getPartConnectors } from '../ldraw/connectorRegistry';
import { getPartDefinition } from '../parts/library';
import {
  detectMates,
  matchConnectors,
  matchGears,
  MATE_TOLERANCE,
  rotateByQuaternion,
  toWorldConnectors,
  type JointType,
  type Mate,
  type MatePart,
  type MateWarning,
  type WorldConnector,
} from './mateDetector';

const JOINT_KIND_PAIR: Record<string, Record<string, JointType>> = {
  pin_male: { pin_hole: 'revolute', axle_bore: 'revolute' },
  axle_shaft: { pin_hole: 'cylindrical', axle_bore: 'prismatic' },
  ball_stud: { ball_socket: 'spherical' },
  slider: { slider_bore: 'prismatic' },
  clutch_male: { clutch_female: 'prismatic' },
};

const PARAMETRIC_KINDS = new Set<string>([
  'pin_hole',
  'axle_bore',
  'pin_male',
  'axle_shaft',
  'ball_stud',
  'ball_socket',
]);

/**
 * Connectors of a part in its local frame. LDraw parts use the extracted connectors;
 * the built-in parametric parts expose one 1-stud connector per declared snap point.
 */
export function getPartLocalConnectors(part: PartInstance): ExtractedConnector[] {
  const def = getPartDefinition(part.partId);
  if (!def) {
    // Allow synthetic or test instances using bare LDraw IDs (e.g. '99009') to resolve connectors
    const bare = part.partId.replace(/^ldraw-/i, '');
    return bare !== part.partId ? [] : getPartConnectors(bare);
  }
  if (def.geometrySpec.kind === 'ldraw') {
    return getPartConnectors(def.geometrySpec.ldrawId);
  }
  return def.connectionPoints
    .filter((pt) => PARAMETRIC_KINDS.has(pt.kind))
    .map((pt) => ({
      id: pt.id,
      kind: pt.kind as ExtractedConnectorKind,
      origin: pt.position,
      axis: pt.axis,
      length: pt.kind === 'ball_stud' || pt.kind === 'ball_socket' ? 0 : 1,
      source: 'description' as const,
    }));
}

export const toMatePart = (part: PartInstance): MatePart => ({
  id: part.id,
  position: part.position,
  quaternion: part.quaternion,
  connectors: getPartLocalConnectors(part),
});

const JOINT_TO_CONNECTION_TYPE: Record<JointType, ConnectionType> = {
  revolute: 'pin',
  cylindrical: 'rotational',
  prismatic: 'axial',
  spherical: 'ball',
  gear: 'gear',
};

/** Id of the editor snap point on `connector` closest to a world point (used by the pivot gizmo). */
function nearestSnapPointId(part: PartInstance, connector: ExtractedConnector, worldPoint: Vec3): string {
  const def = getPartDefinition(part.partId);
  if (def?.geometrySpec.kind !== 'ldraw') return connector.id;
  const points = connectorsToConnectionPoints([connector]);
  if (points.length <= 1) return points[0]?.id ?? connector.id;

  const [x, y, z, w] = part.quaternion;
  const local = rotateByQuaternion(
    [-x, -y, -z, w],
    [worldPoint[0] - part.position[0], worldPoint[1] - part.position[1], worldPoint[2] - part.position[2]]
  );
  let best = points[0];
  let bestDist = Infinity;
  for (const pt of points) {
    const d = Math.hypot(pt.position[0] - local[0], pt.position[1] - local[1], pt.position[2] - local[2]);
    if (d < bestDist) {
      bestDist = d;
      best = pt;
    }
  }
  return best.id;
}

function mateToConnection(mate: Mate, partMap: Map<string, PartInstance>, connectorMap: Map<string, ExtractedConnector>): Connection {
  const partA = partMap.get(mate.partAId)!;
  const partB = partMap.get(mate.partBId)!;
  const connA = connectorMap.get(`${mate.partAId}/${mate.connectorAId}`)!;
  const connB = connectorMap.get(`${mate.partBId}/${mate.connectorBId}`)!;
  return {
    id: crypto.randomUUID(),
    type: JOINT_TO_CONNECTION_TYPE[mate.joint],
    partAId: mate.partAId,
    pointAId: nearestSnapPointId(partA, connA, mate.point),
    partBId: mate.partBId,
    pointBId: nearestSnapPointId(partB, connB, mate.point),
    joint: mate.joint,
    connectorAId: mate.connectorAId,
    connectorBId: mate.connectorBId,
    ...(mate.friction !== undefined ? { friction: mate.friction } : {}),
    ...(mate.gear
      ? { gear: { kind: mate.gear.kind, teethA: mate.gear.teethA, teethB: mate.gear.teethB } }
      : {}),
  };
}

export interface SceneMateResult {
  connections: Connection[];
  warnings: MateWarning[];
  /** Parts that have connectors but engage nothing. */
  unmatedPartIds: string[];
  /** Parts for which no connector is known at all. */
  partsWithoutConnectors: string[];
}

type CachedSceneMates = { mateParts: MatePart[]; mates: Mate[]; warnings: MateWarning[] };
const matesCache = new WeakMap<PartInstance[], CachedSceneMates>();
const looseMatesCache = new WeakMap<PartInstance[], CachedSceneMates>();

/**
 * Cached mate detection keyed on the immutable `parts` array reference so
 * import (`detectSceneConnections`), Preview (`analyzeSceneMobility`), and
 * ProblemsPanel share one pass without re-running `detectMates`.
 */
export function detectSceneMatesCached(parts: PartInstance[], looseFits = false): CachedSceneMates {
  const cache = looseFits ? looseMatesCache : matesCache;
  let cached = cache.get(parts);
  if (!cached) {
    const base = looseFits ? matesCache.get(parts) : undefined;
    const mateParts = base?.mateParts ?? parts.map(toMatePart);
    const { mates, warnings } = detectMates(mateParts, looseFits ? { looseFits: true } : undefined);
    cached = { mateParts, mates, warnings };
    cache.set(parts, cached);
  }
  return cached;
}

/**
 * Detects every mate between the given parts.
 */
export function detectSceneConnections(parts: PartInstance[]): SceneMateResult {
  const { mateParts, mates, warnings } = detectSceneMatesCached(parts);
  const partMap = new Map(parts.map((p) => [p.id, p]));
  const connectorMap = new Map<string, ExtractedConnector>();
  for (const mp of mateParts) {
    for (const c of mp.connectors) connectorMap.set(`${mp.id}/${c.id}`, c);
  }
  const mated = new Set<string>();
  for (const m of mates) {
    mated.add(m.partAId);
    mated.add(m.partBId);
  }

  return {
    connections: mates.map((m) => mateToConnection(m, partMap, connectorMap)),
    warnings,
    unmatedPartIds: mateParts.filter((mp) => mp.connectors.length > 0 && !mated.has(mp.id)).map((mp) => mp.id),
    partsWithoutConnectors: mateParts.filter((mp) => mp.connectors.length === 0).map((mp) => mp.id),
  };
}

/**
 * The given connections plus a detected one for every mated part pair they do not link yet:
 * a part moved into place by hand, without a snap, is still seated in its partner.
 */
export function withDetectedConnections(parts: PartInstance[], connections: Connection[]): Connection[] {
  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const linked = new Set(connections.map((c) => pairKey(c.partAId, c.partBId)));
  const extra: Connection[] = [];
  for (const c of detectSceneConnections(parts).connections) {
    const key = pairKey(c.partAId, c.partBId);
    if (linked.has(key)) continue;
    linked.add(key);
    extra.push(c);
  }
  return extra.length > 0 ? [...connections, ...extra] : connections;
}

/**
 * Re-checks a detected connection against the parts' current poses.
 * `cache` avoids recomputing a part's world connectors for each of its connections.
 */
export function isDetectedConnectionValid(
  connection: Connection,
  partMap: Map<string, PartInstance>,
  cache: Map<string, WorldConnector[]>
): boolean {
  const worldOf = (partId: string): WorldConnector[] | null => {
    let list = cache.get(partId);
    if (!list) {
      const part = partMap.get(partId);
      if (!part) return null;
      list = toWorldConnectors(toMatePart(part));
      cache.set(partId, list);
    }
    return list;
  };
  const a = worldOf(connection.partAId)?.find((w) => w.connector.id === connection.connectorAId);
  const b = worldOf(connection.partBId)?.find((w) => w.connector.id === connection.connectorBId);
  if (!a || !b) return false;

  if (connection.joint === 'gear') {
    const match = matchGears(a, b);
    return match !== null && match.error <= MATE_TOLERANCE.gearDistance;
  }
  return matchConnectors(a, b) !== null;
}

export interface MisalignedConnector {
  partAId: string;
  partBId: string;
  connectorAId: string;
  connectorBId: string;
  jointKind: JointType;
  /** Positional offset in studs needed to align connectorA into connectorB. */
  distance: number;
  /** Angular misalignment in degrees (for axial/pin connectors). */
  angleDeg?: number;
  /** Translation vector to move `partA` so the pair aligns coaxially and engages. */
  deltaA: Vec3;
}

const MALE_CONNECTOR_KINDS = new Set(['pin_male', 'axle_shaft', 'ball_stud', 'slider', 'clutch_male']);
const FEMALE_CONNECTOR_KINDS = new Set(['pin_hole', 'axle_bore', 'ball_socket', 'slider_bore', 'clutch_female']);

function sampleConnectorGridPoints(c: WorldConnector): Vec3[] {
  const half = c.connector.length * 0.5;
  const steps = Math.max(1, Math.ceil(c.connector.length / 0.5));
  const pts: Vec3[] = [];
  for (let i = 0; i <= steps; i++) {
    const s = -half + (2 * half * i) / steps;
    pts.push([c.o[0] + c.a[0] * s, c.o[1] + c.a[1] * s, c.o[2] + c.a[2] * s]);
  }
  return pts;
}

/**
 * Finds nearby unmated compatible connectors whose axes are nearly parallel (<= ~20 deg)
 * and whose centers are within `maxDistance` studs (default `0.65`) of aligning, so overlap
 * diagnostics and subassembly alignment can detect exact misaligned connectors in O(N).
 */
export function findMisalignedConnectors(
  parts: PartInstance[],
  mates?: Mate[],
  maxDistance = 0.65
): MisalignedConnector[] {
  const activeMates = mates ?? detectSceneMatesCached(parts).mates;
  const matedConnPairs = new Set<string>();
  const matedPartPairs = new Set<string>();
  for (const m of activeMates) {
    matedPartPairs.add(m.partAId < m.partBId ? `${m.partAId}|${m.partBId}` : `${m.partBId}|${m.partAId}`);
    matedConnPairs.add(`${m.partAId}/${m.connectorAId}|${m.partBId}/${m.connectorBId}`);
    matedConnPairs.add(`${m.partBId}/${m.connectorBId}|${m.partAId}/${m.connectorAId}`);
  }

  const males: WorldConnector[] = [];
  const females: WorldConnector[] = [];
  for (const p of parts) {
    for (const wc of toWorldConnectors(toMatePart(p))) {
      if (MALE_CONNECTOR_KINDS.has(wc.connector.kind)) males.push(wc);
      else if (FEMALE_CONNECTOR_KINDS.has(wc.connector.kind)) females.push(wc);
    }
  }

  // Spatial grid over female connectors (1-stud cells)
  const grid = new Map<string, number[]>();
  females.forEach((f, idx) => {
    const seen = new Set<string>();
    for (const pt of sampleConnectorGridPoints(f)) {
      const key = `${Math.floor(pt[0])},${Math.floor(pt[1])},${Math.floor(pt[2])}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const bucket = grid.get(key);
      if (bucket) bucket.push(idx);
      else grid.set(key, [idx]);
    }
  });

  const cellRadius = maxDistance <= 0.95 ? 1 : Math.ceil(maxDistance);
  const bestByPair = new Map<string, MisalignedConnector>();

  for (const male of males) {
    const candidates = new Set<number>();
    for (const pt of sampleConnectorGridPoints(male)) {
      const cx = Math.floor(pt[0]);
      const cy = Math.floor(pt[1]);
      const cz = Math.floor(pt[2]);
      for (let dx = -cellRadius; dx <= cellRadius; dx++) {
        for (let dy = -cellRadius; dy <= cellRadius; dy++) {
          for (let dz = -cellRadius; dz <= cellRadius; dz++) {
            const bucket = grid.get(`${cx + dx},${cy + dy},${cz + dz}`);
            if (bucket) {
              for (const idx of bucket) candidates.add(idx);
            }
          }
        }
      }
    }

    for (const idx of candidates) {
      const female = females[idx];
      if (female.partId === male.partId) continue;

      const pairId =
        male.partId < female.partId
          ? `${male.partId}|${female.partId}`
          : `${female.partId}|${male.partId}`;
      if (matedPartPairs.has(pairId)) continue;
      if (
        matedConnPairs.has(
          `${male.partId}/${male.connector.id}|${female.partId}/${female.connector.id}`
        )
      ) {
        continue;
      }

      const joint = JOINT_KIND_PAIR[male.connector.kind]?.[female.connector.kind];
      if (!joint) continue;
      // A driving ring beside its clutch gear is simply not engaged (the gearbox shifts it)
      if (male.connector.kind === 'clutch_male') continue;

      const delta: Vec3 = [
        female.o[0] - male.o[0],
        female.o[1] - male.o[1],
        female.o[2] - male.o[2],
      ];

      if (joint === 'spherical') {
        const dist = Math.hypot(delta[0], delta[1], delta[2]);
        if (dist <= MATE_TOLERANCE.ballDistance || dist > maxDistance) continue;
        const prev = bestByPair.get(pairId);
        if (!prev || dist < prev.distance) {
          bestByPair.set(pairId, {
            partAId: male.partId,
            partBId: female.partId,
            connectorAId: male.connector.id,
            connectorBId: female.connector.id,
            jointKind: joint,
            distance: dist,
            deltaA: delta,
          });
        }
        continue;
      }

      const cosA =
        male.a[0] * female.a[0] + male.a[1] * female.a[1] + male.a[2] * female.a[2];
      if (Math.abs(cosA) < 0.94) continue;

      const angleDeg = (Math.acos(Math.min(1, Math.abs(cosA))) * 180) / Math.PI;
      const angleTooLarge = Math.abs(cosA) < MATE_TOLERANCE.parallelCos;

      const w: Vec3 = [
        male.o[0] - female.o[0],
        male.o[1] - female.o[1],
        male.o[2] - female.o[2],
      ];
      const t = w[0] * female.a[0] + w[1] * female.a[1] + w[2] * female.a[2];
      const rx = w[0] - female.a[0] * t;
      const ry = w[1] - female.a[1] * t;
      const rz = w[2] - female.a[2] * t;
      const radialDist = Math.hypot(rx, ry, rz);

      const halfM = male.connector.length * 0.5;
      const halfF = female.connector.length * 0.5;
      const lo = Math.max(t - halfM, -halfF);
      const hi = Math.min(t + halfM, halfF);
      const overlap = hi - lo;
      // A pin whose end sits flush against the next hole (beams stacked beside the two it
      // joins) is not trying to go in: only a partial insertion counts as misaligned
      if (Math.abs(overlap) < 0.03 && !angleTooLarge) continue;
      const axialNeed = overlap < MATE_TOLERANCE.minOverlap ? MATE_TOLERANCE.minOverlap - overlap : 0;
      const axialSign = t >= 0 ? -1 : 1;

      const deltaA: Vec3 = [
        -rx + female.a[0] * (axialNeed * axialSign),
        -ry + female.a[1] * (axialNeed * axialSign),
        -rz + female.a[2] * (axialNeed * axialSign),
      ];
      const dist = Math.hypot(deltaA[0], deltaA[1], deltaA[2]);
      if (radialDist <= MATE_TOLERANCE.axisDistance && axialNeed === 0 && !angleTooLarge) continue;
      if ((dist < 0.04 && !angleTooLarge) || dist > maxDistance) continue;

      const prev = bestByPair.get(pairId);
      if (
        !prev ||
        dist < prev.distance ||
        (Math.abs(dist - prev.distance) < 1e-4 && angleDeg > (prev.angleDeg ?? 0))
      ) {
        bestByPair.set(pairId, {
          partAId: male.partId,
          partBId: female.partId,
          connectorAId: male.connector.id,
          connectorBId: female.connector.id,
          jointKind: joint,
          distance: dist,
          angleDeg,
          deltaA,
        });
      }
    }
  }

  const results = Array.from(bestByPair.values());
  results.sort((a, b) => a.distance - b.distance);
  return results;
}

const CHAIN_MIN_PITCH = 0.35;
const CHAIN_MAX_PITCH = 1.65;

/**
 * Finds closed chain/tread loops purely from geometry & connector topology:
 * repeated zero-connector (or short 2-hole tread) parts sharing the same `partId`
 * whose instances sit in a closed cycle spaced 0.35..1.65 studs apart (6+ links per loop).
 */
export function findClosedLinkLoops(parts: PartInstance[], mateParts?: MatePart[]): PartInstance[][] {
  const byPartType = new Map<string, PartInstance[]>();
  const resolved = mateParts ?? parts.map(toMatePart);
  for (let i = 0; i < parts.length; i++) {
    const conns = resolved[i].connectors;
    const isChainOrTread =
      conns.length === 0 ||
      (conns.length === 2 && conns.every((c) => c.kind === 'pin_hole' && c.length < 0.6));
    if (!isChainOrTread) continue;
    const p = parts[i];
    const baseType = p.partId.replace(/__mirror_x$/i, '').toLowerCase();
    const list = byPartType.get(baseType) ?? [];
    list.push(p);
    byPartType.set(baseType, list);
  }

  const dist = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const rawLoops: PartInstance[][] = [];

  for (const group of byPartType.values()) {
    if (group.length < 6) continue;
    const neighbors = new Map<string, PartInstance[]>();
    for (const p of group) neighbors.set(p.id, []);
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const d = dist(group[i].position, group[j].position);
        if (d >= CHAIN_MIN_PITCH && d <= CHAIN_MAX_PITCH) {
          neighbors.get(group[i].id)!.push(group[j]);
          neighbors.get(group[j].id)!.push(group[i]);
        }
      }
    }

    const visited = new Set<string>();
    for (const start of group) {
      if (visited.has(start.id)) continue;
      const comp: PartInstance[] = [];
      const queue = [start];
      visited.add(start.id);
      while (queue.length > 0) {
        const cur = queue.shift()!;
        comp.push(cur);
        for (const nb of neighbors.get(cur.id) ?? []) {
          if (!visited.has(nb.id)) {
            visited.add(nb.id);
            queue.push(nb);
          }
        }
      }
      if (comp.length < 6) continue;

      const ordered: PartInstance[] = [comp[0]];
      const used = new Set<string>([comp[0].id]);
      while (ordered.length < comp.length) {
        const cur = ordered[ordered.length - 1];
        const prev = ordered.length >= 2 ? ordered[ordered.length - 2] : null;
        let prevDirX = 0;
        let prevDirY = 0;
        let prevDirZ = 0;
        if (prev) {
          const plen =
            Math.hypot(
              cur.position[0] - prev.position[0],
              cur.position[1] - prev.position[1],
              cur.position[2] - prev.position[2]
            ) || 1;
          prevDirX = (cur.position[0] - prev.position[0]) / plen;
          prevDirY = (cur.position[1] - prev.position[1]) / plen;
          prevDirZ = (cur.position[2] - prev.position[2]) / plen;
        }
        let bestNb: PartInstance | null = null;
        let bestScore = Infinity;
        for (const nb of neighbors.get(cur.id) ?? []) {
          if (used.has(nb.id)) continue;
          const d = dist(cur.position, nb.position);
          let score = d;
          if (prev) {
            const dx = (nb.position[0] - cur.position[0]) / (d || 1);
            const dy = (nb.position[1] - cur.position[1]) / (d || 1);
            const dz = (nb.position[2] - cur.position[2]) / (d || 1);
            const dot = dx * prevDirX + dy * prevDirY + dz * prevDirZ;
            // Penalize sharp reversals so closely spaced return strands do not hijack the loop walk
            if (dot < -0.25) score += 100;
          }
          if (score < bestScore) {
            bestScore = score;
            bestNb = nb;
          }
        }
        if (!bestNb) break;
        ordered.push(bestNb);
        used.add(bestNb.id);
      }

      if (ordered.length === comp.length) {
        const closeDist = dist(ordered[ordered.length - 1].position, ordered[0].position);
        if (closeDist >= CHAIN_MIN_PITCH && closeDist <= CHAIN_MAX_PITCH) {
          rawLoops.push(ordered);
        }
      }
    }
  }
  return rawLoops;
}
