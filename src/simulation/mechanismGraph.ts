import * as THREE from 'three';
import type { Connection, PartInstance, Quat, Vec3 } from '../core/types';
import type { Mate } from './mateDetector';
import { getPartDefinition } from '../parts/library';
import { getCachedLDrawGeometry } from '../ldraw/ldrawLoader';
import { analyzeSceneMobility } from './sceneMobility';

export type KinematicRole =
  | 'wheel'
  | 'steering_wheel'
  | 'gear'
  | 'axle'
  | 'bush'
  | 'hub'
  | 'pin'
  | 'hinge'
  | 'static';

export interface PartMetrics {
  part: PartInstance;
  role: KinematicRole;
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  axis: THREE.Vector3;
  halfLen: number;
  radius: number;
  size: THREE.Vector3;
  teeth: number;
}

export interface AssemblyMember {
  partId: string;
  name: string;
  mode: 'rotate' | 'translate';
  pivot: Vec3;
  axis: Vec3;
  ratio: number;
  minVal?: number;
  maxVal?: number;
}

/** One independent motion (1 DOF) of an assembly. */
export interface AssemblyMode {
  id: string;
  name: string;
  driverPartId?: string;
  members: AssemblyMember[];
  summary: string;
}

export interface MechanismAssembly {
  id: string;
  name: string;
  kind: 'steering' | 'wheel' | 'geartrain' | 'hinge';
  /** Every part that can move in this assembly. */
  partIds: string[];
  /** Members of the first motion (the legacy analysis has exactly one). */
  members: AssemblyMember[];
  gearRatioSummary: string;
  /** Number of independent motions; `modes` lists them, widest first. */
  dof?: number;
  modes?: AssemblyMode[];
}

export interface ChainLoop {
  id: string;
  links: Array<{ partId: string; position: Vec3; quaternion: Quat }>;
  arcLengths: number[];
  totalLength: number;
  modeId: string;
  driverPartId: string;
  driverRatio: number;
  drivers?: Array<{ modeId: string; ratio: number }>;
  pitchRadius: number;
  directionSign: 1 | -1;
}

export interface SliderCrank {
  rodPartId: string;
  pistonPartId: string;
  /** The part carrying the crank pin the rod turns on (its pose gives the pin exactly). */
  crankPartId?: string;
  crankPinRest: Vec3;
  pistonBallRest: Vec3;
  cylinderAxis: Vec3;
}

export interface MechanismAnalysis {
  anchoredIds: Set<string>;
  movableIds: Set<string>;
  passiveDof?: number;
  assemblies: MechanismAssembly[];
  assemblyByPartId: Map<string, MechanismAssembly>;
  mates?: Mate[];
  chainLoops?: ChainLoop[];
  sliderCranks?: SliderCrank[];
}

const tempBox = new THREE.Box3();
const tempSize = new THREE.Vector3();

export function getGearTeeth(part: PartInstance): number {
  const text = `${part.partId} ${part.name}`.toLowerCase();
  if (/32270|6589|6542|32198/.test(text)) return 12;
  if (/94925|4019|6541/.test(text)) return 16;
  if (/32498|87407|18575/.test(text)) return 20;
  if (/3648|6588/.test(text)) return 24;
  if (/3649/.test(text)) return 40;
  if (/10928|3647/.test(text)) return 8;
  if (/32072/.test(text)) return 4;
  const match = text.match(/(\d+)\s*t\b/);
  if (match) return parseInt(match[1], 10);
  return 16;
}

export function classifyKinematicRole(
  part: PartInstance,
  connections: Connection[]
): KinematicRole {
  const text = `${part.partId} ${part.name}`.toLowerCase();
  if (
    /tyre|tire|wheel|rim|42135|56145|70695|61480|56908|44309|32019|23798|92912|15038|55976|32298/.test(
      text
    ) &&
    !/steering/.test(text)
  ) {
    return 'wheel';
  }
  if (/steering\s*wheel|2819/.test(text)) {
    return 'steering_wheel';
  }
  if (/65489|65487|92907|11950/.test(text)) {
    return 'hub';
  }
  if (
    /gear|bevel|knob|32270|94925|32498|32198|6589|10928|3647|3648|3649|4019|6588|87407|18575|32072|44874|99010/.test(
      text
    )
  ) {
    return 'gear';
  }
  if (
    /axle|shaft|u-?joint|universal|32062|32073|4519|3705|44294|6587|15462|32126|87083|59426|26287|59443|62519|62520/.test(
      text
    )
  ) {
    return 'axle';
  }
  if (/bush|3713|32123|4265/.test(text)) {
    return 'bush';
  }
  if (/\bpin\b|2780|32556|6558|4274|3673|18651|32002|11214|6628|15100|87082|43093/.test(text)) {
    return 'pin';
  }

  const def = getPartDefinition(part.partId);
  if (def?.category === 'Wheels' || def?.category === 'Tires') return 'wheel';
  if (def?.category === 'Gears') return 'gear';
  if (def?.category === 'Axles') return 'axle';
  if (def?.category === 'Pins') return 'pin';

  const hasJoint = connections.some(
    (c) =>
      (c.partAId === part.id || c.partBId === part.id) &&
      (c.type === 'rotational' || c.type === 'axial' || c.type === 'pin')
  );
  if (hasJoint) return 'hinge';

  return 'static';
}

