/**
 * Learns the placement-suggestion ranking weights from step-by-step reference models
 * (PDF Assisted Build, M4) and writes src/pdf/placementRankerWeights.json.
 *
 *   npm run train:placement
 *
 * Every reference model in modele/ with ≥ 8 steps and ≤ 700 parts is replayed (teacher-forced,
 * see src/pdf/placementEval.ts). For each part whose true pose is among the candidates, the
 * candidates' feature vectors are kept. Models are split by a hash of their name: ~80 % train a
 * pairwise logistic ranker (true pose above every other candidate), ~20 % only measure it.
 * The picture weight is then chosen on the training models with the ideal picture hint.
 *
 * Builds confirmed in the app (pdf_service/workspace/<project>/training/step_records.jsonl) are
 * replayed the same way, every part at its final pose, whether it was placed from a suggestion
 * or by hand (counted 3×).
 *
 * Env: PLACEMENT_TRAIN_MAX (parts per model, default 80), PLACEMENT_TRAIN_LIMIT (models),
 * PLACEMENT_TRAIN_OUT (output path). Skipped in the normal `vitest run`.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { describe, it } from 'vitest';
import type { PartInstance } from '../src/core/types';
import { parseMPDText } from '../src/ldraw/mpdImporter';
import { importMPDNode, preloadNodeProjectGeometries } from '../src/ldraw/nodeLDrawLoader';
import { getPartDefinition } from '../src/parts/library';
import { getPartWorldBounds } from '../src/parts/partBounds';
import { hintTargets, projectWithCamera, IMAGE_SIGMA } from '../src/pdf/imageRanking';
import { evalCamera, evaluatePlacements, idealHint } from '../src/pdf/placementEval';
import { DEFAULT_WEIGHTS, FEATURE_NAMES, scoreFeatures } from '../src/pdf/placementSuggestions';
import { rebuildFromRecords, type StoredStepRecord } from '../src/pdf/rebuildFromRecords';

const RUN = process.env.PLACEMENT_TRAIN === '1';
const MAX_PARTS = Number(process.env.PLACEMENT_TRAIN_MAX ?? 80);
const LIMIT = Number(process.env.PLACEMENT_TRAIN_LIMIT ?? 1000);
const OUT = process.env.PLACEMENT_TRAIN_OUT ?? path.resolve(process.cwd(), 'src', 'pdf', 'placementRankerWeights.json');
/** candidates re-ranked by the picture (POOL in src/pdf/usePlacementSuggestions.ts) */
const POOLS = [20, 60];
const POOL = Number(process.env.PLACEMENT_TRAIN_POOL ?? 60);

interface Sample {
  model: string;
  /** candidate features, truth at index `truth` */
  feats: number[][];
  /** raw picture score (0..1) of each candidate with the ideal hint */
  img: number[];
  truth: number;
}

/** Records of one project, latest per step, with the steps in build order. */
function readRecords(file: string): StoredStepRecord[] {
  const latest = new Map<string, StoredStepRecord>();
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r?.step?.key) latest.set(r.step.key, r);
    } catch {
      // skip a damaged line
    }
  }
  return [...latest.values()].sort((a, b) => (a.step.number ?? 0) - (b.step.number ?? 0));
}

/**
 * The builds the user confirmed in the app (pdf_service/workspace/<project>/training/), replayed
 * like the reference models: every part, accepted from a suggestion or placed by hand, is a
 * sample whose truth is its final pose. Counted 3x: these are the manuals the app is used on.
 */
