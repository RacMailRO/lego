import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { computeScreenDragDelta } from './previewDragMath';

function makeOrthoFrontCamera(): THREE.OrthographicCamera {
  // Looking down +Z toward origin (X right, Y up), spanning [-10, 10] in world on 1000x1000 viewport (50 px/stud)
  const cam = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 100);
  cam.position.set(0, 0, 20);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld(true);
  return cam;
}

describe('computeScreenDragDelta (camera-projected 3D pointer drag)', () => {
  it('tracks a rotating door or arm 1:1 with cursor pixel motion perpendicular to the hinge', () => {
    const camera = makeOrthoFrontCamera();
    // Door hinges around +Z at origin; clicked at (4, 0, 0), so tangent = Z x (4,0,0) = (0, +4, 0) (up in Y = negative dyPx)
    const res = computeScreenDragDelta({
      kind: 'rotate',
      pivot: [0, 0, 0],
      axis: [0, 0, 1],
      ratio: 1,
      hitWorld: [4, 0, 0],
      camera,
      viewportWidth: 1000,
      viewportHeight: 1000,
      dxPx: 0,
      dyPx: -100, // upward drag -> +0.5 rad (4 * 0.5 = 2 studs = 100 px)
    });

    expect(res.usedProjection).toBe(true);
    expect(res.delta).toBeCloseTo(0.5, 4);
  });

  it('tracks a prismatic sliding mechanism along its world axis projection', () => {
    const camera = makeOrthoFrontCamera();
    // Slides along +X with ratio 1 at 50 px/stud: 75px rightward drag -> 1.5 studs
    const res = computeScreenDragDelta({
      kind: 'translate',
      pivot: [0, 0, 0],
      axis: [1, 0, 0],
      ratio: 1,
      hitWorld: [0, 0, 0],
      camera,
      viewportWidth: 1000,
      viewportHeight: 1000,
      dxPx: 75,
      dyPx: 0,
    });

    expect(res.usedProjection).toBe(true);
    expect(res.delta).toBeCloseTo(1.5, 4);
  });

  it('falls back smoothly when clicking directly on the hinge axis or viewing edge-on', () => {
    const camera = makeOrthoFrontCamera();
    const nearAxis = computeScreenDragDelta({
      kind: 'rotate',
      pivot: [2, 3, 0],
      axis: [0, 1, 0],
      ratio: 2,
      hitWorld: [2, 3.05, 0], // tiny lever arm -> |tangent| < 0.15
      camera,
      viewportWidth: 1000,
      viewportHeight: 1000,
      dxPx: 40,
      dyPx: 10,
    });
    expect(nearAxis.usedProjection).toBe(false);
    expect(nearAxis.delta).toBeCloseTo((40 * 0.015) / 2, 6);

    // Motion tangent straight along camera view axis (-Z) projects to ~0 screen pixels
    const foreshortened = computeScreenDragDelta({
      kind: 'translate',
      pivot: [0, 0, 0],
      axis: [0, 0, 1],
      ratio: 1,
      hitWorld: [0, 0, 0],
      camera,
      viewportWidth: 1000,
      viewportHeight: 1000,
      dxPx: 40,
      dyPx: 10,
    });
    expect(foreshortened.usedProjection).toBe(false);
    expect(foreshortened.delta).toBeCloseTo(40 * 0.015, 6);
  });
});
