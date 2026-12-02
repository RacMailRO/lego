import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeBuildSteps, stepIndexForCount, submodelLabel } from './buildSteps';
import { importMPDNode } from '../ldraw/nodeLDrawLoader';

describe('build steps', () => {
  it('groups consecutive parts of one imported step; editor-added parts are a step each', () => {
    const steps = computeBuildSteps([
      { buildStep: 0, submodel: 'a.ldr' },
      { buildStep: 0, submodel: 'a.ldr' },
      { buildStep: 1, submodel: 'b.ldr' },
      {},
      {},
      { buildStep: 0, submodel: 'a.ldr' },
    ]);
    expect(steps.map((s) => [s.start, s.end])).toEqual([[0, 2], [2, 3], [3, 4], [4, 5], [5, 6]]);
    expect(steps[1].submodel).toBe('b.ldr');
    expect(stepIndexForCount(steps, 0)).toBe(-1);
    expect(stepIndexForCount(steps, 1)).toBe(0);
    expect(stepIndexForCount(steps, 2)).toBe(0);
    expect(stepIndexForCount(steps, 3)).toBe(1);
    expect(stepIndexForCount(steps, 6)).toBe(4);
    expect(submodelLabel('8466 - 8466ta4.ldr')).toBe('8466ta4');
  });

  it('8466 import keeps instruction order: every part has a step and the steps follow the submodels', async () => {
    const text = fs.readFileSync(path.resolve(process.cwd(), 'public/ldraw/models/omr/8466-1.mpd'), 'utf8');
    const project = await importMPDNode(text, '8466-1');
    const parts = project.scene.parts;
    expect(parts.every((p) => p.buildStep !== undefined && !!p.submodel)).toBe(true);
    const steps = computeBuildSteps(parts);
    expect(steps.length).toBeGreaterThan(50);
    expect(steps.length).toBeLessThan(parts.length);
    // Step numbers never go back
    for (let i = 1; i < parts.length; i++) expect(parts[i].buildStep!).toBeGreaterThanOrEqual(parts[i - 1].buildStep!);
  }, 120000);
});
