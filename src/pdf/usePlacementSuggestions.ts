import { create } from 'zustand';
import type { Quat, Vec3 } from '../core/types';
import { getViewportCamera } from '../components/viewport/Viewport3D';
import { useStudioStore } from '../store/useStudioStore';
import { projectWithCamera, rankByAutoView, rankByImage, type RankedSuggestion, type StepLayoutHint } from './imageRanking';
import { suggestPlacements } from './placementSuggestions';

/** What happened to the suggestions offered for one part (kept for the step's training record). */
export interface SuggestionLogEntry {
  instance_id: string;
  ldraw_part: string;
  offered: number;
  /** 1-based rank the user accepted, or null when the part was placed by hand */
  accepted_rank: number | null;
  /** whether a step-picture hint was used for the ranking (M3) */
  image_ranked?: boolean;
  /**
   * The poses offered (best first, as last shown). With the part's final pose in the record they
   * are the rejected candidates a ranker learns from (M4).
   */
  offered_poses?: { position: Vec3; quaternion: Quat; score: number; image_score: number; features: number[] }[];
  /** Tab / arrow presses through the suggestions */
  cycles?: number;
  /** the user hid the suggestions (Esc) */
  dismissed?: boolean;
  /** time from showing the suggestions to accepting one */
  ms_to_accept?: number | null;
}

/** Parts the new part most likely attaches to (current and previous PDF step) */
export interface StepTargets {
  current: string[];
  previous: string[];
}

const SHOWN = 5;
/** candidates kept by connection score before the picture re-ranks them */
const POOL = 150;

const offeredPoses = (pool: RankedSuggestion[]): NonNullable<SuggestionLogEntry['offered_poses']> =>
  pool.slice(0, SHOWN).map((s) => ({
    position: s.position,
    quaternion: s.quaternion,
    score: Math.round(s.score * 100) / 100,
    image_score: Math.round(s.imageScore * 100) / 100,
    features: s.features.map((f) => Math.round(f * 1000) / 1000),
  }));

/** when the current suggestions were shown (not part of the record) */
let shownAt = 0;

interface PlacementSuggestionState {
  partId: string | null;
  /** ranked pool (best first); the first SHOWN are offered */
  pool: RankedSuggestion[];
  suggestions: RankedSuggestion[];
  hint: StepLayoutHint | null;
  activeIndex: number;
  /** suggestion under the mouse (its marker or its button): the only one drawn as a ghost */
  hoverIndex: number | null;
  /** Tab / digit keys were used: the highlighted suggestion is drawn without hovering */
  keyboard: boolean;
  /** the part's pose when the suggestions were made: moving it away from there places it */
  restPose: { position: Vec3; quaternion: Quat } | null;
  computing: boolean;
  log: Record<string, SuggestionLogEntry>;

  /**
   * Computes suggestions for a scene part. `targets` = parts of the current/previous steps (a
   * plain list counts as the current step); `hint` = where the step picture draws the new parts
   * (M3), or null.
   */
  suggestFor: (partId: string, targets?: string[] | StepTargets, hint?: StepLayoutHint | null) => Promise<void>;
  /** Re-ranks the current pool with the picture hint from the current 3D view */
  rerank: () => void;
  cycle: (delta: number) => void;
  setActive: (index: number) => void;
  setHover: (index: number | null) => void;
  /** Places the part at suggestion `index` (default: the highlighted one) */
  accept: (index?: number) => void;
  dismiss: () => void;
}

/**
 * Ranks the pool with the step picture. `view` 'auto' tries the standard instruction views and
 * keeps the one matching the picture best (no need to turn the model); 'camera' uses the
 * current 3D view (the "↻ Reordonează" button).
 */
function rank(
  pool: RankedSuggestion[] | Parameters<typeof rankByImage>[0],
  partId: string,
  hint: StepLayoutHint | null,
  view: 'auto' | 'camera'
) {
  const studio = useStudioStore.getState();
  const moving = studio.parts.find((p) => p.id === partId);
  const statics = studio.parts.filter((p) => p.id !== partId);
  if (moving && view === 'auto') return rankByAutoView(pool, moving, statics, hint).ranked;
  const camera = getViewportCamera();
  if (!moving || !camera) {
    return rankByImage(pool, moving ?? studio.parts[0], [], () => ({ x: 0, y: 0 }), null);
  }
  return rankByImage(pool, moving, statics, projectWithCamera(camera), hint);
}

