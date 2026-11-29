import { create } from 'zustand';
import { useStudioStore } from '../store/useStudioStore';
import { suggestPlacements, type PlacementSuggestion } from './placementSuggestions';

/** What happened to the suggestions offered for one part (kept for the step's training record). */
export interface SuggestionLogEntry {
  instance_id: string;
  ldraw_part: string;
  offered: number;
  /** 1-based rank the user accepted, or null when the part was placed by hand */
  accepted_rank: number | null;
}

interface PlacementSuggestionState {
  partId: string | null;
  suggestions: PlacementSuggestion[];
  activeIndex: number;
  computing: boolean;
  log: Record<string, SuggestionLogEntry>;

  /** Computes suggestions for a scene part; `preferredTargetIds` = parts of the current/previous steps */
  suggestFor: (partId: string, preferredTargetIds?: string[]) => Promise<void>;
  cycle: (delta: number) => void;
  setActive: (index: number) => void;
  /** Places the part at suggestion `index` (default: the highlighted one) */
  accept: (index?: number) => void;
  dismiss: () => void;
}

export const usePlacementSuggestions = create<PlacementSuggestionState>((set, get) => ({
  partId: null,
  suggestions: [],
  activeIndex: 0,
  computing: false,
  log: {},

  suggestFor: async (partId, preferredTargetIds = []) => {
    const studio = useStudioStore.getState();
    const moving = studio.parts.find((p) => p.id === partId);
    if (!moving) return;
    set({ partId, suggestions: [], activeIndex: 0, computing: true });
    // let the "computing" state paint before the synchronous search
    await new Promise((r) => setTimeout(r, 0));
    const suggestions = suggestPlacements(moving, useStudioStore.getState().parts, {
      preferredTargetIds: new Set(preferredTargetIds),
      maxResults: 5,
    });
    if (get().partId !== partId) return; // superseded
    const log = { ...get().log };
    log[partId] = {
      instance_id: partId,
      ldraw_part: moving.partId.replace(/^ldraw-/, ''),
      offered: suggestions.length,
      accepted_rank: null,
    };
    set({ suggestions, activeIndex: 0, computing: false, log });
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
      suggestions: [],
      activeIndex: 0,
      log: entry ? { ...log, [partId]: { ...entry, accepted_rank: i + 1 } } : log,
    });
  },

  dismiss: () => set({ partId: null, suggestions: [], activeIndex: 0, computing: false }),
}));
