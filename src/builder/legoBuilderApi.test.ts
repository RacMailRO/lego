import { describe, expect, it } from 'vitest';
import {
  LEGO_PALETTE,
  LegoModelBuilder,
  Q_ID,
  qBeamOrientation,
  qFromTo,
  type LegoBlueprint,
} from './legoBuilderApi';
import { analyzeSceneMobility } from '../simulation/sceneMobility';
import { buildCollisionContext } from '../simulation/collision';
import { preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import { PORSCHE_911_MODELS } from '../models/porsche911Models';
import { EXTRACTED_TECHNICAL_SOLUTIONS } from '../models/extractedSolutions';

function verifyBuilderModel(name: string, builder: LegoModelBuilder) {
  const project = builder.buildProject(`test-${name}`, name);
  preloadNodeProjectGeometries(project.scene.parts);
  const report = analyzeSceneMobility(project.scene.parts);
  const ctx = buildCollisionContext(project.scene.parts, report.mates, { checkRestOverlaps: true });
  expect(report.mobility.dof, `${name} dof >= 1`).toBeGreaterThanOrEqual(1);
  expect(Array.from(ctx.restOverlaps), `${name} 0 rest overlaps`).toEqual([]);
  return { project, report, ctx };
}

describe('LegoModelBuilder (LLM & Programmatic CAD API)', () => {
  it('composite mechanical helpers produce valid mechanisms with dof >= 1 and 0 rest overlaps', () => {
    const steer = verifyBuilderModel(
      'RackAndPinionSteering',
      new LegoModelBuilder('steer').addRackAndPinionSteering({
        center: [0, 0, 0],
        trackHalfWidth: 7.5,
        hasCockpitWheel: true,
        cockpitPos: [2, 2, -6],
      })
    );
    expect(steer.project.scene.parts.length).toBe(29);

    const diff = verifyBuilderModel(
      'DifferentialRearAxle',
      new LegoModelBuilder('diff').addDifferentialRearAxle({
        center: [0, 0, 0],
        trackHalfWidth: 7.5,
      })
    );
    expect(diff.project.scene.parts.length).toBe(15);

    const boxer = verifyBuilderModel(
      'Flat6BoxerEngine',
      new LegoModelBuilder('boxer').addBoxerEngine({
        origin: [0, 0, 0],
        cylinderPairs: 3,
      })
    );
    expect(boxer.report.mobility.dof).toBe(1);
    expect(boxer.project.scene.parts.length).toBe(48);

    verifyBuilderModel(
      'DoubleWishboneSuspension',
      new LegoModelBuilder('wish').addDoubleWishboneSuspension({
        hubCenter: [5, 0, 0],
        side: 1,
        wheelRimId: 'ldraw-56908',
        tyreId: 'ldraw-44309',
      })
    );

    const flap = verifyBuilderModel(
      'HingedFlap',
      new LegoModelBuilder('flap')
        .addPart('ldraw-18654', 'Suport Balama Șasiu', LEGO_PALETTE.darkBluishGrey, [0, -0.5, 0], Q_ID, { fixed: true })
        .addHingedFlap({
          namePrefix: 'Portieră',
          hingePos: [0, 0, 0],
          hingeAxis: [0, 1, 0],
          panelOffsetFromHinge: [0, 0.5, 3],
          panelOrientation: Q_ID,
          color: LEGO_PALETTE.orange,
        })
    );
    expect(flap.report.mobility.dof).toBe(1);
  });

  it('fromBlueprint builds a declarative JSON blueprint and describeForLLM documents the API', () => {
    const schemaDoc = LegoModelBuilder.describeForLLM();
    expect(schemaDoc).toContain('LEGO Technic Studio Builder API Guide');
    expect(schemaDoc).toContain('addRackAndPinionSteering()');

    const axleZ = qFromTo([1, 0, 0], [0, 0, 1]);
    const bp: LegoBlueprint = {
      id: 'llm-mini-gear-pair',
      name: 'Mini Gear Pair JSON',
      parts: [
        {
          id: 'frame-beam',
          partId: 'ldraw-32524',
          name: 'Ramă 7M',
          color: LEGO_PALETTE.lightBluishGrey,
          position: [0, 0, 0],
          quaternion: qBeamOrientation([1, 0, 0], [0, 0, 1]),
          mechanical: { fixed: true },
        },
        {
          id: 'axle-a',
          partId: 'ldraw-4519',
          name: 'Ax 8T',
          color: LEGO_PALETTE.black,
          position: [-1, 0, 0.5],
          quaternion: axleZ,
        },
        {
          id: 'gear-8t',
          partId: 'ldraw-10928',
          name: 'Pinion 8T',
          color: LEGO_PALETTE.lightBluishGrey,
          position: [-1, 0, 1.25],
          quaternion: Q_ID,
        },
        {
          id: 'axle-b',
          partId: 'ldraw-4519',
          name: 'Ax 24T',
          color: LEGO_PALETTE.black,
          position: [1, 0, 0.5],
          quaternion: axleZ,
        },
        {
          id: 'gear-24t',
          partId: 'ldraw-3648b',
          name: 'Roată 24T',
          color: LEGO_PALETTE.yellow,
          position: [1, 0, 1.25],
          eulerDeg: [0, 0, 7.5],
        },
      ],
    };

    const project = LegoModelBuilder.fromBlueprint(bp);
    preloadNodeProjectGeometries(project.scene.parts);
    const report = analyzeSceneMobility(project.scene.parts);
    const ctx = buildCollisionContext(project.scene.parts, report.mates, { checkRestOverlaps: true });
    expect(project.scene.parts).toHaveLength(5);
    expect(report.mobility.dof).toBeGreaterThanOrEqual(1);
    expect(report.mates.some((m) => m.joint === 'gear')).toBe(true);
    expect(Array.from(ctx.restOverlaps)).toEqual([]);
  });

  it('Porsche 911 progressive series builds all 4 tiers from 36 parts up to ~2000 parts', () => {
    expect(PORSCHE_911_MODELS).toHaveLength(4);

    const micro = PORSCHE_911_MODELS.find((m) => m.id === 'builtin-porsche-911-micro')!.build();
    expect(micro.scene.parts).toHaveLength(36);
    const microReport = analyzeSceneMobility(micro.scene.parts);
    expect(microReport.mobility.dof).toBeGreaterThanOrEqual(2);

    const compact = PORSCHE_911_MODELS.find((m) => m.id === 'builtin-porsche-911-compact')!.build();
    expect(compact.scene.parts.length).toBeGreaterThan(100);
    const compactReport = analyzeSceneMobility(compact.scene.parts);
    expect(compactReport.mobility.dof).toBeGreaterThanOrEqual(4);

    const carrera = PORSCHE_911_MODELS.find((m) => m.id === 'builtin-porsche-911-carrera')!.build();
    expect(carrera.scene.parts.length).toBeGreaterThan(300);
    const carreraReport = analyzeSceneMobility(carrera.scene.parts);
    expect(carreraReport.mobility.dof).toBeGreaterThanOrEqual(6);

    const gt3rs = PORSCHE_911_MODELS.find((m) => m.id === 'builtin-porsche-911-gt3rs')!.build();
    expect(gt3rs.scene.parts.length).toBeGreaterThanOrEqual(1900);
    const gt3rsReport = analyzeSceneMobility(gt3rs.scene.parts);
    expect(gt3rsReport.mobility.dof).toBeGreaterThanOrEqual(6);
    expect(gt3rsReport.analysis.assemblies.length).toBeGreaterThanOrEqual(6);
  });

  it('All 6 extracted technical solutions simulate cleanly with dof >= 1 and 0 rest overlaps', () => {
    expect(EXTRACTED_TECHNICAL_SOLUTIONS).toHaveLength(6);
    for (const sol of EXTRACTED_TECHNICAL_SOLUTIONS) {
      const project = sol.build();
      preloadNodeProjectGeometries(project.scene.parts);
      const report = analyzeSceneMobility(project.scene.parts);
      expect(report.mobility.dof, `${sol.id} should have dof >= 1`).toBeGreaterThanOrEqual(1);
      const ctx = buildCollisionContext(project.scene.parts, report.mates, { checkRestOverlaps: true });
      expect(Array.from(ctx.restOverlaps), `${sol.id} should have 0 rest overlaps`).toEqual([]);
    }
  });
});
