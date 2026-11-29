import type { PartInstance, Vec3 } from '../core/types';
import { getPartDefinition } from '../parts/library';
import {
  buildGearboxCouplingTable,
  computeModeStrokeRate,
  resolveEngagedGearboxCouplings,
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

function labelGenericMechanism(
  c: CandidateMode,
  partById: Map<string, PartInstance>,
  mechIndex: number
): string {
  let hasClawOrBucket = false;
  for (const m of c.mode.members) {
    const p = partById.get(m.partId);
    if (p && /claw|grabber|bucket|shovel|scoop|blade|gripper/i.test(p.name)) {
      hasClawOrBucket = true;
      break;
    }
  }
  const nParts = c.memberIds.size;
  if (hasClawOrBucket && nParts < 70) return `Cupă / Gheară`;
  if (c.hasActuator) return `Actuator #${mechIndex}`;
  if (nParts >= 60 && c.activeGearIds.size > 0) return `Braț principal #${mechIndex}`;
  if (c.activeGearIds.size > 0) return `Transmisie #${mechIndex}`;
  return `Mecanism #${mechIndex}`;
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
      const role: RemoteControlRole = isTurntable
        ? 'turntable'
        : hasChain
          ? 'tread'
          : hasMotor || hasRing
            ? 'drive'
            : hasRack || asm.kind === 'steering'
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
  const engagedByDrive = resolveEngagedGearboxCouplings(couplingTable, selectorStates);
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
  let mechCounter = 0;
  let steerCounter = 0;
  const channels: RemoteControlChannel[] = accepted.map((c) => {
    let modeId = c.mode.id;
    let memberCount = c.effectiveCount;
    let label = '';
    let subtitle = `${c.effectiveCount} piese`;
    let continuous = false;
    let boundedHint = false;
    let speedRadPerSec = 1.6;

    if (c.role === 'drive') {
      label = c.hasMotor ? 'Motor principal' : 'Antrenare principală';
      const coupling = engagedByDrive.get(c.mode.id);
      if (coupling?.locked) {
        continuous = false;
        boundedHint = true;
        speedRadPerSec = 0;
        subtitle = 'Blocat (trepte conflictuale)';
      } else if (coupling && coupling.targets.length === 1) {
        const t = coupling.targets[0];
        const bMode = allModeById.get(t.branchModeId);
        modeId = t.branchModeId;
        const combined = new Set(c.memberIds);
        let bHasActuator = false;
        for (const m of bMode?.members ?? []) {
          combined.add(m.partId);
          if (hasActuatorPart.has(m.partId)) bHasActuator = true;
        }
        memberCount = combined.size;
        const bClosedLoop = compByMechId.get(t.branchModeId) ?? false;
        const hasEngagedActuator = c.hasActuator || c.isClosedLoop || bHasActuator || bClosedLoop;
        continuous = !hasEngagedActuator;
        boundedHint = hasEngagedActuator;
        const strokeRate = bMode ? computeModeStrokeRate(bMode, partById) : 0;
        speedRadPerSec =
          strokeRate > 1e-4
            ? Math.max(0.35, Math.min(14.0, 1.0 / strokeRate))
            : hasEngagedActuator
              ? 4.0
              : 2.6;
        subtitle =
          selectors.length > 0
            ? summarizeEngagedSelectors(selectors, selectorStates)
            : `${memberCount} piese · transmisie`;
      } else if (coupling && coupling.targets.length > 1) {
        const combined = new Set(c.memberIds);
        let maxDriveStroke = computeModeStrokeRate(c.mode, partById);
        for (const t of coupling.targets) {
          const bMode = allModeById.get(t.branchModeId);
          if (!bMode) continue;
          for (const m of bMode.members) combined.add(m.partId);
          const rate = computeModeStrokeRate(bMode, partById) * Math.abs(t.ratioToBranch);
          if (rate > maxDriveStroke) maxDriveStroke = rate;
        }
        memberCount = combined.size;
        continuous = false;
        boundedHint = true;
        speedRadPerSec =
          maxDriveStroke > 1e-4 ? Math.max(0.4, Math.min(14.0, 1.0 / maxDriveStroke)) : 4.5;
        subtitle =
          selectors.length > 0
            ? summarizeEngagedSelectors(selectors, selectorStates)
            : `${memberCount} piese · transmisie`;
      } else {
        const hasEngagedActuator = c.hasActuator || c.isClosedLoop;
        continuous = !hasEngagedActuator;
        boundedHint = hasEngagedActuator;
        const strokeRate = computeModeStrokeRate(c.mode, partById);
        speedRadPerSec =
          hasEngagedActuator && strokeRate > 1e-4
            ? Math.max(0.35, Math.min(14.0, 1.0 / strokeRate))
            : hasEngagedActuator
              ? 6.5
              : 2.6;
        subtitle =
          selectors.length > 0
            ? summarizeEngagedSelectors(selectors, selectorStates)
            : `${c.effectiveCount} piese · transmisie`;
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
      steerCounter++;
      label = steerCounter > 1 ? `Direcție #${steerCounter}` : 'Direcție';
      continuous = false;
      boundedHint = true;
      speedRadPerSec = 1.8;
    } else {
      mechCounter++;
      label = labelGenericMechanism(c, partById, mechCounter);
      continuous = !c.isClosedLoop && !c.hasActuator && c.activeGearIds.size === 0;
      boundedHint = !continuous;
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
    };
  });

  return {
    selectors,
    hasGearboxSlide,
    channels,
    ...(pairedTreads ? { pairedTreads } : {}),
    ...(Object.keys(selectorBranchModes).length > 0 ? { selectorBranchModes } : {}),
  };
}