async function recordSamples(): Promise<{ samples: Sample[]; projects: number; parts: number }> {
  const ws = path.resolve(process.cwd(), 'pdf_service', 'workspace');
  const out: Sample[] = [];
  let projects = 0;
  let parts = 0;
  if (!fs.existsSync(ws)) return { samples: out, projects, parts };
  for (const proj of fs.readdirSync(ws)) {
    const file = path.join(ws, proj, 'training', 'step_records.jsonl');
    if (!fs.existsSync(file)) continue;
    const records = readRecords(file);
    const built = rebuildFromRecords(records, records.map((r) => r.step.key));
    if (!built || built.parts.length < 2) continue;
    const stepNo = new Map<string, number>();
    for (const [key, ids] of Object.entries(built.placed)) {
      const n = records.find((r) => r.step.key === key)?.step.number ?? 0;
      for (const id of ids) stepNo.set(id, n);
    }
    const modelParts = built.parts;
    await preloadNodeProjectGeometries(modelParts);
    const steps = modelParts.map((p) => stepNo.get(p.id) ?? 0);
    projects++;
    const results = evaluatePlacements(modelParts, steps, {
      withImage: false,
      onCandidates: (list, truth, i) => {
        if (truth < 0) return;
        const sample = {
          model: `record:${proj}`,
          feats: list.map((c) => c.features),
          img: pictureScores(modelParts.slice(0, i), modelParts[i], list),
          truth,
        };
        out.push(sample, sample, sample);
      },
    });
    parts += results.filter((r) => r.attachable).length;
    console.log('record', proj, modelParts.length, 'parts');
  }
  return { samples: out, projects, parts };
}

function isTestModel(name: string): boolean {
  let h = 2166136261;
  for (const ch of name) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return h % 5 === 0;
}

function corners(p: PartInstance): THREE.Vector3[] {
  const b = getPartWorldBounds(p, getPartDefinition(p.partId));
  const out: THREE.Vector3[] = [];
  for (const x of [b.min.x, b.max.x])
    for (const y of [b.min.y, b.max.y])
      for (const z of [b.min.z, b.max.z]) out.push(new THREE.Vector3(x, y, z));
  return out;
}

/** imageScore() with weight 1, reusing the projected box of the static parts */
function pictureScores(
  before: PartInstance[],
  truth: PartInstance,
  cands: { position: PartInstance['position']; quaternion: PartInstance['quaternion'] }[]
): number[] {
  const cam = evalCamera([...before, truth]);
  const project = projectWithCamera(cam);
  const targets = hintTargets(idealHint(before, truth, cam));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of before)
    for (const c of corners(p)) {
      const s = project(c);
      minX = Math.min(minX, s.x);
      maxX = Math.max(maxX, s.x);
      minY = Math.min(minY, s.y);
      maxY = Math.max(maxY, s.y);
    }
  return cands.map((cand) => {
    const placed = { ...truth, position: cand.position, quaternion: cand.quaternion };
    let x0 = minX;
    let x1 = maxX;
    let y0 = minY;
    let y1 = maxY;
    for (const c of corners(placed)) {
      const s = project(c);
      x0 = Math.min(x0, s.x);
      x1 = Math.max(x1, s.x);
      y0 = Math.min(y0, s.y);
      y1 = Math.max(y1, s.y);
    }
    const w = x1 - x0;
    const h = y1 - y0;
    if (!(w > 1e-6) || !(h > 1e-6)) return 0;
    const s = project(getPartWorldBounds(placed, getPartDefinition(placed.partId)).center);
    const u = (s.x - x0) / w;
    const v = (y1 - s.y) / h;
    let best = Infinity;
    for (const t of targets) best = Math.min(best, Math.hypot(u - t.u, v - t.v));
    return Math.exp(-((best / IMAGE_SIGMA) ** 2));
  });
}

/** Rank (1-based) of the truth in the shown pool, or null when it falls outside the pool. */
function rankOf(s: Sample, w: number[], imageWeight: number, pool = POOL): number | null {
  const base = s.feats.map((f) => scoreFeatures(f, w));
  const order = base
    .map((_, i) => i)
    .sort((a, b) => base[b] - base[a])
    .slice(0, pool);
  if (!order.includes(s.truth)) return null;
  const final = order.map((i) => ({ i, sc: base[i] + imageWeight * s.img[i] })).sort((a, b) => b.sc - a.sc);
  return final.findIndex((x) => x.i === s.truth) + 1;
}

