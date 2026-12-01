import * as THREE from 'three';
import type { PartInstance, Quat, SnapCandidate, Vec3 } from '../core/types';
import { getPartDefinition } from '../parts/library';
import { getPartWorldBounds } from '../parts/partBounds';
import { buildCollisionContext, detectPoseCollisions } from '../simulation/collision';
import {
  analyzeCandidateClearance,
  buildStaticMateIndex,
  detectCandidateMates,
} from '../simulation/candidateMates';
import { detectSceneMatesCached, getPartLocalConnectors, toMatePart } from '../simulation/sceneMates';
import { studLinks } from '../simulation/sceneMobility';
import {
  computeSnapForSpecificPoints,
  getCompatibleSourcePoints,
  getWorldConnectionPoints,
} from '../snap/snapEngine';
import rankerWeights from './placementRankerWeights.json';

/**
 * Placement suggestions for one part (PDF Assisted Build, M2).
 *
 * Every connector pair between the part and the rest of the model is tried with the four
 * 90° rolls (and the flipped direction for through-holes). A pose is kept only when it forms
 * at least one real mate, does not collide and does not take a slot another part already
 * uses. Each kept pose gets a feature vector (connections, joint kinds, how recently its
 * partners were added, closeness to the newest part, …) scored with the linear weights in
 * placementRankerWeights.json, learned from step-by-step reference models (M4,
 * scripts/trainPlacementRanker.spec.ts).
 */
export interface PlacementSuggestion {
  candidate: SnapCandidate;
  position: Vec3;
  quaternion: Quat;
  score: number;
  mates: number;
  partnerIds: string[];
  /** feature values in FEATURE_NAMES order */
  features: number[];
}

export interface SuggestOptions {
  /** Parts added in the current step (strongest attachment targets) */
  currentStepIds?: Set<string>;
  /** Parts added in the previous step */
  previousStepIds?: Set<string>;
  /** Legacy: parts of the current/previous steps, treated as the current step */
  preferredTargetIds?: Set<string>;
  /**
   * Part ids from oldest to newest added. Defaults to the scene order (the store appends new
   * parts at the end).
   */
  addOrder?: string[];
  maxResults?: number;
  /** Upper bound on evaluated poses, to keep the UI responsive on big models */
  maxEval?: number;
  /** Override the learned weights (training) */
  weights?: number[];
}

export const FEATURE_NAMES = [
  'mates',
  'partners',
  'recency3',
  'recency15',
  'currentStep',
  'previousStep',
  'prismatic',
  'revolute',
  'cylindrical',
  'otherJoint',
  'insideModel',
  'nearNewest',
  'engaged',
] as const;

export const DEFAULT_WEIGHTS: number[] = FEATURE_NAMES.map(
  (n) => (rankerWeights.weights as Record<string, number>)[n] ?? 0
);

const ROLLS = [0, 90, 180, 270];
const DEFAULT_MAX_EVAL = 2500;

function poseKey(pos: Vec3, quat: Quat): string {
  const q = new THREE.Quaternion(...quat).normalize();
  if (q.w < 0) q.set(-q.x, -q.y, -q.z, -q.w);
  const r = (v: number, s: number) => Math.round(v / s);
  return `${r(pos[0], 0.02)},${r(pos[1], 0.02)},${r(pos[2], 0.02)}|${r(q.x, 0.01)},${r(q.y, 0.01)},${r(q.z, 0.01)},${r(q.w, 0.01)}`;
}

function positionKey(pos: Vec3): string {
  return pos.map((v) => Math.round(v / 0.02)).join(',');
}

const boxOf = (p: Pick<PartInstance, 'partId' | 'position' | 'quaternion' | 'scale'>): THREE.Box3 => {
  const b = getPartWorldBounds(p, getPartDefinition(p.partId));
  return new THREE.Box3(
    new THREE.Vector3(b.min.x, b.min.y, b.min.z),
    new THREE.Vector3(b.max.x, b.max.y, b.max.z)
  );
};

const volume = (b: THREE.Box3): number => {
  if (b.isEmpty()) return 0;
  const s = b.getSize(new THREE.Vector3());
  return Math.max(0, s.x) * Math.max(0, s.y) * Math.max(0, s.z);
};

export const scoreFeatures = (features: number[], weights: number[] = DEFAULT_WEIGHTS): number =>
  features.reduce((s, f, i) => s + f * (weights[i] ?? 0), 0);

