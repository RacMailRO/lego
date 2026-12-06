import fs from 'node:fs';
import path from 'node:path';
import type { PartInstance } from '../src/core/types';
import { getPartConnectors } from '../src/ldraw/connectorRegistry';
import { importMPDNode, preloadNodeProjectGeometries } from '../src/ldraw/nodeLDrawLoader';
import { getPartDefinition } from '../src/parts/library';
import { buildCollisionContext, findMotionLimits } from '../src/simulation/collision';
import { composePreviewPosesWithMeta, getAssemblyModes } from '../src/simulation/kinematicSolver';
import {
  computeMechanismDigest,
  formatBenchmarkComparison,
  shufflePartOrderAndIds,
  type BenchmarkSnapshot,
  type ModelBenchResult,
} from '../src/simulation/mechanismDigest';
import { analyzeSceneMobility } from '../src/simulation/sceneMobility';

const projectRoot = process.cwd();
const omrDir = path.join(projectRoot, 'public', 'ldraw', 'models', 'omr');

export const DEFAULT_SUITE = [
  '8081-1.mpd',
  '42006-1.mpd',
  '42022-1.mpd',
  '42232 - Koenigsegg Sadairs Spear.mpd',
  '8466-1.mpd',
  '42043-1_Flatbed-Trailer.mpd',
  '42054-1.mpd',
  '42055-1.mpd',
  '42056-1.mpd',
  '42082-1.mpd',
  '42083-1.mpd',
  '42096-1.mpd',
  '42100-1.mpd',
  '42115-1.mpd',
];

export const INVARIANCE_SET = new Set([
  '8081-1.mpd',
  '42006-1.mpd',
  '42232 - Koenigsegg Sadairs Spear.mpd',
]);

const LIMITS_SET = new Set([
  '8081-1.mpd',
  '42006-1.mpd',
  '42232 - Koenigsegg Sadairs Spear.mpd',
  '42056-1.mpd',
  '42096-1.mpd',
]);

interface CliOptions {
  only: string | null;
  savePath: string | null;
  comparePath: string | null;
  invariance: boolean;
  strictInvariance: boolean;
  limits: boolean;
  topUnmated: boolean;
}

function parseCli(argv: string[]): CliOptions {
  const opts: CliOptions = {
    only: null,
    savePath: null,
    comparePath: null,
    invariance: false,
    strictInvariance: false,
    limits: false,
    topUnmated: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--only' && i + 1 < argv.length) opts.only = argv[++i];
    else if (a === '--save' && i + 1 < argv.length) opts.savePath = path.resolve(argv[++i]);
    else if (a === '--compare' && i + 1 < argv.length) opts.comparePath = path.resolve(argv[++i]);
    else if (a === '--invariance') opts.invariance = true;
    else if (a === '--strict-invariance') {
      opts.invariance = true;
      opts.strictInvariance = true;
    } else if (a === '--limits') opts.limits = true;
    else if (a === '--top-unmated') opts.topUnmated = true;
  }
  return opts;
}

function cleanLdrawId(part: PartInstance): string {
  const def = getPartDefinition(part.partId);
  const raw = def?.geometrySpec.kind === 'ldraw' ? def.geometrySpec.ldrawId : part.partId;
  return raw.replace(/^ldraw-/i, '').replace(/__mirror_x$/i, '').replace(/\.dat$/i, '').toLowerCase();
}

