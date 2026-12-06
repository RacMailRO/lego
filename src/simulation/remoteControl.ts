import type { PartInstance, Vec3 } from '../core/types';
import { getPartDefinition } from '../parts/library';
import {
  buildGearboxCouplingTable,
  drivenSelectorState,
  computeModeStrokeRate,
  engagedDriveTrain,
  shiftDetents,
} from './gearboxCoupling';
import { getAssemblyModes } from './kinematicSolver';
import {
  computeChainGroundPushPerRad,
  inferForwardSignAlongAxis,
} from './previewEnvironment';
import type {
  AssemblyMode,
  ChainLoop,
  GearboxSelectorSpec,
  MechanismAnalysis,
} from './mechanismGraph';
import { getPartLocalConnectors } from './sceneMates';
import { isRotaryMotorPart } from './sceneMobility';

export type RemoteControlRole = 'drive' | 'turntable' | 'tread' | 'steering' | 'mechanism';

export interface RemoteControlChannel {
  id: string;
  modeId: string;
  label: string;
  subtitle: string;
  role: RemoteControlRole;
  memberCount: number;
  mateCount: number;
  continuous: boolean;
  speedRadPerSec: number;
  boundedHint: boolean;
  /** A sequential shifter: the mode values it rests in, one per gear, over one turn of `period`. */
  detents?: { period: number; values: number[] };
}

export interface PairedTreadsControl {
  leftModeId: string;
  rightModeId: string;
  leftSign: 1 | -1;
  rightSign: 1 | -1;
}

export interface RemoteControlLayout {
  selectors: GearboxSelectorSpec[];
  hasGearboxSlide: boolean;
  channels: RemoteControlChannel[];
  pairedTreads?: PairedTreadsControl;
  selectorBranchModes?: Record<string, { negModeId?: string; posModeId?: string }>;
}

interface CandidateMode {
  mode: AssemblyMode;
  memberIds: Set<string>;
  role: RemoteControlRole;
  isTurntable: boolean;
  hasMotor: boolean;
  hasRing: boolean;
  hasClutchGear: boolean;
  hasChain: boolean;
  hasRack: boolean;
  hasActuator: boolean;
  activeGearIds: Set<string>;
  chain?: ChainLoop;
  mateCount: number;
  effectiveCount: number;
  score: number;
  centroid: Vec3;
  isClosedLoop: boolean;
  tyres: TyreMotion;
}

const ROLE_ORDER: Record<RemoteControlRole, number> = {
  drive: 0,
  turntable: 1,
  steering: 2,
  tread: 3,
  mechanism: 4,
};

function fractionCovered(ids: ReadonlySet<string>, pool: ReadonlySet<string>): number {
  if (ids.size === 0 || pool.size === 0) return 0;
  let hits = 0;
  for (const id of ids) {
    if (pool.has(id)) hits++;
  }
  return hits / ids.size;
}

function summarizeEngagedSelectors(
  selectors: GearboxSelectorSpec[],
  selectorStates: Record<string, -1 | 0 | 1>
): string {
  const engaged: string[] = [];
  for (const sel of selectors) {
    const st = selectorStates[sel.id] ?? 0;
    if (st === -1) engaged.push(sel.negLabel ?? `${sel.label} (-)`);
    else if (st === 1) engaged.push(sel.posLabel ?? `${sel.label} (+)`);
  }
  if (engaged.length > 0) return `Cuplat: ${engaged.join(' + ')}`;
  return 'Cutie: Neutru (liber)';
}

/** How a motion moves the tyres it carries, if any. */
interface TyreMotion {
  /** A tyre turns about a near-vertical axis: the wheel is steered. */
  yaw: boolean;
  /** A tyre moves up or down: the wheel rides on a suspension. */
  lift: boolean;
  /** A tyre turns on its own axle. */
  spin: boolean;
  /** Centre of the tyres that move. */
  centroid?: Vec3;
}

const isTyrePart = (p: PartInstance | undefined): boolean =>
  Boolean(p && (getPartDefinition(p.partId)?.category === 'Tires' || /\b(tyre|tire)\b/i.test(p.name)));