export function suggestPlacements(
  moving: PartInstance,
  scene: PartInstance[],
  options: SuggestOptions = {}
): PlacementSuggestion[] {
  const maxResults = options.maxResults ?? 5;
  const maxEval = options.maxEval ?? DEFAULT_MAX_EVAL;
  const weights = options.weights ?? DEFAULT_WEIGHTS;
  const current = new Set([...(options.currentStepIds ?? []), ...(options.preferredTargetIds ?? [])]);
  const previous = options.previousStepIds ?? new Set<string>();

  const staticParts = scene.filter((p) => p.id !== moving.id);
  if (staticParts.length === 0 || getWorldConnectionPoints(moving).length === 0) return [];

  // age 1 = newest part
  const order = (options.addOrder ?? scene.map((p) => p.id)).filter((id) => id !== moving.id);
  const age = new Map<string, number>();
  order.forEach((id, i) => age.set(id, order.length - i));
  const ageOf = (id: string) => age.get(id) ?? order.length + 1;

  const baseMates = detectSceneMatesCached(staticParts).mates;
  const idx = buildStaticMateIndex(staticParts, baseMates);
  const far: PartInstance = { ...moving, position: [1e6, 1e6, 1e6] };
  const allParts = [...staticParts, far];
  const colCtx = buildCollisionContext(allParts, baseMates, { checkRestOverlaps: false });

  // A part pushed onto studs (a Technic brick on a plate) overlaps the studs it grips: that
  // contact is a clutch connection, not a collision.
  const staticById = new Map(staticParts.map((p) => [p.id, p]));
  const mateParts = detectSceneMatesCached(staticParts).mateParts;
  const staticMatePart = new Map(mateParts.map((mp) => [mp.id, mp]));
  const overlapsAreStudClutch = (candPart: PartInstance, pairs: Set<string>): boolean => {
    const others: PartInstance[] = [];
    for (const key of pairs) {
      const [a, b] = key.split('|');
      const other = staticById.get(a === candPart.id ? b : a);
      if (!other) return false;
      others.push(other);
    }
    const map = new Map(others.map((p) => [p.id, staticMatePart.get(p.id)!]));
    map.set(candPart.id, toMatePart(candPart));
    const linked = new Set(studLinks([candPart, ...others], map, []).map(([a, b]) => (a === candPart.id ? b : a)));
    return others.every((p) => linked.has(p.id));
  };

  const modelBox = new THREE.Box3();
  for (const p of staticParts) modelBox.union(boxOf(p));
  const newest = staticParts.reduce((a, b) => (ageOf(b.id) < ageOf(a.id) ? b : a));
  const newestCentre = boxOf(newest).getCenter(new THREE.Vector3());
  const movingConnectors = Math.max(1, getPartLocalConnectors(moving).length);

  // Current-step, previous-step, then newest targets first, so the evaluation budget is spent
  // where the user is building
  const targets = [...staticParts].sort(
    (a, b) =>
      Number(current.has(b.id)) - Number(current.has(a.id)) ||
      Number(previous.has(b.id)) - Number(previous.has(a.id)) ||
      ageOf(a.id) - ageOf(b.id)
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
            if (overlaps > 0 && !(col.collidingPairs && overlapsAreStudClutch(candPart, col.collidingPairs))) continue;

            const partnerIds = Array.from(new Set(mates.map((m) => m.partnerId))).sort();
            const minAge = Math.min(...partnerIds.map(ageOf));
            const joints = (j: string) => mates.filter((m) => m.joint === j).length;
            const cBox = boxOf(candPart);
            const inside = volume(cBox.clone().intersect(modelBox)) / Math.max(1e-6, volume(cBox));
            const nearNewest = Math.exp(-cBox.getCenter(new THREE.Vector3()).distanceTo(newestCentre) / 4);
            const features = [
              mates.length,
              partnerIds.length,
              Math.exp(-(minAge - 1) / 3),
              Math.exp(-(minAge - 1) / 15),
              partnerIds.some((id) => current.has(id)) ? 1 : 0,
              partnerIds.some((id) => previous.has(id)) ? 1 : 0,
              joints('prismatic'),
              joints('revolute'),
              joints('cylindrical'),
              mates.length - joints('prismatic') - joints('revolute') - joints('cylindrical'),
              inside,
              nearNewest,
              Math.min(1, mates.length / movingConnectors),
            ];
            const score = scoreFeatures(features, weights);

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
              features,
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