function getLocalSize(part: PartInstance): THREE.Vector3 {
  const def = getPartDefinition(part.partId);
  if (def?.geometrySpec.kind === 'ldraw') {
    const geom = getCachedLDrawGeometry(def.geometrySpec.ldrawId);
    if (geom) {
      if (!geom.boundingBox) geom.computeBoundingBox();
      if (geom.boundingBox) {
        tempBox.copy(geom.boundingBox);
        tempBox.getSize(tempSize);
        if (tempSize.lengthSq() > 1e-4) {
          return tempSize.clone();
        }
      }
    }
  }
  if (def) {
    return new THREE.Vector3(def.dimensions[0], def.dimensions[1], def.dimensions[2]);
  }
  return new THREE.Vector3(1, 1, 1);
}

export function computePartMetrics(
  part: PartInstance,
  connections: Connection[]
): PartMetrics {
  const role = classifyKinematicRole(part, connections);
  const size = getLocalSize(part);
  const localAxis = new THREE.Vector3(0, 0, 1);
  let halfLen = 0.5;
  let radius = 0.5;

  if (role === 'axle' || role === 'pin') {
    if (size.x >= size.y && size.x >= size.z) {
      localAxis.set(1, 0, 0);
      halfLen = size.x * 0.5;
      radius = Math.max(size.y, size.z) * 0.5;
    } else if (size.y >= size.x && size.y >= size.z) {
      localAxis.set(0, 1, 0);
      halfLen = size.y * 0.5;
      radius = Math.max(size.x, size.z) * 0.5;
    } else {
      localAxis.set(0, 0, 1);
      halfLen = size.z * 0.5;
      radius = Math.max(size.x, size.y) * 0.5;
    }
  } else {
    if (size.x <= size.y && size.x <= size.z) {
      localAxis.set(1, 0, 0);
      halfLen = size.x * 0.5;
      radius = Math.max(size.y, size.z) * 0.5;
    } else if (size.y <= size.x && size.y <= size.z) {
      localAxis.set(0, 1, 0);
      halfLen = size.y * 0.5;
      radius = Math.max(size.x, size.z) * 0.5;
    } else {
      localAxis.set(0, 0, 1);
      halfLen = size.z * 0.5;
      radius = Math.max(size.x, size.y) * 0.5;
    }
  }

  const quat = new THREE.Quaternion(...part.quaternion);
  const axis = localAxis.applyQuaternion(quat).normalize();
  return {
    part,
    role,
    pos: new THREE.Vector3(...part.position),
    quat,
    axis,
    halfLen: Math.max(halfLen, 0.25),
    radius: Math.max(radius, 0.35),
    size,
    teeth: role === 'gear' ? getGearTeeth(part) : 0,
  };
}

function areCoaxialTouching(a: PartMetrics, b: PartMetrics): boolean {
  const hasBush = a.role === 'bush' || b.role === 'bush';
  if (!hasBush && Math.abs(a.axis.dot(b.axis)) < 0.94) return false;

  const refAxis = a.role === 'bush' && b.role !== 'bush' ? b.axis : a.axis;
  const diff = b.pos.clone().sub(a.pos);
  const axialDist = Math.abs(diff.dot(refAxis));
  const perpVec = diff.clone().sub(refAxis.clone().multiplyScalar(diff.dot(refAxis)));
  const perpDist = perpVec.length();

  const maxPerp = a.role === 'wheel' || b.role === 'wheel' ? 0.55 : 0.35;
  if (perpDist > maxPerp) return false;

  return axialDist <= a.halfLen + b.halfLen + 0.45;
}

