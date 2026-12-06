/**
 * The mechanical preview session: the analysed model, its collision context, travel limits,
 * gearbox state, rubber bands and the vehicle pose. Pure session logic; the store holds the
 * current session and calls into this module.
 */
import type { Connection, PartInstance, Quat, Vec3 } from '../core/types';
import { composePreviewPoses, composePreviewPosesWithMeta, getAssemblyModes, type RestPose } from './kinematicSolver';
import { analyzeMechanisms, type GearboxSelectorSpec, type MechanismAnalysis } from './mechanismGraph';
import {
  buildGearboxCouplingTable,
  computeModeStrokeRate,
  drivenSelectorState,
  engageSelectors,
  engagedDriveTrain,
  type GearboxCouplingTable,
} from './gearboxCoupling';
import {
  buildCollisionContext,
  findMotionLimits,
  posesChangeOccupiedSpace,
  probeBoundaryCollisions,
  type BoundaryCollisionProbe,
  type CollisionContext,
  type MotionLimits,
} from './collision';
import { GEARBOX_SLIDING_PART_IDS } from './gearboxDemo';
import { applyLivePreviewPoses, applyLiveVehicleTransform, clearLivePreviewPoses, hasLivePreviewSlots } from './livePreviewBridge';
import {
  computeVehicleFootprint,
  computeVehicleGroupTransform,
  computeGroundSettle,
  composeSettledPose,
  ZERO_GROUND_SETTLE,
  type GroundSettle,
  integrateVehicleMotion,
  ZERO_VEHICLE_POSE,
  type PreviewScenePreset,
  type VehicleFootprint,
  type VehiclePose,
} from './previewEnvironment';
import { discoverRemoteControls, type RemoteControlLayout } from './remoteControl';
import { bandPose, bandStretch, detectRubberBands, isRubberBandPart, type PoseLookup, type RubberBandSpec } from './rubberBands';

export interface PreviewSession {
  rest: Map<string, RestPose>;
  restParts: PartInstance[];
  unshiftedRestParts: PartInstance[];
  baseGearboxSelectors: GearboxSelectorSpec[];
  activeSelectorStates: Record<string, -1 | 0 | 1>;
  analysis: MechanismAnalysis;
  collisionContext: CollisionContext;
  modeLimits: Map<string, MotionLimits>;
  /** Per motion: whether posing it changes the space its parts fill (see modeChangesOccupiedSpace). */
  modeChangesSpace: Map<string, boolean>;
  /** Per motion: the stationary parts that stop it at the ends of its own range. */
  modeLimitBlockers: Map<string, Set<string>>;
  modeBaselineOverlaps: Map<string, Set<string> | undefined>;
  boundaryProbeCache: Map<string, BoundaryCollisionProbe | null>;
  partCount: number;
  gearboxBaseX: Record<string, number>;
  gearboxCoupling: GearboxCouplingTable;
  remoteLayout: RemoteControlLayout | null;
  vehicleFootprint: VehicleFootprint | null;
  vehiclePose: VehiclePose;
  /** Gravity rest on the floor of the current mechanism pose (body settles / tilts on its wheels). */
  vehicleSettle: GroundSettle;
  /** Settle of the rest pose; settles are applied relative to it so the rest pose never jumps. */
  restSettle: GroundSettle | null;
  /** Rubber bands with the motions that stretch them (springs back toward rest) */
  rubberBands: RubberBandSpec[];
  bandModes: BandModeLoad[];
}

/** A motion that stretches a rubber band, and which way: value > 0, value < 0 or both. */
export interface BandModeLoad {
  band: number;
  modeId: string;
  stretchesPos: boolean;
  stretchesNeg: boolean;
}

/** The bands of the current preview session, posed whenever motion poses are applied */
let activeBands: { specs: RubberBandSpec[]; rest: Map<string, RestPose> } | null = null;

