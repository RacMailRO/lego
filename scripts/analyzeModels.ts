/**
 * Read-only batch analysis across all LDraw .mpd models in modele/ using the
 * headless Technic Studio 3D engine (nodeLDrawLoader + mateDetector + sceneMobility).
 *
 * Usage (from c:\temp\ai\lego):
 *   npx vite-node scripts/analyzeModels.ts --only 9392-1_Buggy
 *   npx vite-node scripts/analyzeModels.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PartInstance } from '../src/core/types';
import { importMPDNode } from '../src/ldraw/nodeLDrawLoader';
import { getPartDefinition } from '../src/parts/library';
import { buildCollisionContext } from '../src/simulation/collision';
import type { Mate } from '../src/simulation/mateDetector';
import { getPartLocalConnectors } from '../src/simulation/sceneMates';
import { analyzeSceneMobility } from '../src/simulation/sceneMobility';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultModeleDir = path.join(projectRoot, 'modele');
const defaultOutDir = path.resolve(projectRoot, '..', 'lego pdf2mpd', 'workspace', 'model_analysis');

interface CliArgs {
  only: string | null;
  limit: number | null;
  outDir: string;
  tracesMaxParts: number;
  withCollisions: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    only: null,
    limit: null,
    outDir: defaultOutDir,
    tracesMaxParts: 260,
    withCollisions: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--only' && i + 1 < argv.length) {
      args.only = argv[++i];
    } else if (a === '--limit' && i + 1 < argv.length) {
      args.limit = Math.max(1, parseInt(argv[++i], 10) || 1);
    } else if (a === '--out' && i + 1 < argv.length) {
      args.outDir = path.resolve(argv[++i]);
    } else if (a === '--traces-max-parts' && i + 1 < argv.length) {
      args.tracesMaxParts = Math.max(1, parseInt(argv[++i], 10) || 260);
    } else if (a === '--with-collisions') {
      args.withCollisions = true;
    }
  }
  return args;
}

/**
 * Mirrors parseMPDText's recursive submodel expansion in src/ldraw/mpdImporter.ts
 * while tracking `0 STEP` directives so every emitted placement gets a 0-based `stepIndex`.
 */
function extractPlacementSteps(mpdText: string): {
  placementStepIndices: number[];
  stepCount: number;
  rawStepDirectives: number;
} {
  const lines = mpdText.split(/\r?\n/);
  const submodels = new Map<string, string[]>();
  let mainModelName: string | null = null;
  let currentFile = '__MAIN__';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const fileMatch = line.match(/^0\s+FILE\s+(.+)$/i);
    if (fileMatch) {
      currentFile = fileMatch[1].trim().toLowerCase();
      if (!mainModelName) mainModelName = currentFile;
      if (!submodels.has(currentFile)) submodels.set(currentFile, []);
      continue;
    }
    if (/^0\s+NOFILE/i.test(line)) {
      continue;
    }
    if (!submodels.has(currentFile)) submodels.set(currentFile, []);
    submodels.get(currentFile)!.push(line);
  }

  const rootKey = mainModelName ?? '__MAIN__';
  const placementStepIndices: number[] = [];
  let currentStep = 0;
  let stepHasParts = false;
  let rawStepDirectives = 0;

  function expand(modelKey: string, depth = 0): void {
    if (depth > 16) return;
    const modelLines = submodels.get(modelKey);
    if (!modelLines) return;

    for (const line of modelLines) {
      if (/^0\s+STEP\b/i.test(line)) {
        rawStepDirectives++;
        if (stepHasParts) {
          currentStep++;
          stepHasParts = false;
        }
        continue;
      }
      if (!line.startsWith('1 ')) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 15) continue;

      const refName = parts.slice(14).join(' ').trim().replace(/\\/g, '/');
      const refLower = refName.toLowerCase();
      if (submodels.has(refLower) && !refLower.endsWith('.dat')) {
        expand(refLower, depth + 1);
      } else {
        placementStepIndices.push(currentStep);
        stepHasParts = true;
      }
    }
  }

  expand(rootKey);
  const stepCount = currentStep + (stepHasParts ? 1 : 0);
  return { placementStepIndices, stepCount, rawStepDirectives };
}

