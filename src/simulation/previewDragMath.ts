import * as THREE from 'three';

export interface ScreenDragDeltaParams {
  kind: 'rotate' | 'translate';
  pivot: readonly [number, number, number];
  axis: readonly [number, number, number];
  ratio: number;
  hitWorld: readonly [number, number, number];
  camera: THREE.Camera;
  viewportWidth: number;
  viewportHeight: number;
  dxPx: number;
  dyPx: number;
}

export interface ScreenDragDeltaResult {
  delta: number;
  usedProjection: boolean;
}

/**
 * Maps a screen-space pointer drag `(dxPx, dyPx)` onto the 3D instantaneous motion
 * tangent of a mechanism member at the pointer hit point `hitWorld`.
 *
 * Falls back cleanly to horizontal drag scaling when the click lies nearly on the
 * hinge axis or the 3D tangent projects foreshortened toward the camera.
 */
export function computeScreenDragDelta({
  kind,
  pivot,
  axis,
  ratio,
  hitWorld,
  camera,
  viewportWidth,
  viewportHeight,
  dxPx,
  dyPx,
}: ScreenDragDeltaParams): ScreenDragDeltaResult {
  const safeRatio = Math.abs(ratio) > 1e-6 ? ratio : 1;
  const fallbackDelta = (dxPx * 0.015) / safeRatio;

  const axVec = new THREE.Vector3(axis[0], axis[1], axis[2]);
  if (axVec.lengthSq() < 1e-12) {
    return { delta: fallbackDelta, usedProjection: false };
  }
  axVec.normalize();

  const tangent = new THREE.Vector3();
  if (kind === 'translate') {
    tangent.copy(axVec).multiplyScalar(safeRatio);
  } else {
    const r = new THREE.Vector3(
      hitWorld[0] - pivot[0],
      hitWorld[1] - pivot[1],
      hitWorld[2] - pivot[2],
    );
    tangent.crossVectors(axVec, r).multiplyScalar(safeRatio);
  }

  if (tangent.length() < 0.15) {
    return { delta: fallbackDelta, usedProjection: false };
  }

  const step = 0.25;
  const p0 = new THREE.Vector3(hitWorld[0], hitWorld[1], hitWorld[2]).project(camera);
  const p1 = new THREE.Vector3(
    hitWorld[0] + tangent.x * step,
    hitWorld[1] + tangent.y * step,
    hitWorld[2] + tangent.z * step,
  ).project(camera);

  const tx = (((p1.x - p0.x) * viewportWidth) / 2) / step;
  const ty = ((-(p1.y - p0.y) * viewportHeight) / 2) / step;
  const lenSq = tx * tx + ty * ty;

  if (!Number.isFinite(lenSq) || lenSq < 4) {
    return { delta: fallbackDelta, usedProjection: false };
  }

  const delta = (dxPx * tx + dyPx * ty) / Math.max(lenSq, 900);
  return { delta, usedProjection: true };
}