/** Pose updates plus the pose (and stretch) of every rubber band whose anchors they move. */
function withRubberBandPoses<T extends { id: string; position: Vec3; quaternion: Quat }>(
  updates: T[]
): Array<T | { id: string; position: Vec3; quaternion: Quat; scale: Vec3 }> {
  if (!activeBands || activeBands.specs.length === 0) return updates;
  const byId = new Map<string, { position: Vec3; quaternion: Quat }>(updates.map((u) => [u.id, u]));
  const rest = activeBands.rest;
  const restOf: PoseLookup = (id) => rest.get(id);
  const nowOf: PoseLookup = (id) => byId.get(id) ?? rest.get(id);
  const out: Array<T | { id: string; position: Vec3; quaternion: Quat; scale: Vec3 }> = [...updates];
  for (const spec of activeBands.specs) {
    const pose = bandPose(spec, nowOf, restOf);
    if (pose) out.push(pose);
  }
  return out;
}

const BAND_PROBE_STEP = 0.1;
/** Time constant (s) of a rubber band pulling its motion back to rest */
export const BAND_RETURN_TIME = 0.12;

/** Which motions stretch which band: probed one motion at a time from the rest pose. */
function findBandModes(analysis: MechanismAnalysis, rest: Map<string, RestPose>, bands: RubberBandSpec[]): BandModeLoad[] {
  if (bands.length === 0) return [];
  const loads: BandModeLoad[] = [];
  const modes = analysis.assemblies.flatMap(getAssemblyModes);
  bands.forEach((spec, band) => {
    const anchorIds = new Set(spec.anchors.map((a) => a.partId));
    for (const mode of modes) {
      if (!mode.members.some((m) => anchorIds.has(m.partId))) continue;
      const stretchAt = (value: number) => {
        const byId = new Map(composePreviewPoses(analysis, rest, { [mode.id]: value }).map((u) => [u.id, u]));
        return bandStretch(spec, (id) => byId.get(id) ?? rest.get(id));
      };
      const pos = stretchAt(BAND_PROBE_STEP);
      const neg = stretchAt(-BAND_PROBE_STEP);
      const stretchesPos = pos > 1e-3;
      const stretchesNeg = neg > 1e-3;
      if (stretchesPos || stretchesNeg) loads.push({ band, modeId: mode.id, stretchesPos, stretchesNeg });
    }
  });
  return loads;
}

export function getModePartIds(analysis: MechanismAnalysis, modeId: string): Set<string> {
  const ids = new Set<string>();
  const mode = analysis.assemblies.flatMap(getAssemblyModes).find((m) => m.id === modeId);
  for (const member of mode?.members ?? []) ids.add(member.partId);

  for (const loop of analysis.chainLoops ?? []) {
    const matches =
      loop.modeId === modeId || (loop.drivers ?? []).some((d) => d.modeId === modeId);
    if (!matches) continue;
    for (const link of loop.links) ids.add(link.partId);
  }

  for (const sc of analysis.sliderCranks ?? []) {
    if ((sc.crankPartId && ids.has(sc.crankPartId)) || ids.has(sc.rodPartId)) {
      ids.add(sc.rodPartId);
      ids.add(sc.pistonPartId);
    }
  }

  // A changeover drum slides its fork and ring as it turns
  for (const sel of analysis.gearboxSelectors ?? []) {
    if (sel.drum?.modeId !== modeId) continue;
    ids.add(sel.ringPartId);
    for (const id of sel.drum.followerPartIds) ids.add(id);
  }
  return ids;
}