function cleanLdrawId(part: PartInstance): string {
  const def = getPartDefinition(part.partId);
  let raw = def?.geometrySpec.kind === 'ldraw' ? def.geometrySpec.ldrawId : part.partId;
  raw = raw.replace(/^ldraw-/i, '').replace(/__mirror_x$/i, '').replace(/\.dat$/i, '');
  return raw.toLowerCase();
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

interface PartFreq {
  ldrawId: string;
  instanceCount: number;
  models: Set<string>;
}

interface PriorAcc {
  partA: string;
  kindA: string;
  partB: string;
  kindB: string;
  joint: string;
  count: number;
  models: Set<string>;
}

async function main(): Promise<void> {
  const cli = parseArgs(process.argv.slice(2));
  const tracesDir = path.join(cli.outDir, 'assembly_traces');
  fs.mkdirSync(cli.outDir, { recursive: true });
  fs.mkdirSync(tracesDir, { recursive: true });

  let files = fs
    .readdirSync(defaultModeleDir)
    .filter((f) => f.toLowerCase().endsWith('.mpd'))
    .sort((a, b) => a.localeCompare(b));

  if (cli.only) {
    const q = cli.only.toLowerCase();
    files = files.filter((f) => f.toLowerCase().includes(q));
  }
  if (cli.limit !== null) {
    files = files.slice(0, cli.limit);
  }

  console.log(`Analyzing ${files.length} model(s) from ${defaultModeleDir}`);
  console.log(`Output directory: ${cli.outDir}`);

  const reports: Array<Record<string, unknown>> = [];
  const errors: Array<{ file: string; error: string }> = [];
  const mechanismsCatalog: Array<Record<string, unknown>> = [];

  const withoutConnectorsAcc = new Map<string, PartFreq>();
  const unmatedWithConnectorsAcc = new Map<string, PartFreq>();
  const priorsAcc = new Map<string, PriorAcc>();
  const globalMatesByJoint = new Map<string, number>();

  let totalPartInstances = 0;
  let totalPartsWithConnectors = 0;
  let totalMatedParts = 0;
  let totalMates = 0;
  let totalMateWarnings = 0;
  let totalChainLoops = 0;
  let totalSliderCranks = 0;
  let totalGearboxSelectors = 0;
  let modelsWithSteps = 0;
  let tracesWritten = 0;

  const tBatch0 = performance.now();

  for (let idx = 0; idx < files.length; idx++) {
    const file = files[idx];
    const fullPath = path.join(defaultModeleDir, file);
    try {
      const mpdText = fs.readFileSync(fullPath, 'utf8');
      const stepInfo = extractPlacementSteps(mpdText);

      const tImport0 = performance.now();
      const project = await importMPDNode(mpdText, path.basename(file, '.mpd'));
      const importMs = Math.round(performance.now() - tImport0);

      const parts = project.scene.parts;
      if (stepInfo.placementStepIndices.length !== parts.length) {
        throw new Error(
          `Step alignment mismatch: ${stepInfo.placementStepIndices.length} placements vs ${parts.length} parts`
        );
      }

      const mob = analyzeSceneMobility(parts);
      const mates: Mate[] = mob.mates;

      const partById = new Map<string, PartInstance>();
      const ldrawByPartId = new Map<string, string>();
      const stepByPartId = new Map<string, number>();
      const connectorKindMap = new Map<string, string>();
      const uniqueTypes = new Set<string>();

      let partsWithConnectors = 0;
      let partsWithoutConnectors = 0;

      const matedPartIds = new Set<string>();
      for (const m of mates) {
        matedPartIds.add(m.partAId);
        matedPartIds.add(m.partBId);
      }

      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        const lid = cleanLdrawId(p);
        partById.set(p.id, p);
        ldrawByPartId.set(p.id, lid);
        stepByPartId.set(p.id, stepInfo.placementStepIndices[i]);
        uniqueTypes.add(lid);

        const conns = getPartLocalConnectors(p);
        for (const c of conns) {
          connectorKindMap.set(`${p.id}\0${c.id}`, c.kind);
        }

        if (conns.length > 0) {
          partsWithConnectors++;
          if (!matedPartIds.has(p.id)) {
            let rec = unmatedWithConnectorsAcc.get(lid);
            if (!rec) {
              rec = { ldrawId: lid, instanceCount: 0, models: new Set() };
              unmatedWithConnectorsAcc.set(lid, rec);
            }
            rec.instanceCount++;
            rec.models.add(file);
          }
        } else {
          partsWithoutConnectors++;
          let rec = withoutConnectorsAcc.get(lid);
          if (!rec) {
            rec = { ldrawId: lid, instanceCount: 0, models: new Set() };
            withoutConnectorsAcc.set(lid, rec);
          }
          rec.instanceCount++;
          rec.models.add(file);
        }
      }

      const matesByJoint: Record<string, number> = {};
      for (const m of mates) {
        matesByJoint[m.joint] = (matesByJoint[m.joint] ?? 0) + 1;
        globalMatesByJoint.set(m.joint, (globalMatesByJoint.get(m.joint) ?? 0) + 1);

        let pA = ldrawByPartId.get(m.partAId) ?? 'unknown';
        let kA = connectorKindMap.get(`${m.partAId}\0${m.connectorAId}`) ?? 'unknown';
        let pB = ldrawByPartId.get(m.partBId) ?? 'unknown';
        let kB = connectorKindMap.get(`${m.partBId}\0${m.connectorBId}`) ?? 'unknown';

        // Canonicalize symmetric gear pairs so A<->B counts merge
        if (m.joint === 'gear' && (pA > pB || (pA === pB && kA > kB))) {
          [pA, pB] = [pB, pA];
          [kA, kB] = [kB, kA];
        }

        const key = `${pA}|${kA}|${pB}|${kB}|${m.joint}`;
        let pr = priorsAcc.get(key);
        if (!pr) {
          pr = { partA: pA, kindA: kA, partB: pB, kindB: kB, joint: m.joint, count: 0, models: new Set() };
          priorsAcc.set(key, pr);
        }
        pr.count++;
        pr.models.add(file);
      }

      const matedCount = matedPartIds.size;
      const unmatedCount = parts.length - matedCount;
      const connPct = parts.length > 0 ? round2((partsWithConnectors / parts.length) * 100) : 0;
      const matePct = parts.length > 0 ? round2((matedCount / parts.length) * 100) : 0;
      const hasSteps = stepInfo.rawStepDirectives > 0 && stepInfo.stepCount >= 2;
      if (hasSteps) modelsWithSteps++;

      const chainLoopCount = mob.analysis.chainLoops?.length ?? 0;
      const sliderCrankCount = mob.analysis.sliderCranks?.length ?? 0;
      const gearboxSelectorCount = mob.analysis.gearboxSelectors?.length ?? 0;

      totalPartInstances += parts.length;
      totalPartsWithConnectors += partsWithConnectors;
      totalMatedParts += matedCount;
      totalMates += mates.length;
      totalMateWarnings += mob.mateWarnings.length;
      totalChainLoops += chainLoopCount;
      totalSliderCranks += sliderCrankCount;
      totalGearboxSelectors += gearboxSelectorCount;

      const wantTrace = stepInfo.stepCount >= 5 && parts.length <= cli.tracesMaxParts;
      let restOverlapCount: number | null = null;
      if (cli.withCollisions || wantTrace) {
        const colCtx = buildCollisionContext(parts, mates, { checkRestOverlaps: true });
        restOverlapCount = colCtx.restOverlaps.size;
      }

      // Mechanism catalog entries (assemblies with >=1 DOF and >=3 parts)
      const chainPartSets = (mob.analysis.chainLoops ?? []).map((cl) => new Set(cl.links.map((l) => l.partId)));
      const crankPartSets = (mob.analysis.sliderCranks ?? []).map(
        (sc) => new Set([sc.rodPartId, sc.pistonPartId, ...(sc.crankPartId ? [sc.crankPartId] : [])])
      );
      const selectorPartSets = (mob.analysis.gearboxSelectors ?? []).map(
        (gs) => new Set([gs.ringPartId, ...(gs.catchCluster?.partIds ?? [])])
      );

      for (const asm of mob.analysis.assemblies) {
        const asmDof = asm.dof ?? asm.modes?.length ?? 0;
        if (asmDof < 1 || asm.partIds.length < 3) continue;
        const asmSet = new Set(asm.partIds);
        const uniqueParts = Array.from(
          new Set(asm.partIds.map((pid) => ldrawByPartId.get(pid) ?? pid))
        ).sort();
        const hasGears =
          asm.kind === 'geartrain' ||
          mates.some((m) => m.joint === 'gear' && (asmSet.has(m.partAId) || asmSet.has(m.partBId)));
        const hasChainLoop = chainPartSets.some((s) => asm.partIds.some((id) => s.has(id)));
        const hasSliderCrank = crankPartSets.some((s) => asm.partIds.some((id) => s.has(id)));
        const hasGearboxSelector = selectorPartSets.some((s) => asm.partIds.some((id) => s.has(id)));

        mechanismsCatalog.push({
          model: file,
          assemblyName: asm.name,
          kind: asm.kind,
          dof: asmDof,
          partCount: asm.partIds.length,
          uniqueParts,
          hasGears,
          hasChainLoop,
          hasSliderCrank,
          hasGearboxSelector,
        });
      }

      if (wantTrace) {
        const stepsOut = Array.from({ length: stepInfo.stepCount }, (_, sIdx) => ({
          step: sIdx + 1,
          addedParts: [] as Array<Record<string, unknown>>,
          matesToPriorSteps: [] as Array<Record<string, unknown>>,
          intraStepMates: [] as Array<Record<string, unknown>>,
        }));

        for (let i = 0; i < parts.length; i++) {
          const p = parts[i];
          const sIdx = stepInfo.placementStepIndices[i];
          stepsOut[sIdx].addedParts.push({
            partId: p.id,
            ldrawId: ldrawByPartId.get(p.id),
            name: p.name,
            color: p.color,
            position: p.position.map((v) => Math.round(v * 10000) / 10000),
            quaternion: p.quaternion.map((v) => Math.round(v * 100000) / 100000),
          });
        }

        for (const m of mates) {
          const sA = stepByPartId.get(m.partAId);
          const sB = stepByPartId.get(m.partBId);
          if (sA === undefined || sB === undefined) continue;

          if (sA === sB) {
            stepsOut[sA].intraStepMates.push({
              partAId: m.partAId,
              ldrawIdA: ldrawByPartId.get(m.partAId),
              connectorAId: m.connectorAId,
              connectorAKind: connectorKindMap.get(`${m.partAId}\0${m.connectorAId}`) ?? null,
              partBId: m.partBId,
              ldrawIdB: ldrawByPartId.get(m.partBId),
              connectorBId: m.connectorBId,
              connectorBKind: connectorKindMap.get(`${m.partBId}\0${m.connectorBId}`) ?? null,
              joint: m.joint,
              overlap: round2(m.overlap),
            });
            continue;
          }

          const newIsA = sA > sB;
          const targetStep = newIsA ? sA : sB;
          const newId = newIsA ? m.partAId : m.partBId;
          const newConnId = newIsA ? m.connectorAId : m.connectorBId;
          const oldId = newIsA ? m.partBId : m.partAId;
          const oldConnId = newIsA ? m.connectorBId : m.connectorAId;
          const oldStep = newIsA ? sB : sA;

          stepsOut[targetStep].matesToPriorSteps.push({
            newPartId: newId,
            newLdrawId: ldrawByPartId.get(newId),
            newConnectorId: newConnId,
            newConnectorKind: connectorKindMap.get(`${newId}\0${newConnId}`) ?? null,
            existingPartId: oldId,
            existingLdrawId: ldrawByPartId.get(oldId),
            existingConnectorId: oldConnId,
            existingConnectorKind: connectorKindMap.get(`${oldId}\0${oldConnId}`) ?? null,
            existingStep: oldStep + 1,
            joint: m.joint,
            overlap: round2(m.overlap),
            ...(m.friction !== undefined ? { friction: m.friction } : {}),
          });
        }

        const tracePayload = {
          file,
          title: project.name,
          partCount: parts.length,
          stepCount: stepInfo.stepCount,
          mateCount: mates.length,
          dof: mob.mobility.dof,
          restOverlapCount,
          steps: stepsOut,
        };
        const tracePath = path.join(tracesDir, `${path.basename(file, '.mpd')}.trace.json`);
        fs.writeFileSync(tracePath, JSON.stringify(tracePayload, null, 2), 'utf8');
        tracesWritten++;
      }

      reports.push({
        file,
        title: project.name,
        partCount: parts.length,
        uniquePartTypes: uniqueTypes.size,
        stepCount: stepInfo.stepCount,
        hasSteps,
        partsWithConnectors,
        partsWithoutConnectors,
        connectorCoveragePct: connPct,
        matedPartCount: matedCount,
        unmatedPartCount: unmatedCount,
        mateCoveragePct: matePct,
        mateCount: mates.length,
        matesByJoint,
        mateWarningCount: mob.mateWarnings.length,
        dof: mob.mobility.dof,
        passiveDof: mob.mobility.passiveDof,
        assemblyCount: mob.analysis.assemblies.length,
        movablePartCount: mob.analysis.movableIds.size,
        anchoredPartCount: mob.analysis.anchoredIds.size,
        chainLoopCount,
        sliderCrankCount,
        gearboxSelectorCount,
        ...(restOverlapCount !== null ? { restOverlapCount } : {}),
        timingsMs: {
          import: importMs,
          mates: Math.round(mob.timings.mates),
          mobility: Math.round(mob.timings.solve),
        },
      });

      if ((idx + 1) % 25 === 0 || idx + 1 === files.length) {
        const elapsedS = ((performance.now() - tBatch0) / 1000).toFixed(1);
        console.log(
          `[${idx + 1}/${files.length}] ${file}: ${parts.length} parts, ${mates.length} mates (${matePct}%), ${mob.mobility.dof} DOF (${elapsedS}s)`
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push({ file, error: msg });
      console.error(`!! Error on ${file}: ${msg}`);
    }
  }

  const connPcts = reports.map((r) => r.connectorCoveragePct as number);
  const matePcts = reports.map((r) => r.mateCoveragePct as number);
  const dofs = reports.map((r) => r.dof as number);
  const asmCounts = reports.map((r) => r.assemblyCount as number);
  const avg = (xs: number[]): number => (xs.length ? round2(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);

  const topWithoutConnectors = Array.from(withoutConnectorsAcc.values())
    .sort((a, b) => b.instanceCount - a.instanceCount)
    .slice(0, 40)
    .map((x) => ({ ldrawId: x.ldrawId, instanceCount: x.instanceCount, modelCount: x.models.size }));

  const topUnmatedWithConnectors = Array.from(unmatedWithConnectorsAcc.values())
    .sort((a, b) => b.instanceCount - a.instanceCount)
    .slice(0, 30)
    .map((x) => ({ ldrawId: x.ldrawId, instanceCount: x.instanceCount, modelCount: x.models.size }));

  const priors = Array.from(priorsAcc.values())
    .filter((p) => (files.length === 1 ? p.count >= 1 : p.count >= 2))
    .sort((a, b) => b.count - a.count)
    .map((p) => ({
      partA: p.partA,
      kindA: p.kindA,
      partB: p.partB,
      kindB: p.kindB,
      joint: p.joint,
      count: p.count,
      modelCount: p.models.size,
    }));

  const summary = {
    generatedAt: new Date().toISOString(),
    durationSeconds: round2((performance.now() - tBatch0) / 1000),
    modelsTotal: files.length,
    modelsAnalyzed: reports.length,
    modelsFailed: errors.length,
    modelsWithSteps,
    tracesWritten,
    totalPartInstances,
    globalConnectorCoveragePct:
      totalPartInstances > 0 ? round2((totalPartsWithConnectors / totalPartInstances) * 100) : 0,
    globalMateCoveragePct:
      totalPartInstances > 0 ? round2((totalMatedParts / totalPartInstances) * 100) : 0,
    totalMates,
    totalMateWarnings,
    matesByJoint: Object.fromEntries(Array.from(globalMatesByJoint.entries()).sort((a, b) => b[1] - a[1])),
    totals: {
      mechanismsCataloged: mechanismsCatalog.length,
      chainLoops: totalChainLoops,
      sliderCranks: totalSliderCranks,
      gearboxSelectors: totalGearboxSelectors,
    },
    averages: {
      connectorCoveragePct: avg(connPcts),
      mateCoveragePct: avg(matePcts),
      dof: avg(dofs),
      assemblyCount: avg(asmCounts),
    },
    medians: {
      connectorCoveragePct: round2(median(connPcts)),
      mateCoveragePct: round2(median(matePcts)),
      dof: round2(median(dofs)),
      assemblyCount: round2(median(asmCounts)),
    },
    topWithoutConnectors,
    topUnmatedWithConnectors,
    errors,
  };

  mechanismsCatalog.sort((a, b) => (b.partCount as number) - (a.partCount as number));

  fs.writeFileSync(path.join(cli.outDir, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8');
  fs.writeFileSync(path.join(cli.outDir, 'model_reports.json'), JSON.stringify(reports, null, 2), 'utf8');
  fs.writeFileSync(path.join(cli.outDir, 'connector_priors.json'), JSON.stringify(priors, null, 2), 'utf8');
  fs.writeFileSync(
    path.join(cli.outDir, 'mechanisms_catalog.json'),
    JSON.stringify(mechanismsCatalog, null, 2),
    'utf8'
  );

  console.log('\n=== Batch summary ===');
  console.log(
    `Analyzed: ${summary.modelsAnalyzed}/${summary.modelsTotal} (errors: ${summary.modelsFailed}), ` +
      `parts: ${summary.totalPartInstances}, connector cov: ${summary.globalConnectorCoveragePct}%, ` +
      `mate cov: ${summary.globalMateCoveragePct}%, traces: ${tracesWritten}, mechanisms: ${mechanismsCatalog.length}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