function metrics(samples: Sample[], w: number[], imageWeight: number, attachable: number, pool = POOL) {
  const n = Math.max(1, attachable);
  let t1 = 0;
  let t3 = 0;
  let t5 = 0;
  let inPool = 0;
  for (const s of samples) {
    const r = rankOf(s, w, imageWeight, pool);
    if (r === null) continue;
    inPool++;
    if (r <= 1) t1++;
    if (r <= 3) t3++;
    if (r <= 5) t5++;
  }
  const f = (x: number) => Math.round((x / n) * 1000) / 1000;
  return { attachable, inPool: f(inPool), top1: f(t1), top3: f(t3), top5: f(t5) };
}

/** Pairwise logistic ranking (truth above each other candidate), Adam, L2. */
function train(samples: Sample[], init: number[]): number[] {
  const d = FEATURE_NAMES.length;
  const pairs: number[][] = [];
  for (const s of samples) {
    const base = s.feats.map((f) => scoreFeatures(f, init));
    const others = s.feats
      .map((_, i) => i)
      .filter((i) => i !== s.truth)
      .sort((a, b) => base[b] - base[a]);
    // the strongest competitors plus a spread of the rest
    const pick = [...others.slice(0, 40), ...others.slice(40).filter((_, k) => k % 7 === 0)];
    for (const o of pick) pairs.push(s.feats[s.truth].map((v, k) => v - s.feats[o][k]));
  }
  const w = init.map((v) => v / 10);
  const m = new Array(d).fill(0);
  const v2 = new Array(d).fill(0);
  const lr = 0.05;
  const l2 = 1e-3;
  for (let it = 1; it <= 600; it++) {
    const g = new Array(d).fill(0);
    for (const x of pairs) {
      const z = x.reduce((s, xi, k) => s + xi * w[k], 0);
      const p = 1 / (1 + Math.exp(z)); // d/dz log(1+e^-z) = -p
      for (let k = 0; k < d; k++) g[k] -= p * x[k];
    }
    for (let k = 0; k < d; k++) {
      g[k] = g[k] / Math.max(1, pairs.length) + l2 * w[k];
      m[k] = 0.9 * m[k] + 0.1 * g[k];
      v2[k] = 0.999 * v2[k] + 0.001 * g[k] * g[k];
      const mh = m[k] / (1 - 0.9 ** it);
      const vh = v2[k] / (1 - 0.999 ** it);
      w[k] -= (lr * mh) / (Math.sqrt(vh) + 1e-8);
    }
  }
  // scale so the weights read in the same units as the hand-set ranking (a connection ≈ 10)
  const scale = 10 / Math.max(1e-3, Math.abs(w[0]) + Math.abs(w[1]));
  return w.map((x) => Math.round(x * scale * 100) / 100);
}