function getModeMaxScanRad(
  analysis: MechanismAnalysis,
  modeId: string,
  restParts: PartInstance[]
): number {
  let ownerAsm = null;
  let targetMode = null;
  for (const asm of analysis.assemblies) {
    const found = getAssemblyModes(asm).find((m) => m.id === modeId);
    if (found) {
      ownerAsm = asm;
      targetMode = found;
      break;
    }
  }
  if (!targetMode) return Math.PI;
  const mechId = modeId.replace(/^mode-/, '');
  const comp = (analysis.kinematicComponents ?? []).find((c) =>
    c.drivers.some((d) => d.mechanismId === mechId)
  );
  if (comp?.joints.some((j) => j.gear?.kind === 'screw')) {
    const partById = new Map(restParts.map((p) => [p.id, p]));
    const strokeRate = computeModeStrokeRate(targetMode, partById);
    if (strokeRate > 1e-4) {
      return Math.min(Math.PI * 24, Math.max(Math.PI * 0.5, 6.0 / strokeRate));
    }
    return Math.PI * 16;
  }
  if (
    comp?.hasClosedLoop &&
    (ownerAsm?.kind === 'geartrain' || targetMode.members.some((m) => Math.abs(m.ratio) < 0.6))
  ) {
    return Math.PI * 2;
  }
  return Math.PI;
}

/** Whether posing a motion changes the space its parts fill (false for a wheel spinning in place). */
function modeChangesOccupiedSpace(session: PreviewSession, modeId: string): boolean {
  let changes = session.modeChangesSpace.get(modeId);
  if (changes === undefined) {
    const ids = getModePartIds(session.analysis, modeId);
    const updates = composePreviewPoses(session.analysis, session.rest, { [modeId]: 1 }).filter((u) => ids.has(u.id));
    changes = posesChangeOccupiedSpace(updates, session.collisionContext);
    session.modeChangesSpace.set(modeId, changes);
  }
  return changes;
}

/** The stationary parts that stop a motion at the ends of its own range (none where it is free). */
function getModeLimitBlockers(
  session: PreviewSession,
  modeId: string,
  limits: MotionLimits,
  selectorStates?: Record<string, -1 | 0 | 1>
): Set<string> {
  const key = `${modeId}@${limits.minRad.toFixed(4)},${limits.maxRad.toFixed(4)}`;
  let blockers = session.modeLimitBlockers.get(key);
  if (!blockers) {
    blockers = new Set<string>();
    const movedIds = getModePartIds(session.analysis, modeId);
    const stationaryIds = new Set(session.restParts.filter((p) => !movedIds.has(p.id)).map((p) => p.id));
    const evaluate = (rad: number) =>
      composePreviewPoses(session.analysis, session.rest, { [modeId]: rad }, selectorStates).filter((u) =>
        movedIds.has(u.id)
      );
    const ends: Array<[boolean, number, 1 | -1]> = [
      [limits.boundedNeg, limits.minRad, -1],
      [limits.boundedPos, limits.maxRad, 1],
    ];
    for (const [bounded, rad, dir] of ends) {
      if (!bounded) continue;
      const probe = probeBoundaryCollisions(evaluate, rad, dir, session.restParts, session.collisionContext, stationaryIds);
      for (const id of probe?.obstacleIds ?? []) blockers.add(id);
    }
    session.modeLimitBlockers.set(key, blockers);
  }
  return blockers;
}