function areGearsMeshing(a: PartMetrics, b: PartMetrics): boolean {
  if (a.role !== 'gear' || b.role !== 'gear') return false;
  const dist = a.pos.distanceTo(b.pos);
  const minD = Math.max(0.55, (a.radius + b.radius) * 0.55);
  const maxD = (a.radius + b.radius) * 1.25 + 0.35;
  return dist >= minD && dist <= maxD;
}

function isUniversalJoint(m: PartMetrics): boolean {
  return /62519|62520|9244|61903|u-?joint|universal/.test(`${m.part.partId} ${m.part.name}`.toLowerCase());
}

function areConnectedByUJoint(a: PartMetrics, b: PartMetrics): boolean {
  if (!isUniversalJoint(a) && !isUniversalJoint(b)) return false;
  const u = isUniversalJoint(a) ? a : b;
  const other = isUniversalJoint(a) ? b : a;
  if (other.role !== 'axle' && other.role !== 'gear' && other.role !== 'bush') return false;
  // Endpoint of `other` along its axis must reach close to the U-joint center
  const diff = u.pos.clone().sub(other.pos);
  const proj = diff.dot(other.axis);
  const clampedProj = Math.max(-other.halfLen, Math.min(other.halfLen, proj));
  const closestOnOther = other.pos.clone().addScaledVector(other.axis, clampedProj);
  return closestOnOther.distanceTo(u.pos) <= 1.05;
}

/** localStorage key: set to "legacy" to compare against the old name-based heuristics. */
export const MECHANISM_ANALYSIS_MODE_KEY = 'technic.mechanismAnalysis';

function useLegacyAnalysis(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(MECHANISM_ANALYSIS_MODE_KEY) === 'legacy';
  } catch {
    return false;
  }
}

/** The analysis is a pure function of the parts array, which the store replaces on every change. */
const analysisCache = new WeakMap<PartInstance[], MechanismAnalysis>();

/**
 * DOF & Mechanism Map for the scene. Mechanisms are discovered from the geometry: connectors
 * give the mates, the mates give constraints, and the motions are the null space of those
 * constraints (see sceneMobility / mobility). No part ids or names are consulted.
 */
export function analyzeMechanisms(
  parts: PartInstance[],
  connections: Connection[]
): MechanismAnalysis {
  if (useLegacyAnalysis()) return analyzeMechanismsLegacy(parts, connections);
  let analysis = analysisCache.get(parts);
  if (!analysis) {
    analysis = analyzeSceneMobility(parts).analysis;
    analysisCache.set(parts, analysis);
  }
  return analysis;
}

/**
 * Legacy heuristic analysis (roles guessed from part ids and bounding boxes), kept for
 * comparison until the rank-based analysis has been validated on more models.
 *
 * Computes the full DOF & Mechanism Map for the scene:
 * - Anchored parts (0 DOF): chassis beams, multi-pin constrained parts
 * - Movable parts & coupled MechanismAssemblies (1+ DOF): shafts, gear trains,
 *   wheels, steering mechanisms, and single-pin hinges (e.g. side mirrors)
 */
