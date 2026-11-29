import type { PartInstance, Vec3 } from '../core/types';
import { getAssemblyModes } from './kinematicSolver';
import type { AssemblyMember, AssemblyMode, MechanismAnalysis } from './mechanismGraph';
import { getPartLocalConnectors } from './sceneMates';

export interface GearboxBranchLink {
  selectorId: string;
  side: -1 | 1;
  ringPartId: string;
  gearPartId: string;
  driveModeId: string;
  branchModeId: string;
  ratioToBranch: number;
  label: string;
}

export interface GearboxCouplingTable {
  byDriveMode: Map<string, GearboxBranchLink[]>;
  byBranchMode: Map<string, GearboxBranchLink[]>;
  bySelectorSide: Map<string, GearboxBranchLink>;
  catchBySelectorId: Map<
    string,
    { modeId: string; stepRad: number; minAbs: -1 | 0; maxAbs: 0 | 1 }
  >;
}

export interface ResolvedDriveCoupling {
  driveModeId: string;
  locked: boolean;
  targets: GearboxBranchLink[];
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function normalizeVec3(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  return len > 1e-12 ? [v[0] / len, v[1] / len, v[2] / len] : [1, 0, 0];
}

/**
 * Computes maximum linear stroke rate (studs per mode radian) generically across pure
 * translating members and rotating lead-screw members.
 */
export function computeModeStrokeRate(
  mode: AssemblyMode,
  partById: Map<string, PartInstance>
): number {
  let maxRate = 0;
  for (const m of mode.members) {
    if (m.mode === 'translate') {
      const r = Math.abs(m.ratio);
      if (r > maxRate) maxRate = r;
      continue;
    }
    const part = partById.get(m.partId);
    if (!part) continue;
    const screw = getPartLocalConnectors(part).find((c) => c.kind === 'lead_screw');
    if (screw) {
      const rate = Math.abs(m.ratio) * (screw.leadPitch ?? 0.0625);
      if (rate > maxRate) maxRate = rate;
    }
  }
  return maxRate;
}

/**
 * Maps each gearbox selector's drive ring rotation mode to its `-1` / `+1` coaxial clutch-gear
 * branch modes in the neutral rest topology so selectors can engage/disengage cleanly without
 * rebuilding the preview session or losing actuator positions.
 */
export function buildGearboxCouplingTable(analysis: MechanismAnalysis): GearboxCouplingTable {
  const byDriveMode = new Map<string, GearboxBranchLink[]>();
  const byBranchMode = new Map<string, GearboxBranchLink[]>();
  const bySelectorSide = new Map<string, GearboxBranchLink>();
  const catchBySelectorId = new Map<
    string,
    { modeId: string; stepRad: number; minAbs: -1 | 0; maxAbs: 0 | 1 }
  >();

  const selectors = analysis.gearboxSelectors ?? [];
  if (selectors.length === 0) {
    return { byDriveMode, byBranchMode, bySelectorSide, catchBySelectorId };
  }

  const allModes = analysis.assemblies.flatMap(getAssemblyModes);

  const pickCoaxialMode = (
    partId: string,
    slideAxis: Vec3
  ): { mode: AssemblyMode; member: AssemblyMember; axisDot: number } | null => {
    const normSlide = normalizeVec3(slideAxis);
    let best: { mode: AssemblyMode; member: AssemblyMember; axisDot: number } | null = null;
    for (const mode of allModes) {
      for (const member of mode.members) {
        if (member.partId !== partId || member.mode !== 'rotate') continue;
        if (Math.abs(member.ratio) <= 1e-4) continue;
        const d = dot3(normalizeVec3(member.axis), normSlide);
        if (Math.abs(d) <= 0.9) continue;
        if (!best || mode.members.length < best.mode.members.length) {
          best = { mode, member, axisDot: d };
        }
      }
    }
    return best;
  };

  for (const sel of selectors) {
    if (sel.catchCluster?.modeId && Math.abs(sel.catchCluster.angleForPosShift) > 1e-6) {
      catchBySelectorId.set(sel.id, {
        modeId: sel.catchCluster.modeId,
        stepRad: sel.catchCluster.angleForPosShift / (sel.catchCluster.modeAxisSign ?? 1),
        minAbs: sel.negGearPartId ? -1 : 0,
        maxAbs: sel.posGearPartId ? 1 : 0,
      });
    }

    const driveMatch = pickCoaxialMode(sel.ringPartId, sel.slideAxis);
    if (!driveMatch) continue;
    const ringOmega = driveMatch.member.ratio * driveMatch.axisDot;

    const sides: Array<{ side: -1 | 1; gearId?: string; label: string }> = [
      { side: -1, gearId: sel.negGearPartId, label: sel.negLabel ?? 'Cuplat (-)' },
      { side: 1, gearId: sel.posGearPartId, label: sel.posLabel ?? 'Cuplat (+)' },
    ];

    for (const s of sides) {
      if (!s.gearId) continue;
      const branchMatch = pickCoaxialMode(s.gearId, sel.slideAxis);
      if (!branchMatch || branchMatch.mode.id === driveMatch.mode.id) continue;
      const gearOmega = branchMatch.member.ratio * branchMatch.axisDot;
      if (Math.abs(gearOmega) < 1e-6) continue;

      const link: GearboxBranchLink = {
        selectorId: sel.id,
        side: s.side,
        ringPartId: sel.ringPartId,
        gearPartId: s.gearId,
        driveModeId: driveMatch.mode.id,
        branchModeId: branchMatch.mode.id,
        ratioToBranch: ringOmega / gearOmega,
        label: s.label,
      };

      const dList = byDriveMode.get(link.driveModeId) ?? [];
      dList.push(link);
      byDriveMode.set(link.driveModeId, dList);

      const bList = byBranchMode.get(link.branchModeId) ?? [];
      bList.push(link);
      byBranchMode.set(link.branchModeId, bList);

      bySelectorSide.set(`${sel.id}:${s.side}`, link);
    }
  }

  return { byDriveMode, byBranchMode, bySelectorSide, catchBySelectorId };
}

/**
 * Evaluates active gearbox couplings for the current selector states, detecting lockups when two
 * engaged paths impose conflicting ratios on the same branch mechanism.
 */
export function resolveEngagedGearboxCouplings(
  table: GearboxCouplingTable,
  selectorStates: Record<string, -1 | 0 | 1>
): Map<string, ResolvedDriveCoupling> {
  const result = new Map<string, ResolvedDriveCoupling>();

  for (const [driveModeId, links] of table.byDriveMode) {
    const active = links.filter((l) => (selectorStates[l.selectorId] ?? 0) === l.side);
    if (active.length === 0) continue;

    let locked = false;
    const seenRatioByBranch = new Map<string, number>();
    const targets: GearboxBranchLink[] = [];

    for (const link of active) {
      const prevRatio = seenRatioByBranch.get(link.branchModeId);
      if (prevRatio !== undefined) {
        if (Math.abs(prevRatio - link.ratioToBranch) > 1e-3) {
          locked = true;
          break;
        }
        continue;
      }
      seenRatioByBranch.set(link.branchModeId, link.ratioToBranch);
      targets.push(link);
    }

    result.set(driveModeId, {
      driveModeId,
      locked,
      targets: locked ? [] : targets,
    });
  }

  return result;
}