export function getPreviewModeLimits(
  session: PreviewSession,
  modeId: string,
  activeModeValues?: Record<string, number>,
  selectorStates?: Record<string, -1 | 0 | 1>
): MotionLimits {
  // The range of a motion depends on another posed motion in two ways only. A motion of the same
  // assembly poses its parts too, so its value counts, unless it merely spins parts in place
  // (a wheel on its axle). A motion elsewhere takes its parts out of the obstacles, which only
  // widens the range if one of them is what stops this motion on its own, and never depends on
  // how far it is posed. Anything else would rescan the whole range on every frame it moves.
  const asmOf = (id: string) =>
    session.analysis.assemblies.find((a) => getAssemblyModes(a).some((m) => m.id === id))?.id;
  const ownAsm = asmOf(modeId);
  const otherActiveEntries = Object.entries(activeModeValues ?? {})
    .filter(([k, v]) => k !== modeId && Math.abs(v) > 1e-4)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const coupledEntries = otherActiveEntries.filter(
    ([k]) => asmOf(k) === ownAsm && modeChangesOccupiedSpace(session, k)
  );
  const scan = (coupled: Array<[string, number]>, elsewhereIds: string[]): MotionLimits => {
    const cacheKey =
      coupled.length === 0 && elsewhereIds.length === 0
        ? modeId
        : `${modeId}|${coupled.map(([k, v]) => `${k}=${v.toFixed(2)}`).join(',')}|${elsewhereIds.join(',')}`;
    let cached = session.modeLimits.get(cacheKey);
    if (!cached) {
      // A catch tilts as far as its rings have gears to shift into; one catch axle may shift
      // several rings (each its own way), so it reaches every ring's gears
      const catchEnds: number[] = [];
      for (const sel of session.analysis.gearboxSelectors ?? []) {
        if (sel.catchCluster?.modeId !== modeId || Math.abs(sel.catchCluster.angleForPosShift) < 1e-6) continue;
        const stepRad = sel.catchCluster.angleForPosShift / (sel.catchCluster.modeAxisSign ?? 1);
        const rest = sel.restState ?? 0;
        catchEnds.push(((sel.negGearPartId ? -1 : 0) - rest) * stepRad, ((sel.posGearPartId ? 1 : 0) - rest) * stepRad);
      }
      if (catchEnds.length > 0) {
        cached = { minRad: Math.min(...catchEnds), maxRad: Math.max(...catchEnds), boundedNeg: true, boundedPos: true };
        session.modeLimits.set(cacheKey, cached);
        return cached;
      }

      const modeMovedIds = getModePartIds(session.analysis, modeId);
      const otherValuesObj: Record<string, number> = {};
      const allMovedIds = new Set(modeMovedIds);
      for (const [k, v] of coupled) {
        otherValuesObj[k] = v;
        for (const id of getModePartIds(session.analysis, k)) allMovedIds.add(id);
      }
      const notObstacleIds = new Set(allMovedIds);
      for (const k of elsewhereIds) {
        for (const id of getModePartIds(session.analysis, k)) notObstacleIds.add(id);
      }
      const stationaryIds = new Set(
        session.restParts.filter((p) => !notObstacleIds.has(p.id)).map((p) => p.id)
      );
      const maxScanRad = getModeMaxScanRad(session.analysis, modeId, session.restParts);
      let lastFeasible = true;
      cached = findMotionLimits(
        (angleRad) => {
          const res = composePreviewPosesWithMeta(
            session.analysis,
            session.rest,
            { ...otherValuesObj, [modeId]: angleRad },
            selectorStates
          );
          lastFeasible = res.feasible;
          return allMovedIds.size > 0
            ? res.updates.filter((u) => allMovedIds.has(u.id))
            : res.updates;
        },
        session.restParts,
        session.collisionContext,
        stationaryIds,
        maxScanRad,
        () => lastFeasible
      );
      if (cacheKey !== modeId && session.modeLimits.size > 64) {
        for (const k of session.modeLimits.keys()) {
          if (k.includes('|')) session.modeLimits.delete(k);
        }
      }
      session.modeLimits.set(cacheKey, cached);
    }
    return cached;
  };

  const alone = scan([], []);
  if (otherActiveEntries.length === 0) return alone;
  // A posed motion elsewhere stops being an obstacle; once it is out of the way the next stop may
  // be another posed motion (a clamshell behind both a hood and the doors), so repeat until no
  // posed motion's part is what stops this one
  const elsewhereIds: string[] = [];
  let reach = alone;
  for (;;) {
    const blockers = getModeLimitBlockers(session, modeId, reach, selectorStates);
    const more = otherActiveEntries
      .filter(([k]) => !elsewhereIds.includes(k) && asmOf(k) !== ownAsm)
      .filter(([k]) => [...getModePartIds(session.analysis, k)].some((id) => blockers.has(id)))
      .map(([k]) => k);
    if (more.length === 0) break;
    elsewhereIds.push(...more);
    elsewhereIds.sort();
    reach = scan([], elsewhereIds);
  }
  if (coupledEntries.length === 0) return reach;
  return scan(coupledEntries, elsewhereIds);
}