export function analyzeMechanismsLegacy(
  parts: PartInstance[],
  connections: Connection[]
): MechanismAnalysis {
  // This heuristic analyser predates geometric mate detection and only understands
  // hand-made snap connections; detected mates are consumed by the rank-based analysis.
  connections = connections.filter((c) => !c.joint);

  const anchoredIds = new Set<string>();
  const movableIds = new Set<string>();
  const assemblies: MechanismAssembly[] = [];
  const assemblyByPartId = new Map<string, MechanismAssembly>();

  if (parts.length === 0) {
    return { anchoredIds, movableIds, assemblies, assemblyByPartId };
  }

  const allMetrics = parts.map((p) => computePartMetrics(p, connections));
  const rotatableMetrics = allMetrics.filter(
    (m) =>
      m.role === 'wheel' ||
      m.role === 'steering_wheel' ||
      m.role === 'gear' ||
      m.role === 'axle' ||
      m.role === 'bush'
  );
  const pins = allMetrics.filter((m) => m.role === 'pin');
  const staticCandidates = allMetrics.filter(
    (m) => m.role === 'static' || m.role === 'hinge' || m.role === 'hub'
  );

  // 1. Group coaxial touching rotatable parts into rigid shafts
  const shaftIdOfPart = new Map<string, number>();
  const shafts: Array<{
    id: number;
    members: PartMetrics[];
    axis: THREE.Vector3;
    pivot: THREE.Vector3;
  }> = [];

  for (const m of rotatableMetrics) {
    if (shaftIdOfPart.has(m.part.id)) continue;
    const sId = shafts.length;
    const queue: PartMetrics[] = [m];
    const members: PartMetrics[] = [];
    shaftIdOfPart.set(m.part.id, sId);

    while (queue.length > 0) {
      const cur = queue.shift()!;
      members.push(cur);
      for (const other of rotatableMetrics) {
        if (shaftIdOfPart.has(other.part.id)) continue;
        if (areCoaxialTouching(cur, other)) {
          shaftIdOfPart.set(other.part.id, sId);
          queue.push(other);
        }
      }
    }

    const rep =
      members.find((x) => x.role === 'wheel') ??
      members.find((x) => x.role === 'axle') ??
      members[0];
    shafts.push({
      id: sId,
      members,
      axis: rep.axis.clone(),
      pivot: rep.pos.clone(),
    });
  }

  // 2. Build connected gear-train + shaft components
  const visitedShaft = new Set<number>();
  const allGears = rotatableMetrics.filter((m) => m.role === 'gear');
  const maxGearY = allGears.length > 0 ? Math.max(...allGears.map((g) => g.pos.y)) : -Infinity;
  const roadWheels = rotatableMetrics.filter(
    (m) => m.role === 'wheel' && Math.abs(m.pos.x) > 1.5 && Math.abs(m.axis.x) > 0.7
  );
  const minWheelZ = roadWheels.length > 0 ? Math.min(...roadWheels.map((w) => w.pos.z)) : 0;

  for (const shaft of shafts) {
    if (visitedShaft.has(shaft.id)) continue;

    // BFS across meshing gears
    const compRatios = new Map<number, number>();
    compRatios.set(shaft.id, 1);
    visitedShaft.add(shaft.id);
    const queue: number[] = [shaft.id];

    while (queue.length > 0) {
      const curId = queue.shift()!;
      const curRatio = compRatios.get(curId)!;
      const curShaft = shafts[curId];
      for (const m1 of curShaft.members) {
        // 1. Meshing gears
        if (m1.role === 'gear') {
          for (const g2 of rotatableMetrics) {
            const nextId = shaftIdOfPart.get(g2.part.id)!;
            if (compRatios.has(nextId)) continue;
            if (areGearsMeshing(m1, g2)) {
              const ratio = -curRatio * (m1.teeth / Math.max(g2.teeth, 4));
              compRatios.set(nextId, ratio);
              visitedShaft.add(nextId);
              queue.push(nextId);
            }
          }
        }
        // 2. Universal-joint coupling across angled shafts (e.g. HOG diagonal steering column -> front steering shaft)
        for (const m2 of rotatableMetrics) {
          const nextId = shaftIdOfPart.get(m2.part.id)!;
          if (compRatios.has(nextId)) continue;
          if (areConnectedByUJoint(m1, m2)) {
            compRatios.set(nextId, curRatio);
            visitedShaft.add(nextId);
            queue.push(nextId);
          }
        }
      }
    }

    const compShaftIds = Array.from(compRatios.keys());
    const compMembers = compShaftIds.flatMap((id) => shafts[id].members);
    const hasSteeringWheel = compMembers.some((m) => m.role === 'steering_wheel');
    const hasHogGear = compMembers.some(
      (m) => m.role === 'gear' && m.pos.y >= maxGearY - 1.0 && maxGearY > 5.0
    );
    const hasWheel = compMembers.some((m) => m.role === 'wheel');
    const hasGear = compMembers.some((m) => m.role === 'gear');

    // Filter out non-mechanism fasteners/axles that have no wheel, no gear, and no steering wheel
    if (!hasWheel && !hasGear && !hasSteeringWheel) {
      for (const m of compMembers) anchoredIds.add(m.part.id);
      continue;
    }

    const assemblyMembers: AssemblyMember[] = [];
    const partIdSet = new Set<string>();
    const addMember = (m: AssemblyMember) => {
      if (partIdSet.has(m.partId)) return;
      partIdSet.add(m.partId);
      assemblyMembers.push(m);
    };

    for (const sId of compShaftIds) {
      const s = shafts[sId];
      const ratio = compRatios.get(sId)!;
      for (const m of s.members) {
        addMember({
          partId: m.part.id,
          name: m.part.name,
          mode: 'rotate',
          pivot: [s.pivot.x, s.pivot.y, s.pivot.z],
          axis: [s.axis.x, s.axis.y, s.axis.z],
          ratio,
        });
      }
    }

    if (hasHogGear) {
      // HOG steering gear -> diagonal column -> U-joint -> lower gear/cam -> steering rack + front wheels!
      if (roadWheels.length >= 2) {
        const frontWheels = roadWheels.filter((w) => Math.abs(w.pos.z - minWheelZ) < 2.0);
        for (const fw of frontWheels) {
          const hub = allMetrics.find(
            (m) =>
              m.role === 'hub' &&
              Math.sign(m.pos.x) === Math.sign(fw.pos.x) &&
              m.pos.distanceTo(fw.pos) < 3.5
          );
          const kingpin = hub ? hub.pos : fw.pos;
          const fwSId = shaftIdOfPart.get(fw.part.id)!;
          for (const m of shafts[fwSId].members) {
            // Steering yaw overrides spin inside the steering assembly
            if (!partIdSet.has(m.part.id)) {
              partIdSet.add(m.part.id);
              assemblyMembers.push({
                partId: m.part.id,
                name: m.part.name,
                mode: 'rotate',
                pivot: [kingpin.x, kingpin.y, kingpin.z],
                axis: [0, 1, 0],
                ratio: 0.35,
                minVal: -0.52,
                maxVal: 0.52,
              });
            }
          }
          if (hub) {
            addMember({
              partId: hub.part.id,
              name: hub.part.name,
              mode: 'rotate',
              pivot: [kingpin.x, kingpin.y, kingpin.z],
              axis: [0, 1, 0],
              ratio: 0.35,
              minVal: -0.52,
              maxVal: 0.52,
            });
          }
        }

        for (const p of parts) {
          if (partIdSet.has(p.id)) continue;
          const pPos = new THREE.Vector3(...p.position);
          if (
            Math.abs(pPos.z - minWheelZ) < 3.0 &&
            Math.abs(pPos.x) < 4.5 &&
            Math.abs(pPos.y - frontWheels[0].pos.y) < 3.0 &&
            /40490|32449|32002|43093|11214|60483|rack|steer/i.test(`${p.partId} ${p.name}`)
          ) {
            addMember({
              partId: p.id,
              name: p.name,
              mode: 'translate',
              pivot: [pPos.x, pPos.y, pPos.z],
              axis: [1, 0, 0],
              ratio: -0.45,
              minVal: -0.65,
              maxVal: 0.65,
            });
          }
        }
      }

      const asm: MechanismAssembly = {
        id: `asm-steering-${shaft.id}`,
        name: 'Direcție HOG (Coloană + Cardan + Cremalieră + Roți față)',
        kind: 'steering',
        partIds: Array.from(partIdSet),
        members: assemblyMembers,
        gearRatioSummary: '1:1 (HOG) → 0.35x viraj',
      };
      assemblies.push(asm);
      for (const pid of asm.partIds) {
        movableIds.add(pid);
        assemblyByPartId.set(pid, asm);
      }
      continue;
    }

    const kind: MechanismAssembly['kind'] = hasWheel ? 'wheel' : 'geartrain';
    const repName =
      compMembers.find((m) => m.role === 'wheel')?.part.name ??
      compMembers.find((m) => m.role === 'gear')?.part.name ??
      compMembers[0].part.name;
    const ratiosText =
      compShaftIds.length > 1
        ? compShaftIds.map((id) => `${compRatios.get(id)!.toFixed(2)}x`).join(' → ')
        : '1.00x (Ax direct)';

    const asm: MechanismAssembly = {
      id: `asm-${shaft.id}`,
      name: hasWheel ? `Roată: ${repName}` : `Tren mecanic: ${repName}`,
      kind,
      partIds: Array.from(partIdSet),
      members: assemblyMembers,
      gearRatioSummary: ratiosText,
    };
    assemblies.push(asm);
    for (const pid of asm.partIds) {
      movableIds.add(pid);
      assemblyByPartId.set(pid, asm);
    }
  }

  // 3. Detect 1-DOF Single-Pin Hinges (e.g. side mirrors: small beam/panel attached by exactly 1 pin)
  // vs 0-DOF Anchored parts (attached by 2+ pins or part of the main structural frame)
  for (const cand of staticCandidates) {
    if (movableIds.has(cand.part.id)) continue;

    // Check explicit CAD connections first
    const extConns = connections.filter(
      (c) =>
        (c.partAId === cand.part.id || c.partBId === cand.part.id) &&
        (c.type === 'rotational' || c.type === 'pin')
    );

    if (extConns.length === 1 && connections.length > 0) {
      const c = extConns[0];
      const pinPart = parts.find(
        (p) => p.id === (c.partAId === cand.part.id ? c.partBId : c.partAId)
      );
      const pinMetric = pinPart ? computePartMetrics(pinPart, connections) : cand;
      const asm: MechanismAssembly = {
        id: `asm-hinge-${cand.part.id}`,
        name: `Articulație 1-pin: ${cand.part.name}`,
        kind: 'hinge',
        partIds: [cand.part.id],
        members: [
          {
            partId: cand.part.id,
            name: cand.part.name,
            mode: 'rotate',
            pivot: [pinMetric.pos.x, pinMetric.pos.y, pinMetric.pos.z],
            axis: [pinMetric.axis.x, pinMetric.axis.y, pinMetric.axis.z],
            ratio: 1,
          },
        ],
        gearRatioSummary: '1 DOF (Pivot pin)',
      };
      assemblies.push(asm);
      movableIds.add(cand.part.id);
      assemblyByPartId.set(cand.part.id, asm);
      continue;
    }

    // Spatial single-pin hinge detection for compact peripheral parts (like mirrors / flaps <= 3.5M)
    const maxDim = Math.max(cand.size.x, cand.size.y, cand.size.z);
    if (maxDim <= 3.5 && cand.role === 'static') {
      const nearbyPins = pins.filter((pin) => pin.pos.distanceTo(cand.pos) <= maxDim * 0.65 + 0.45);
      if (nearbyPins.length === 1) {
        const pin = nearbyPins[0];
        const asm: MechanismAssembly = {
          id: `asm-hinge-${cand.part.id}`,
          name: `Articulație 1-pin: ${cand.part.name}`,
          kind: 'hinge',
          partIds: [cand.part.id],
          members: [
            {
              partId: cand.part.id,
              name: cand.part.name,
              mode: 'rotate',
              pivot: [pin.pos.x, pin.pos.y, pin.pos.z],
              axis: [pin.axis.x, pin.axis.y, pin.axis.z],
              ratio: 1,
            },
          ],
          gearRatioSummary: '1 DOF (Pivot pin)',
        };
        assemblies.push(asm);
        movableIds.add(cand.part.id);
        assemblyByPartId.set(cand.part.id, asm);
        continue;
      }
    }

    anchoredIds.add(cand.part.id);
  }

  for (const pin of pins) {
    if (!movableIds.has(pin.part.id)) anchoredIds.add(pin.part.id);
  }

  // Sort mechanisms descending by number of parts (largest assemblies first)
  assemblies.sort((a, b) => b.partIds.length - a.partIds.length);

  return { anchoredIds, movableIds, assemblies, assemblyByPartId };
}