function tyreMotion(mode: AssemblyMode, partById: Map<string, PartInstance>): TyreMotion {
  const out: TyreMotion = { yaw: false, lift: false, spin: false };
  let sx = 0;
  let sy = 0;
  let sz = 0;
  let n = 0;
  for (const m of mode.members) {
    const p = partById.get(m.partId);
    if (!isTyrePart(p) || Math.abs(m.ratio) < 1e-4) continue;
    const c = p!.position;
    sx += c[0];
    sy += c[1];
    sz += c[2];
    n++;
    if (m.mode === 'translate') {
      if (Math.abs(m.axis[1]) > 0.5) out.lift = true;
      continue;
    }
    if (Math.abs(m.axis[1]) > 0.7) {
      out.yaw = true;
      continue;
    }
    // Speed of the tyre centre about the axis: none when it spins on its own axle
    const r: Vec3 = [c[0] - m.pivot[0], c[1] - m.pivot[1], c[2] - m.pivot[2]];
    const v: Vec3 = [
      m.axis[1] * r[2] - m.axis[2] * r[1],
      m.axis[2] * r[0] - m.axis[0] * r[2],
      m.axis[0] * r[1] - m.axis[1] * r[0],
    ];
    const speed = Math.hypot(v[0], v[1], v[2]);
    if (speed < 0.5) out.spin = true;
    else if (Math.abs(v[1]) > 0.5 * speed) out.lift = true;
  }
  if (n > 0) out.centroid = [sx / n, sy / n, sz / n];
  return out;
}

/**
 * The model's own frame: forward along its longer horizontal extent, pointing to the steered
 * wheels when there are any; right is forward x up. Positions in it name where a motion sits.
 */
interface ModelFrame {
  center: Vec3;
  forward: Vec3;
  right: Vec3;
  halfLength: number;
  halfWidth: number;
}

function computeModelFrame(parts: PartInstance[], steeredCentroid?: Vec3): ModelFrame {
  // Extents from the 2nd to the 98th percentile: a few loose parts set beside the model
  // (a spare, a key) must not move its centre
  const range = (k: 0 | 2): [number, number] => {
    const v = parts.map((p) => p.position[k]).sort((a, b) => a - b);
    if (v.length === 0) return [-1, 1];
    return [v[Math.floor(0.02 * (v.length - 1))], v[Math.ceil(0.98 * (v.length - 1))]];
  };
  const [minX, maxX] = range(0);
  const [minZ, maxZ] = range(2);
  const cx = 0.5 * (minX + maxX);
  const cz = 0.5 * (minZ + maxZ);
  const ex = 0.5 * (maxX - minX);
  const ez = 0.5 * (maxZ - minZ);
  const axis: 'x' | 'z' = ex > ez ? 'x' : 'z';
  const sign = inferForwardSignAlongAxis(
    parts,
    cx,
    cz,
    axis,
    steeredCentroid ? [steeredCentroid[0], steeredCentroid[2]] : undefined
  );
  const forward: Vec3 = axis === 'x' ? [sign, 0, 0] : [0, 0, sign];
  return {
    center: [cx, 0, cz],
    forward,
    right: [-forward[2], 0, forward[0]],
    halfLength: Math.max(1, axis === 'x' ? ex : ez),
    halfWidth: Math.max(1, axis === 'x' ? ez : ex),
  };
}

/** Where a point sits in the model: față / spate along it, stânga / dreapta across it. */
function placeWords(frame: ModelFrame, p: Vec3): { along?: string; across?: string } {
  const d: Vec3 = [p[0] - frame.center[0], 0, p[2] - frame.center[2]];
  const along = (d[0] * frame.forward[0] + d[2] * frame.forward[2]) / frame.halfLength;
  const across = (d[0] * frame.right[0] + d[2] * frame.right[2]) / frame.halfWidth;
  return {
    ...(Math.abs(along) > 0.25 ? { along: along > 0 ? 'față' : 'spate' } : {}),
    ...(Math.abs(across) > 0.25 ? { across: across > 0 ? 'dreapta' : 'stânga' } : {}),
  };
}