/**
 * A ring shifted by a drum or lever is in whatever gear its driver now holds it: when the moved
 * modes include such a driver, the new selector states (and the controls they change), else null.
 */
export function followDrivenSelectors(
  session: PreviewSession,
  states: Record<string, -1 | 0 | 1>,
  values: Record<string, number>,
  movedModeIds: string[]
): { gearboxSelectorStates: Record<string, -1 | 0 | 1>; previewSession: PreviewSession } | null {
  const moved = new Set(movedModeIds);
  const wanted: Record<string, -1 | 0 | 1> = {};
  for (const sel of session.baseGearboxSelectors) {
    const driver = sel.drum?.modeId ?? sel.catchCluster?.modeId;
    if (!driver || !moved.has(driver)) continue;
    const st = drivenSelectorState(sel, values);
    if (st !== undefined && st !== (states[sel.id] ?? 0)) wanted[sel.id] = st;
  }
  if (Object.keys(wanted).length === 0) return null;
  const next = engageSelectors(session.gearboxCoupling, states, wanted);
  if (Object.keys(wanted).every((id) => next[id] === (states[id] ?? 0))) return null;
  const remoteLayout = discoverRemoteControls(
    session.analysis,
    session.restParts,
    session.baseGearboxSelectors,
    next,
    Object.keys(session.gearboxBaseX).length > 0
  );
  return {
    gearboxSelectorStates: next,
    previewSession: { ...session, activeSelectorStates: next, remoteLayout },
  };
}

/** Selector states of the model as built: each ring in the gear it was assembled in. */
export function restSelectorStates(selectors: GearboxSelectorSpec[]): Record<string, -1 | 0 | 1> {
  return Object.fromEntries(selectors.map((sel) => [sel.id, sel.restState ?? 0]));
}

/** `isLive` tells the idle limit scan whether the session is still the one being previewed. */
export function buildPreviewSession(
  parts: PartInstance[],
  connections: Connection[],
  isLive: (session: PreviewSession) => boolean
): PreviewSession {
  const analysis = analyzeMechanisms(parts, connections);
  const gearboxBaseX: Record<string, number> = {};
  for (const id of GEARBOX_SLIDING_PART_IDS) {
    const p = parts.find((part) => part.id === id);
    if (p) gearboxBaseX[id] = p.position[0];
  }
  const baseGearboxSelectors = analysis.gearboxSelectors ?? [];
  const hasGearboxSlide = Object.keys(gearboxBaseX).length > 0;
  const gearboxCoupling = buildGearboxCouplingTable(analysis);
  const remoteLayout = discoverRemoteControls(
    analysis,
    parts,
    baseGearboxSelectors,
    restSelectorStates(baseGearboxSelectors),
    hasGearboxSlide
  );
  const vehicleFootprint = computeVehicleFootprint(parts, remoteLayout, analysis);
  const rest = new Map(parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));
  const bands = detectRubberBands(parts);
  activeBands = { specs: bands, rest };
  const session: PreviewSession = {
    rest,
    restParts: parts,
    unshiftedRestParts: parts,
    baseGearboxSelectors,
    activeSelectorStates: restSelectorStates(baseGearboxSelectors),
    analysis,
    // A band stretches over the parts it loops: never an obstacle to them
    collisionContext: buildCollisionContext(
      bands.length > 0 ? parts.filter((p) => !isRubberBandPart(p)) : parts,
      analysis.mates ?? [],
      { checkRestOverlaps: false }
    ),
    modeLimits: new Map(),
    modeChangesSpace: new Map(),
    modeLimitBlockers: new Map(),
    modeBaselineOverlaps: new Map(),
    boundaryProbeCache: new Map(),
    partCount: parts.length,
    gearboxBaseX,
    gearboxCoupling,
    remoteLayout,
    vehicleFootprint,
    vehiclePose: { ...ZERO_VEHICLE_POSE },
    vehicleSettle: { ...ZERO_GROUND_SETTLE },
    restSettle: null,
    rubberBands: bands,
    bandModes: findBandModes(analysis, rest, bands),
  };
  warmChannelLimits(session, isLive);
  return session;
}