describe.skipIf(!RUN)('placement ranker training', () => {
  it('learns weights from reference models', async () => {
    const dir = path.resolve(process.cwd(), 'modele');
    const names = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.mpd'))
      .map((f) => f.replace(/\.mpd$/, ''));
    const usable = names
      .filter((n) => {
        const t = fs.readFileSync(path.join(dir, `${n}.mpd`), 'utf8');
        const parts = (t.match(/^1 /gm) ?? []).length;
        const steps = (t.match(/^0 (ROT)?STEP/gim) ?? []).length;
        return steps >= 8 && parts <= 700;
      })
      .slice(0, LIMIT);

    const trainSet: Sample[] = [];
    const testSet: Sample[] = [];
    let attTrain = 0;
    let attTest = 0;
    const t0 = Date.now();
    for (const name of usable) {
      const text = fs.readFileSync(path.join(dir, `${name}.mpd`), 'utf8');
      let parts: PartInstance[];
      try {
        parts = (await importMPDNode(text, name)).scene.parts;
        await preloadNodeProjectGeometries(parts);
      } catch (e) {
        console.log('skip', name, String(e));
        continue;
      }
      const { placements } = parseMPDText(text);
      if (parts.length !== placements.length) continue;
      const steps = placements.map((p) => p.step);
      const test = isTestModel(name);
      const bucket = test ? testSet : trainSet;
      const results = evaluatePlacements(parts, steps, {
        maxParts: MAX_PARTS,
        withImage: false,
        onCandidates: (list, truth, i) => {
          if (truth < 0) return;
          bucket.push({
            model: name,
            feats: list.map((c) => c.features),
            img: pictureScores(parts.slice(0, i), parts[i], list),
            truth,
          });
        },
      });
      const att = results.filter((r) => r.attachable).length;
      if (test) attTest += att;
      else attTrain += att;
      console.log(name, test ? 'test' : 'train', att, `${Math.round((Date.now() - t0) / 1000)}s`);
    }

    // the M2 v1 hand-set ranking (10 per connection, 2 per partner, +3 for a current-step partner)
    const init = FEATURE_NAMES.map((n) => (n === 'mates' ? 10 : n === 'partners' ? 2 : n === 'currentStep' ? 3 : 0));
    const rec = await recordSamples();
    const fromRecords = rec.samples;
    trainSet.push(...fromRecords);
    attTrain += rec.parts * 3;
    console.log('parts from confirmed builds', fromRecords.length / 3, 'in', rec.projects, 'projects');

    const handSet = {
      train: metrics(trainSet, init, 0, attTrain),
      test: metrics(testSet, init, 0, attTest),
    };
    const previous = {
      train: metrics(trainSet, DEFAULT_WEIGHTS, 0, attTrain),
      test: metrics(testSet, DEFAULT_WEIGHTS, 0, attTest),
    };
    const w = train(trainSet, init);
    const learned = { train: metrics(trainSet, w, 0, attTrain), test: metrics(testSet, w, 0, attTest) };

    // picture weight: the smallest one reaching 95 % of the best top-1 gain on the training set
    // capped at 40: the ideal hint overstates how reliable real outlines are
    const grid = [0, 2, 4, 6, 8, 10, 12, 16, 20, 30, 40];
    const top1 = grid.map((iw) => metrics(trainSet, w, iw, attTrain).top1);
    const best = Math.max(...top1);
    const imageWeight = grid[top1.findIndex((t) => t - top1[0] >= 0.95 * (best - top1[0]))];
    const withPicture = Object.fromEntries(
      POOLS.map((pool) => [
        `pool_${pool}`,
        { train: metrics(trainSet, w, imageWeight, attTrain, pool), test: metrics(testSet, w, imageWeight, attTest, pool) },
      ])
    );

    const out = {
      schema: 'technic-studio/placement-ranker',
      version: 1,
      trained_at: new Date().toISOString(),
      note: 'Learned by scripts/trainPlacementRanker.spec.ts (pairwise logistic ranking, teacher-forced replay of modele/*.mpd). Metrics are shares of attachable parts.',
      weights: Object.fromEntries(FEATURE_NAMES.map((n, k) => [n, w[k]])),
      imageWeight,
      picturePool: POOL,
      data: {
        models: usable.length,
        max_parts_per_model: MAX_PARTS,
        train_samples: trainSet.length,
        test_samples: testSet.length,
        parts_from_confirmed_builds: fromRecords.length / 3,
        confirmed_build_projects: rec.projects,
      },
      metrics: {
        hand_set: handSet,
        previous_weights: previous,
        learned,
        learned_with_ideal_picture: withPicture,
        image_weight_grid_train_top1: Object.fromEntries(grid.map((g, k) => [g, top1[k]])),
      },
    };
    console.log(JSON.stringify(out, null, 1));
    fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  }, 6 * 3_600_000);
});