/**
 * Checks whether any moving part in the assembly penetrates a stationary anchored part
 * using conservative (0.78x) bounding boxes.
 */
export function countAssemblyCollisions(
  updates: Array<{ id: string; position: Vec3; quaternion: Quat }>,
  allParts: PartInstance[],
  anchoredIds: Set<string>
): number {
  if (updates.length === 0) return 0;
  const partMap = new Map(allParts.map((p) => [p.id, p]));
  const movingBoxes: THREE.Box3[] = [];

  for (const u of updates) {
    const p = partMap.get(u.id);
    if (!p) continue;
    const size = getLocalSize(p).multiplyScalar(0.72);
    const half = size.multiplyScalar(0.5);
    const center = new THREE.Vector3(...u.position);
    movingBoxes.push(new THREE.Box3(center.clone().sub(half), center.clone().add(half)));
  }

  let collisions = 0;
  for (const p of allParts) {
    if (!anchoredIds.has(p.id)) continue;
    const size = getLocalSize(p).multiplyScalar(0.72);
    const half = size.multiplyScalar(0.5);
    const center = new THREE.Vector3(...p.position);
    const staticBox = new THREE.Box3(center.clone().sub(half), center.clone().add(half));
    for (const mb of movingBoxes) {
      if (mb.intersectsBox(staticBox)) {
        collisions++;
        break;
      }
    }
  }
  return collisions;
}
