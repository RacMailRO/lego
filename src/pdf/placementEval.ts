import * as THREE from 'three';
import type { PartInstance } from '../core/types';
import { getPartDefinition } from '../parts/library';
import { getPartWorldBounds } from '../parts/partBounds';
import { buildStaticMateIndex, detectCandidateMates } from '../simulation/candidateMates';
import { detectSceneMatesCached } from '../simulation/sceneMates';
import {
  projectWithCamera,
  rankByAutoView,
  rankByImage,
  STANDARD_VIEWS,
  viewCamera,
  type StepLayoutHint,
} from './imageRanking';
import { suggestPlacements, type PlacementSuggestion } from './placementSuggestions';

/**
 * Teacher-forced evaluation of the placement suggestions (PDF Assisted Build, plan §7).
 *
 * A reference model with `0 STEP` lines is replayed part by part in instruction order. For each
 * part, the scene holds every earlier part at its true pose (as when the user confirmed every
 * previous step), the part is dropped above the model like "Add" does in the app, and we look
 * for its true pose in the ranked suggestions:
 *  - `rank`      — connections-only ranking (M2)
 *  - `rankImage` — with a picture hint made from the true pose seen by a fixed camera, i.e. the
 *                  M3 ranking with perfect outline detection and the user's view matching the
 *                  manual (an upper bound for M3).
 * Parts whose true pose forms no connection with the earlier parts (the first part of a
 * submodel, parts held only by friction) cannot be suggested and are counted apart.
 */

export interface PartEvalResult {
  index: number;
  step: number;
  ldrawPart: string;
  /** the true pose forms at least one connection with the earlier parts */
  attachable: boolean;
  /** 1-based rank of the true pose in the pool (connections only), null = not in the pool */
  rank: number | null;
  /** 1-based rank after the ideal picture hint, null = not in the pool */
  rankImage: number | null;
  /** same, with the view estimated automatically instead of the manual's own view */
  rankAutoView: number | null;
  poolSize: number;
  ms: number;
}

export interface PlacementEvalOptions {
  /** candidates kept before re-ranking (the app uses 150) */
  pool?: number;
  /** evaluate at most this many parts (after `skip`) */
  maxParts?: number;
  /** skip the first parts (they still enter the scene) */
  skip?: number;
  /** compute the ideal-picture rank too (default true) */
  withImage?: boolean;
  /** passed to suggestPlacements (evaluated-pose budget) */
  maxEval?: number;
  /** ranking weights (default: the learned ones) */
  weights?: number[];
  /** picture weight (default IMAGE_WEIGHT) */
  imageWeight?: number;
  /** called with every part's full candidate list and the true pose's index in it (training) */
  onCandidates?: (list: PlacementSuggestion[], truthIndex: number, partIndex: number) => void;
}

/** Same pose up to the part's symmetry: same place, and same rotation or same connectors used. */
function isSamePose(
  s: Pick<PlacementSuggestion, 'position' | 'quaternion'>,
  truth: PartInstance,
  truthMates: string,
  mateSignature: (p: PartInstance) => string
): boolean {
  const d = new THREE.Vector3(...s.position).distanceTo(new THREE.Vector3(...truth.position));
  if (d > 0.15) return false;
  const qa = new THREE.Quaternion(...s.quaternion).normalize();
  const qb = new THREE.Quaternion(...truth.quaternion).normalize();
  if (qa.angleTo(qb) < 0.05) return true;
  return mateSignature({ ...truth, position: s.position, quaternion: s.quaternion }) === truthMates;
}

/** A camera looking at the scene from the front-left-top, like most instruction pictures. */
export function evalCamera(parts: PartInstance[]): THREE.PerspectiveCamera {
  const box = new THREE.Box3();
  for (const p of parts) {
    const b = getPartWorldBounds(p, getPartDefinition(p.partId));
    box.expandByPoint(b.min).expandByPoint(b.max);
  }
  const c = box.getCenter(new THREE.Vector3());
  const r = Math.max(4, box.getSize(new THREE.Vector3()).length());
  const cam = new THREE.PerspectiveCamera(30, 1, 0.1, 10000);
  cam.position.copy(c).add(new THREE.Vector3(-1, 0.9, 1).normalize().multiplyScalar(r * 2.2));
  cam.lookAt(c);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return cam;
}

/** The picture hint a perfect outline detector would return for `truth` added to `before`. */
export function idealHint(before: PartInstance[], truth: PartInstance, camera: THREE.Camera): StepLayoutHint {
  const project = projectWithCamera(camera);
  const boxOf = (ps: PartInstance[]): [number, number, number, number] => {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const p of ps) {
      const b = getPartWorldBounds(p, getPartDefinition(p.partId));
      for (const x of [b.min.x, b.max.x])
        for (const y of [b.min.y, b.max.y])
          for (const z of [b.min.z, b.max.z]) {
            const s = project(new THREE.Vector3(x, y, z));
            const px = ((s.x + 1) / 2) * 1000;
            const py = ((1 - s.y) / 2) * 1000;
            x0 = Math.min(x0, px);
            x1 = Math.max(x1, px);
            y0 = Math.min(y0, py);
            y1 = Math.max(y1, py);
          }
    }
    return [x0, y0, x1, y1];
  };
  return { diagram_size: [1000, 1000], model_bbox: boxOf([...before, truth]), regions: [boxOf([truth])] };
}

