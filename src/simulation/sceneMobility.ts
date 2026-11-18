/**
 * Runs the rank-based mobility analysis on the scene and presents the result in the shape
 * the Mechanism Map and the preview drag already use (MechanismAnalysis).
 */
import * as THREE from 'three';
import type { PartInstance, Vec3 } from '../core/types';
import type { ExtractedConnector } from '../ldraw/connectorExtractor';
import { getCachedLDrawGeometry } from '../ldraw/ldrawLoader';
import { getPartDefinition } from '../parts/library';
import { type Mate, type MatePart, type MateWarning } from './mateDetector';
import type { AssemblyMode, ChainLoop, MechanismAnalysis, MechanismAssembly, SliderCrank } from './mechanismGraph';
import { analyzeMobility, type Mechanism, type MobilityOptions, type MobilityPart, type MobilityResult } from './mobility';
import { detectSceneMatesCached, findClosedLinkLoops } from './sceneMates';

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
  const isNonChassis =
    hasGear ||
    connectors.some((c) => c.kind === 'ball_stud' || c.kind === 'ball_socket' || c.kind === 'slider') ||
    connectors.length === 0;
  return {
    id: part.id,
    position: part.position,
    plainPin: collinear && connectors.every((c) => c.kind === 'pin_male'),
    slender: collinear && !hasGear && dims[1] <= SLENDER_MAX_WIDTH,
    fixed: Boolean(part.mechanical?.fixed),
    weight: isNonChassis ? 0.25 : Math.max(dims[0] * dims[1] * dims[2], 0.05),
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

function dist3(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/**
 * Adds virtual `chain` gear mates between all sprockets touched by the same chain loop
 * so driving one sprocket (e.g. crankshaft) drives the other sprocket (e.g. rear axle).
 */
function injectChainCouplingMates(
  rawLoops: PartInstance[][],
  mateParts: MatePart[],
  mates: Mate[]
): void {
  if (rawLoops.length === 0) return;
  const tmpV = new THREE.Vector3();
  const tmpRadial = new THREE.Vector3();

  // Collect all gear connectors in world space
  const gears: Array<{
    partId: string;
    center: THREE.Vector3;
    axis: THREE.Vector3;
    teeth: number;
    pitchRadius: number;
  }> = [];
  for (const mp of mateParts) {
    const q = new THREE.Quaternion(...mp.quaternion);
    const p = new THREE.Vector3(...mp.position);
    for (const c of mp.connectors) {
      if (c.kind !== 'gear' || !c.gear || c.gear.type === 'rack') continue;
      const center = new THREE.Vector3(...c.origin).applyQuaternion(q).add(p);
      const axis = new THREE.Vector3(...c.axis).applyQuaternion(q).normalize();
      gears.push({
        partId: mp.id,
        center,
        axis,
        teeth: c.gear.teeth,
        pitchRadius: c.gear.pitchRadius,
      });
    }
  }

  rawLoops.forEach((loop, loopIdx) => {
    const touched: typeof gears = [];
    for (const g of gears) {
      const hits = loop.some((link) => {
        tmpV.set(link.position[0], link.position[1], link.position[2]).sub(g.center);
        const axial = Math.abs(tmpV.dot(g.axis));
        if (axial > 1.1) return false;
        tmpRadial.copy(tmpV).addScaledVector(g.axis, -tmpV.dot(g.axis));
        return Math.abs(tmpRadial.length() - g.pitchRadius) <= Math.max(0.65, g.pitchRadius * 0.35);
      });
      if (hits) touched.push(g);
    }
    if (touched.length < 2) return;

    const primary = touched[0];
    for (let k = 1; k < touched.length; k++) {
      const sec = touched[k];
      if (sec.partId === primary.partId) continue;
      if (Math.abs(primary.axis.dot(sec.axis)) < 0.95) continue;
      mates.push({
        id: `chain-couple-${loopIdx}-${k}`,
        joint: 'gear',
        partAId: primary.partId,
        partBId: sec.partId,
        connectorAId: 'chain',
        connectorBId: 'chain',
        point: [primary.center.x, primary.center.y, primary.center.z],
        axis: [primary.axis.x, primary.axis.y, primary.axis.z],
        overlap: 0,
        gear: {
          kind: 'chain',
          teethA: primary.teeth,
          teethB: sec.teeth,
          tangent: [primary.axis.x, primary.axis.y, primary.axis.z],
        },
      });
    }
  });
}

/**
 * Couples each closed chain loop to the nearest rotating sprocket in `assemblies`.
 */
function detectChainLoops(
  rawLoops: PartInstance[][],
  partById: Map<string, PartInstance>,
  matePartById: Map<string, MatePart>,
  assemblies: MechanismAssembly[]
): Array<{ loop: ChainLoop; assembly: MechanismAssembly }> {
  if (rawLoops.length === 0) return [];

  // Candidate rotating gear members in detected assemblies
  interface GearCandidate {
    assembly: MechanismAssembly;
    modeId: string;
    partId: string;
    ratio: number;
    center: THREE.Vector3;
    axis: THREE.Vector3;
    pitchRadius: number;
  }
  const gearCandidates: GearCandidate[] = [];
  for (const assembly of assemblies) {
    for (const mode of assembly.modes ?? []) {
      for (const member of mode.members) {
        if (member.mode !== 'rotate' || Math.abs(member.ratio) < 1e-6) continue;
        const mp = matePartById.get(member.partId);
        const gearPart = partById.get(member.partId);
        const gear = mp?.connectors.find((c) => c.kind === 'gear');
        if (!gear || !gearPart) continue;
        const pitchRadius = gear.gear?.pitchRadius ?? (gear.gear?.teeth ? gear.gear.teeth / 16 : 1.0);
        const gearCenter = new THREE.Vector3(...gear.origin)
          .applyQuaternion(new THREE.Quaternion(...gearPart.quaternion))
          .add(new THREE.Vector3(...gearPart.position));
        gearCandidates.push({
          assembly,
          modeId: mode.id,
          partId: member.partId,
          ratio: member.ratio,
          center: gearCenter,
          axis: new THREE.Vector3(...member.axis).normalize(),
          pitchRadius,
        });
      }
    }
  }

  const results: Array<{ loop: ChainLoop; assembly: MechanismAssembly }> = [];
  const tmpV = new THREE.Vector3();
  const tmpRadial = new THREE.Vector3();
  const tmpTan = new THREE.Vector3();
  const tmpSeg = new THREE.Vector3();

  rawLoops.forEach((ordered, idx) => {
    let bestGear: GearCandidate | null = null;
    let bestScore = Infinity;
    let bestLinkIdx = 0;

    for (const cand of gearCandidates) {
      for (let i = 0; i < ordered.length; i++) {
        const p = ordered[i].position;
        tmpV.set(p[0], p[1], p[2]).sub(cand.center);
        const axial = Math.abs(tmpV.dot(cand.axis));
        if (axial > 1.1) continue;
        tmpRadial.copy(tmpV).addScaledVector(cand.axis, -tmpV.dot(cand.axis));
        const radial = tmpRadial.length();
        const radialErr = Math.abs(radial - cand.pitchRadius);
        if (radialErr > Math.max(0.65, cand.pitchRadius * 0.35)) continue;
        const score = radialErr + axial;
        if (score < bestScore) {
          bestScore = score;
          bestGear = cand;
          bestLinkIdx = i;
        }
      }
    }

    if (!bestGear) return;

    const n = ordered.length;
    const prevPos = ordered[(bestLinkIdx - 1 + n) % n].position;
    const nextPos = ordered[(bestLinkIdx + 1) % n].position;
    const linkPos = ordered[bestLinkIdx].position;
    tmpV.set(linkPos[0], linkPos[1], linkPos[2]).sub(bestGear.center);
    tmpRadial.copy(tmpV).addScaledVector(bestGear.axis, -tmpV.dot(bestGear.axis));
    tmpTan.crossVectors(bestGear.axis, tmpRadial);
    tmpSeg.set(nextPos[0] - prevPos[0], nextPos[1] - prevPos[1], nextPos[2] - prevPos[2]);
    const directionSign: 1 | -1 = tmpTan.dot(tmpSeg) >= 0 ? 1 : -1;

    const arcLengths: number[] = [0];
    for (let i = 1; i < n; i++) {
      arcLengths.push(arcLengths[i - 1] + dist3(ordered[i - 1].position, ordered[i].position));
    }
    const totalLength = arcLengths[n - 1] + dist3(ordered[n - 1].position, ordered[0].position);

    const drivers: Array<{ modeId: string; ratio: number }> = [];
    for (const mode of bestGear.assembly.modes ?? []) {
      const m = mode.members.find((x) => x.partId === bestGear!.partId && x.mode === 'rotate');
      if (!m || Math.abs(m.ratio) < 1e-6) continue;
      const mAxis = new THREE.Vector3(...m.axis).normalize();
      const dotAx = mAxis.dot(bestGear.axis);
      if (Math.abs(dotAx) > 0.95) {
        drivers.push({ modeId: mode.id, ratio: m.ratio * (dotAx >= 0 ? 1 : -1) });
      }
    }

    results.push({
      assembly: bestGear.assembly,
      loop: {
        id: `chain-${idx + 1}`,
        links: ordered.map((p) => ({
          partId: p.id,
          position: p.position,
          quaternion: p.quaternion,
        })),
        arcLengths,
        totalLength,
        modeId: bestGear.modeId,
        driverPartId: bestGear.partId,
        driverRatio: bestGear.ratio,
        drivers,
        pitchRadius: bestGear.pitchRadius,
        directionSign,
      },
    });
  });

  return results;
}

export function analyzeSceneMobility(
  parts: PartInstance[],
  mobilityOptions: MobilityOptions = {}
): SceneMobilityReport {
  const t0 = now();
  const partById = new Map(parts.map((p) => [p.id, p]));
  const { mateParts, mates: rawMates, warnings: mateWarnings } = detectSceneMatesCached(parts);
  // A motor housing is fixed, but its output axle_bore spins freely around its axis to drive the attached axle.
  const isMotor = (id: string): boolean => {
    const p = partById.get(id);
    return Boolean(p && (p.mechanical?.rpm !== undefined || getPartDefinition(p.partId)?.category === 'Motors'));
  };
  const mates = rawMates.map((m) =>
    m.joint === 'prismatic' && (isMotor(m.partAId) || isMotor(m.partBId))
      ? { ...m, joint: 'revolute' as const }
      : m
  );
  // Allow linear guide rails on rack carriages to slide freely along the rack tangent
  const rackTangents: Vec3[] = [];
  const rackSeeds = new Set<string>();
  const isRackPart = (id: string) => {
    const idx = parts.findIndex((p) => p.id === id);
    return idx >= 0 && mateParts[idx].connectors.some((c) => c.kind === 'gear' && c.gear?.type === 'rack');
  };
  for (const m of mates) {
    if (m.joint === 'gear' && m.gear?.kind === 'rack') {
      rackTangents.push(m.gear.tangent);
      if (isRackPart(m.partAId)) rackSeeds.add(m.partAId);
      if (isRackPart(m.partBId)) rackSeeds.add(m.partBId);
    }
  }
  if (rackSeeds.size > 0) {
    const isAlignedWithRack = (axis: Vec3) =>
      rackTangents.some(
        (t) => Math.abs(axis[0] * t[0] + axis[1] * t[1] + axis[2] * t[2]) > 0.99
      );
    const carriage = new Set<string>(rackSeeds);
    const depthByPart = new Map<string, number>();
    for (const seed of rackSeeds) depthByPart.set(seed, 0);

    const adj = new Map<string, string[]>();
    for (const m of mates) {
      if (m.joint === 'gear' || m.joint === 'spherical') continue;
      // Do not cross the sliding guide rail itself into the stationary chassis
      if ((m.joint === 'prismatic' || m.joint === 'cylindrical') && isAlignedWithRack(m.axis)) {
        continue;
      }
      if (!partById.get(m.partAId)?.mechanical?.fixed && !partById.get(m.partBId)?.mechanical?.fixed) {
        (adj.get(m.partAId) ?? (adj.set(m.partAId, []), adj.get(m.partAId)!)).push(m.partBId);
        (adj.get(m.partBId) ?? (adj.set(m.partBId, []), adj.get(m.partBId)!)).push(m.partAId);
      }
    }
    const queue = [...rackSeeds];
    while (queue.length > 0 && carriage.size < 12) {
      const cur = queue.shift()!;
      const curDepth = depthByPart.get(cur) ?? 0;
      if (curDepth >= 2) continue;
      for (const nxt of adj.get(cur) ?? []) {
        if (!carriage.has(nxt)) {
          carriage.add(nxt);
          depthByPart.set(nxt, curDepth + 1);
          if (carriage.size >= 12) break;
          queue.push(nxt);
        }
      }
    }
    for (const m of mates) {
      if (m.joint !== 'prismatic' && m.joint !== 'cylindrical') continue;
      if (!carriage.has(m.partAId) && !carriage.has(m.partBId)) continue;
      if (isAlignedWithRack(m.axis)) m.freeSlide = true;
    }
  }
  const rawChainLoops = findClosedLinkLoops(parts, mateParts);
  injectChainCouplingMates(rawChainLoops, mateParts, mates);
  const t1 = now();

  const mobilityParts = parts.map((p, i) => describePart(p, mateParts[i].connectors));
  const mobility = analyzeMobility(mobilityParts, mates, {
    ...mobilityOptions,
    rigidLinks: [...(mobilityOptions.rigidLinks ?? []), ...proximityLinks(parts, mates)],
  });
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

  const anchoredIds = new Set(mobility.anchoredPartIds);
  const movableIds = new Set(mobility.movingPartIds);
  const matePartById = new Map(mateParts.map((mp) => [mp.id, mp]));
  const detectedChains = detectChainLoops(rawChainLoops, partById, matePartById, assemblies);
  const chainLoops: ChainLoop[] = [];
  for (const { loop, assembly } of detectedChains) {
    chainLoops.push(loop);
    const existingIds = new Set(assembly.partIds);
    for (const link of loop.links) {
      anchoredIds.delete(link.partId);
      movableIds.add(link.partId);
      if (!existingIds.has(link.partId)) {
        assembly.partIds.push(link.partId);
        existingIds.add(link.partId);
      }
      assemblyByPartId.set(link.partId, assembly);
    }
  }

  // Discover slider-crank linkages purely from constraint topology:
  // spherical joint between rod & piston + freeSlide linear guide on piston + revolute/cylindrical crank pin on rod.
  const guideMateOf = (partId: string): Mate | undefined =>
    mates.find(
      (cm) =>
        cm.freeSlide &&
        (cm.joint === 'prismatic' || cm.joint === 'cylindrical') &&
        (cm.partAId === partId || cm.partBId === partId)
    );
  const crankMateOf = (rodId: string, exclude: Mate): Mate | undefined =>
    mates.find(
      (cm) =>
        cm !== exclude &&
        !cm.freeSlide &&
        (cm.joint === 'revolute' || cm.joint === 'cylindrical') &&
        (cm.partAId === rodId || cm.partBId === rodId)
    );

  const sliderCranks: SliderCrank[] = [];
  for (const m of mates) {
    if (m.joint !== 'spherical') continue;
    const guideA = guideMateOf(m.partAId);
    const guideB = guideMateOf(m.partBId);
    let pistonId: string | null = null;
    let rodId: string | null = null;
    let guideMate: Mate | undefined;
    let crankMate: Mate | undefined;

    if (guideA) {
      const candidateCrank = crankMateOf(m.partBId, m);
      if (candidateCrank) {
        pistonId = m.partAId;
        rodId = m.partBId;
        guideMate = guideA;
        crankMate = candidateCrank;
      }
    }
    if (!pistonId && guideB) {
      const candidateCrank = crankMateOf(m.partAId, m);
      if (candidateCrank) {
        pistonId = m.partBId;
        rodId = m.partAId;
        guideMate = guideB;
        crankMate = candidateCrank;
      }
    }
    if (!pistonId || !rodId || !guideMate || !crankMate) continue;

    const cylAxis = new THREE.Vector3(...guideMate.axis).normalize();
    sliderCranks.push({
      rodPartId: rodId,
      pistonPartId: pistonId,
      crankPartId: crankMate.partAId === rodId ? crankMate.partBId : crankMate.partAId,
      crankPinRest: crankMate.point,
      pistonBallRest: m.point,
      cylinderAxis: [cylAxis.x, cylAxis.y, cylAxis.z],
    });
    anchoredIds.delete(pistonId);
    movableIds.add(pistonId);
    const rodAsm = assemblyByPartId.get(rodId);
    if (rodAsm) {
      if (!rodAsm.partIds.includes(pistonId)) rodAsm.partIds.push(pistonId);
      assemblyByPartId.set(pistonId, rodAsm);
    }
  }

  return {
    analysis: {
      anchoredIds,
      movableIds,
      passiveDof: mobility.passiveDof,
      assemblies,
      assemblyByPartId,
      mates,
      chainLoops: chainLoops.length > 0 ? chainLoops : undefined,
      sliderCranks: sliderCranks.length > 0 ? sliderCranks : undefined,
    },
    mobility,
    mates,
    mateWarnings,
    timings: { mates: t1 - t0, solve: t2 - t1 },
  };
}
