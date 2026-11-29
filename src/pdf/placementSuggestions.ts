import * as THREE from 'three';
import type { PartInstance, Quat, SnapCandidate, Vec3 } from '../core/types';
import { buildCollisionContext, detectPoseCollisions } from '../simulation/collision';
import {
  analyzeCandidateClearance,
  buildStaticMateIndex,
  detectCandidateMates,
} from '../simulation/candidateMates';
import { detectSceneMatesCached } from '../simulation/sceneMates';
import {
  computeSnapForSpecificPoints,
  getCompatibleSourcePoints,
  getWorldConnectionPoints,
} from '../snap/snapEngine';

/**
 * Placement suggestions for one part (PDF Assisted Build, M2).
 *
 * Every connector pair between the part and the rest of the model is tried with the four
 * 90° rolls (and the flipped direction for through-holes). A pose is kept only when it forms
 * at least one real mate, does not collide and does not take a slot another part already
 * uses. Poses are ranked by how many connections they make (a beam held by two pins beats a
 * beam hanging from one), then by whether they attach to the parts the user is working near.
 */
export interface PlacementSuggestion {
  candidate: SnapCandidate;
  position: Vec3;
  quaternion: Quat;
  score: number;
  mates: number;
  partnerIds: string[];
}

export interface SuggestOptions {
  /** Parts to favour as attachment targets (e.g. those added in the previous steps) */
  preferredTargetIds?: Set<string>;
  maxResults?: number;
  /** Upper bound on evaluated poses, to keep the UI responsive on big models */
  maxEval?: number;
}

const ROLLS = [0, 90, 180, 270];

function poseKey(pos: Vec3, quat: Quat): string {
  const q = new THREE.Quaternion(...quat).normalize();
  if (q.w < 0) q.set(-q.x, -q.y, -q.z, -q.w);
  const r = (v: number, s: number) => Math.round(v / s);
  return `${r(pos[0], 0.02)},${r(pos[1], 0.02)},${r(pos[2], 0.02)}|${r(q.x, 0.01)},${r(q.y, 0.01)},${r(q.z, 0.01)},${r(q.w, 0.01)}`;
}

function positionKey(pos: Vec3): string {
  return pos.map((v) => Math.round(v / 0.02)).join(',');
}

export function suggestPlacements(
  moving: PartInstance,
  scene: PartInstance[],
  options: SuggestOptions = {}
): PlacementSuggestion[] {
  const maxResults = options.maxResults ?? 5;
  const maxEval = options.maxEval ?? 600;
  const preferred = options.preferredTargetIds ?? new Set<string>();

  const staticParts = scene.filter((p) => p.id !== moving.id);
  if (staticParts.length === 0 || getWorldConnectionPoints(moving).length === 0) return [];

  const baseMates = detectSceneMatesCached(staticParts).mates;
  const idx = buildStaticMateIndex(staticParts, baseMates);
  const far: PartInstance = { ...moving, position: [1e6, 1e6, 1e6] };
  const allParts = [...staticParts, far];
  const colCtx = buildCollisionContext(allParts, baseMates, { checkRestOverlaps: false });

  // Preferred targets first so the evaluation budget is spent where the user is building
  const targets = [...staticParts].sort(
    (a, b) => Number(preferred.has(b.id)) - Number(preferred.has(a.id))
  );

  const seen = new Set<string>();
  const kept = new Map<string, PlacementSuggestion>();
  let evaluated = 0;

  outer: for (const target of targets) {
    for (const tPt of getWorldConnectionPoints(target)) {
      for (const mPt of getCompatibleSourcePoints(moving, tPt)) {
        const flips = mPt.point.bidirectional || tPt.point.bidirectional ? [false, true] : [false];
        for (const flipAxis of flips) {
          for (const rollDeg of ROLLS) {
            const cand = computeSnapForSpecificPoints(moving, mPt, tPt, { rollDeg, flipAxis });
            if (!cand) continue;
            const key = poseKey(cand.targetPosition, cand.targetQuaternion);
            if (seen.has(key)) continue;
            seen.add(key);
            if (++evaluated > maxEval) break outer;

            const candPart: PartInstance = {
              ...moving,
              position: cand.targetPosition,
              quaternion: cand.targetQuaternion,
            };
            const mates = detectCandidateMates([candPart], idx);
            if (mates.length === 0) continue;
            const { ignored, slotConflicts } = analyzeCandidateClearance(mates, idx);
            if (slotConflicts > 0) continue;
            const col = detectPoseCollisions(
              [{ id: moving.id, position: cand.targetPosition, quaternion: cand.targetQuaternion }],
              allParts,
              colCtx,
              undefined,
              ignored,
              { skipUnchanged: false }
            );
            const overlaps = col.collidingPairs ? col.collidingPairs.size : col.count;
            if (overlaps > 0) continue;

            const partnerIds = Array.from(new Set(mates.map((m) => m.partnerId))).sort();
            const prefers = partnerIds.some((id) => preferred.has(id));
            const score = mates.length * 10 + partnerIds.length * 2 + (prefers ? 3 : 0);

            // Symmetric variants (e.g. a round bush rolled 90°) mate the same connectors at the
            // same place: keep one per (position, mated connectors) group.
            const groupKey = `${positionKey(cand.targetPosition)}|${mates
              .map((m) => `${m.partnerId}:${m.partnerConnectorId}`)
              .sort()
              .join(',')}`;
            const prev = kept.get(groupKey);
            if (prev && prev.score >= score) continue;
            kept.set(groupKey, {
              candidate: cand,
              position: cand.targetPosition,
              quaternion: cand.targetQuaternion,
              score,
              mates: mates.length,
              partnerIds,
            });
          }
        }
      }
    }
  }

  // Tie-break by distance to where the user dropped the part: dragging it near the right
  // spot is a cheap way to steer the suggestions.
  const here = new THREE.Vector3(...moving.position);
  return Array.from(kept.values())
    .sort(
      (a, b) =>
        b.score - a.score ||
        here.distanceTo(new THREE.Vector3(...a.position)) -
          here.distanceTo(new THREE.Vector3(...b.position))
    )
    .slice(0, maxResults);
}
