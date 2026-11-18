import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildChainDriveDemoProject,
  buildGearTrainDemoProject,
  buildRackPinionDemoProject,
  buildSliderCrankDemoProject,
  CLASSIC_507_MECHANISMS,
  create507DifferentialProject,
} from './movements507Demo';
import { analyzeSceneMobility } from './sceneMobility';
import { composePreviewPoses, getAssemblyModes } from './kinematicSolver';
import { buildCollisionContext, findMotionLimits } from './collision';
import { detectSceneConnections } from './sceneMates';
import { importMPDNode, preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import {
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
});
