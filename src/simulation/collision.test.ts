import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  autoAlignGearPhases,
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
import { importMPDNode, preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import { getCachedLDrawGeometry } from '../ldraw/ldrawLoader';
import { getPartDefinition } from '../parts/library';
import { buildTwoSpeedGearboxProject } from './gearboxDemo';
import { getModelLibraryEntries } from '../models/modelLibrary';
import { analyzeSceneMobility } from './sceneMobility';
import { composePreviewPoses, getAssemblyModes } from './kinematicSolver';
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
      expect((ctx.localGeomById?.size ?? 0) + ctx.localSubBoxesById.size).toBeGreaterThan(0);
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

  it('autoAlignGearPhases rotates a meshing gear together with its coaxial axle to eliminate tooth overlap', async () => {
    const qAxleZ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -Math.PI / 2);
    const qAxle: Quat = [qAxleZ.x, qAxleZ.y, qAxleZ.z, qAxleZ.w];
    const parts: PartInstance[] = [
      {
        id: 'gear1',
        partId: 'ldraw-4019',
        name: 'Drive 16T',
        position: [0, 0, 0],
        quaternion: [0, 0, 0, 1],
        color: '#888888',
        groupId: null,
        lockedAxes: { x: false, y: false, z: false },
        mechanical: { fixed: true },
      },
      {
        id: 'axle1',
        partId: 'ldraw-3705',
        name: 'Drive Axle',
        position: [0, 0, 0],
        quaternion: qAxle,
        color: '#222222',
        groupId: null,
        lockedAxes: { x: false, y: false, z: false },
        mechanical: { fixed: true },
      },
      {
        id: 'gear2',
        partId: 'ldraw-4019',
        name: 'Driven 16T',
        position: [2, 0, 0],
        quaternion: [0, 0, 0, 1],
        color: '#888888',
        groupId: null,
        lockedAxes: { x: false, y: false, z: false },
      },
      {
        id: 'axle2',
        partId: 'ldraw-3705',
        name: 'Driven Axle',
        position: [2, 0, 0],
        quaternion: qAxle,
        color: '#222222',
        groupId: null,
        lockedAxes: { x: false, y: false, z: false },
      },
    ];
    await preloadNodeProjectGeometries(parts);

    // Measure opposing tooth-tip reach near y = 0 along the pitch line before alignment
    const g4019 = getCachedLDrawGeometry('4019')!;
    const posAttr = g4019.attributes.position;
    const measureContactMaxXFromA = (q: Quat): number => {
      const qt = new THREE.Quaternion(...q);
      let minX = Infinity;
      const v = new THREE.Vector3();
      for (let i = 0; i < posAttr.count; i++) {
        v.set(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i)).applyQuaternion(qt);
        if (Math.abs(v.y) < 0.08 && 2 + v.x < minX) minX = 2 + v.x;
      }
      return minX;
    };
    // Before alignment, both gears point a tooth directly toward x = 1.0 -> gear2 reaches x ~ 0.917 (< 1.083)
    expect(measureContactMaxXFromA(parts[2].quaternion)).toBeLessThan(1.0);

    const aligned = autoAlignGearPhases(parts);
    expect(aligned.alignedCount).toBeGreaterThanOrEqual(1);

    const gear2Out = aligned.parts.find((p) => p.id === 'gear2')!;
    const axle2Out = aligned.parts.find((p) => p.id === 'axle2')!;

    // Both gear2 and its coaxial axle2 rotated by the exact half-tooth increment (~PI/16 = 11.25 deg)
    const qGearDelta = new THREE.Quaternion(...gear2Out.quaternion).multiply(
      new THREE.Quaternion(...parts[2].quaternion).invert()
    );
    const qAxleDelta = new THREE.Quaternion(...axle2Out.quaternion).multiply(
      new THREE.Quaternion(...parts[3].quaternion).invert()
    );
    const gearRotAngle = 2 * Math.acos(Math.min(1, Math.abs(qGearDelta.w)));
    expect(gearRotAngle).toBeCloseTo(Math.PI / 16, 2);
    // Relative quaternion between axle2 and gear2 must remain identical
    expect(Math.abs(qGearDelta.dot(qAxleDelta))).toBeCloseTo(1, 4);

    // After alignment, gear2 places a tooth valley facing gear1 (closest vertex near y=0 stays > 1.0)
    expect(measureContactMaxXFromA(gear2Out.quaternion)).toBeGreaterThan(1.0);

    const { mates: alignedMates } = detectSceneMatesCached(aligned.parts);
    const axleMate = alignedMates.find(
      (m) =>
        m.joint === 'prismatic' &&
        ((m.partAId === 'gear2' && m.partBId === 'axle2') ||
          (m.partAId === 'axle2' && m.partBId === 'gear2'))
    );
    expect(axleMate).toBeDefined();

    const ctx = buildCollisionContext(aligned.parts, alignedMates, { checkRestOverlaps: true });
    expect(ctx.restOverlaps.size).toBe(0);
  });

  it('ansamblu-roata has 0 rest overlaps and 9392-steer front wheels steer freely > +-45 deg', async () => {
    const entries = getModelLibraryEntries();
    for (const id of ['builtin-ansamblu-roata', 'builtin-ansamblu-roata-referinta']) {
      const m = entries.find((e) => e.id === id)!;
      const proj = m.project ?? m.projectFactory!();
      await preloadNodeProjectGeometries(proj.scene.parts);
      const { mates } = detectSceneMatesCached(proj.scene.parts);
      const ctx = buildCollisionContext(proj.scene.parts, mates, { checkRestOverlaps: true });
      expect(Array.from(ctx.restOverlaps), id).toEqual([]);
    }

    const steerModel = entries.find((e) => e.id === 'builtin-sol-9392-steer')!;
    const steerProj = steerModel.project ?? steerModel.projectFactory!();
    await preloadNodeProjectGeometries(steerProj.scene.parts);
    const rep = analyzeSceneMobility(steerProj.scene.parts);
    const ctx = buildCollisionContext(steerProj.scene.parts, rep.mates, {
      checkRestOverlaps: true,
    });
    const rest = new Map(
      steerProj.scene.parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }])
    );
    const wheelModes = rep.analysis.assemblies
      .flatMap(getAssemblyModes)
      .filter((am) => /Roată/i.test(am.name));
    expect(wheelModes.length).toBeGreaterThanOrEqual(2);
    for (const wm of wheelModes) {
      const lim = findMotionLimits(
        (r) => composePreviewPoses(rep.analysis, rest, { [wm.id]: r }),
        steerProj.scene.parts,
        ctx,
        rep.analysis.anchoredIds,
        Math.PI
      );
      expect(lim.minRad, wm.name).toBeLessThan(-0.78);
      expect(lim.maxRad, wm.name).toBeGreaterThan(0.78);
    }
  });

  it('spatialGrid broadphase scans all 9392-1.mpd motion limits in < 250ms', async () => {
    const mpdPath = path.resolve(process.cwd(), 'public', 'ldraw', 'models', '9392-1.mpd');
    const mpdText = fs.readFileSync(mpdPath, 'utf8');
    const project = await importMPDNode(mpdText, '9392-1');
    await preloadNodeProjectGeometries(project.scene.parts);
    const rep = analyzeSceneMobility(project.scene.parts);
    const ctx = buildCollisionContext(project.scene.parts, rep.mates, { checkRestOverlaps: true });
    expect(ctx.spatialGrid?.size).toBeGreaterThan(0);

    const rest = new Map(
      project.scene.parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }])
    );
    const allModes = rep.analysis.assemblies.flatMap(getAssemblyModes);
    expect(allModes.length).toBeGreaterThan(0);

    const t0 = performance.now();
    for (const am of allModes) {
      findMotionLimits(
        (r) => composePreviewPoses(rep.analysis, rest, { [am.id]: r }),
        project.scene.parts,
        ctx,
        rep.analysis.anchoredIds,
        Math.PI
      );
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(250);
  });

  it('autoResolvePartOverlaps with empty mates array on 9392-1.mpd detects mates internally and moves 0 parts', async () => {
    const mpdPath = path.resolve(process.cwd(), 'public', 'ldraw', 'models', '9392-1.mpd');
    const mpdText = fs.readFileSync(mpdPath, 'utf8');
    const project = await importMPDNode(mpdText, '9392-1');
    await preloadNodeProjectGeometries(project.scene.parts);

    const { parts: out, resolvedCount } = autoResolvePartOverlaps(project.scene.parts, []);
    expect(resolvedCount).toBe(0);
    for (let i = 0; i < project.scene.parts.length; i++) {
      expect(out[i].position).toEqual(project.scene.parts[i].position);
    }
  });

  it('autoAlignGearPhases aligns unphased 90° bevel gears (32269+32270) and worm+24T together with their coaxial shafts', async () => {
    // 1. Unphased 90° bevel gears (both at phase 0 -> teeth collide)
    const bevelParts: PartInstance[] = [
      {
        id: 'b20',
        partId: 'ldraw-32269',
        name: 'Bevel 20T',
        position: [1.0, 0, 0],
        quaternion: [0, Math.SQRT1_2, 0, Math.SQRT1_2],
        color: '#888888',
        groupId: null,
        lockedAxes: { x: false, y: false, z: false },
        mechanical: { fixed: true },
      },
      {
        id: 'b12',
        partId: 'ldraw-32270',
        name: 'Bevel 12T',
        position: [0, 0, 1.5],
        quaternion: [0, 0, 0, 1],
        color: '#e4cd9e',
        groupId: null,
        lockedAxes: { x: false, y: false, z: false },
      },
      {
        id: 'b12-axle',
        partId: 'ldraw-4519',
        name: 'Bevel 12T Axle',
        position: [0, 0, 2.0],
        quaternion: [0, Math.SQRT1_2, 0, Math.SQRT1_2],
        color: '#222222',
        groupId: null,
        lockedAxes: { x: false, y: false, z: false },
      },
    ];
    await preloadNodeProjectGeometries(bevelParts);
    const bevelAligned = autoAlignGearPhases(bevelParts);
    expect(bevelAligned.alignedCount).toBeGreaterThanOrEqual(1);
    const b12Out = bevelAligned.parts.find((p) => p.id === 'b12')!;
    const b12AxleOut = bevelAligned.parts.find((p) => p.id === 'b12-axle')!;
    const q12Delta = new THREE.Quaternion(...b12Out.quaternion).multiply(
      new THREE.Quaternion(...bevelParts[1].quaternion).invert()
    );
    const qAxDelta = new THREE.Quaternion(...b12AxleOut.quaternion).multiply(
      new THREE.Quaternion(...bevelParts[2].quaternion).invert()
    );
    const ang12 = 2 * Math.acos(Math.min(1, Math.abs(q12Delta.w)));
    expect(ang12).toBeCloseTo(Math.PI / 12, 2);
    expect(Math.abs(q12Delta.dot(qAxDelta))).toBeCloseTo(1, 4);

    // 2. Unphased worm (4716 at phase 0) + 24T wheel
    const wormParts: PartInstance[] = [
      {
        id: 'w4716',
        partId: 'ldraw-4716',
        name: 'Worm',
        position: [0, 2, 0],
        quaternion: [0, 0, 0, 1],
        color: '#a0a5a9',
        groupId: null,
        lockedAxes: { x: false, y: false, z: false },
        mechanical: { fixed: true },
      },
      {
        id: 'w24',
        partId: 'ldraw-3648b',
        name: 'Gear 24T',
        position: [0, 0, 0],
        quaternion: [0, Math.SQRT1_2, 0, Math.SQRT1_2],
        color: '#f2cd37',
        groupId: null,
        lockedAxes: { x: false, y: false, z: false },
      },
    ];
    await preloadNodeProjectGeometries(wormParts);
    const countCrossings = (a: PartInstance, b: PartInstance): number => {
      const gA = getCachedLDrawGeometry(a.partId.replace(/^ldraw-/, ''))!;
      const gB = getCachedLDrawGeometry(b.partId.replace(/^ldraw-/, ''))!;
      const trisOf = (p: PartInstance, g: THREE.BufferGeometry): THREE.Triangle[] => {
        const q = new THREE.Quaternion(...p.quaternion);
        const t = new THREE.Vector3(...p.position);
        const pos = g.attributes.position;
        const idx = g.index;
        const n = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
        const res: THREE.Triangle[] = [];
        for (let i = 0; i < n; i++) {
          const i0 = idx ? idx.getX(i * 3) : i * 3;
          const i1 = idx ? idx.getX(i * 3 + 1) : i * 3 + 1;
          const i2 = idx ? idx.getX(i * 3 + 2) : i * 3 + 2;
          const v0 = new THREE.Vector3(pos.getX(i0), pos.getY(i0), pos.getZ(i0)).applyQuaternion(q).add(t);
          const v1 = new THREE.Vector3(pos.getX(i1), pos.getY(i1), pos.getZ(i1)).applyQuaternion(q).add(t);
          const v2 = new THREE.Vector3(pos.getX(i2), pos.getY(i2), pos.getZ(i2)).applyQuaternion(q).add(t);
          if (v0.y > 1.2 || v1.y > 1.2 || v2.y > 1.2 || v0.y < 1.8) res.push(new THREE.Triangle(v0, v1, v2));
        }
        return res;
      };
      const nearA = trisOf(a, gA);
      const nearB = trisOf(b, gB);
      const ray = new THREE.Ray();
      const hit = new THREE.Vector3();
      const dir = new THREE.Vector3();
      const ba = new THREE.Box3();
      const bb = new THREE.Box3();
      let hits = 0;
      for (const ta of nearA) {
        ba.setFromPoints([ta.a, ta.b, ta.c]).expandByScalar(0.01);
        for (const tb of nearB) {
          bb.setFromPoints([tb.a, tb.b, tb.c]);
          if (!ba.intersectsBox(bb)) continue;
          for (const [p0, p1] of [
            [ta.a, ta.b],
            [ta.b, ta.c],
            [ta.c, ta.a],
          ]) {
            dir.subVectors(p1, p0);
            const l = dir.length();
            if (l < 1e-6) continue;
            ray.set(p0, dir.multiplyScalar(1 / l));
            if (ray.intersectTriangle(tb.a, tb.b, tb.c, false, hit)) {
              const d = hit.distanceTo(p0);
              if (d > 0.015 && d < l - 0.015) {
                hits++;
                break;
              }
            }
          }
        }
      }
      return hits;
    };

    // Unphased worm + 24T collides heavily at rest; autoAlignGearPhases drops intersections to 0
    expect(countCrossings(wormParts[0], wormParts[1])).toBeGreaterThan(20);
    const wormAligned = autoAlignGearPhases(wormParts);
    expect(wormAligned.alignedCount).toBeGreaterThanOrEqual(1);
    const w24Out = wormAligned.parts.find((p) => p.id === 'w24')!;
    expect(countCrossings(wormAligned.parts[0], w24Out)).toBe(0);
  });
});