export const usePlacementSuggestions = create<PlacementSuggestionState>((set, get) => ({
  partId: null,
  pool: [],
  suggestions: [],
  hint: null,
  activeIndex: 0,
  hoverIndex: null,
  keyboard: false,
  restPose: null,
  computing: false,
  log: {},

  suggestFor: async (partId, targets = [], hint = null) => {
    const studio = useStudioStore.getState();
    const moving = studio.parts.find((p) => p.id === partId);
    if (!moving) return;
    set({
      partId,
      pool: [],
      suggestions: [],
      hint,
      activeIndex: 0,
      hoverIndex: null,
      keyboard: false,
      restPose: { position: [...moving.position] as Vec3, quaternion: [...moving.quaternion] as Quat },
      computing: true,
    });
    // let the "computing" state paint before the synchronous search
    await new Promise((r) => setTimeout(r, 0));
    const t: StepTargets = Array.isArray(targets) ? { current: targets, previous: [] } : targets;
    const base = suggestPlacements(moving, useStudioStore.getState().parts, {
      currentStepIds: new Set(t.current),
      previousStepIds: new Set(t.previous),
      maxResults: POOL,
    });
    if (get().partId !== partId) return; // superseded
    const pool = rank(base, partId, hint, 'auto');
    const log = { ...get().log };
    log[partId] = {
      instance_id: partId,
      ldraw_part: moving.partId.replace(/^ldraw-/, ''),
      offered: Math.min(SHOWN, pool.length),
      accepted_rank: null,
      image_ranked: Boolean(hint && hint.regions.length > 0),
      offered_poses: offeredPoses(pool),
      cycles: 0,
      dismissed: false,
      ms_to_accept: null,
    };
    shownAt = Date.now();
    set({ pool, suggestions: pool.slice(0, SHOWN), activeIndex: 0, computing: false, log });
  },

  rerank: () => {
    const { partId, pool, hint } = get();
    if (!partId || pool.length === 0) return;
    const ranked = rank(pool, partId, hint, 'camera');
    const log = get().log;
    const entry = log[partId];
    set({
      pool: ranked,
      suggestions: ranked.slice(0, SHOWN),
      activeIndex: 0,
      ...(entry ? { log: { ...log, [partId]: { ...entry, offered_poses: offeredPoses(ranked) } } } : {}),
    });
  },

  cycle: (delta) => {
    const { suggestions, partId, log } = get();
    const n = suggestions.length;
    if (n === 0) return;
    const entry = partId ? log[partId] : undefined;
    set({
      activeIndex: (get().activeIndex + delta + n) % n,
      keyboard: true,
      hoverIndex: null,
      ...(entry && partId ? { log: { ...log, [partId]: { ...entry, cycles: (entry.cycles ?? 0) + 1 } } } : {}),
    });
  },

  setActive: (index) => {
    if (index >= 0 && index < get().suggestions.length) set({ activeIndex: index });
  },

  setHover: (index) => {
    if (index === null) set({ hoverIndex: null });
    else if (index >= 0 && index < get().suggestions.length) set({ hoverIndex: index, activeIndex: index, keyboard: false });
  },

  accept: (index) => {
    const { partId, suggestions, activeIndex, log } = get();
    const i = index ?? activeIndex;
    const s = suggestions[i];
    if (!partId || !s) return;
    const studio = useStudioStore.getState();
    studio.setSelectedIds([partId]);
    studio.pushHistory();
    useStudioStore.getState().applySnapCandidate(s.candidate);
    const entry = log[partId];
    set({
      partId: null,
      pool: [],
      suggestions: [],
      activeIndex: 0,
      hoverIndex: null,
      keyboard: false,
      restPose: null,
      log: entry
        ? { ...log, [partId]: { ...entry, accepted_rank: i + 1, ms_to_accept: shownAt ? Date.now() - shownAt : null } }
        : log,
    });
  },

  dismiss: () => {
    const { partId, log } = get();
    const entry = partId ? log[partId] : undefined;
    set({
      partId: null,
      pool: [],
      suggestions: [],
      activeIndex: 0,
      hoverIndex: null,
      keyboard: false,
      restPose: null,
      computing: false,
      ...(entry && partId ? { log: { ...log, [partId]: { ...entry, dismissed: true } } } : {}),
    });
  },
}));
