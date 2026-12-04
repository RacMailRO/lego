import type { PartInstance } from '../core/types';
import type { SceneMobilityReport } from './sceneMobility';

export interface AssemblyDigestSummary {
  parts: number;
  dof: number;
  kind: string;
}

export interface MechanismDigest {
  partCount: number;
  mateCount: number;
  matedPartCount: number;
  unmatedCount: number;
  bodyCount: number;
  largestBodyParts: number;
  orphanCount: number;
  warningCount: number;
  oversizedWarnings: number;
  dof: number;
  passiveDof: number;
  assemblyCount: number;
  singlePartAssemblies: number;
  topAssemblies: AssemblyDigestSummary[];
  digestHash: string;
}

export interface ModelBenchResult {
  file: string;
  importMs: number;
  matesMs: number;
  solveMs: number;
  digest: MechanismDigest;
  collisionBuildMs?: number;
  limitScanMs?: number;
  scannedModes?: number;
  totalTravelDeg?: number;
  invarianceOk?: boolean;
}

export interface BenchmarkSnapshot {
  createdAt: string;
  models: ModelBenchResult[];
}

function fnv1aHex(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic UUID- and array-order-independent digest of a mobility run.
 */
export function computeMechanismDigest(
  parts: PartInstance[],
  report: SceneMobilityReport
): MechanismDigest {
  const partCount = parts.length;
  const mateCount = report.mates.length;
  const matedIds = new Set<string>();
  for (const m of report.mates) {
    matedIds.add(m.partAId);
    matedIds.add(m.partBId);
  }
  const matedPartCount = matedIds.size;
  const unmatedCount = Math.max(0, partCount - matedPartCount);

  const bodies = report.mobility.bodies;
  const bodyCount = bodies.length;
  let largestBodyParts = 0;
  let largestBodyIdx = -1;
  for (let i = 0; i < bodies.length; i++) {
    if (bodies[i].length > largestBodyParts) {
      largestBodyParts = bodies[i].length;
      largestBodyIdx = i;
    }
  }

  let orphanCount = 0;
  for (let i = 0; i < bodies.length; i++) {
    const b = bodies[i];
    if (b.length !== 1 || i === largestBodyIdx) continue;
    if (!matedIds.has(b[0]) && !report.analysis.movableIds.has(b[0])) orphanCount++;
  }

  const warningCount = report.mobility.warnings.length;
  const oversizedWarnings = report.mobility.warnings.filter((w) => /prea mare/i.test(w)).length;
  const dof = report.mobility.dof;
  const passiveDof = report.mobility.passiveDof;
  const assemblyCount = report.analysis.assemblies.length;
  const singlePartAssemblies = report.analysis.assemblies.filter((a) => a.partIds.length === 1).length;

  const sortedAssemblies: AssemblyDigestSummary[] = report.analysis.assemblies
    .map((a) => ({ parts: a.partIds.length, dof: a.dof ?? 1, kind: a.kind }))
    .sort((a, b) => b.parts - a.parts || b.dof - a.dof || a.kind.localeCompare(b.kind));

  const topAssemblies = sortedAssemblies.slice(0, 5);
  const bodySizes = bodies.map((b) => b.length).sort((a, b) => b - a);

  const canonical = JSON.stringify({
    partCount,
    mateCount,
    matedPartCount,
    bodyCount,
    largestBodyParts,
    orphanCount,
    warningCount,
    oversizedWarnings,
    dof,
    passiveDof,
    assemblyCount,
    singlePartAssemblies,
    bodySizes,
    sortedAssemblies,
  });

  return {
    partCount,
    mateCount,
    matedPartCount,
    unmatedCount,
    bodyCount,
    largestBodyParts,
    orphanCount,
    warningCount,
    oversizedWarnings,
    dof,
    passiveDof,
    assemblyCount,
    singlePartAssemblies,
    topAssemblies,
    digestHash: fnv1aHex(canonical),
  };
}

/**
 * Produces an independent scene copy with shuffled part order and fresh deterministic IDs
 * so callers can assert order- and UUID-invariance of mate detection and mobility analysis.
 */
export function shufflePartOrderAndIds(parts: PartInstance[], seed = 1337): PartInstance[] {
  const rand = mulberry32(seed);
  const copy = parts.map((p) => ({
    ...p,
    position: [...p.position] as PartInstance['position'],
    quaternion: [...p.quaternion] as PartInstance['quaternion'],
    lockedAxes: { ...p.lockedAxes },
    ...(p.scale ? { scale: [...p.scale] as PartInstance['scale'] } : {}),
    ...(p.mechanical ? { mechanical: { ...p.mechanical } } : {}),
  }));
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.map((p, idx) => ({
    ...p,
    id: `shuf-${seed}-${idx}`,
  }));
}

function fmtDelta(n: number, suffix = '', lowerIsBetter = false): string {
  if (n === 0) return '0' + suffix;
  const sign = n > 0 ? '+' : '';
  void lowerIsBetter;
  return `${sign}${Math.round(n * 10) / 10}${suffix}`;
}

/**
 * Formats a concise markdown comparison table showing deltas from `prev` to `curr`.
 */
export function formatBenchmarkComparison(
  prev: BenchmarkSnapshot,
  curr: BenchmarkSnapshot
): string {
  const prevByFile = new Map(prev.models.map((m) => [m.file, m]));
  const lines: string[] = [
    '| Model | Parts | ΔMates | ΔOrphans | ΔOversized | ΔDOF | Δ1pAsm | ΔSolveMs | ΔTravelDeg | ΔLimitMs |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];

  for (const m of curr.models) {
    const p = prevByFile.get(m.file);
    if (!p) {
      lines.push(
        `| ${m.file} | ${m.digest.partCount} | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a |`
      );
      continue;
    }
    const dMates = m.digest.mateCount - p.digest.mateCount;
    const dOrphans = m.digest.orphanCount - p.digest.orphanCount;
    const dOver = m.digest.oversizedWarnings - p.digest.oversizedWarnings;
    const dDof = m.digest.dof - p.digest.dof;
    const d1p = m.digest.singlePartAssemblies - p.digest.singlePartAssemblies;
    const dSolve = m.solveMs - p.solveMs;
    const dTravel =
      m.totalTravelDeg !== undefined && p.totalTravelDeg !== undefined
        ? fmtDelta(m.totalTravelDeg - p.totalTravelDeg, '°')
        : '-';
    const dLim =
      m.limitScanMs !== undefined && p.limitScanMs !== undefined
        ? fmtDelta(m.limitScanMs - p.limitScanMs, 'ms')
        : '-';
    lines.push(
      `| ${m.file} | ${m.digest.partCount} | ${fmtDelta(dMates)} | ${fmtDelta(dOrphans)} | ${fmtDelta(dOver)} | ${fmtDelta(dDof)} | ${fmtDelta(d1p)} | ${fmtDelta(dSolve, 'ms')} | ${dTravel} | ${dLim} |`
    );
  }
  return lines.join('\n');
}