export function evaluatePlacements(
  parts: PartInstance[],
  steps: number[],
  options: PlacementEvalOptions = {}
): PartEvalResult[] {
  const pool = options.pool ?? 150;
  const skip = options.skip ?? 0;
  const maxParts = options.maxParts ?? Infinity;
  const withImage = options.withImage ?? true;
  const results: PartEvalResult[] = [];

  for (let i = Math.max(1, skip); i < parts.length && results.length < maxParts; i++) {
    const t0 = Date.now();
    const truth = parts[i];
    const before = parts.slice(0, i);
    const step = steps[i];

    const idx = buildStaticMateIndex(before, detectSceneMatesCached(before).mates);
    const mateSignature = (p: PartInstance) =>
      detectCandidateMates([p], idx)
        .map((m) => `${m.partnerId}:${m.partnerConnectorId}`)
        .sort()
        .join(',');
    const truthMates = mateSignature(truth);
    const ldrawPart = truth.partId.replace(/^ldraw-/, '');
    if (!truthMates) {
      results.push({
        index: i,
        step,
        ldrawPart,
        attachable: false,
        rank: null,
        rankImage: null,
        rankAutoView: null,
        poolSize: 0,
        ms: Date.now() - t0,
      });
      continue;
    }

    // Dropped above the model with the default orientation, like "Add" in the step tray
    let top = -Infinity;
    const centre = new THREE.Vector3();
    for (const p of before) {
      const b = getPartWorldBounds(p, getPartDefinition(p.partId));
      top = Math.max(top, b.max.y);
      centre.add(b.center);
    }
    centre.divideScalar(before.length);
    const moving: PartInstance = {
      ...truth,
      id: '__eval_moving__',
      position: [centre.x, top + 3, centre.z],
      quaternion: [0, 0, 0, 1],
    };
    const currentStepIds = new Set(before.filter((_, j) => steps[j] === step).map((p) => p.id));
    const previousStepIds = new Set(before.filter((_, j) => steps[j] === step - 1).map((p) => p.id));
    const base = suggestPlacements(moving, [...before, moving], {
      currentStepIds,
      previousStepIds,
      maxResults: options.onCandidates ? 100000 : pool,
      ...(options.maxEval ? { maxEval: options.maxEval } : {}),
      ...(options.weights ? { weights: options.weights } : {}),
    });

    const truthAsMoving = { ...truth, id: moving.id };
    const findRank = (list: Pick<PlacementSuggestion, 'position' | 'quaternion'>[]) => {
      const k = list.findIndex((s) => isSamePose(s, truthAsMoving, truthMates, mateSignature));
      return k < 0 ? null : k + 1;
    };
    if (options.onCandidates) options.onCandidates(base, (findRank(base) ?? 0) - 1, i);
    const shown = base.slice(0, pool);
    const rank = findRank(shown);
    let rankImage: number | null = rank;
    let rankAutoView: number | null = rank;
    if (withImage && rank !== null) {
      // the manual's view: one of the standard views, varying from part to part
      const v = STANDARD_VIEWS[(i * 7 + 3) % STANDARD_VIEWS.length];
      const cam = viewCamera(before, v.azimuth, v.elevation);
      const hint = idealHint(before, truth, cam);
      rankImage = findRank(rankByImage(shown, moving, before, projectWithCamera(cam), hint, options.imageWeight));
      rankAutoView = findRank(rankByAutoView(shown, moving, before, hint, options.imageWeight).ranked);
    }
    results.push({
      index: i,
      step,
      ldrawPart,
      attachable: true,
      rank,
      rankImage,
      rankAutoView,
      poolSize: shown.length,
      ms: Date.now() - t0,
    });
  }
  return results;
}

export interface PlacementEvalSummary {
  evaluated: number;
  attachable: number;
  /** share of attachable parts whose true pose is in the pool at all (generator recall) */
  inPool: number;
  top1: number;
  top3: number;
  top5: number;
  top1Image: number;
  top3Image: number;
  top5Image: number;
  top1AutoView: number;
  top3AutoView: number;
  /** expected key presses per attachable part with the picture hint: accepting rank r ≤ 5 costs
   *  r (Tab to it + Enter), otherwise a manual snap counted as 3 */
  clicksPerPart: number;
  msPerPart: number;
}

export function summarizePlacementEval(results: PartEvalResult[]): PlacementEvalSummary {
  const att = results.filter((r) => r.attachable);
  const n = Math.max(1, att.length);
  const share = (f: (r: PartEvalResult) => boolean) => att.filter(f).length / n;
  const within = (r: number | null, k: number) => r !== null && r <= k;
  const clicks = att.reduce((sum, r) => sum + (within(r.rankImage, 5) ? r.rankImage! : 3), 0) / n;
  return {
    evaluated: results.length,
    attachable: att.length,
    inPool: share((r) => r.rank !== null),
    top1: share((r) => within(r.rank, 1)),
    top3: share((r) => within(r.rank, 3)),
    top5: share((r) => within(r.rank, 5)),
    top1Image: share((r) => within(r.rankImage, 1)),
    top3Image: share((r) => within(r.rankImage, 3)),
    top5Image: share((r) => within(r.rankImage, 5)),
    top1AutoView: share((r) => within(r.rankAutoView, 1)),
    top3AutoView: share((r) => within(r.rankAutoView, 3)),
    clicksPerPart: clicks,
    msPerPart: results.reduce((s, r) => s + r.ms, 0) / Math.max(1, results.length),
  };
}
