import * as THREE from 'three';
import type { PartInstance } from '../core/types';
import { getPartDefinition } from '../parts/library';
import { getPartWorldBounds } from '../parts/partBounds';
import type { PlacementSuggestion } from './placementSuggestions';
import rankerWeights from './placementRankerWeights.json';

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
  /** the model without new parts drawn apart from it (service v3); null/absent = same as model_bbox */
  body_bbox?: [number, number, number, number] | null;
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

/**
 * New-part box centres as (u, v) in 0..1 of the model box, v pointing down like the image.
 * When the service gives the model body (without parts drawn apart, "in flight"), the centres
 * are taken relative to the body and kept on its border: a part drawn beside the model goes on
 * that side of it.
 */
export function hintTargets(hint: StepLayoutHint): { u: number; v: number }[] {
  const bb = hint.body_bbox ?? hint.model_bbox;
  if (!bb || hint.regions.length === 0) return [];
  const [x0, y0, x1, y1] = bb;
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  const clamp = (t: number) => (hint.body_bbox ? Math.min(1, Math.max(0, t)) : t);
  return hint.regions.map(([rx0, ry0, rx1, ry1]) => ({
    u: clamp(((rx0 + rx1) / 2 - x0) / w),
    v: clamp(((ry0 + ry1) / 2 - y0) / h),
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

/** Picture bonus at a perfect match, in ranking-score units (learned with the ranking weights) */
interface ScreenBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Screen box of the parts' bounding-box corners */
function projectedBox(parts: PartInstance[], project: ProjectFn): ScreenBox {
  const b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const p of parts)
    for (const c of boundsCorners(p)) {
      const s = project(c);
      b.minX = Math.min(b.minX, s.x);
      b.maxX = Math.max(b.maxX, s.x);
      b.minY = Math.min(b.minY, s.y);
      b.maxY = Math.max(b.maxY, s.y);
    }
  return b;
}

export const IMAGE_WEIGHT: number = rankerWeights.imageWeight ?? 12;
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
  targets: { u: number; v: number }[],
  weight: number = IMAGE_WEIGHT,
  staticBox: ScreenBox = projectedBox(staticParts, project)
): number {
  if (targets.length === 0 || staticParts.length === 0) return 0;
  const placed = { ...moving, position: suggestion.position, quaternion: suggestion.quaternion };
  let { minX, minY, maxX, maxY } = staticBox;
  for (const c of boundsCorners(placed)) {
    const s = project(c);
    minX = Math.min(minX, s.x);
    maxX = Math.max(maxX, s.x);
    minY = Math.min(minY, s.y);
    maxY = Math.max(maxY, s.y);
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
  return weight * Math.exp(-((best / IMAGE_SIGMA) ** 2));
}

export type RankedSuggestion = PlacementSuggestion & { imageScore: number; baseScore: number };

/** Adds the picture score to each suggestion and re-sorts (score = connections + picture). */
export function rankByImage(
  suggestions: (PlacementSuggestion | RankedSuggestion)[],
  moving: PartInstance,
  staticParts: PartInstance[],
  project: ProjectFn,
  hint: StepLayoutHint | null,
  weight: number = IMAGE_WEIGHT
): RankedSuggestion[] {
  const targets = hint ? hintTargets(hint) : [];
  const box = targets.length > 0 ? projectedBox(staticParts, project) : null;
  return suggestions
    .map((s) => {
      const base = 'baseScore' in s ? s.baseScore : s.score;
      const img = box ? imageScore(s, moving, staticParts, project, targets, weight, box) : 0;
      return { ...s, baseScore: base, imageScore: img, score: base + img };
    })
    .sort((a, b) => b.score - a.score);
}

/** Azimuth/elevation (degrees) of the views instruction pictures are drawn from. */
export const STANDARD_VIEWS: { azimuth: number; elevation: number }[] = [0, 45, 90, 135, 180, 225, 270, 315].flatMap(
  (azimuth) => [20, 35, 50].map((elevation) => ({ azimuth, elevation }))
);

/** A camera framing `parts` from the given azimuth (around +Y) and elevation, in degrees. */
export function viewCamera(parts: PartInstance[], azimuth: number, elevation: number): THREE.PerspectiveCamera {
  const box = new THREE.Box3();
  for (const p of parts) {
    const b = getPartWorldBounds(p, getPartDefinition(p.partId));
    box.expandByPoint(new THREE.Vector3(b.min.x, b.min.y, b.min.z)).expandByPoint(new THREE.Vector3(b.max.x, b.max.y, b.max.z));
  }
  const c = box.getCenter(new THREE.Vector3());
  const r = Math.max(4, box.getSize(new THREE.Vector3()).length());
  const az = THREE.MathUtils.degToRad(azimuth);
  const el = THREE.MathUtils.degToRad(elevation);
  const dir = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
  const cam = new THREE.PerspectiveCamera(30, 1, 0.1, 10000);
  cam.position.copy(c).addScaledVector(dir, r * 2.2);
  cam.lookAt(c);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return cam;
}

function projectedAspect(parts: PartInstance[], project: ProjectFn): number {
  const b = projectedBox(parts, project);
  return Math.max(1e-6, b.maxX - b.minX) / Math.max(1e-6, b.maxY - b.minY);
}

/**
 * Picture ranking without the user turning the model: every standard view is tried, and the
 * view kept is the one where the model's outline has the picture's proportions and where the
 * best candidate (connections + picture) scores highest.
 */
export function rankByAutoView(
  suggestions: (PlacementSuggestion | RankedSuggestion)[],
  moving: PartInstance,
  staticParts: PartInstance[],
  hint: StepLayoutHint | null,
  weight: number = IMAGE_WEIGHT
): { ranked: RankedSuggestion[]; view: { azimuth: number; elevation: number } | null } {
  const bb = hint?.body_bbox ?? hint?.model_bbox;
  if (!hint || !bb || hint.regions.length === 0 || staticParts.length === 0) {
    return { ranked: rankByImage(suggestions, moving, staticParts, () => ({ x: 0, y: 0 }), null), view: null };
  }
  const picAspect = Math.max(1, bb[2] - bb[0]) / Math.max(1, bb[3] - bb[1]);
  let best: { ranked: RankedSuggestion[]; view: { azimuth: number; elevation: number }; value: number } | null = null;
  for (const view of STANDARD_VIEWS) {
    const project = projectWithCamera(viewCamera(staticParts, view.azimuth, view.elevation));
    const aspectError = Math.abs(Math.log(projectedAspect(staticParts, project) / picAspect));
    const ranked = rankByImage(suggestions, moving, staticParts, project, hint, weight);
    const value = (ranked[0]?.score ?? 0) - weight * 2 * aspectError;
    if (!best || value > best.value) best = { ranked, view, value };
  }
  return { ranked: best!.ranked, view: best!.view };
}