/**
 * Names a motion by what it moves: wheels that lift ride on a suspension, a hinged body panel
 * on the side of the model is a door and one at its front or back a hood, a bucket or claw is
 * named so. The place in the model is added where it tells two motions apart.
 */
function describeMechanism(
  c: CandidateMode,
  tyres: TyreMotion,
  partById: Map<string, PartInstance>,
  frame: ModelFrame
): { base: string; place: { along?: string; across?: string } } {
  if (tyres.lift) return { base: 'Suspensie', place: placeWords(frame, tyres.centroid ?? c.centroid) };
  const place = placeWords(frame, c.centroid);
  let panels = 0;
  let clawOrBucket = false;
  for (const m of c.mode.members) {
    if (Math.abs(m.ratio) < 1e-4) continue;
    const p = partById.get(m.partId);
    if (!p) continue;
    if (getPartDefinition(p.partId)?.category === 'Panels') panels++;
    if (/\b(claw|grabber|bucket|shovel|scoop|gripper)\b/i.test(p.name)) clawOrBucket = true;
  }
  if (clawOrBucket && c.memberIds.size < 70) return { base: 'Cupă / Gheară', place };
  if (c.hasActuator) return { base: 'Actuator', place };
  if (panels >= 2 && c.activeGearIds.size === 0) {
    if (place.across) return { base: 'Ușă', place: { across: place.across } };
    if (place.along) return { base: 'Capotă', place: { along: place.along } };
    return { base: 'Panou mobil', place };
  }
  if (c.memberIds.size >= 60 && c.activeGearIds.size > 0) return { base: 'Braț principal', place };
  if (c.activeGearIds.size > 0) return { base: 'Transmisie', place };
  if (tyres.spin) return { base: 'Roată', place: placeWords(frame, tyres.centroid ?? c.centroid) };
  return { base: 'Mecanism', place };
}

