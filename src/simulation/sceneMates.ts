/**
 * Bridges the scene (PartInstance / Connection) and the pure mate detector:
 * gathers each part's connectors, runs detection, and stores the result as Connections.
 */
import type { Connection, ConnectionType, PartInstance, Vec3 } from '../core/types';
import type { ExtractedConnector, ExtractedConnectorKind } from '../ldraw/connectorExtractor';
import { connectorsToConnectionPoints, getCenteredConnectors, getPartConnectors } from '../ldraw/connectorRegistry';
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
  if (!def) return [];
  if (def.geometrySpec.kind === 'ldraw') {
    return getCenteredConnectors(def.geometrySpec.ldrawId) ?? getPartConnectors(def.geometrySpec.ldrawId);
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

const toMatePart = (part: PartInstance): MatePart => ({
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

/**
 * Detects every mate between the given parts. LDraw geometries must already be loaded,
 * because connector positions depend on each geometry's centre offset.
 */
export function detectSceneConnections(parts: PartInstance[]): SceneMateResult {
  const mateParts = parts.map(toMatePart);
  const partMap = new Map(parts.map((p) => [p.id, p]));
  const connectorMap = new Map<string, ExtractedConnector>();
  for (const mp of mateParts) {
    for (const c of mp.connectors) connectorMap.set(`${mp.id}/${c.id}`, c);
  }

  const { mates, warnings } = detectMates(mateParts);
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
