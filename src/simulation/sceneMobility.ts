/**
 * Runs the rank-based mobility analysis on the scene and presents the result in the shape
 * the Mechanism Map and the preview drag already use (MechanismAnalysis).
 */
import type { PartInstance, Vec3 } from '../core/types';
import type { ExtractedConnector } from '../ldraw/connectorExtractor';
import { getCachedLDrawGeometry } from '../ldraw/ldrawLoader';
import { getPartDefinition } from '../parts/library';
import { detectMates, type Mate, type MatePart, type MateWarning } from './mateDetector';
import type { AssemblyMode, MechanismAnalysis, MechanismAssembly } from './mechanismGraph';
import { analyzeMobility, type Mechanism, type MobilityPart, type MobilityResult } from './mobility';
import { getPartLocalConnectors } from './sceneMates';

/** Parts wider than this across their axis (wheels, gears, turntables) are never "passive". */
const SLENDER_MAX_WIDTH = 1.3;
/** A part with no mate is taken to ride on the part whose centre is this close (tyre on rim). */
const PROXIMITY_LINK_DISTANCE = 0.75;

/** Bounding dimensions of a part, largest first, in studs. */
function sortedDimensions(part: PartInstance): [number, number, number] {
  const def = getPartDefinition(part.partId);
  let dims: number[] = def ? [...def.dimensions] : [1, 1, 1];
  if (def?.geometrySpec.kind === 'ldraw') {
    const geometry = getCachedLDrawGeometry(def.geometrySpec.ldrawId);
    if (geometry) {
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      const box = geometry.boundingBox;
      if (box) dims = [box.max.x - box.min.x, box.max.y - box.min.y, box.max.z - box.min.z];
    }
  }
  dims.sort((a, b) => b - a);
  return [dims[0], dims[1], dims[2]];
}

const isBall = (c: ExtractedConnector): boolean => c.kind === 'ball_stud' || c.kind === 'ball_socket';

/** True when every connector lies on one common line (balls only need their centre on it). */
function connectorsCollinear(connectors: ExtractedConnector[]): boolean {
  const relevant = connectors.filter((c) => c.kind !== 'stud');
  const ref = relevant.find((c) => !isBall(c));
  if (!ref) return false;
  return relevant.every((c) => {
    if (c === ref) return true;
    const d = c.axis[0] * ref.axis[0] + c.axis[1] * ref.axis[1] + c.axis[2] * ref.axis[2];
    if (!isBall(c) && Math.abs(d) < 0.999) return false;
    const w = [c.origin[0] - ref.origin[0], c.origin[1] - ref.origin[1], c.origin[2] - ref.origin[2]];
    const t = w[0] * ref.axis[0] + w[1] * ref.axis[1] + w[2] * ref.axis[2];
    return Math.hypot(w[0] - ref.axis[0] * t, w[1] - ref.axis[1] * t, w[2] - ref.axis[2] * t) < 0.05;
  });
}

function describePart(part: PartInstance, connectors: ExtractedConnector[]): MobilityPart {
  const dims = sortedDimensions(part);
  const collinear = connectorsCollinear(connectors);
  const hasGear = connectors.some((c) => c.kind === 'gear');
  return {
    id: part.id,
    position: part.position,
    plainPin: collinear && connectors.every((c) => c.kind === 'pin_male'),
    slender: collinear && !hasGear && dims[1] <= SLENDER_MAX_WIDTH,
    fixed: Boolean(part.mechanical?.fixed),
    weight: Math.max(dims[0] * dims[1] * dims[2], 0.05),
  };
}

/** Parts that engage nothing are attached to the nearest part sharing (almost) their centre. */
function proximityLinks(parts: PartInstance[], mates: Mate[]): Array<[string, string]> {
  const mated = new Set<string>();
  for (const m of mates) {
    mated.add(m.partAId);
    mated.add(m.partBId);
  }
  const links: Array<[string, string]> = [];
  for (const p of parts) {
    if (mated.has(p.id)) continue;
    let best: PartInstance | null = null;
    let bestDist = PROXIMITY_LINK_DISTANCE;
    for (const q of parts) {
      if (q === p || !mated.has(q.id)) continue;
      const d = Math.hypot(
        q.position[0] - p.position[0],
        q.position[1] - p.position[1],
        q.position[2] - p.position[2]
      );
      if (d < bestDist) {
        bestDist = d;
        best = q;
      }
    }
    if (best) links.push([best.id, p.id]);
  }
  return links;
}