export function discoverRemoteControls(
  analysis: MechanismAnalysis,
  parts: PartInstance[],
  baseSelectors: GearboxSelectorSpec[] = [],
  selectorStates: Record<string, -1 | 0 | 1> = {},
  hasGearboxSlide = false
): RemoteControlLayout {
  const activeSelectors =
    (analysis.gearboxSelectors?.length ?? 0) > 0
      ? analysis.gearboxSelectors!
      : baseSelectors;
  const baseById = new Map(baseSelectors.map((s) => [s.id, s]));
  const selectors: GearboxSelectorSpec[] = activeSelectors.map((sel) => {
    const b = baseById.get(sel.id);
    return {
      ...sel,
      negLabel: sel.negLabel ?? b?.negLabel,
      posLabel: sel.posLabel ?? b?.posLabel,
    };
  });

  const selectorCatchModeIds = new Set<string>();
  const ringIds = new Set<string>();
  const clutchGearIds = new Set<string>();
  for (const sel of selectors) {
    if (sel.catchCluster?.modeId) selectorCatchModeIds.add(sel.catchCluster.modeId);
    ringIds.add(sel.ringPartId);
    if (sel.negGearPartId) clutchGearIds.add(sel.negGearPartId);
    if (sel.posGearPartId) clutchGearIds.add(sel.posGearPartId);
  }

  const partById = new Map(parts.map((p) => [p.id, p]));
  const connectorsByPartId = new Map(parts.map((p) => [p.id, getPartLocalConnectors(p)]));
  const isMotorPart = new Set(
    parts
      .filter((p) => isRotaryMotorPart(p, connectorsByPartId.get(p.id)))
      .map((p) => p.id)
  );
  const isTurntablePart = new Set(
    parts
      .filter((p) =>
        (connectorsByPartId.get(p.id) ?? []).some(
          (c) => c.kind === 'pin_male' && c.friction === false && Boolean(c.stops) && Math.abs(c.axis[1]) > 0.9
        )
      )
      .map((p) => p.id)
  );
  const hasActuatorPart = new Set(
    parts
      .filter((p) =>
        (connectorsByPartId.get(p.id) ?? []).some(
          (c) => c.kind === 'slider' || c.kind === 'lead_screw' || c.kind === 'screw_nut'
        )
      )
      .map((p) => p.id)
  );

  // Crankshafts of piston engines: the drive train's power source
  const crankPartIds = new Set((analysis.sliderCranks ?? []).map((sc) => sc.crankPartId).filter(Boolean));

  const mates = analysis.mates ?? [];
  const gearMates = mates.filter((m) => m.joint === 'gear');
  const compByMechId = new Map<string, boolean>();
  for (const comp of analysis.kinematicComponents ?? []) {
    for (const d of comp.drivers) {
      compByMechId.set(`mode-${d.mechanismId}`, comp.hasClosedLoop);
    }
  }
  const chainByModeId = new Map<string, ChainLoop>();
  for (const loop of analysis.chainLoops ?? []) {
    chainByModeId.set(loop.modeId, loop);
    for (const d of loop.drivers ?? []) chainByModeId.set(d.modeId, loop);
  }

  const candidates: CandidateMode[] = [];
  const unengagedClutchMembers = new Set<string>();

  for (const asm of analysis.assemblies) {
    for (const mode of getAssemblyModes(asm)) {
      if (selectorCatchModeIds.has(mode.id)) continue;

      const memberIds = new Set(mode.members.map((m) => m.partId));
      const ratioByPart = new Map(mode.members.map((m) => [m.partId, m.ratio]));
      const chain = chainByModeId.get(mode.id);
      const hasChain = Boolean(chain);

      let hasMotor = false;
      let hasRing = false;
      let hasClutchGear = false;
      let hasActuator = false;
      let sumX = 0;
      let sumY = 0;
      let sumZ = 0;
      let posCount = 0;

      for (const id of memberIds) {
        if (isMotorPart.has(id)) hasMotor = true;
        if (ringIds.has(id)) hasRing = true;
        if (clutchGearIds.has(id)) hasClutchGear = true;
        if (hasActuatorPart.has(id)) hasActuator = true;
        const p = partById.get(id);
        if (p) {
          sumX += p.position[0];
          sumY += p.position[1];
          sumZ += p.position[2];
          posCount++;
        }
      }

      const drvId = mode.driverPartId ?? '';
      const ttHubMember = mode.members.find(
        (x) =>
          isTurntablePart.has(x.partId) &&
          x.mode === 'rotate' &&
          Math.abs(x.axis[1]) > 0.9 &&
          Math.abs(x.ratio) > 1e-4
      );
      const drvRotY = mode.members.find(
        (x) => x.partId === drvId && x.mode === 'rotate' && Math.abs(x.axis[1]) > 0.9
      );
      const isTurntable =
        memberIds.size >= 20 &&
        Boolean(ttHubMember) &&
        (isTurntablePart.has(drvId) ||
          Boolean(
            drvRotY && Math.abs(ttHubMember!.ratio / (drvRotY.ratio || 1) - 1) < 0.05
          ));

      let mateCount = 0;
      for (const mt of mates) {
        if (memberIds.has(mt.partAId) || memberIds.has(mt.partBId)) mateCount++;
      }

      const activeGearIds = new Set<string>();
      let hasRack = false;
      for (const gm of gearMates) {
        if (!memberIds.has(gm.partAId) && !memberIds.has(gm.partBId)) continue;
        if (gm.gear?.kind === 'rack') hasRack = true;
        const rA = ratioByPart.get(gm.partAId) ?? 0;
        const rB = ratioByPart.get(gm.partBId) ?? 0;
        if (Math.abs(rA - rB) > 1e-4) activeGearIds.add(gm.id);
      }

      if (!isTurntable && hasClutchGear && !hasRing && !hasMotor && selectors.length > 0) {
        for (const id of memberIds) unengagedClutchMembers.add(id);
        continue;
      }

      const effectiveCount = memberIds.size + (chain ? chain.links.length : 0);
      const tyres = tyreMotion(mode, partById);
      const role: RemoteControlRole = isTurntable
        ? 'turntable'
        : hasChain
          ? 'tread'
          : hasMotor || hasRing
            ? 'drive'
            : hasRack || asm.kind === 'steering' || (tyres.yaw && !tyres.lift)
              ? 'steering'
              : 'mechanism';

      const score =
        mateCount * 2 +
        effectiveCount +
        (hasMotor ? 500 : 0) +
        (hasRing ? 400 : 0) +
        (hasChain ? 250 : 0) +
        (hasRack ? 180 : 0) +
        activeGearIds.size * 30 +
        (hasActuator ? 120 : 0);

      candidates.push({
        mode,
        memberIds,
        role,
        isTurntable,
        hasMotor,
        hasRing,
        hasClutchGear,
        hasChain,
        hasRack,
        hasActuator,
        activeGearIds,
        chain,
        mateCount,
        effectiveCount,
        score,
        centroid: posCount > 0 ? [sumX / posCount, sumY / posCount, sumZ / posCount] : [0, 0, 0],
        isClosedLoop: compByMechId.get(mode.id) ?? false,
        tyres,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  const accepted: CandidateMode[] = [];
  const coveredParts = new Set<string>();
  const coveredActiveGearIds = new Set<string>();

  // 1. Accept turntables first (without masking sub-mechanisms inside their superstructure)
  for (const c of candidates) {
    if (c.isTurntable && c.effectiveCount >= 20 && c.mateCount >= 10) {
      accepted.push(c);
    }
  }

  const hasAnyStrongFeature = candidates.some(
    (c) => c.isTurntable || c.hasMotor || c.hasRing || c.hasChain || c.hasRack || c.activeGearIds.size > 0
  );

  // 2. Rank and deduplicate non-turntable channels by covered part & active-gear sets
  for (const c of candidates) {
    if (c.isTurntable) continue;
    if (!c.hasChain && !c.hasMotor && !c.hasRing && (c.effectiveCount < 4 || c.mateCount < 4)) {
      continue;
    }

    if (!c.hasRing && !c.hasMotor && !c.hasChain && selectors.length > 0) {
      if (fractionCovered(c.memberIds, unengagedClutchMembers) >= 0.7) {
        continue;
      }
    }

    const memberOverlap = fractionCovered(c.memberIds, coveredParts);
    const gearOverlap = fractionCovered(c.activeGearIds, coveredActiveGearIds);
    const hasTransmission =
      c.activeGearIds.size > 0 || c.hasChain || c.hasMotor || c.hasRing || c.hasRack || c.hasActuator;

    if (!hasTransmission) {
      if (memberOverlap >= 0.7) continue;
      if (hasAnyStrongFeature && c.effectiveCount < 20) continue;
      if (c.effectiveCount >= 8 && c.mateCount / c.effectiveCount < 0.35) continue;
    } else if (!c.hasMotor && !c.hasRing && memberOverlap >= 0.7) {
      if (c.activeGearIds.size === 0 || gearOverlap >= 0.7) continue;
    }

    accepted.push(c);
    for (const id of c.memberIds) coveredParts.add(id);
    for (const gid of c.activeGearIds) coveredActiveGearIds.add(gid);
  }

  // Fallback for small synthetic/demo models that have only tiny simple hinges
  if (accepted.length === 0 && candidates.length > 0) {
    for (const c of candidates) {
      if (fractionCovered(c.memberIds, coveredParts) >= 0.7 && accepted.length > 0) continue;
      accepted.push(c);
      for (const id of c.memberIds) coveredParts.add(id);
    }
  }

  // Label treads sorted Left/Right when looking along the vehicle's forward heading
  const treads = accepted.filter((c) => c.role === 'tread');
  const treadLabels = new Map<string, string>();
  let pairedTreads: PairedTreadsControl | undefined;
  if (treads.length === 2 && treads[0].chain && treads[1].chain) {
    const p0 = computeChainGroundPushPerRad(treads[0].chain, treads[0].mode.id);
    const p1 = computeChainGroundPushPerRad(treads[1].chain, treads[1].mode.id);
    const axis: 'x' | 'z' = Math.abs(p0[0]) + Math.abs(p1[0]) >= Math.abs(p0[1]) + Math.abs(p1[1]) ? 'x' : 'z';
    const cx = 0.5 * (treads[0].centroid[0] + treads[1].centroid[0]);
    const cz = 0.5 * (treads[0].centroid[2] + treads[1].centroid[2]);
    const fwdSign = inferForwardSignAlongAxis(parts, cx, cz, axis);
    const fx = axis === 'x' ? fwdSign : 0;
    const fz = axis === 'z' ? fwdSign : 0;
    // Right-handed RIGHT horizontal vector: fwd x UP = (-fz, fx)
    const rightX = -fz;
    const rightZ = fx;
    const sorted = [...treads].sort(
      (a, b) =>
        a.centroid[0] * rightX +
        a.centroid[2] * rightZ -
        (b.centroid[0] * rightX + b.centroid[2] * rightZ)
    );
    const pL = computeChainGroundPushPerRad(sorted[0].chain!, sorted[0].mode.id);
    const pR = computeChainGroundPushPerRad(sorted[1].chain!, sorted[1].mode.id);
    treadLabels.set(sorted[0].mode.id, 'Șenilă Stânga');
    treadLabels.set(sorted[1].mode.id, 'Șenilă Dreapta');
    pairedTreads = {
      leftModeId: sorted[0].mode.id,
      rightModeId: sorted[1].mode.id,
      leftSign: pL[0] * fx + pL[1] * fz >= 0 ? 1 : -1,
      rightSign: pR[0] * fx + pR[1] * fz >= 0 ? 1 : -1,
    };
  } else {
    treads.forEach((t, idx) => {
      treadLabels.set(t.mode.id, treads.length > 1 ? `Șenilă #${idx + 1}` : 'Șenilă');
    });
  }

  // Build coupling table in neutral rest space for stateful selector preservation
  const couplingTable = buildGearboxCouplingTable(analysis);
  const allModeById = new Map<string, AssemblyMode>();
  for (const asm of analysis.assemblies) {
    for (const m of getAssemblyModes(asm)) allModeById.set(m.id, m);
  }
  const selectorBranchModes: Record<string, { negModeId?: string; posModeId?: string }> = {};
  for (const sel of selectors) {
    const negLink = couplingTable.bySelectorSide.get(`${sel.id}:-1`);
    const posLink = couplingTable.bySelectorSide.get(`${sel.id}:1`);
    if (negLink || posLink) {
      selectorBranchModes[sel.id] = {
        ...(negLink ? { negModeId: negLink.branchModeId } : {}),
        ...(posLink ? { posModeId: posLink.branchModeId } : {}),
      };
    }
  }

  // Build final channel list in ergonomic order
  accepted.sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || b.score - a.score);
  const steered = accepted.find((c) => c.role === 'steering');
  const frame = computeModelFrame(parts, steered?.tyres.centroid ?? steered?.centroid);
  const drumModeIds = new Set(selectors.map((sel) => sel.drum?.modeId).filter(Boolean));
  const channels: RemoteControlChannel[] = accepted.map((c) => {
    let modeId = c.mode.id;
    let memberCount = c.effectiveCount;
    let label = '';
    let subtitle = `${c.effectiveCount} piese`;
    let continuous = false;
    let boundedHint = false;
    let speedRadPerSec = 1.6;
    let detents: { period: number; values: number[] } | null = null;

    if (c.role === 'drive') {
      label = c.hasMotor ? 'Motor principal' : 'Antrenare principală';
      const train = engagedDriveTrain(couplingTable, selectorStates, c.mode.id);
      if (!train) {
        continuous = false;
        boundedHint = true;
        speedRadPerSec = 0;
        subtitle = 'Blocat (trepte conflictuale)';
      } else {
        // The engaged gears make one drive train: its parts, actuators and fastest stroke count
        const combined = new Set(c.memberIds);
        let hasEngagedActuator = c.hasActuator || c.isClosedLoop;
        let maxStroke = computeModeStrokeRate(c.mode, partById);
        const actuated: string[] = [];
        for (const [otherId, turn] of train) {
          const other = otherId === c.mode.id ? undefined : allModeById.get(otherId);
          if (!other) continue;
          let otherActuated = compByMechId.get(otherId) ?? false;
          for (const m of other.members) {
            combined.add(m.partId);
            if (hasActuatorPart.has(m.partId)) otherActuated = true;
          }
          if (otherActuated) {
            hasEngagedActuator = true;
            actuated.push(otherId);
          }
          maxStroke = Math.max(maxStroke, computeModeStrokeRate(other, partById) * Math.abs(turn));
        }
        // The control reads in the units of the one mechanism the drive works, when it works one
        if (actuated.length === 1) modeId = actuated[0];
        memberCount = combined.size;
        continuous = !hasEngagedActuator;
        boundedHint = hasEngagedActuator;
        speedRadPerSec =
          maxStroke > 1e-4 ? Math.max(0.35, Math.min(14.0, 1.0 / maxStroke)) : hasEngagedActuator ? 4.5 : 2.6;
        // A piston engine in the train is where its power comes from: the control runs the engine
        // at a speed of its own, so the gear engaged sets how fast the rest turns (the wheels)
        const engineId = [...train.keys()].find((id) =>
          (allModeById.get(id)?.members ?? []).some((m) => crankPartIds.has(m.partId) && Math.abs(m.ratio) > 1e-6)
        );
        const engineMode = engineId ? allModeById.get(engineId) : undefined;
        if (engineMode) {
          modeId = engineMode.id;
          const stroke = computeModeStrokeRate(engineMode, partById);
          speedRadPerSec = stroke > 1e-4 ? Math.max(0.35, Math.min(14.0, 1.0 / stroke)) : 2.6;
        }
        subtitle =
          selectors.length > 0
            ? summarizeEngagedSelectors(selectors, selectorStates)
            : `${memberCount} piese · transmisie`;
      }
    } else if (c.role === 'turntable') {
      label = 'Placă turnantă (360°)';
      continuous = true;
      boundedHint = false;
      speedRadPerSec = 1.25;
      subtitle = `${c.effectiveCount} piese · rotire continuă`;
    } else if (c.role === 'tread') {
      label = treadLabels.get(c.mode.id) ?? 'Șenilă';
      continuous = true;
      boundedHint = false;
      speedRadPerSec = 3.2;
      subtitle = `${c.effectiveCount} piese · buclă închisă`;
    } else if (c.role === 'steering') {
      label = 'Direcție';
      continuous = false;
      boundedHint = true;
      speedRadPerSec = 1.8;
    } else {
      if (drumModeIds.has(c.mode.id)) {
        label = 'Schimbător de viteze';
        detents = shiftDetents(selectors, c.mode.id);
      } else {
        const { base, place } = describeMechanism(c, c.tyres, partById, frame);
        label = [base, place.along, place.across].filter(Boolean).join(' ');
      }
      // Free of gears, loops and actuators says nothing of what it hits (a hood on a plain hinge
      // meets the body): the collision scan decides whether it turns freely. A shift drum turns
      // round and round by design.
      continuous = drumModeIds.has(c.mode.id);
      boundedHint = c.isClosedLoop || c.hasActuator || c.activeGearIds.size > 0;
      const strokeRate = c.hasActuator ? computeModeStrokeRate(c.mode, partById) : 0;
      speedRadPerSec =
        strokeRate > 1e-4
          ? Math.max(0.35, Math.min(14.0, 1.0 / strokeRate))
          : c.hasActuator
            ? 4.5
            : 1.5;
    }

    // Keep fallback driver part readable if synthetic single-part hinge
    if (!c.role && c.mode.driverPartId) {
      const p = partById.get(c.mode.driverPartId);
      const def = p ? getPartDefinition(p.partId) : undefined;
      if (def) subtitle = def.name;
    }

    return {
      id: c.mode.id,
      modeId,
      label,
      subtitle,
      role: c.role,
      memberCount,
      mateCount: c.mateCount,
      continuous,
      speedRadPerSec,
      boundedHint,
      ...(detents && detents.values.length > 1 ? { detents } : {}),
    };
  });

  // Drives the engaged gears join turn as one: keep one control for each drive train
  const trainMates = new Set<string>();
  const kept = channels.filter((ch) => {
    if (ch.role !== 'drive') return true;
    if (trainMates.has(ch.modeId)) return false;
    for (const id of engagedDriveTrain(couplingTable, selectorStates, ch.modeId)?.keys() ?? []) trainMates.add(id);
    return true;
  });
  channels.splice(0, channels.length, ...kept);

  // Two motions still named alike are numbered
  const seen = new Map<string, number>();
  for (const ch of channels) seen.set(ch.label, (seen.get(ch.label) ?? 0) + 1);
  const nth = new Map<string, number>();
  for (const ch of channels) {
    if ((seen.get(ch.label) ?? 0) < 2) continue;
    const k = (nth.get(ch.label) ?? 0) + 1;
    nth.set(ch.label, k);
    ch.label = `${ch.label} #${k}`;
  }

  return {
    selectors,
    hasGearboxSlide,
    channels,
    ...(pairedTreads ? { pairedTreads } : {}),
    ...(Object.keys(selectorBranchModes).length > 0 ? { selectorBranchModes } : {}),
  };
}

/**
 * Rings whose catches sit on one axle are shifted by one lever (42232 R/N/D): one row with the
 * lever's positions, each ring's gear and a neutral between neighbours, named by what engages.
 */
export function catchLeverGroups(selectors: GearboxSelectorSpec[]) {
  const byMode = new Map<string, GearboxSelectorSpec[]>();
  for (const sel of selectors) {
    const modeId = sel.catchCluster?.modeId;
    if (modeId) byMode.set(modeId, [...(byMode.get(modeId) ?? []), sel]);
  }
  return [...byMode]
    .filter(([, sels]) => sels.length > 1)
    .map(([modeId, sels]) => {
      const steps = sels.map((sel) => ({
        step: sel.catchCluster!.angleForPosShift / (sel.catchCluster!.modeAxisSign ?? 1),
        rest: sel.restState ?? 0,
      }));
      const gearValues: number[] = [];
      sels.forEach((sel, i) => {
        if (sel.negGearPartId) gearValues.push((-1 - steps[i].rest) * steps[i].step);
        if (sel.posGearPartId) gearValues.push((1 - steps[i].rest) * steps[i].step);
      });
      gearValues.sort((a, b) => a - b);
      // Neutral sits mid-window where every ring rounds to 0, not on one ring's half-step boundary
      const neutralBetween = (a: number, b: number) => {
        let lo = a;
        let hi = b;
        for (const { step, rest } of steps) {
          const ends = [(-0.5 - rest) * step, (0.5 - rest) * step];
          lo = Math.max(lo, Math.min(...ends));
          hi = Math.min(hi, Math.max(...ends));
        }
        return lo < hi ? (lo + hi) / 2 : (a + b) / 2;
      };
      const values = gearValues.flatMap((v, i) => (i === 0 ? [v] : [neutralBetween(gearValues[i - 1], v), v]));
      const labelAt = (value: number) => {
        const engaged = sels.flatMap((sel) => {
          const st = drivenSelectorState(sel, { [modeId]: value });
          return st === -1 ? [sel.negLabel ?? 'Cuplat (-)'] : st === 1 ? [sel.posLabel ?? 'Cuplat (+)'] : [];
        });
        return engaged.length > 0 ? [...new Set(engaged)].join(' + ') : 'Neutru';
      };
      const positions = values
        .map((value) => ({ value, label: labelAt(value) }))
        .filter((p, i, all) => i === 0 || p.label !== all[i - 1].label);
      return { modeId, selectorIds: sels.map((s) => s.id), positions };
    });
}
