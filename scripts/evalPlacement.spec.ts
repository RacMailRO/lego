/**
 * Placement-suggestion benchmark on reference models (PDF Assisted Build, plan §7).
 *
 *   npm run eval:placement                      # default model set
 *   PLACEMENT_EVAL_MODELS=42004-1,1972-1 ...    # (env) other models from modele/
 *   PLACEMENT_EVAL_MAX=60                       # (env) parts per model
 *   PLACEMENT_EVAL_MAXEVAL=10000                # (env) poses tried per part
 *
 * Skipped in the normal `vitest run`; writes scripts/data/placement-eval.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'vitest';
import { parseMPDText } from '../src/ldraw/mpdImporter';
import { importMPDNode, preloadNodeProjectGeometries } from '../src/ldraw/nodeLDrawLoader';
import { evaluatePlacements, summarizePlacementEval } from '../src/pdf/placementEval';

const RUN = process.env.PLACEMENT_EVAL === '1';
const MODELS = (process.env.PLACEMENT_EVAL_MODELS ?? '42021-1_Snow-Motorcycle,1972-1,42004-1,42022-1')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const MAX = Number(process.env.PLACEMENT_EVAL_MAX ?? 120);
const MAX_EVAL = process.env.PLACEMENT_EVAL_MAXEVAL ? Number(process.env.PLACEMENT_EVAL_MAXEVAL) : undefined;

describe.skipIf(!RUN)('placement suggestion benchmark', () => {
  it('replays reference models step by step', async () => {
    const report: Record<string, unknown> = {};
    const all = [];
    for (const name of MODELS) {
      const file = path.resolve(process.cwd(), 'modele', `${name}.mpd`);
      const text = fs.readFileSync(file, 'utf8');
      const { placements } = parseMPDText(text);
      const project = await importMPDNode(text, name);
      const parts = project.scene.parts;
      await preloadNodeProjectGeometries(parts);
      if (parts.length !== placements.length) throw new Error(`${name}: ${parts.length} parts vs ${placements.length} lines`);
      const results = evaluatePlacements(parts, placements.map((p) => p.step), { maxParts: MAX, ...(MAX_EVAL ? { maxEval: MAX_EVAL } : {}) });
      all.push(...results);
      const summary = summarizePlacementEval(results);
      report[name] = { summary, results };
      console.log(name, JSON.stringify(summary));
    }
    const total = summarizePlacementEval(all);
    console.log('TOTAL', JSON.stringify(total));
    const out = path.resolve(process.cwd(), 'scripts', 'data', 'placement-eval.json');
    fs.writeFileSync(out, JSON.stringify({ generated_at: new Date().toISOString(), total, models: report }, null, 1));
  }, 3_600_000);
});
