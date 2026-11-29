import { create } from 'zustand';
import { getViewportCamera } from '../components/viewport/Viewport3D';
import { useStudioStore } from '../store/useStudioStore';
import { projectWithCamera, rankByImage, type RankedSuggestion, type StepLayoutHint } from './imageRanking';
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
}

const SHOWN = 5;
/** candidates kept by connection score before the picture re-ranks them */
const POOL = 20;

interface PlacementSuggestionState {
  partId: string | null;
  /** ranked pool (best first); the first SHOWN are offered */
  pool: RankedSuggestion[];
  suggestions: RankedSuggestion[];
  hint: StepLayoutHint | null;
  activeIndex: number;
  computing: boolean;
  log: Record<string, SuggestionLogEntry>;

  /**
   * Computes suggestions for a scene part. `preferredTargetIds` = parts of the current/previous
   * steps; `hint` = where the step picture draws the new parts (M3), or null.
   */
  suggestFor: (partId: string, preferredTargetIds?: string[], hint?: StepLayoutHint | null) => Promise<void>;
  /** Re-ranks the current pool with the picture hint from the current 3D view */
  rerank: () => void;
  cycle: (delta: number) => void;
  setActive: (index: number) => void;
  /** Places the part at suggestion `index` (default: the highlighted one) */
  accept: (index?: number) => void;
  dismiss: () => void;
}

function rank(pool: RankedSuggestion[] | Parameters<typeof rankByImage>[0], partId: string, hint: StepLayoutHint | null) {
  const studio = useStudioStore.getState();
  const moving = studio.parts.find((p) => p.id === partId);
  const camera = getViewportCamera();
  if (!moving || !camera) {
    return rankByImage(pool, moving ?? studio.parts[0], [], () => ({ x: 0, y: 0 }), null);
  }
  const statics = studio.parts.filter((p) => p.id !== partId);
  return rankByImage(pool, moving, statics, projectWithCamera(camera), hint);
}

export const usePlacementSuggestions = create<PlacementSuggestionState>((set, get) => ({
  partId: null,
  pool: [],
  suggestions: [],
  hint: null,
  activeIndex: 0,
  computing: false,
  log: {},

  suggestFor: async (partId, preferredTargetIds = [], hint = null) => {
    const studio = useStudioStore.getState();
    const moving = studio.parts.find((p) => p.id === partId);
    if (!moving) return;
    set({ partId, pool: [], suggestions: [], hint, activeIndex: 0, computing: true });
    // let the "computing" state paint before the synchronous search
    await new Promise((r) => setTimeout(r, 0));
    const base = suggestPlacements(moving, useStudioStore.getState().parts, {
      preferredTargetIds: new Set(preferredTargetIds),
      maxResults: POOL,
    });
    if (get().partId !== partId) return; // superseded
    const pool = rank(base, partId, hint);
    const log = { ...get().log };
    log[partId] = {
      instance_id: partId,
      ldraw_part: moving.partId.replace(/^ldraw-/, ''),
      offered: Math.min(SHOWN, pool.length),
      accepted_rank: null,
      image_ranked: Boolean(hint && hint.regions.length > 0),
    };
    set({ pool, suggestions: pool.slice(0, SHOWN), activeIndex: 0, computing: false, log });
  },

  rerank: () => {
    const { partId, pool, hint } = get();
    if (!partId || pool.length === 0) return;
    const ranked = rank(pool, partId, hint);
    set({ pool: ranked, suggestions: ranked.slice(0, SHOWN), activeIndex: 0 });
  },

  cycle: (delta) => {
    const n = get().suggestions.length;
    if (n === 0) return;
    set({ activeIndex: (get().activeIndex + delta + n) % n });
  },

  setActive: (index) => {
    if (index >= 0 && index < get().suggestions.length) set({ activeIndex: index });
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
      log: entry ? { ...log, [partId]: { ...entry, accepted_rank: i + 1 } } : log,
    });
  },

  dismiss: () => set({ partId: null, pool: [], suggestions: [], activeIndex: 0, computing: false }),
}));
