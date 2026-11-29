import { useCallback, useSyncExternalStore } from 'react';

export const MOBILE_MAX_WIDTH = 767;
export const OVERLAY_MAX_WIDTH = 1023;

function subscribeMediaQuery(query: string, callback: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mql = window.matchMedia(query);
  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', callback);
    return () => mql.removeEventListener('change', callback);
  }
  mql.addListener(callback);
  return () => mql.removeListener(callback);
}

function getMediaQuerySnapshot(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia(query).matches;
}

function getServerSnapshot(): boolean {
  return false;
}

function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeMediaQuery(query, onStoreChange),
    [query]
  );
  const getSnapshot = useCallback(() => getMediaQuerySnapshot(query), [query]);
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export interface ViewportMode {
  isMobile: boolean;
  isOverlayLayout: boolean;
  isCoarsePointer: boolean;
}

export function useViewportMode(): ViewportMode {
  const isMobile = useMediaQuery(`(max-width: ${MOBILE_MAX_WIDTH}px)`);
  const isOverlayLayout = useMediaQuery(`(max-width: ${OVERLAY_MAX_WIDTH}px)`);
  const isCoarsePointer = useMediaQuery('(pointer: coarse), (hover: none)');
  return { isMobile, isOverlayLayout, isCoarsePointer };
}