export async function runSimBenchmark(argv: string[]): Promise<void> {
  const opts = parseCli(argv);
  let files = DEFAULT_SUITE.filter((f) => fs.existsSync(path.join(omrDir, f)));
  if (opts.only) {
    const q = opts.only.toLowerCase();
    const allOmr = fs
      .readdirSync(omrDir)
      .filter((f) => f.toLowerCase().endsWith('.mpd') && f.toLowerCase().includes(q));
    files = allOmr.length > 0 ? allOmr.slice(0, 20) : files.filter((f) => f.toLowerCase().includes(q));
  }

  console.log(`Running simulation benchmark on ${files.length} OMR model(s)...`);

  const results: ModelBenchResult[] = [];
  const unmatedStats = new Map<
    string,
    { ldrawId: string; name: string; count: number; hasConnectors: boolean; models: Set<string> }
  >();
  let invarianceFailures = 0;

  for (const file of files) {
    const fullPath = path.join(omrDir, file);
    const mpdText = fs.readFileSync(fullPath, 'utf8');

    const tImp0 = performance.now();
    const project = await importMPDNode(mpdText, path.basename(file, '.mpd'));
    const parts = project.scene.parts;
    await preloadNodeProjectGeometries(parts);
    const importMs = Math.round(performance.now() - tImp0);

    const report = analyzeSceneMobility(parts);
    const digest = computeMechanismDigest(parts, report);

    const entry: ModelBenchResult = {
      file,
      importMs,
      matesMs: Math.round(report.timings.mates * 10) / 10,
      solveMs: Math.round(report.timings.solve * 10) / 10,
      digest,
    };

    if (opts.topUnmated) {
      const matedIds = new Set<string>();
      for (const m of report.mates) {
        matedIds.add(m.partAId);
        matedIds.add(m.partBId);
      }
      for (const p of parts) {
        if (matedIds.has(p.id)) continue;
        const lid = cleanLdrawId(p);
        const hasConns = getPartConnectors(lid).length > 0;
        const cur = unmatedStats.get(lid);
        if (cur) {
          cur.count++;
          cur.models.add(file);
        } else {
          unmatedStats.set(lid, {
            ldrawId: lid,
            name: getPartDefinition(p.partId)?.name ?? p.name ?? lid,
            count: 1,
            hasConnectors: hasConns,
            models: new Set([file]),
          });
        }
      }
    }

    if (opts.invariance && INVARIANCE_SET.has(file)) {
      const shuffled = shufflePartOrderAndIds(parts, 4242);
      const repShuf = analyzeSceneMobility(shuffled);
      const digShuf = computeMechanismDigest(shuffled, repShuf);
      const ok = digShuf.digestHash === digest.digestHash;
      entry.invarianceOk = ok;
      if (!ok) {
        invarianceFailures++;
        console.warn(
          `[INVARIANCE MISMATCH] ${file}: orig=${digest.digestHash} (bodies=${digest.bodyCount}, dof=${digest.dof}, mates=${digest.mateCount}) vs shuf=${digShuf.digestHash} (bodies=${digShuf.bodyCount}, dof=${digShuf.dof}, mates=${digShuf.mateCount})`
        );
      }
    }

    if (opts.limits && LIMITS_SET.has(file)) {
      const tCol0 = performance.now();
      const ctx = buildCollisionContext(parts, report.mates, { checkRestOverlaps: false });
      const collisionBuildMs = Math.round(performance.now() - tCol0);

      const rest = new Map(
        parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }])
      );
      const modes = report.analysis.assemblies
        .flatMap(getAssemblyModes)
        .filter((m) => m.members.length > 0)
        .sort((a, b) => b.members.length - a.members.length)
        .slice(0, 6);

      const tLim0 = performance.now();
      let totalTravelDeg = 0;
      for (const mode of modes) {
        const movedIds = new Set(mode.members.map((m) => m.partId));
        const stationaryIds = new Set(parts.filter((p) => !movedIds.has(p.id)).map((p) => p.id));
        let lastFeasible = true;
        const evalMode = (rad: number) => {
          const res = composePreviewPosesWithMeta(report.analysis, rest, { [mode.id]: rad });
          lastFeasible = res.feasible;
          return res.updates.filter((u) => movedIds.has(u.id));
        };
        const lim = findMotionLimits(
          evalMode,
          parts,
          ctx,
          stationaryIds,
          Math.PI,
          () => lastFeasible
        );
        const spanDeg = ((lim.maxRad - lim.minRad) * 180) / Math.PI;
        totalTravelDeg += Math.min(360, Math.round(spanDeg * 10) / 10);
      }
      const limitScanMs = Math.round(performance.now() - tLim0);
      entry.collisionBuildMs = collisionBuildMs;
      entry.limitScanMs = limitScanMs;
      entry.scannedModes = modes.length;
      entry.totalTravelDeg = Math.round(totalTravelDeg * 10) / 10;
    }

    results.push(entry);
  }

  console.log('\n| Model | Parts | Mates | Unmated | Bodies | Orphans | Oversized | DOF (Pass) | Asm (1p) | MatesMs | SolveMs | Hash |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: | --- |');
  for (const r of results) {
    const d = r.digest;
    const limExtra =
      r.totalTravelDeg !== undefined
        ? ` | limits: ${r.totalTravelDeg}° in ${r.limitScanMs}ms (colBuild ${r.collisionBuildMs}ms)`
        : '';
    const invExtra =
      r.invarianceOk !== undefined ? ` | inv=${r.invarianceOk ? 'OK' : 'FAIL'}` : '';
    console.log(
      `| ${r.file} | ${d.partCount} | ${d.mateCount} | ${d.unmatedCount} | ${d.bodyCount} | ${d.orphanCount} | ${d.oversizedWarnings} | ${d.dof} (${d.passiveDof}) | ${d.assemblyCount} (${d.singlePartAssemblies}) | ${r.matesMs} | ${r.solveMs} | ${d.digestHash}${limExtra}${invExtra} |`
    );
  }

  if (opts.topUnmated && unmatedStats.size > 0) {
    console.log('\nTop 25 recurring unmated parts across suite:');
    console.log('| LDraw ID | Instances | Models | HasConns | Name |');
    console.log('| --- | ---: | ---: | --- | --- |');
    const top = [...unmatedStats.values()]
      .sort((a, b) => b.count - a.count || b.models.size - a.models.size)
      .slice(0, 25);
    for (const u of top) {
      console.log(
        `| ${u.ldrawId} | ${u.count} | ${u.models.size} | ${u.hasConnectors ? 'yes' : 'no'} | ${u.name} |`
      );
    }
  }

  const snapshot: BenchmarkSnapshot = {
    createdAt: new Date().toISOString(),
    models: results,
  };

  if (opts.comparePath && fs.existsSync(opts.comparePath)) {
    const prev = JSON.parse(fs.readFileSync(opts.comparePath, 'utf8')) as BenchmarkSnapshot;
    console.log(`\nDelta vs ${path.basename(opts.comparePath)}:`);
    console.log(formatBenchmarkComparison(prev, snapshot));
  }

  if (opts.savePath) {
    fs.mkdirSync(path.dirname(opts.savePath), { recursive: true });
    fs.writeFileSync(opts.savePath, JSON.stringify(snapshot, null, 2));
    console.log(`\nSaved snapshot to ${opts.savePath}`);
  }

  if (opts.strictInvariance && invarianceFailures > 0) {
    throw new Error(`${invarianceFailures} model(s) failed UUID/order invariance`);
  }
}
