import type { PartInstance, Vec3 } from '../core/types';
import { getAssemblyModes } from './kinematicSolver';
import type { AssemblyMember, AssemblyMode, GearboxSelectorSpec, MechanismAnalysis } from './mechanismGraph';
import { getPartLocalConnectors } from './sceneMates';
import { grooveOffsetAt } from './shiftDrums';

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
 * Every mechanism the engaged rings tie to `modeId`, through any number of shafts in a row (a
 * multi-stage gearbox: input, layshaft, output), with how far each turns per radian of `modeId`.
 * Null when two engaged paths demand different turns of one shaft: the box is locked.
 */
export function engagedDriveTrain(
  table: GearboxCouplingTable,
  selectorStates: Record<string, -1 | 0 | 1>,
  modeId: string
): Map<string, number> | null {
  const turn = new Map<string, number>([[modeId, 1]]);
  const queue = [modeId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const f = turn.get(cur)!;
    const edges: Array<[string, number, GearboxBranchLink]> = [
      ...(table.byDriveMode.get(cur) ?? []).map((l): [string, number, GearboxBranchLink] => [l.branchModeId, l.ratioToBranch, l]),
      ...(table.byBranchMode.get(cur) ?? []).map((l): [string, number, GearboxBranchLink] => [l.driveModeId, 1 / l.ratioToBranch, l]),
    ];
    for (const [other, ratio, link] of edges) {
      if ((selectorStates[link.selectorId] ?? 0) !== link.side) continue;
      const next = f * ratio;
      const seen = turn.get(other);
      if (seen === undefined) {
        turn.set(other, next);
        queue.push(other);
      } else if (Math.abs(seen - next) > 1e-3 * Math.max(1, Math.abs(next))) {
        return null;
      }
    }
  }
  return turn;
}

/** How far a changeover drum has slid a ring from where it was built, along the ring's slide axis (studs). */
export function drumRingTravel(sel: GearboxSelectorSpec, modeValue: number): number {
  const drum = sel.drum;
  if (!drum) return 0;
  const turn = modeValue * (drum.modeAxisSign ?? 1);
  const offset = grooveOffsetAt({ samples: drum.samples }, drum.followerAngle - turn) - drum.restOffset;
  return offset * dot3(drum.axis, sel.slideAxis);
}

/**
 * The gear a ring is in when the drum or lever that shifts it stands at `values`: the side its
 * travel from the built position is nearer to. Undefined for a ring shifted only by hand.
 */
export function drivenSelectorState(
  sel: GearboxSelectorSpec,
  values: Record<string, number>
): -1 | 0 | 1 | undefined {
  let steps: number;
  if (sel.drum?.modeId) {
    steps = drumRingTravel(sel, values[sel.drum.modeId] ?? 0) / sel.shiftDistance;
  } else if (sel.catchCluster?.modeId && Math.abs(sel.catchCluster.angleForPosShift) > 1e-6) {
    const stepRad = sel.catchCluster.angleForPosShift / (sel.catchCluster.modeAxisSign ?? 1);
    steps = (values[sel.catchCluster.modeId] ?? 0) / stepRad;
  } else {
    return undefined;
  }
  const minAbs = sel.negGearPartId ? -1 : 0;
  const maxAbs = sel.posGearPartId ? 1 : 0;
  return Math.max(minAbs, Math.min(maxAbs, (sel.restState ?? 0) + Math.round(steps))) as -1 | 0 | 1;
}

/**
 * Selector states after rings move towards `wanted`. Leaving a gear always succeeds; a ring's dogs
 * enter a gear only if it turns as the rest of the engaged train demands, so a ring reaching a
 * gear while another one still holds its shaft at another speed waits in neutral until that one
 * lets go (a shift passes through neutral, never through a locked train).
 */
export function engageSelectors(
  table: GearboxCouplingTable,
  states: Record<string, -1 | 0 | 1>,
  wanted: Record<string, -1 | 0 | 1>
): Record<string, -1 | 0 | 1> {
  const next = { ...states };
  const entering: Array<[string, -1 | 1]> = [];
  for (const [id, st] of Object.entries(wanted)) {
    if (st === (states[id] ?? 0)) continue;
    next[id] = 0;
    if (st !== 0) entering.push([id, st]);
  }
  for (const [id, st] of entering) {
    next[id] = st;
    const link = table.bySelectorSide.get(`${id}:${st}`);
    if (link && !engagedDriveTrain(table, next, link.driveModeId)) next[id] = 0;
  }
  return next;
}

/**
 * The positions a sequential shifter rests in. Over one turn of a drum mechanism, the middle of
 * every stretch where each groove dwells (its ring stands still) and every ring stays in one
 * gear; mode values in [0, period), in drum order from the one the model was built in. One drum
 * mechanism is one shift input for all the rings it drives.
 */
export function shiftDetents(
  selectors: GearboxSelectorSpec[],
  modeId: string
): { period: number; values: number[] } | null {
  const driven = selectors.filter((s) => s.drum?.modeId === modeId);
  if (driven.length === 0) return null;
  const period = (2 * Math.PI) / Math.abs(driven[0].drum!.modeAxisSign ?? 1);
  const n = 720;
  const dv = period / 360;
  const keyAt: Array<string | null> = [];
  for (let i = 0; i < n; i++) {
    const v = (i / n) * period;
    const settled = driven.every(
      (s) => Math.abs(drumRingTravel(s, v + dv) - drumRingTravel(s, v - dv)) < 0.02
    );
    keyAt.push(settled ? driven.map((s) => drivenSelectorState(s, { [modeId]: v })).join(',') : null);
  }
  // Stretches of one settled state, joined across the end of the turn
  const runs: Array<{ start: number; len: number; key: string }> = [];
  for (let i = 0; i < n; i++) {
    const k = keyAt[i];
    if (k === null) continue;
    const last = runs[runs.length - 1];
    if (last && last.key === k && last.start + last.len === i) last.len++;
    else runs.push({ start: i, len: 1, key: k });
  }
  if (runs.length > 1) {
    const first = runs[0];
    const last = runs[runs.length - 1];
    if (first.start === 0 && last.start + last.len === n && first.key === last.key) {
      first.start = last.start - n;
      first.len += last.len;
      runs.pop();
    }
  }
  // A drum's rest positions are cut alike: a dwell under half as long as the typical one is a
  // pass-through between two of them (or a groove ripple), not a gear
  const lens = runs.map((r) => r.len).sort((x, y) => x - y);
  const minLen = Math.max(Math.ceil((3 / 360) * n), (lens[Math.floor(lens.length / 2)] ?? 0) / 2);
  const values = runs
    .filter((r) => r.len >= minLen)
    .map((r) => ((((r.start + (r.len - 1) / 2) / n) * period) % period + period) % period)
    .sort((a, b) => a - b);
  // Number the rest positions from the one the model was built in
  const gap = (v: number) => Math.min(v, period - v);
  const first = values.reduce((best, v, i) => (gap(v) < gap(values[best]) ? i : best), 0);
  return { period, values: [...values.slice(first), ...values.slice(0, first)] };
}