/**
 * Scans the travel of every remote-control channel while the browser is idle, so the first
 * press of a control does not stall for the whole scan. Stops once the session is replaced.
 */
function warmChannelLimits(session: PreviewSession, isLive: (session: PreviewSession) => boolean): void {
  if (typeof window === 'undefined' || typeof window.requestIdleCallback !== 'function') return;
  const pending = (session.remoteLayout?.channels ?? []).filter((c) => !c.continuous).map((c) => c.modeId);
  const next = () => {
    const modeId = pending.shift();
    if (!modeId || !isLive(session)) return;
    const limits = getPreviewModeLimits(session, modeId);
    getModeLimitBlockers(session, modeId, limits);
    window.requestIdleCallback(next);
  };
  window.requestIdleCallback(next);
}

export function skipsLimits(skip: boolean | ReadonlySet<string> | undefined, modeId: string): boolean {
  return typeof skip === 'boolean' ? skip : Boolean(skip?.has(modeId));
}

export function expandGearboxCoupledValues(
  session: PreviewSession,
  selectorStates: Record<string, -1 | 0 | 1>,
  prevValues: Record<string, number>,
  clampedPatch: Record<string, number>,
  skipLimits: boolean | ReadonlySet<string>
): Record<string, number> {
  const merged: Record<string, number> = { ...prevValues, ...clampedPatch };
  for (const [modeId, targetVal] of Object.entries(clampedPatch)) {
    const train = engagedDriveTrain(session.gearboxCoupling, selectorStates, modeId);
    const prev = prevValues[modeId] ?? 0;
    // Engaged paths that disagree lock the box: nothing in it turns
    if (!train) {
      merged[modeId] = prev;
      continue;
    }
    if (train.size === 1) continue;
    let delta = targetVal - prev;
    if (!skipsLimits(skipLimits, modeId)) {
      // Every shaft the train turns stops it at its own limits
      let lo = -Infinity;
      let hi = Infinity;
      for (const [other, f] of train) {
        if (other === modeId || Math.abs(f) < 1e-9) continue;
        const lim = getPreviewModeLimits(session, other);
        const cur = prevValues[other] ?? 0;
        const atMin = lim.boundedNeg ? (lim.minRad - cur) / f : f > 0 ? -Infinity : Infinity;
        const atMax = lim.boundedPos ? (lim.maxRad - cur) / f : f > 0 ? Infinity : -Infinity;
        lo = Math.max(lo, Math.min(atMin, atMax));
        hi = Math.min(hi, Math.max(atMin, atMax));
      }
      delta = lo > hi ? 0 : Math.max(lo, Math.min(hi, delta));
    }
    merged[modeId] = prev + delta;
    for (const [other, f] of train) {
      if (other !== modeId) merged[other] = (prevValues[other] ?? 0) + delta * f;
    }
  }
  return merged;
}

/** Applies the vehicle pose plus the current ground settle to the live vehicle group. */
export function applySettledVehicleTransform(session: PreviewSession, prevPose: VehiclePose): void {
  if (!session.vehicleFootprint) return;
  const pose = session.vehiclePose;
  const settled = composeSettledPose(pose, session.vehicleSettle, session.restSettle ?? ZERO_GROUND_SETTLE);
  const tf = computeVehicleGroupTransform(settled, session.vehicleFootprint);
  applyLiveVehicleTransform(tf.position, tf.quaternion, [
    pose.x - prevPose.x,
    pose.y - prevPose.y,
    pose.z - prevPose.z,
  ]);
}

/**
 * Recomputes how the posed model rests on the floor (e.g. a suspension pushing a wheel down
 * lifts and tilts the body). Returns true when the settle changed.
 */
