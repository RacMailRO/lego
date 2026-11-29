/**
 * Computes camera distance from target bounds radius, adjusting for portrait viewports
 * (aspect < 1) where horizontal FOV narrows so the model still fits cleanly on screen.
 */
export function computeFittedCameraDistance(
  radius: number,
  aspect: number,
  baseFactor = 1.8
): number {
  const base = radius * baseFactor;
  if (!Number.isFinite(aspect) || aspect <= 0 || aspect >= 1) return base;
  return base / Math.max(aspect, 0.42);
}
