/**
 * Yields to the browser paint/event loop without stalling in background tabs
 * where requestAnimationFrame is throttled or paused.
 */
export function yieldFrame(): Promise<void> {
  return new Promise<void>((resolve) => {
    const isHidden =
      typeof document !== 'undefined' && document.visibilityState === 'hidden';
    if (isHidden || typeof requestAnimationFrame === 'undefined') {
      setTimeout(resolve, 0);
      return;
    }

    let settled = false;
    let rafId = 0;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(rafId);
      resolve();
    }, 16);

    rafId = requestAnimationFrame(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setTimeout(resolve, 0);
    });
  });
}
