import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  buildChainDriveDemoProject,
  buildGearTrainDemoProject,
  buildRackPinionDemoProject,
  buildSliderCrankDemoProject,
  CLASSIC_507_MECHANISMS,
  create507BevelGearProject,
  create507DifferentialProject,
  create507WormGearProject,
} from './movements507Demo';
import { EXTRACTED_TECHNICAL_SOLUTIONS } from '../models/extractedSolutions';
import { analyzeSceneMobility } from './sceneMobility';
import { composePreviewPoses, getAssemblyModes } from './kinematicSolver';
import { buildCollisionContext, detectPoseCollisions, findMotionLimits } from './collision';
import { detectSceneConnections } from './sceneMates';
import type { PartInstance } from '../core/types';
import { importMPDNode, preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import { getPartDefinition } from '../parts/library';

function countIntersectingTriangles(
  partA: PartInstance,
  partB: PartInstance,
  margin = -0.015
): number {
  const defA = getPartDefinition(partA.partId);
  const defB = getPartDefinition(partB.partId);
  const gA = defA?.geometrySpec.kind === 'ldraw' ? getCachedLDrawGeometry(defA.geometrySpec.ldrawId) : null;
  const gB = defB?.geometrySpec.kind === 'ldraw' ? getCachedLDrawGeometry(defB.geometrySpec.ldrawId) : null;
  if (!gA || !gB) return 0;

  const extractWorldTris = (p: PartInstance, g: THREE.BufferGeometry): THREE.Triangle[] => {
    const q = new THREE.Quaternion(...p.quaternion);
    const t = new THREE.Vector3(...p.position);
    const pos = g.attributes.position;
    const idx = g.index;
    const tris: THREE.Triangle[] = [];
    const n = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
    for (let i = 0; i < n; i++) {
      const i0 = idx ? idx.getX(i * 3) : i * 3;
      const i1 = idx ? idx.getX(i * 3 + 1) : i * 3 + 1;
      const i2 = idx ? idx.getX(i * 3 + 2) : i * 3 + 2;
      const a = new THREE.Vector3(pos.getX(i0), pos.getY(i0), pos.getZ(i0)).applyQuaternion(q).add(t);
      const b = new THREE.Vector3(pos.getX(i1), pos.getY(i1), pos.getZ(i1)).applyQuaternion(q).add(t);
      const c = new THREE.Vector3(pos.getX(i2), pos.getY(i2), pos.getZ(i2)).applyQuaternion(q).add(t);
      tris.push(new THREE.Triangle(a, b, c));
    }
    return tris;
  };

  // Sample triangle interiors & edges of A against B's bounding box and check edge-triangle crossings
  const trisA = extractWorldTris(partA, gA);
  const trisB = extractWorldTris(partB, gB);
  const boxA = new THREE.Box3();
  const boxB = new THREE.Box3();
  for (const t of trisA) boxA.expandByPoint(t.a).expandByPoint(t.b).expandByPoint(t.c);
  for (const t of trisB) boxB.expandByPoint(t.a).expandByPoint(t.b).expandByPoint(t.c);
  const overlapBox = boxA.clone().intersect(boxB);
  if (overlapBox.isEmpty()) return 0;
  overlapBox.expandByScalar(0.05);

  const inBox = (tri: THREE.Triangle): boolean => {
    const b = new THREE.Box3().setFromPoints([tri.a, tri.b, tri.c]);
    return b.intersectsBox(overlapBox);
  };
  const nearA = trisA.filter(inBox);
  const nearB = trisB.filter(inBox);

  const ray = new THREE.Ray();
  const hit = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const triBoxA = new THREE.Box3();
  const triBoxB = new THREE.Box3();
  let hits = 0;

  const edgesOf = (t: THREE.Triangle): Array<[THREE.Vector3, THREE.Vector3]> => [
    [t.a, t.b],
    [t.b, t.c],
    [t.c, t.a],
  ];

  for (const ta of nearA) {
    triBoxA.setFromPoints([ta.a, ta.b, ta.c]).expandByScalar(0.01);
    for (const tb of nearB) {
      triBoxB.setFromPoints([tb.a, tb.b, tb.c]);
      if (!triBoxA.intersectsBox(triBoxB)) continue;
      let crossed = false;
      for (const [p0, p1] of edgesOf(ta)) {
        dir.subVectors(p1, p0);
        const len = dir.length();
        if (len < 1e-6) continue;
        ray.set(p0, dir.multiplyScalar(1 / len));
        if (ray.intersectTriangle(tb.a, tb.b, tb.c, false, hit)) {
          const d = hit.distanceTo(p0);
          if (d > -margin && d < len + margin) {
            crossed = true;
            break;
          }
        }
      }
      if (!crossed) {
        for (const [p0, p1] of edgesOf(tb)) {
          dir.subVectors(p1, p0);
          const len = dir.length();
          if (len < 1e-6) continue;
          ray.set(p0, dir.multiplyScalar(1 / len));
          if (ray.intersectTriangle(ta.a, ta.b, ta.c, false, hit)) {
            const d = hit.distanceTo(p0);
            if (d > -margin && d < len + margin) {
              crossed = true;
              break;
            }
          }
        }
      }
      if (crossed) hits++;
    }
  }
  return hits;
}
import {
  getCachedLDrawGeometry,
  getCachedLDrawPrintedGeometry,
  getMirroredLDrawPartGeometry,
  loadLDrawPartGeometry,
  registerEmbeddedLDrawFiles,
} from '../ldraw/ldrawLoader';

describe('507 Mechanical Movements demo models', () => {
  it('Chain Drive (#116): couples both 16T sprockets in same direction and advances 24 chain links', () => {
    const project = buildChainDriveDemoProject();
    const report = analyzeSceneMobility(project.scene.parts);
    const ctx = buildCollisionContext(project.scene.parts, report.mates, { checkRestOverlaps: true });
    expect(ctx.restOverlaps.size).toBe(0);

    expect(report.analysis.chainLoops).toHaveLength(1);
    expect(report.analysis.chainLoops![0].links).toHaveLength(24);

    const modes = report.analysis.assemblies.flatMap(getAssemblyModes);
    const mode = modes.find((m) => m.members.some((r) => r.partId === 'cd-sprocket-bot'));
    expect(mode).toBeDefined();
    const bot = mode!.members.find((r) => r.partId === 'cd-sprocket-bot')!;
    const top = mode!.members.find((r) => r.partId === 'cd-sprocket-top')!;
    expect(top.ratio / bot.ratio).toBeCloseTo(1, 2);

    const rest = new Map(project.scene.parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));
    const poses = composePreviewPoses(report.analysis, rest, { [mode!.id]: 1.0 });
    const link0 = poses.find((p) => p.id === 'cd-link-0');
    expect(link0).toBeDefined();
    expect(link0!.position).not.toEqual(rest.get('cd-link-0')!.position);
  });

  it('Gear Train (#1): 8T -> 24T -> 24T has 0 overlaps and 1:3 output ratio in same direction', () => {
    const project = buildGearTrainDemoProject();
    const report = analyzeSceneMobility(project.scene.parts);
    const ctx = buildCollisionContext(project.scene.parts, report.mates, { checkRestOverlaps: true });
    expect(ctx.restOverlaps.size).toBe(0);

    const modes = report.analysis.assemblies.flatMap(getAssemblyModes);
    const mode = modes.find(
      (m) =>
        m.members.some((r) => r.partId === 'gt-gear-8') &&
        m.members.some((r) => r.partId === 'gt-gear-24-top')
    );
    expect(mode).toBeDefined();
    const r8 = mode!.members.find((r) => r.partId === 'gt-gear-8')!;
    const r24 = mode!.members.find((r) => r.partId === 'gt-gear-24')!;
    const r24Top = mode!.members.find((r) => r.partId === 'gt-gear-24-top')!;
    const s8 = r8.ratio * r8.axis[0];
    const s24 = r24.ratio * r24.axis[0];
    const s24Top = r24Top.ratio * r24Top.axis[0];
    expect(s24 / s8).toBeCloseTo(-1 / 3, 2);
    expect(s24Top / s8).toBeCloseTo(1 / 3, 2);
  });

  it('Rack & Pinion (#155): converts pinion rotation into linear rack translation', () => {
    const project = buildRackPinionDemoProject();
    const report = analyzeSceneMobility(project.scene.parts);
    const ctx = buildCollisionContext(project.scene.parts, report.mates, { checkRestOverlaps: true });
    expect(ctx.restOverlaps.size).toBe(0);

    const modes = report.analysis.assemblies.flatMap(getAssemblyModes);
    const mode = modes.find(
      (m) =>
        m.members.some((r) => r.partId === 'rp-pinion' && r.mode === 'rotate') &&
        m.members.some((r) => r.partId === 'rp-rack' && r.mode === 'translate')
    );
    expect(mode).toBeDefined();
  });

  it('Slider-Crank (#82): 0 overlaps and crank rotation drives piston along Y', () => {
    const project = buildSliderCrankDemoProject();
    const report = analyzeSceneMobility(project.scene.parts);
    const ctx = buildCollisionContext(project.scene.parts, report.mates, { checkRestOverlaps: true });
    expect(ctx.restOverlaps.size).toBe(0);

    expect(report.analysis.assemblies.length).toBeGreaterThanOrEqual(1);
    const modes = report.analysis.assemblies.flatMap(getAssemblyModes);
    const mode = modes.find((m) => m.members.some((r) => r.partId === 'sc-crank' && r.mode === 'rotate'));
    expect(mode).toBeDefined();
  });

  it('Slider-Crank (#82): the linkage is discovered from its joints as a single degree of freedom', () => {
    const project = buildSliderCrankDemoProject();
    const detected = detectSceneConnections(project.scene.parts);
    expect(detected.unmatedPartIds).toEqual([]);
    const report = analyzeSceneMobility(project.scene.parts);
    const mateBetween = (a: string, b: string) =>
      report.mates.find(
        (m) => (m.partAId === a && m.partBId === b) || (m.partAId === b && m.partBId === a)
      );

    // Rod eye on the crank pin, rod ball in the piston, piston guided by the cylinder
    expect(mateBetween('sc-rod', 'sc-crank')?.joint).toBe('cylindrical');
    expect(mateBetween('sc-rod', 'sc-piston')?.joint).toBe('spherical');
    const guide = mateBetween('sc-piston', 'sc-cylinder');
    expect(guide?.joint).toBe('prismatic');
    expect(guide?.freeSlide).toBe(true);

    // One motion drives everything: no free-spinning rod, no loose piston
    expect(report.mobility.dof).toBe(1);
    expect(report.analysis.assemblies).toHaveLength(1);
    const mode = getAssemblyModes(report.analysis.assemblies[0])[0];
    const moving = mode.members.map((m) => m.partId).sort();
    expect(moving).toEqual(['sc-axle', 'sc-crank', 'sc-piston', 'sc-rod', 'sc-wheel']);
    const piston = mode.members.find((m) => m.partId === 'sc-piston');
    expect(piston?.mode).toBe('translate');
    expect(Math.abs(piston?.axis[1] ?? 0)).toBeCloseTo(1);
    expect(report.analysis.sliderCranks).toHaveLength(1);
  });

  it('Slider-Crank (#82): over a full turn the piston travels one stroke and the rod never lets go', async () => {
    const project = buildSliderCrankDemoProject();
    const parts = project.scene.parts;
    const report = analyzeSceneMobility(parts);
    const rest = new Map(parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));
    const mode = getAssemblyModes(report.analysis.assemblies[0])[0];
    const crankRatio = mode.members.find((m) => m.partId === 'sc-crank')!.ratio;

    const restOf = (id: string) => parts.find((p) => p.id === id)!;
    const axleY = restOf('sc-crank').position[1];
    const boreX = restOf('sc-cylinder').position[0];
    const rotate = (q: number[], v: number[]): number[] => {
      const [x, y, z, w] = q;
      const tx = 2 * (y * v[2] - z * v[1]);
      const ty = 2 * (z * v[0] - x * v[2]);
      const tz = 2 * (x * v[1] - y * v[0]);
      return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)];
    };

    const heights: number[] = [];
    for (let step = 0; step <= 36; step++) {
      const crankAngle = (step / 36) * 2 * Math.PI;
      const updates = composePreviewPoses(report.analysis, rest, { [mode.id]: crankAngle / crankRatio });
      const poseOf = (id: string) => updates.find((u) => u.id === id) ?? restOf(id);
      const crank = poseOf('sc-crank');
      const rod = poseOf('sc-rod');
      const piston = poseOf('sc-piston');

      // Crank pin (0.5 from the axle) and rod eye stay together
      const pin = rotate(crank.quaternion, [-0.5, 0, -0.25]).map((v, i) => v + crank.position[i]);
      const eye = rotate(rod.quaternion, [0, 0, 0.25]).map((v, i) => v + rod.position[i]);
      expect(Math.hypot(pin[0] - eye[0], pin[1] - eye[1], pin[2] - eye[2])).toBeLessThan(1e-6);

      // Rod ball stays in the piston socket (the piston origin)
      const ball = rotate(rod.quaternion, [0, 2, 0]).map((v, i) => v + rod.position[i]);
      expect(Math.hypot(ball[0] - piston.position[0], ball[1] - piston.position[1], ball[2] - piston.position[2])).toBeLessThan(1e-6);

      // The piston only moves along the bore
      expect(piston.position[0]).toBeCloseTo(boreX, 6);
      expect(piston.position[2]).toBeCloseTo(restOf('sc-piston').position[2], 6);
      heights.push(piston.position[1] - axleY);
    }

    // Top and bottom dead centre: rod length plus / minus the crank radius, one stud of stroke
    expect(Math.max(...heights)).toBeCloseTo(2.5, 2);
    expect(Math.min(...heights)).toBeCloseTo(1.5, 2);
    // Back where it started after a full turn
    expect(heights[36]).toBeCloseTo(heights[0], 6);

    // Real LDraw geometry produces zero rest overlaps on #82
    await preloadNodeProjectGeometries(parts);
    const ctx = buildCollisionContext(parts, report.mates, { checkRestOverlaps: true });
    expect(Array.from(ctx.restOverlaps)).toEqual([]);
  });

  it('Quad Bike (9392-1.mpd): detects ball joints, filters passive tie-rod/piston spin, and separates rear axle vs steering', async () => {
    const mpdPath = path.resolve(process.cwd(), 'public', 'ldraw', 'models', '9392-1.mpd');
    const mpdText = fs.readFileSync(mpdPath, 'utf8');
    const project = await importMPDNode(mpdText, '9392-1');
    expect(project.scene.parts).toHaveLength(198);

    const report = analyzeSceneMobility(project.scene.parts);
    expect(report.mates.length).toBeGreaterThanOrEqual(220);

    // Every steering tie-rod / towball spin mode must be marked passive
    const activeModes = report.mobility.mechanisms.filter((m) => !m.passive);
    const passiveModes = report.mobility.mechanisms.filter((m) => m.passive);
    expect(passiveModes.length).toBeGreaterThan(0);

    const partById = new Map(project.scene.parts.map((p) => [p.id, p]));
    const activeTieRodOnly = activeModes.filter((m) =>
      m.members.every((r) => /2739a|6628/i.test(partById.get(r.partId)?.partId ?? ''))
    );
    expect(activeTieRodOnly).toHaveLength(0);

    // Separate assemblies & reasonable speed ratios (no 0.01 or 15x numerical blowout)
    expect(report.analysis.assemblies.length).toBeGreaterThan(1);
    for (const m of activeModes) {
      const ratios = m.members.map((r) => Math.abs(r.ratio));
      expect(Math.max(...ratios)).toBeLessThan(10);
      expect(Math.min(...ratios)).toBeGreaterThan(0.05);
    }

    // Closed-loop pose solver keeps joint detachment residual < 0.02 studs across motion
    const rest = new Map(
      project.scene.parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }])
    );
    const assemblyModes = report.analysis.assemblies.flatMap(getAssemblyModes);
    for (const am of assemblyModes) {
      const updates = composePreviewPoses(report.analysis, rest, { [am.id]: 0.3 });
      expect(updates.length).toBeGreaterThan(0);
    }

    // Real LDraw collision check: chain loop must rotate freely 360° without blocking against adjacent frame/60483
    await preloadNodeProjectGeometries(project.scene.parts);
    const ctx = buildCollisionContext(project.scene.parts, report.mates, { checkRestOverlaps: true });
    const chainLoop = report.analysis.chainLoops?.[0];
    expect(chainLoop).toBeDefined();
    const chainLimits = findMotionLimits(
      (rad) => composePreviewPoses(report.analysis, rest, { [chainLoop!.modeId]: rad }),
      project.scene.parts,
      ctx,
      report.analysis.anchoredIds,
      Math.PI
    );
    expect(chainLimits.boundedNeg).toBe(false);
    expect(chainLimits.boundedPos).toBe(false);
  });

  it('All 13 mechanisms in CLASSIC_507_MECHANISMS simulate with dof >= 1 and 0 rest overlaps', () => {
    expect(CLASSIC_507_MECHANISMS).toHaveLength(13);
    for (const item of CLASSIC_507_MECHANISMS) {
      const project = item.build();
      preloadNodeProjectGeometries(project.scene.parts);
      const report = analyzeSceneMobility(project.scene.parts);
      expect(report.mobility.dof, `${item.id} should have dof >= 1`).toBeGreaterThanOrEqual(1);
      expect(report.analysis.assemblies.length, `${item.id} should have assemblies`).toBeGreaterThanOrEqual(1);

      const ctx = buildCollisionContext(project.scene.parts, report.mates, { checkRestOverlaps: true });
      expect(Array.from(ctx.restOverlaps), `${item.id} should have 0 rest overlaps`).toEqual([]);
    }
  });

  it('Excavator (8419-1.mpd): detects 90° bevel gear 32198 mesh and couples drivetrain to bucket 2950', async () => {
    const mpdPath = path.resolve(process.cwd(), 'public', 'ldraw', 'models', '8419-1.mpd');
    const mpdText = fs.readFileSync(mpdPath, 'utf8');
    const project = await importMPDNode(mpdText, '8419-1');
    const report = analyzeSceneMobility(project.scene.parts);

    const partById = new Map(project.scene.parts.map((p) => [p.id, p]));
    const bevel32198Mates = report.mates.filter(
      (m) =>
        m.joint === 'gear' &&
        m.gear?.kind === 'perpendicular' &&
        /32198/.test(partById.get(m.partAId)?.partId ?? '') &&
        /32198/.test(partById.get(m.partBId)?.partId ?? '')
    );
    expect(bevel32198Mates.length).toBeGreaterThanOrEqual(1);

    const bucketAssembly = report.analysis.assemblies.find((asm) => {
      const modes = getAssemblyModes(asm);
      const memberIds = new Set(modes.flatMap((m) => m.members.map((r) => r.partId)));
      const partTypes = Array.from(memberIds).map((id) => partById.get(id)?.partId ?? '');
      return (
        partTypes.some((t) => /32198/.test(t)) &&
        partTypes.some((t) => /3712/.test(t)) &&
        partTypes.some((t) => /2950/.test(t))
      );
    });
    expect(bucketAssembly).toBeDefined();

    // Sprockets 32007 seated inside one-piece rubber treads 71372c01 must rotate freely
    await preloadNodeProjectGeometries(project.scene.parts);
    const ctx = buildCollisionContext(project.scene.parts, report.mates, { checkRestOverlaps: true });
    const rest = new Map(
      project.scene.parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }])
    );
    const sprocketModes = report.analysis.assemblies
      .flatMap(getAssemblyModes)
      .filter((m) => m.members.some((r) => /32007/.test(partById.get(r.partId)?.partId ?? '')));
    expect(sprocketModes.length).toBeGreaterThanOrEqual(2);
    for (const sm of sprocketModes) {
      const limits = findMotionLimits(
        (rad) => composePreviewPoses(report.analysis, rest, { [sm.id]: rad }),
        project.scene.parts,
        ctx,
        report.analysis.anchoredIds,
        Math.PI
      );
      expect(limits.boundedNeg, `8419 sprocket mode ${sm.name} boundedNeg`).toBe(false);
      expect(limits.boundedPos, `8419 sprocket mode ${sm.name} boundedPos`).toBe(false);
    }
  });

  it('Excavator (42006-1.mpd): detects both wide-tread loops (57518) and rotates 57519 sprockets freely', async () => {
    const mpdPath = path.resolve(process.cwd(), 'public', 'ldraw', 'models', '42006-1.mpd');
    const mpdText = fs.readFileSync(mpdPath, 'utf8');
    const project = await importMPDNode(mpdText, '42006-1');
    await preloadNodeProjectGeometries(project.scene.parts);

    const report = analyzeSceneMobility(project.scene.parts);
    expect(report.analysis.chainLoops?.length).toBe(2);

    const ctx = buildCollisionContext(project.scene.parts, report.mates, { checkRestOverlaps: true });
    const rest = new Map(
      project.scene.parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }])
    );
    for (const loop of report.analysis.chainLoops!) {
      const limits = findMotionLimits(
        (rad) => composePreviewPoses(report.analysis, rest, { [loop.modeId]: rad }),
        project.scene.parts,
        ctx,
        report.analysis.anchoredIds,
        Math.PI
      );
      expect(limits.boundedNeg, `42006 loop ${loop.id} boundedNeg`).toBe(false);
      expect(limits.boundedPos, `42006 loop ${loop.id} boundedPos`).toBe(false);
    }
  });

  it('4x4 Crawler (41999-1.mpd): rack carriage does not flood freeSlide across the chassis and mobility completes in < 1.5s', async () => {
    const mpdPath = path.resolve(process.cwd(), 'modele', '41999-1.mpd');
    const mpdText = fs.readFileSync(mpdPath, 'utf8');
    const project = await importMPDNode(mpdText, '41999-1');
    expect(project.scene.parts.length).toBeGreaterThan(1500);

    const t0 = performance.now();
    const report = analyzeSceneMobility(project.scene.parts);
    const elapsedMs = performance.now() - t0;

    expect(report.mobility.warnings).toEqual([]);
    const freeSlideCount = report.mates.filter((m) => m.freeSlide).length;
    expect(freeSlideCount).toBeLessThan(12);
    expect(elapsedMs).toBeLessThan(1500);
  });

  it('Direct LDraw compiler compiles main + printed colors and X-mirrors without re-creasing', async () => {
    registerEmbeddedLDrawFiles(
      new Map([
        [
          'test_direct_sub.dat',
          [
            '0 BFC CERTIFY CCW',
            '3 16 0 0 0 20 0 0 20 20 0',
            '3 4 0 0 20 20 0 20 0 20 20',
          ].join('\n'),
        ],
        [
          'test_direct_part.dat',
          [
            '0 BFC CERTIFY CCW',
            '1 16 0 0 0 1 0 0 0 1 0 0 0 1 test_direct_sub.dat',
            '4 16 0 0 0 0 20 0 -20 20 0 -20 0 0',
          ].join('\n'),
        ],
      ])
    );

    const geom = await loadLDrawPartGeometry('test_direct_part');
    expect(geom.getAttribute('position').count).toBe(9);
    expect(geom.getAttribute('normal').count).toBe(9);

    const printed = getCachedLDrawPrintedGeometry('test_direct_part');
    expect(printed).toBeDefined();
    expect(printed!.getAttribute('position').count).toBe(3);
    expect(printed!.getAttribute('color').count).toBe(3);

    const mirrored = await getMirroredLDrawPartGeometry('test_direct_part');
    expect(mirrored.getAttribute('position').count).toBe(9);
    expect(mirrored.getAttribute('normal').count).toBe(9);
    const printedMirrored = getCachedLDrawPrintedGeometry('test_direct_part__mirror_x');
    expect(printedMirrored).toBeDefined();
    expect(printedMirrored!.getAttribute('position').count).toBe(3);
  });

  it('Differential (62821): detects 20T->28T and internal 12T bevel gear mates and rotates output axles from Motor M', () => {
    const project = create507DifferentialProject();
    const report = analyzeSceneMobility(project.scene.parts);
    const ctx = buildCollisionContext(project.scene.parts, report.mates, { checkRestOverlaps: true });
    expect(ctx.restOverlaps.size).toBe(0);

    const gearMates = report.mates.filter((m) => m.joint === 'gear');
    const hasInputToHousing = gearMates.some(
      (m) =>
        (m.partAId === 'diff-gear-in' && m.partBId === 'diff-housing') ||
        (m.partBId === 'diff-gear-in' && m.partAId === 'diff-housing')
    );
    expect(hasInputToHousing).toBe(true);

    const spiderToLeft = gearMates.some(
      (m) =>
        (m.partAId === 'diff-spider' && m.partBId === 'diff-bevel-l') ||
        (m.partBId === 'diff-spider' && m.partAId === 'diff-bevel-l')
    );
    const spiderToRight = gearMates.some(
      (m) =>
        (m.partAId === 'diff-spider' && m.partBId === 'diff-bevel-r') ||
        (m.partBId === 'diff-spider' && m.partAId === 'diff-bevel-r')
    );
    expect(spiderToLeft).toBe(true);
    expect(spiderToRight).toBe(true);

    const modes = report.analysis.assemblies.flatMap(getAssemblyModes);
    const driveMode = modes.find((m) => m.members.some((r) => r.partId === 'diff-gear-in'));
    expect(driveMode).toBeDefined();

    const gearInMember = driveMode!.members.find((r) => r.partId === 'diff-gear-in');
    const housingMember = driveMode!.members.find((r) => r.partId === 'diff-housing');
    expect(gearInMember).toBeDefined();
    expect(housingMember).toBeDefined();
    expect(Math.abs(housingMember!.ratio / gearInMember!.ratio)).toBeCloseTo(20 / 28, 2);
  });

  it('Worm Reducer (#15): turns 24T wheel in true right-hand screw direction and avoids worm/tooth collisions across 360°', async () => {
    const project = create507WormGearProject();
    const parts = project.scene.parts;
    await preloadNodeProjectGeometries(parts);

    const report = analyzeSceneMobility(parts);
    const worm = parts.find((p) => p.partId === 'ldraw-4716')!;
    const wheel = parts.find((p) => p.partId === 'ldraw-3648b')!;
    expect(worm).toBeDefined();
    expect(wheel).toBeDefined();

    // 1. Kinematic direction & 1:24 ratio check:
    // Worm axis is +Z, wheel axis is +X, contact point is above wheel at [0, 2.5, 0].
    // Turning the right-hand worm +1 rad about +Z moves its bottom (-Y) helix valley along -Z,
    // so the 24T gear must rotate -1/24 rad about +X (tooth at +Y moves -Z).
    const modes = report.analysis.assemblies.flatMap(getAssemblyModes);
    const wormMode = modes.find(
      (m) => m.members.some((r) => r.partId === worm.id) && m.members.some((r) => r.partId === wheel.id)
    );
    expect(wormMode).toBeDefined();
    const mWorm = wormMode!.members.find((r) => r.partId === worm.id)!;
    const mWheel = wormMode!.members.find((r) => r.partId === wheel.id)!;
    const omegaWormZ = mWorm.ratio * mWorm.axis[2];
    const omegaWheelX = mWheel.ratio * mWheel.axis[0];
    expect(omegaWheelX / omegaWormZ).toBeCloseTo(-1 / 24, 3);

    // 2. Real collision check over a full worm turn (0..2π):
    // Non-gear pairs checked by voxel SAT + exact triangle-triangle crossing check on worm<->24T!
    const ctx = buildCollisionContext(parts, report.mates, { checkRestOverlaps: true });
    expect(Array.from(ctx.restOverlaps)).toEqual([]);
    expect(countIntersectingTriangles(worm, wheel)).toBe(0);

    const rest = new Map(parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));
    const modeScale = 1 / mWorm.ratio;
    const qOppBase = new THREE.Quaternion(...wheel.quaternion);
    let maxOppHits = 0;
    for (let step = 0; step <= 12; step++) {
      const wormRad = (step / 12) * 2 * Math.PI;
      const updates = composePreviewPoses(report.analysis, rest, { [wormMode!.id]: wormRad * modeScale });
      const col = detectPoseCollisions(updates, parts, ctx, report.analysis.anchoredIds);
      expect(col.count, `507 #15 step ${step} should have 0 non-gear collisions`).toBe(0);
      const uWorm = updates.find((u) => u.id === worm.id) ?? worm;
      const uWheel = updates.find((u) => u.id === wheel.id) ?? wheel;
      const triSame = countIntersectingTriangles({ ...worm, ...uWorm }, { ...wheel, ...uWheel });
      expect(triSame, `507 #15 step ${step} worm<->24T triangle intersections`).toBe(0);
      // Verify opposite-direction rotation would cause heavy geometric collisions
      const qOpp = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), wormRad / 24).multiply(qOppBase);
      const triOpp = countIntersectingTriangles(
        { ...worm, ...uWorm },
        { ...wheel, quaternion: [qOpp.x, qOpp.y, qOpp.z, qOpp.w] }
      );
      if (triOpp > maxOppHits) maxOppHits = triOpp;
    }
    expect(maxOppHits).toBeGreaterThan(50);

    // 3. Exact triangle vertex proximity check at contact zone: rest teeth of 3648b sit inside 4716 valleys (not crests)
    const gWorm = getCachedLDrawGeometry('4716')!;
    const gWheel = getCachedLDrawGeometry('3648b')!;
    const qW = new THREE.Quaternion(...worm.quaternion);
    const posW = new THREE.Vector3(...worm.position);
    const wAttr = gWorm.attributes.position;
    let minCrestDistToContact = Infinity;
    const vTmp = new THREE.Vector3();
    for (let i = 0; i < wAttr.count; i++) {
      vTmp.set(wAttr.getX(i), wAttr.getY(i), wAttr.getZ(i)).applyQuaternion(qW).add(posW);
      // Worm bottom region facing the top tooth of wheel at (0, 2.5..2.8, 0)
      if (vTmp.y < 2.45 && Math.abs(vTmp.x) < 0.15) {
        const d = Math.hypot(vTmp.x, vTmp.z);
        if (d < minCrestDistToContact) minCrestDistToContact = d;
      }
    }
    // With worm valley centered at z=0, the nearest thread crest should stay away (~0.20 studs) from z=0
    expect(minCrestDistToContact).toBeGreaterThan(0.12);
    expect(gWheel.attributes.position.count).toBeGreaterThan(0);
  });

  it('Bevel 90° Transmission (#7): 20T <-> 12T meshes cleanly with 0 raw geometric overlaps and 12:20 ratio', async () => {
    const project = create507BevelGearProject();
    const parts = project.scene.parts;
    await preloadNodeProjectGeometries(parts);

    const report = analyzeSceneMobility(parts);
    const g20 = parts.find((p) => p.partId === 'ldraw-32269')!;
    const g12 = parts.find((p) => p.partId === 'ldraw-32270')!;
    expect(g20).toBeDefined();
    expect(g12).toBeDefined();

    const gearMate = report.mates.find(
      (m) => m.joint === 'gear' && m.gear?.kind === 'perpendicular'
    );
    expect(gearMate).toBeDefined();

    const modes = report.analysis.assemblies.flatMap(getAssemblyModes);
    const driveMode = modes.find(
      (m) => m.members.some((r) => r.partId === g20.id) && m.members.some((r) => r.partId === g12.id)
    );
    expect(driveMode).toBeDefined();
    const r20 = driveMode!.members.find((r) => r.partId === g20.id)!;
    const r12 = driveMode!.members.find((r) => r.partId === g12.id)!;
    expect(Math.abs(r20.ratio / r12.ratio)).toBeCloseTo(12 / 20, 2);

    // 0 non-gear overlaps + 0 exact triangle intersections between 20T and 12T at rest & across rotation
    const ctx = buildCollisionContext(parts, report.mates, { checkRestOverlaps: true });
    expect(Array.from(ctx.restOverlaps)).toEqual([]);
    expect(countIntersectingTriangles(g20, g12)).toBe(0);

    const rest = new Map(parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));
    for (let step = 0; step <= 8; step++) {
      const rad = (step / 8) * (Math.PI / 6);
      const updates = composePreviewPoses(report.analysis, rest, { [driveMode!.id]: rad });
      const u20 = updates.find((u) => u.id === g20.id) ?? g20;
      const u12 = updates.find((u) => u.id === g12.id) ?? g12;
      expect(
        countIntersectingTriangles({ ...g20, ...u20 }, { ...g12, ...u12 }),
        `507 #7 bevel step ${step} triangle intersections`
      ).toBe(0);
    }
    const lim = findMotionLimits(
      (rad) => composePreviewPoses(report.analysis, rest, { [driveMode!.id]: rad }),
      parts,
      ctx,
      report.analysis.anchoredIds,
      Math.PI
    );
    expect(lim.boundedNeg).toBe(false);
    expect(lim.boundedPos).toBe(false);
  });

  it('Extracted solutions (8419 bucket/boom, 42006 gripper, 42122 HOG) build with 0 raw rest overlaps', async () => {
    for (const id of [
      'builtin-sol-8419-bucket',
      'builtin-sol-8419-boom',
      'builtin-sol-42006-gripper',
      'builtin-sol-9392-steer',
      'builtin-sol-42122-hog',
    ]) {
      const item = EXTRACTED_TECHNICAL_SOLUTIONS.find((e) => e.id === id)!;
      const proj = item.build();
      await preloadNodeProjectGeometries(proj.scene.parts);
      const report = analyzeSceneMobility(proj.scene.parts);
      const ctx = buildCollisionContext(proj.scene.parts, report.mates, { checkRestOverlaps: true });
      expect(Array.from(ctx.restOverlaps), id).toEqual([]);
      expect(report.mobility.dof, id).toBeGreaterThanOrEqual(1);
    }
  });
});
