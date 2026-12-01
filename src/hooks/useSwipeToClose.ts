import { useRef } from 'react';
import type React from 'react';

const MIN_DISTANCE_PX = 70;
const HORIZONTAL_RATIO = 1.5;

/**
 * Touch handlers that call `onClose` when the user swipes horizontally in `direction`
 * (e.g. a left drawer closes on a swipe to the left). Gestures starting on form
 * controls or inside `[data-no-swipe]` (sliders, horizontal scrollers) are ignored.
 */
export function useSwipeToClose(direction: 'left' | 'right', onClose: () => void) {
  const start = useRef<{ x: number; y: number } | null>(null);

  const onTouchStart = (e: React.TouchEvent) => {
    const target = e.target as HTMLElement | null;
    if (e.touches.length !== 1 || target?.closest('input,select,textarea,[data-no-swipe]')) {
      start.current = null;
      return;
    }
    start.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  };

  const onTouchEnd = (e: React.TouchEvent) => {
    const s = start.current;
    start.current = null;
    if (!s || e.changedTouches.length === 0) return;
    const dx = e.changedTouches[0].clientX - s.x;
    const dy = e.changedTouches[0].clientY - s.y;
    const signed = direction === 'left' ? -dx : dx;
    if (signed >= MIN_DISTANCE_PX && Math.abs(dx) >= Math.abs(dy) * HORIZONTAL_RATIO) {
      onClose();
    }
  };

  return { onTouchStart, onTouchEnd };
}
