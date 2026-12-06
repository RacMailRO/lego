import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SUITE, INVARIANCE_SET } from '../../scripts/simBenchmarkCore';
import { importMPDNode, preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import { computeMechanismDigest, shufflePartOrderAndIds, type MechanismDigest } from './mechanismDigest';
import { analyzeSceneMobility } from './sceneMobility';

/**
 * Cross-model regression guard: the mechanism digest (mates, bodies, DOF, assemblies) of every
 * model in the benchmark suite must match simBaseline.json. A fix tuned on one model that changes
 * another shows up here. When a change is intended, refresh the file:
 *   UPDATE_SIM_BASELINE=1 npx vitest run src/simulation/simBaseline.test.ts
 */
const OMR_DIR = path.resolve(process.cwd(), 'public', 'ldraw', 'models', 'omr');
const BASELINE_PATH = path.resolve(import.meta.dirname, 'simBaseline.json');
const UPDATE = process.env.UPDATE_SIM_BASELINE === '1';

describe.skipIf(!fs.existsSync(OMR_DIR))('simulation baseline across the model suite', () => {
  it('matches the saved mechanism digest of every model, whatever the part order', async () => {
    const baseline: Record<string, MechanismDigest> = UPDATE
      ? {}
      : JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    const actual: Record<string, MechanismDigest> = {};
    for (const file of DEFAULT_SUITE) {
      const project = await importMPDNode(fs.readFileSync(path.join(OMR_DIR, file), 'utf8'), file);
      const parts = project.scene.parts;
      await preloadNodeProjectGeometries(parts);
      actual[file] = computeMechanismDigest(parts, analyzeSceneMobility(parts));
      if (INVARIANCE_SET.has(file)) {
        const shuffled = shufflePartOrderAndIds(parts, 4242);
        const hash = computeMechanismDigest(shuffled, analyzeSceneMobility(shuffled)).digestHash;
        expect(hash, `${file}: the analysis depends on part order or ids`).toBe(actual[file].digestHash);
      }
    }
    if (UPDATE) fs.writeFileSync(BASELINE_PATH, JSON.stringify(actual, null, 2) + '\n');
    else expect(actual).toEqual(baseline);
  }, 300_000);
});