export interface SceneMobilityReport {
  analysis: MechanismAnalysis;
  mobility: MobilityResult;
  mates: Mate[];
  mateWarnings: MateWarning[];
  /** Milliseconds spent detecting mates and solving. */
  timings: { mates: number; solve: number };
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function formatRatios(ratios: number[]): string {
  const unique: number[] = [];
  for (const r of ratios) {
    if (!unique.some((u) => Math.abs(u - r) < 0.005)) unique.push(r);
  }
  unique.sort((a, b) => b - a);
  const shown = unique.slice(0, 4).map((r) => `${r.toFixed(2)}x`);
  return unique.length > 4 ? `${shown.join(' · ')} …` : shown.join(' · ');
}

export function analyzeSceneMobility(parts: PartInstance[]): SceneMobilityReport {
  const t0 = now();
  const partById = new Map(parts.map((p) => [p.id, p]));
  const mateParts: MatePart[] = parts.map((p) => ({
    id: p.id,
    position: p.position,
    quaternion: p.quaternion,
    connectors: getPartLocalConnectors(p),
  }));
  const { mates: rawMates, warnings: mateWarnings } = detectMates(mateParts);
  // A motor housing is fixed, but its output axle_bore spins freely around its axis to drive the attached axle.
  const isMotor = (id: string): boolean => {
    const p = partById.get(id);
    return Boolean(p && (p.partId === 'motor-m' || p.mechanical?.rpm !== undefined));
  };
  const mates = rawMates.map((m) =>
    m.joint === 'prismatic' && (isMotor(m.partAId) || isMotor(m.partBId))
      ? { ...m, joint: 'revolute' as const }
      : m
  );
  const t1 = now();

  const mobilityParts = parts.map((p, i) => describePart(p, mateParts[i].connectors));
  const mobility = analyzeMobility(mobilityParts, mates, { rigidLinks: proximityLinks(parts, mates) });
  const t2 = now();
  const nameOf = (id: string): string => partById.get(id)?.name ?? id;
  const weightOf = new Map(mobilityParts.map((p) => [p.id, p.weight ?? 1]));

  // Motions that share moving parts form one assembly; it is listed once, with all its parts
  const byComponent = new Map<number, Mechanism[]>();
  for (const m of mobility.mechanisms) {
    if (m.passive) continue;
    const list = byComponent.get(m.componentId) ?? [];
    list.push(m);
    byComponent.set(m.componentId, list);
  }

  const assemblies: MechanismAssembly[] = [];
  for (const [componentId, mechanisms] of byComponent) {
    mechanisms.sort((a, b) => b.partIds.length - a.partIds.length);
    const modes: AssemblyMode[] = mechanisms.map((m) => {
      const turning = m.members.filter((x) => x.mode === 'rotate').map((x) => x.ratio);
      const verb = m.driverKind === 'rotate' ? 'Rotire' : 'Translație';
      return {
        id: `mode-${m.id}`,
        name: `${verb}: ${nameOf(m.driverPartId)}`,
        driverPartId: m.driverPartId,
        members: m.members.map((x) => ({
          partId: x.partId,
          name: nameOf(x.partId),
          mode: x.mode,
          pivot: x.pivot as Vec3,
          axis: x.axis as Vec3,
          ratio: x.ratio,
        })),
        summary: [
          `${m.partIds.length} ${m.partIds.length === 1 ? 'piesă' : 'piese'}`,
          turning.length > 0 ? formatRatios(turning) : '',
          m.members.some((x) => x.mode === 'translate') ? 'translație' : '',
        ]
          .filter(Boolean)
          .join(' · '),
      };
    });

    const partIds = Array.from(new Set(mechanisms.flatMap((m) => m.partIds)));
    // Named after its largest part, which is what the user recognises in the model
    const mainPart = partIds.reduce((best, id) =>
      (weightOf.get(id) ?? 0) > (weightOf.get(best) ?? 0) ? id : best
    );
    const others = partIds.length - 1;
    assemblies.push({
      id: `asm-${componentId}`,
      name:
        others > 0
          ? `${nameOf(mainPart)} (+${others} ${others === 1 ? 'piesă' : 'piese'})`
          : nameOf(mainPart),
      kind: mechanisms.some((m) => m.hasGear) ? 'geartrain' : 'hinge',
      partIds,
      members: modes[0].members,
      gearRatioSummary: `${modes.length} DOF`,
      dof: modes.length,
      modes,
    });
  }
  assemblies.sort((a, b) => b.partIds.length - a.partIds.length);

  const assemblyByPartId = new Map<string, MechanismAssembly>();
  for (const assembly of assemblies) {
    for (const id of assembly.partIds) assemblyByPartId.set(id, assembly);
  }

  return {
    analysis: {
      anchoredIds: new Set(mobility.anchoredPartIds),
      movableIds: new Set(mobility.movingPartIds),
      assemblies,
      assemblyByPartId,
      mates,
    },
    mobility,
    mates,
    mateWarnings,
    timings: { mates: t1 - t0, solve: t2 - t1 },
  };
}