function updateGroundSettle(
  session: PreviewSession,
  updates: Array<{ id: string; position: Vec3; quaternion: Quat }>
): boolean {
  if (!session.vehicleFootprint) return false;
  if (!session.restSettle) session.restSettle = computeGroundSettle(session.restParts, session.vehicleFootprint);
  const byId = new Map(updates.map((u) => [u.id, u]));
  // A part spinning in place on its axle (a wheel, a crank disk, a cam) keeps its rest contact:
  // an off-centre disk hanging below the chassis would otherwise lift the model on every turn
  const posed = session.restParts.map((p) => {
    const u = byId.get(p.id);
    if (!u) return p;
    const spinsInPlace =
      Math.hypot(u.position[0] - p.position[0], u.position[1] - p.position[1], u.position[2] - p.position[2]) < 1e-3;
    return spinsInPlace ? p : { ...p, position: u.position, quaternion: u.quaternion };
  });
  const next = computeGroundSettle(posed, session.vehicleFootprint);
  const prev = session.vehicleSettle;
  const changed =
    Math.abs(next.dy - prev.dy) > 1e-5 ||
    Math.abs(next.pitch - prev.pitch) > 1e-6 ||
    Math.abs(next.roll - prev.roll) > 1e-6;
  session.vehicleSettle = next;
  return changed;
}

export function stepLiveVehicleFromModes(
  session: PreviewSession,
  prevValues: Record<string, number>,
  nextValues: Record<string, number>,
  preset: PreviewScenePreset,
  updates?: Array<{ id: string; position: Vec3; quaternion: Quat }>
): void {
  if (!session.vehicleFootprint) return;
  const settleChanged = updates ? updateGroundSettle(session, updates) : false;
  const nextPose = session.remoteLayout
    ? integrateVehicleMotion(
        session.vehiclePose,
        prevValues,
        nextValues,
        session.remoteLayout,
        session.analysis,
        session.vehicleFootprint,
        preset
      )
    : null;
  if (!nextPose && !settleChanged) return;
  const prevPose = session.vehiclePose;
  if (nextPose) session.vehiclePose = nextPose;
  applySettledVehicleTransform(session, prevPose);
}

export function applyPoseUpdates(
  parts: PartInstance[],
  motionUpdates: Array<{ id: string; position: Vec3; quaternion: Quat }>
): PartInstance[] | null {
  const updates: Array<{ id: string; position: Vec3; quaternion: Quat; scale?: Vec3 }> = withRubberBandPoses(motionUpdates);
  if (hasLivePreviewSlots()) {
    applyLivePreviewPoses(updates);
    return null;
  }
  const map = new Map(updates.map((u) => [u.id, u]));
  return parts.map((p) => {
    const u = map.get(p.id);
    if (!u) return p;
    return u.scale ? { ...p, position: u.position, quaternion: u.quaternion, scale: u.scale } : { ...p, position: u.position, quaternion: u.quaternion };
  });
}

export function applyRestPartsState(
  s: {
    previewSession: PreviewSession | null;
    connections: Connection[];
    previewModeValues: Record<string, number>;
    gearboxSelectorStates: Record<string, -1 | 0 | 1>;
  },
  resolved: PartInstance[],
  isLive: (session: PreviewSession) => boolean
): { parts: PartInstance[]; previewCollisionDebug: null; previewSession?: PreviewSession } {
  if (s.previewSession) {
    clearLivePreviewPoses();
    const nextSession = buildPreviewSession(resolved, s.connections, isLive);
    const updates = new Map(
      composePreviewPoses(nextSession.analysis, nextSession.rest, s.previewModeValues, s.gearboxSelectorStates).map((u) => [u.id, u])
    );
    return {
      previewSession: nextSession,
      previewCollisionDebug: null,
      parts: resolved.map((p) => {
        const u = updates.get(p.id);
        return u ? { ...p, position: u.position, quaternion: u.quaternion } : p;
      }),
    };
  }
  return { parts: resolved, previewCollisionDebug: null };
}
