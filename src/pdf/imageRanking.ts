import * as THREE from 'three';
import type { PartInstance } from '../core/types';
import { getPartDefinition } from '../parts/library';
import { getPartWorldBounds } from '../parts/partBounds';
import type { PlacementSuggestion } from './placementSuggestions';

/**
 * Picture-based ranking of placement suggestions (PDF Assisted Build, M3).
 *
 * The step picture says *where on the model* the new part is drawn: the service returns the
 * outlined new-part boxes and the model's box in diagram pixels. From the current 3D view we
 * project each candidate and the model the same way, and favour candidates whose position
 * relative to the model matches a new-part box. This only needs the user to look at the model
 * roughly like the manual does; no camera estimation or rendering is involved.
 */

/** GET /projects/{id}/steps/{key}/layout */
export interface StepLayoutHint {
  diagram_size: [number, number];
  model_bbox: [number, number, number, number] | null;
  regions: [number, number, number, number][];
}

/** Projects a world point to normalised device coordinates (x right, y up, both −1..1). */
export type ProjectFn = (v: THREE.Vector3) => { x: number; y: number };

export function projectWithCamera(camera: THREE.Camera): ProjectFn {
  const tmp = new THREE.Vector3();
  return (v) => {
    tmp.copy(v).project(camera);
    return { x: tmp.x, y: tmp.y };
  };
}

/** New-part box centres as (u, v) in 0..1 of the model box, v pointing down like the image. */
export function hintTargets(hint: StepLayoutHint): { u: number; v: number }[] {
  const bb = hint.model_bbox;
  if (!bb || hint.regions.length === 0) return [];
  const [x0, y0, x1, y1] = bb;
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  return hint.regions.map(([rx0, ry0, rx1, ry1]) => ({
    u: ((rx0 + rx1) / 2 - x0) / w,
    v: ((ry0 + ry1) / 2 - y0) / h,
  }));
}

function boundsCorners(
  part: Pick<PartInstance, 'partId' | 'position' | 'quaternion' | 'scale'>
): THREE.Vector3[] {
  const b = getPartWorldBounds(part, getPartDefinition(part.partId));
  const out: THREE.Vector3[] = [];
  for (const x of [b.min.x, b.max.x])
    for (const y of [b.min.y, b.max.y])
      for (const z of [b.min.z, b.max.z]) out.push(new THREE.Vector3(x, y, z));
  return out;
}

export const IMAGE_WEIGHT = 12;
/** Distance (in model-box units) at which the picture bonus has dropped to 1/e */
export const IMAGE_SIGMA = 0.2;

/**
 * Picture score (0..IMAGE_WEIGHT) of one candidate: how close the candidate's centre, relative
 * to the box of (model + candidate) on screen, is to the nearest outlined new part relative to
 * the model box in the step picture.
 */
export function imageScore(
  suggestion: Pick<PlacementSuggestion, 'position' | 'quaternion'>,
  moving: PartInstance,
  staticParts: PartInstance[],
  project: ProjectFn,
  targets: { u: number; v: number }[]
): number {
  if (targets.length === 0 || staticParts.length === 0) return 0;
  const placed = { ...moving, position: suggestion.position, quaternion: suggestion.quaternion };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of [...staticParts, placed]) {
    for (const c of boundsCorners(p)) {
      const s = project(c);
      minX = Math.min(minX, s.x);
      maxX = Math.max(maxX, s.x);
      minY = Math.min(minY, s.y);
      maxY = Math.max(maxY, s.y);
    }
  }
  const w = maxX - minX;
  const h = maxY - minY;
  if (!(w > 1e-6) || !(h > 1e-6)) return 0;
  const centre = getPartWorldBounds(placed, getPartDefinition(placed.partId)).center;
  const s = project(centre);
  const u = (s.x - minX) / w;
  const v = (maxY - s.y) / h; // screen y up -> image y down
  let best = Infinity;
  for (const t of targets) best = Math.min(best, Math.hypot(u - t.u, v - t.v));
  return IMAGE_WEIGHT * Math.exp(-((best / IMAGE_SIGMA) ** 2));
}

export type RankedSuggestion = PlacementSuggestion & { imageScore: number; baseScore: number };

/** Adds the picture score to each suggestion and re-sorts (score = connections + picture). */
export function rankByImage(
  suggestions: (PlacementSuggestion | RankedSuggestion)[],
  moving: PartInstance,
  staticParts: PartInstance[],
  project: ProjectFn,
  hint: StepLayoutHint | null
): RankedSuggestion[] {
  const targets = hint ? hintTargets(hint) : [];
  return suggestions
    .map((s) => {
      const base = 'baseScore' in s ? s.baseScore : s.score;
      const img = imageScore(s, moving, staticParts, project, targets);
      return { ...s, baseScore: base, imageScore: img, score: base + img };
    })
    .sort((a, b) => b.score - a.score);
}
