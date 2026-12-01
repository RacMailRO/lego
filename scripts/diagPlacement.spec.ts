/**
 * Why is a true pose missing from the placement suggestions? (plan §7, generator recall)
 *
 *   PLACEMENT_DIAG=1 npx vitest run scripts/diagPlacement.spec.ts
 *   PLACEMENT_DIAG_MODELS=42004-1 PLACEMENT_DIAG_MAX=80 (env)
 *
 * For every attachable part whose true pose is not among the pooled suggestions, the reason is one of:
 *  beyond_pool   generated and kept, but ranked after the pool (PLACEMENT_DIAG_POOL, default 150)
 *  budget        generated only when the evaluated-pose budget is lifted
 *  slot_conflict the true pose takes a connector slot another part already uses (per the filter)
 *  collision     the true pose collides with an earlier part (per the collision check)
 *  dedup         passes the filters but another pose of its group was kept
 *  not_generated no connector pair + roll produces the true pose
 * Writes scripts/data/placement-diag.json.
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
import { suggestPlacements } from '../src/pdf/placementSuggestions';
import { buildCollisionContext, detectPoseCollisions } from '../src/simulation/collision';
import { analyzeCandidateClearance, buildStaticMateIndex, detectCandidateMates } from '../src/simulation/candidateMates';
import { detectSceneMatesCached } from '../src/simulation/sceneMates';
import { computeSnapForSpecificPoints, getCompatibleSourcePoints, getWorldConnectionPoints } from '../src/snap/snapEngine';

const RUN = process.env.PLACEMENT_DIAG === '1';
const MODELS = (process.env.PLACEMENT_DIAG_MODELS ?? '42021-1_Snow-Motorcycle,1972-1,42004-1,42022-1')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const MAX = Number(process.env.PLACEMENT_DIAG_MAX ?? 120);
const POOL = Number(process.env.PLACEMENT_DIAG_POOL ?? 150);

const closeTo = (a: { position: number[]; quaternion: number[] }, b: PartInstance) => {
  const d = new THREE.Vector3(...a.position).distanceTo(new THREE.Vector3(...b.position));
  if (d > 0.15) return { pos: false, rot: false, d };
  const qa = new THREE.Quaternion(...a.quaternion).normalize();
  const qb = new THREE.Quaternion(...b.quaternion).normalize();
  return { pos: true, rot: qa.angleTo(qb) < 0.05, d };
};

describe.skipIf(!RUN)('placement generator diagnosis', () => {
  it('classifies missing true poses', async () => {
    const out: Record<string, unknown>[] = [];
    const counts: Record<string, number> = {};
    let attachable = 0;
    for (const name of MODELS) {
      const text = fs.readFileSync(path.resolve(process.cwd(), 'modele', `${name}.mpd`), 'utf8');
      const { placements } = parseMPDText(text);
      const project = await importMPDNode(text, name);
      const parts = project.scene.parts;
      await preloadNodeProjectGeometries(parts);
      const steps = placements.map((p) => p.step);
      for (let i = 1; i < parts.length && i <= MAX; i++) {
        const truth = parts[i];
        const before = parts.slice(0, i);
        const baseMates = detectSceneMatesCached(before).mates;
        const idx = buildStaticMateIndex(before, baseMates);
        const sig = (p: PartInstance) =>
          detectCandidateMates([p], idx)
            .map((m) => `${m.partnerId}:${m.partnerConnectorId}`)
            .sort()
            .join(',');
        const truthSig = sig(truth);
        if (!truthSig) continue;
        attachable++;

        let top = -Infinity;
        const centre = new THREE.Vector3();
        for (const p of before) {
          const b = getPartWorldBounds(p, getPartDefinition(p.partId));
          top = Math.max(top, b.max.y);
          centre.add(b.center);
        }
        centre.divideScalar(before.length);
        const moving: PartInstance = { ...truth, id: '__m__', position: [centre.x, top + 3, centre.z], quaternion: [0, 0, 0, 1] };
        const opts = {
          currentStepIds: new Set(before.filter((_, j) => steps[j] === steps[i]).map((p) => p.id)),
          previousStepIds: new Set(before.filter((_, j) => steps[j] === steps[i] - 1).map((p) => p.id)),
        };
        const truthM = { ...truth, id: moving.id };
        const same = (s: { position: number[]; quaternion: number[] }) => {
          const c = closeTo(s, truthM);
          return c.pos && (c.rot || sig({ ...truthM, position: s.position as never, quaternion: s.quaternion as never }) === truthSig);
        };
        const full = suggestPlacements(moving, [...before, moving], { ...opts, maxResults: 100000 });
        const k = full.findIndex(same);
        if (k >= 0 && k < POOL) continue;

        let reason: string;
        let extra: Record<string, unknown> = {};
        if (k >= POOL) reason = 'beyond_pool';
        else {
          const unl = suggestPlacements(moving, [...before, moving], { ...opts, maxResults: 100000, maxEval: 1e9 });
          if (unl.some(same)) reason = 'budget';
          else {
            // filters applied to the true pose itself
            const mates = detectCandidateMates([truthM], idx);
            const { ignored, slotConflicts } = analyzeCandidateClearance(mates, idx);
            const far: PartInstance = { ...moving, position: [1e6, 1e6, 1e6] };
            const all = [...before, far];
            const ctx = buildCollisionContext(all, baseMates, { checkRestOverlaps: false });
            const col = detectPoseCollisions(
              [{ id: moving.id, position: truth.position, quaternion: truth.quaternion }],
              all,
              ctx,
              undefined,
              ignored,
              { skipUnchanged: false }
            );
            const overlaps = col.collidingPairs ? col.collidingPairs.size : col.count;
            // was the pose generated at all?
            let generated = false;
            let nearest = Infinity;
            let posOnly = false;
            for (const target of before) {
              for (const tPt of getWorldConnectionPoints(target)) {
                for (const mPt of getCompatibleSourcePoints(moving, tPt)) {
                  const flips = mPt.point.bidirectional || tPt.point.bidirectional ? [false, true] : [false];
                  for (const flipAxis of flips)
                    for (const rollDeg of [0, 90, 180, 270]) {
                      const cand = computeSnapForSpecificPoints(moving, mPt, tPt, { rollDeg, flipAxis });
                      if (!cand) continue;
                      const c = closeTo({ position: cand.targetPosition, quaternion: cand.targetQuaternion }, truthM);
                      nearest = Math.min(nearest, c.d);
                      if (c.pos) posOnly = true;
                      if (same({ position: cand.targetPosition, quaternion: cand.targetQuaternion })) generated = true;
                    }
                }
              }
            }
            extra = {
              slotConflicts,
              overlaps,
              collidingWith: col.collidingPairs
                ? Array.from(col.collidingPairs)
                    .slice(0, 3)
                    .map((k) => {
                      const other = before.find((b) => k.split('|').includes(b.id));
                      if (!other) return k;
                      const d = new THREE.Vector3(...other.position).sub(new THREE.Vector3(...truth.position));
                      return `${other.partId.replace(/^ldraw-/, '')} d=(${d.toArray().map((v) => v.toFixed(2)).join(',')})`;
                    })
                : [],
              generated,
              posOnly,
              nearest: Number(nearest.toFixed(3)),
            };
            reason = slotConflicts > 0 ? 'slot_conflict' : overlaps > 0 ? 'collision' : generated ? 'dedup' : 'not_generated';
          }
        }
        counts[reason] = (counts[reason] ?? 0) + 1;
        const partners = Array.from(new Set(detectCandidateMates([truthM], idx).map((m) => {
          const p = before.find((b) => b.id === m.partnerId);
          return `${p?.partId.replace(/^ldraw-/, '')}:${m.joint}`;
        })));
        out.push({ model: name, index: i, part: truth.partId.replace(/^ldraw-/, ''), reason, rank: k >= 0 ? k + 1 : null, partners, ...extra });
      }
    }
    console.log('attachable', attachable, JSON.stringify(counts));
    fs.writeFileSync(
      path.resolve(process.cwd(), 'scripts', 'data', 'placement-diag.json'),
      JSON.stringify({ attachable, counts, missing: out }, null, 1)
    );
  }, 3_600_000);
});
