import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  autoResolvePartOverlaps,
  buildCollisionContext,
  buildGeometrySubBoxes,
  createOBB,
  detectPoseCollisions,
  findMotionLimits,
  obbIntersects,
  probeBoundaryCollisions,
} from './collision';
import { detectSceneMatesCached, findMisalignedConnectors } from './sceneMates';
import { preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import { getCachedLDrawGeometry } from '../ldraw/ldrawLoader';
import { getPartDefinition } from '../parts/library';
import { buildTwoSpeedGearboxProject } from './gearboxDemo';
import {
  buildChainDriveDemoProject,
  buildGearTrainDemoProject,
  buildRackPinionDemoProject,
  buildSliderCrankDemoProject,
} from './movements507Demo';
import type { PartInstance, Quat, Vec3 } from '../core/types';

function makeBeamPart(id: string, pos: Vec3, quat: Quat = [0, 0, 0, 1]): PartInstance {
  return {
    id,
    partId: 'beam-5m',
    name: id,
    position: pos,
    quaternion: quat,
    color: '#ffffff',
    groupId: null,
    lockedAxes: { x: false, y: false, z: false },
  };
}

describe('collision (Stage 5 OBB SAT & automatic travel limits)', () => {
  it('detects intersecting vs separated rotated OBBs via 15-axis SAT', () => {
    const half = new THREE.Vector3(2, 0.4, 0.4);
    const q45 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 4);
    const q: Quat = [q45.x, q45.y, q45.z, q45.w];

    const a = createOBB([0, 0, 0], q, half);
    const bHit = createOBB([1.5, 1.5, 0], [0, 0, 0, 1], half);
    const bMiss = createOBB([3.5, 3.5, 0], [0, 0, 0, 1], half);

    expect(obbIntersects(a, bHit)).toBe(true);
    expect(obbIntersects(a, bMiss)).toBe(false);
  });

  it('automatically finds collision-free angular travel limits for a swinging arm', () => {
    // Arm of length 5M pivoted at origin (0, 0, 0), initially horizontal along +X
    // Obstacle beam placed at (0, 2.2, 0) so swinging upward (+Z rotation) hits it around ~30°
    const arm = makeBeamPart('arm', [2.0, 0, 0]);
    const obstacle = makeBeamPart('obstacle', [2.0, 2.2, 0]);
    const parts = [arm, obstacle];
    const anchoredIds = new Set(['obstacle']);

    const ctx = buildCollisionContext(parts, []);

    const evalUpdates = (angleRad: number) => {
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), angleRad);
      const pos = new THREE.Vector3(2.0, 0, 0).applyQuaternion(q);
      return [
        {
          id: 'arm',
          position: [pos.x, pos.y, pos.z] as Vec3,
          quaternion: [q.x, q.y, q.z, q.w] as Quat,
        },
      ];
    };

    const limits = findMotionLimits(evalUpdates, parts, ctx, anchoredIds, Math.PI);

    expect(limits.boundedPos).toBe(true);
    expect(limits.maxRad).toBeGreaterThan(0.15);
    expect(limits.maxRad).toBeLessThan(0.9);
    // At the discovered maxRad, there must be zero collisions
    expect(detectPoseCollisions(evalUpdates(limits.maxRad), parts, ctx, anchoredIds).count).toBe(0);
    // Slightly past maxRad, a collision is detected
    expect(
      detectPoseCollisions(evalUpdates(limits.maxRad + 0.15), parts, ctx, anchoredIds).count
    ).toBeGreaterThan(0);
  });

  it('does not collapse travel limits to 0..0 when checkRestOverlaps is false and a part touches chassis at rest', () => {
    const arm = makeBeamPart('arm', [2.0, 0, 0]);
    const restHousing = makeBeamPart('housing', [0, 0.4, 0]); // touches arm at rest (0 rad)
    const obstacle = makeBeamPart('obstacle', [2.0, 2.2, 0]);
    const parts = [arm, restHousing, obstacle];
    const anchoredIds = new Set(['housing', 'obstacle']);

    // Fast preview mode skips O(N^2) rest-overlap check at load time
    const ctx = buildCollisionContext(parts, [], { checkRestOverlaps: false });
    expect(ctx.restOverlaps.size).toBe(0);

    const evalUpdates = (angleRad: number) => {
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), angleRad);
      const pos = new THREE.Vector3(2.0, 0, 0).applyQuaternion(q);
      return [
        {
          id: 'arm',
          position: [pos.x, pos.y, pos.z] as Vec3,
          quaternion: [q.x, q.y, q.z, q.w] as Quat,
        },
      ];
    };

    const limits = findMotionLimits(evalUpdates, parts, ctx, anchoredIds, Math.PI);
    expect(limits.maxRad).toBeGreaterThan(0.15);
    expect(limits.minRad).toBeLessThan(-0.15);
  });

  it('buildGeometrySubBoxes leaves concave empty space clear for L-shaped meshes while catching solid arm hits', () => {
    // Build a synthetic L-shaped BufferGeometry: arm X in [0..4, 0..1, 0..1], arm Y in [0..1, 0..3, 0..1]
    const arm1 = new THREE.BoxGeometry(4, 1, 1);
    arm1.translate(2, 0.5, 0.5);
    const arm2 = new THREE.BoxGeometry(1, 3, 1);
    arm2.translate(0.5, 1.5, 0.5);

    const p1 = arm1.toNonIndexed().attributes.position;
    const p2 = arm2.toNonIndexed().attributes.position;
    const merged = new Float32Array((p1.count + p2.count) * 3);
    merged.set(p1.array as Float32Array, 0);
    merged.set(p2.array as Float32Array, p1.count * 3);
    const lGeom = new THREE.BufferGeometry();
    lGeom.setAttribute('position', new THREE.BufferAttribute(merged, 3));

    const subBoxes = buildGeometrySubBoxes(lGeom, 0.25, 0.05);
    expect(subBoxes.length).toBeGreaterThan(1);

    // Point in the concave empty corner (x=2.5, y=2.0, z=0.5) should NOT intersect any sub-box
    const cornerBox = createOBB([2.5, 2.0, 0.5], [0, 0, 0, 1], new THREE.Vector3(0.3, 0.3, 0.3));
    const hitsCorner = subBoxes.some((sb) =>
      obbIntersects(cornerBox, createOBB(sb.center, [0, 0, 0, 1], new THREE.Vector3(...sb.half)))
    );
    expect(hitsCorner).toBe(false);

    // Point inside the solid horizontal arm (x=2.5, y=0.5, z=0.5) MUST intersect
    const armBox = createOBB([2.5, 0.5, 0.5], [0, 0, 0, 1], new THREE.Vector3(0.3, 0.3, 0.3));
    const hitsArm = subBoxes.some((sb) =>
      obbIntersects(armBox, createOBB(sb.center, [0, 0, 0, 1], new THREE.Vector3(...sb.half)))
    );
    expect(hitsArm).toBe(true);
  });

  it('probeBoundaryCollisions identifies the exact moving part, obstacle, and ghost pose past a limit', () => {
    const parts = [
      makeBeamPart('arm', [0, 0, 0]),
      makeBeamPart('wall', [3.2, 0, 2.2]),
    ];
    const ctx = buildCollisionContext(parts, []);
    const anchoredIds = new Set(['wall']);

    const evalUpdates = (rad: number) => {
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rad);
      const pos = new THREE.Vector3(2, 0, 0).applyQuaternion(q);
      return [
        {
          id: 'arm',
          position: [pos.x, pos.y, pos.z] as Vec3,
          quaternion: [q.x, q.y, q.z, q.w] as Quat,
        },
      ];
    };

    const limits = findMotionLimits(evalUpdates, parts, ctx, anchoredIds, Math.PI);
    expect(limits.boundedNeg).toBe(true);

    const probe = probeBoundaryCollisions(evalUpdates, limits.minRad, -1, parts, ctx, anchoredIds);
    expect(probe).not.toBeNull();
    expect(probe!.movingIds).toEqual(['arm']);
    expect(probe!.obstacleIds).toEqual(['wall']);
    expect(probe!.ghostUpdates).toHaveLength(1);
    expect(probe!.ghostUpdates[0].id).toBe('arm');
  });

  it('buildCollisionContext registers coaxial turntable halves (99009 + 99010) as mated clearance pairs', () => {
    const ttBase: PartInstance = {
      id: 'tt-base',
      partId: '99009',
      name: 'Turntable Bottom',
      color: '#555555',
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      groupId: null,
      lockedAxes: { x: false, y: false, z: false },
    };
    const ttTop: PartInstance = {
      id: 'tt-top',
      partId: '99010',
      name: 'Turntable Top',
      color: '#222222',
      position: [0, 0.2, 0],
      quaternion: [0, 0, 0, 1],
      groupId: null,
      lockedAxes: { x: false, y: false, z: false },
    };
    const ctx = buildCollisionContext([ttBase, ttTop], [], { checkRestOverlaps: false });
    expect(ctx.matedPairs.has('tt-base|tt-top')).toBe(true);
  });

  it('validates built-in demo models with real LDraw geometries loaded from disk', async () => {
    const models = [
      buildTwoSpeedGearboxProject(),
      buildChainDriveDemoProject(),
      buildGearTrainDemoProject(),
      buildRackPinionDemoProject(),
      buildSliderCrankDemoProject(),
    ];

    for (const proj of models) {
      await preloadNodeProjectGeometries(proj.scene.parts);
      for (const p of proj.scene.parts) {
        const def = getPartDefinition(p.partId);
        if (def?.geometrySpec.kind === 'ldraw') {
          expect(getCachedLDrawGeometry(def.geometrySpec.ldrawId)).toBeDefined();
        }
      }
      const { mates } = detectSceneMatesCached(proj.scene.parts);
      const ctx = buildCollisionContext(proj.scene.parts, mates, { checkRestOverlaps: true });
      expect(ctx.localSubBoxesById.size).toBeGreaterThan(0);
      expect(Array.from(ctx.restOverlaps)).toEqual([]);
    }
  });

  it('autoResolvePartOverlaps realigns offset connected parts onto their mating connector without breaking joints', async () => {
    const proj = buildSliderCrankDemoProject();
    await preloadNodeProjectGeometries(proj.scene.parts);
    const { mates: baselineMates } = detectSceneMatesCached(proj.scene.parts);

    // Offset sc-piston horizontally into sc-cylinder wall so a rest overlap + misaligned slide/ball occurs
    const nudged = proj.scene.parts.map((p) =>
      p.id === 'sc-piston'
        ? { ...p, position: [p.position[0] + 0.25, p.position[1] - 0.15, p.position[2]] as Vec3 }
        : p
    );
    const { mates: nudgedMates } = detectSceneMatesCached(nudged);
    const mis = findMisalignedConnectors(nudged, nudgedMates);
    expect(mis.length).toBeGreaterThan(0);
    const nudgedCtx = buildCollisionContext(nudged, nudgedMates, { checkRestOverlaps: true });
    expect(nudgedCtx.restOverlaps.size).toBeGreaterThan(0);

    const { parts: resolved, resolvedCount } = autoResolvePartOverlaps(nudged, nudgedMates);
    expect(resolvedCount).toBeGreaterThan(0);
    const { mates: resolvedMates } = detectSceneMatesCached(resolved);
    expect(resolvedMates.length).toBeGreaterThanOrEqual(baselineMates.length);
  });
});
