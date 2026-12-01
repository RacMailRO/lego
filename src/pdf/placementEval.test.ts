import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseMPDText } from '../ldraw/mpdImporter';
import { importMPDNode, preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import { evaluatePlacements, summarizePlacementEval } from './placementEval';

describe('placement evaluation on a stepped reference model', () => {
  it('numbers the build steps in instruction order', () => {
    const text = [
      '0 FILE main.ldr',
      '1 16 0 0 0 1 0 0 0 1 0 0 0 1 sub.ldr',
      '1 4 0 0 0 1 0 0 0 1 0 0 0 1 3713.dat',
      '0 STEP',
      '1 4 0 0 0 1 0 0 0 1 0 0 0 1 3713.dat',
      '0 FILE sub.ldr',
      '1 1 0 0 0 1 0 0 0 1 0 0 0 1 2780.dat',
      '0 STEP',
      '1 1 0 0 0 1 0 0 0 1 0 0 0 1 2780.dat',
    ].join('\n');
    const { placements } = parseMPDText(text);
    // sub.ldr is built first (steps 0, 1), then the main model's own steps follow
    expect(placements.map((p) => [p.ldrawId, p.step, p.submodel])).toEqual([
      ['2780', 0, 'sub.ldr'],
      ['2780', 1, 'sub.ldr'],
      ['3713', 2, 'main.ldr'],
      ['3713', 3, 'main.ldr'],
    ]);
  });

  it('finds the true pose of most attachable parts among the suggestions', async () => {
    const text = fs.readFileSync(path.resolve(process.cwd(), 'modele', '42021-1_Snow-Motorcycle.mpd'), 'utf8');
    const { placements } = parseMPDText(text);
    const parts = (await importMPDNode(text, 'snow')).scene.parts;
    await preloadNodeProjectGeometries(parts);
    expect(parts).toHaveLength(placements.length);
    const results = evaluatePlacements(
      parts,
      placements.map((p) => p.step),
      { maxParts: 25 }
    );
    const s = summarizePlacementEval(results);
    expect(s.evaluated).toBe(25);
    expect(s.attachable).toBeGreaterThan(15);
    expect(s.inPool).toBeGreaterThan(0.7);
    expect(s.top5).toBeGreaterThanOrEqual(s.top1);
    // the ideal picture hint can only help
    expect(s.top1Image).toBeGreaterThanOrEqual(s.top1);
  }, 120000);

  it('offers a Technic brick pushed onto the studs of a plate (clutch is not a collision)', async () => {
    const text = fs.readFileSync(path.resolve(process.cwd(), 'modele', '1972-1.mpd'), 'utf8');
    const { placements } = parseMPDText(text);
    const parts = (await importMPDNode(text, '1972')).scene.parts;
    await preloadNodeProjectGeometries(parts);
    // parts 21 (3894) and 22 (3702) slide onto an axle and sit on the studs of the plates below
    const results = evaluatePlacements(
      parts,
      placements.map((p) => p.step),
      { skip: 21, maxParts: 2, withImage: false }
    );
    expect(results.map((r) => r.ldrawPart)).toEqual(['3894', '3702']);
    for (const r of results) {
      expect(r.attachable).toBe(true);
      expect(r.rank).not.toBeNull();
    }
  }, 120000);
});
