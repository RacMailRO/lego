import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { importMPDNode, preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import { getPartDefinition } from '../parts/library';
import { getPartWorldBounds } from '../parts/partBounds';
import type { Quat, Vec3 } from '../core/types';
import { detectMates, type MatePart } from './mateDetector';
import { analyzeMobility } from './mobility';
import { analyzeMechanisms } from './mechanismGraph';
import { getPartLocalConnectors } from './sceneMates';
import { discoverRemoteControls } from './remoteControl';
import { buildGearboxCouplingTable, engagedDriveTrain } from './gearboxCoupling';
import {
  ATMOSPHERE_PRESETS,
  TERRAIN_SURFACE_PRESETS,
  computeVehicleFootprint,
  integrateVehicleMotion,
  sampleTerrainHeight,
  ZERO_VEHICLE_POSE,
} from './previewEnvironment';
import { composePreviewPosesWithMeta, getAssemblyModes } from './kinematicSolver';
import { buildCollisionContext, findMotionLimits } from './collision';
import { solveKinematicComponent } from './rigidBodySolver';
import type { KinematicBodySpec } from './mobility';
import { useStudioStore } from '../store/useStudioStore';

function measureMaxRigidBodyTear(
  bodies: KinematicBodySpec[],
  rest: Map<string, { position: Vec3; quaternion: Quat }>,
  poses: Map<string, { position: THREE.Vector3; quaternion: THREE.Quaternion }>
): number {
  let maxTear = 0;
  for (const b of bodies) {
    if (b.grounded || b.partIds.length < 2) continue;
    const p0Rest = rest.get(b.partIds[0]);
    const p0Cur = poses.get(b.partIds[0]);
    if (!p0Rest || !p0Cur) continue;
    const qDelta = p0Cur.quaternion
      .clone()
      .multiply(new THREE.Quaternion(...p0Rest.quaternion).invert());
    const p0RestV = new THREE.Vector3(...p0Rest.position);
    for (let i = 1; i < b.partIds.length; i++) {
      const piRest = rest.get(b.partIds[i]);
      const piCur = poses.get(b.partIds[i]);
      if (!piRest || !piCur) continue;
      const expected = new THREE.Vector3(...piRest.position)
        .sub(p0RestV)
        .applyQuaternion(qDelta)
        .add(p0Cur.position);
      const err = piCur.position.distanceTo(expected);
      if (err > maxTear) maxTear = err;
    }
  }
  return maxTear;
}

describe('Generic Linear Actuator, CV Joint & Driving Ring Couplings + Excavator 42006', () => {
  it('couples lead-screw rotation to bounded linear stroke in a generic linear actuator', () => {
    const housing: MatePart = {
      id: 'housing',
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'bore', kind: 'slider_bore', origin: [0, 0, -5], axis: [0, 0, -1], length: 6, boundedStroke: true, source: 'override' },
        { id: 'scr_h', kind: 'pin_hole', origin: [0, 0, 0], axis: [0, 0, 1], length: 1, source: 'override' },
      ],
    };
    const screw: MatePart = {
      id: 'screw',
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'scr_p', kind: 'pin_male', origin: [0, 0, 0], axis: [0, 0, 1], length: 1, friction: false, source: 'override' },
        { id: 'scr_t', kind: 'lead_screw', origin: [0, 0, -5], axis: [0, 0, -1], length: 10, leadPitch: 0.0625, source: 'override' },
      ],
    };
    const piston: MatePart = {
      id: 'piston',
      position: [0, 0, -9],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'rod', kind: 'slider', origin: [0, 0, 3], axis: [0, 0, -1], length: 6, source: 'override' },
        { id: 'nut', kind: 'screw_nut', origin: [0, 0, 3], axis: [0, 0, -1], length: 6, source: 'override' },
      ],
    };

    const { mates } = detectMates([housing, screw, piston]);
    const mob = analyzeMobility(
      [
        { id: 'housing', position: [0, 0, 0], fixed: true, weight: 10 },
        { id: 'screw', position: [0, 0, 0], slender: true, weight: 1 },
        { id: 'piston', position: [0, 0, -9], weight: 2 },
      ],
      mates
    );
    expect(mob.dof).toBe(1);
    const mech = mob.mechanisms.find((m) => !m.passive)!;
    const pistonMem = mech.members.find((m) => m.partId === 'piston')!;
    const screwMem = mech.members.find((m) => m.partId === 'screw')!;
    expect(pistonMem.mode).toBe('translate');
    expect(Math.abs(pistonMem.ratio / screwMem.ratio)).toBeCloseTo(0.0625, 4);

    // Closed-loop triangular actuator linkage: screw drives telescoping stroke against a rocker arm
    // until bounded piston slideLimits halt motion past physical stops
    const loopBase: MatePart = {
      id: 'base',
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'b_h', kind: 'pin_hole', origin: [0, 0, 0], axis: [1, 0, 0], length: 1, source: 'override' },
        { id: 'b_a', kind: 'pin_hole', origin: [0, 4, 0], axis: [1, 0, 0], length: 1, source: 'override' },
      ],
    };
    const loopHousing: MatePart = {
      id: 'housing',
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'h_base', kind: 'pin_male', origin: [0, 0, 0], axis: [1, 0, 0], length: 1, friction: false, source: 'override' },
        { id: 'bore', kind: 'slider_bore', origin: [0, 0, -5], axis: [0, 0, -1], length: 6, boundedStroke: true, source: 'override' },
        { id: 'scr_h', kind: 'pin_hole', origin: [0, 0, 0], axis: [0, 0, 1], length: 1, source: 'override' },
      ],
    };
    const loopScrew: MatePart = {
      id: 'screw',
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'scr_p', kind: 'pin_male', origin: [0, 0, 0], axis: [0, 0, 1], length: 1, friction: false, source: 'override' },
        { id: 'scr_t', kind: 'lead_screw', origin: [0, 0, -5], axis: [0, 0, -1], length: 10, leadPitch: 0.0625, source: 'override' },
      ],
    };
    const loopPiston: MatePart = {
      id: 'piston',
      position: [0, 0, -10],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'rod', kind: 'slider', origin: [0, 0, 2], axis: [0, 0, -1], length: 6, source: 'override' },
        { id: 'nut', kind: 'screw_nut', origin: [0, 0, 2], axis: [0, 0, -1], length: 6, source: 'override' },
        { id: 'p_tip', kind: 'pin_male', origin: [0, 0, 0], axis: [1, 0, 0], length: 1, friction: false, source: 'override' },
      ],
    };
    const loopArm: MatePart = {
      id: 'arm',
      position: [0, 4, 0],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'a_base', kind: 'pin_male', origin: [0, 0, 0], axis: [1, 0, 0], length: 1, friction: false, source: 'override' },
        { id: 'a_tip', kind: 'pin_hole', origin: [0, -4, -10], axis: [1, 0, 0], length: 1, source: 'override' },
      ],
    };

    const { mates: loopMates } = detectMates([loopBase, loopHousing, loopScrew, loopPiston, loopArm]);
    const loopMob = analyzeMobility(
      [
        { id: 'base', position: [0, 0, 0], fixed: true, weight: 10 },
        { id: 'housing', position: [0, 0, 0], weight: 4 },
        { id: 'screw', position: [0, 0, 0], slender: true, weight: 1 },
        { id: 'piston', position: [0, 0, -10], weight: 2 },
        { id: 'arm', position: [0, 4, 0], weight: 4 },
      ],
      loopMates
    );
    expect(loopMob.dof).toBe(1);
    expect(loopMob.components[0].hasClosedLoop).toBe(true);
    const loopMech = loopMob.mechanisms.find((m) => !m.passive)!;
    const loopRest = new Map<string, { position: Vec3; quaternion: Quat }>([
      ['base', { position: [0, 0, 0], quaternion: [0, 0, 0, 1] }],
      ['housing', { position: [0, 0, 0], quaternion: [0, 0, 0, 1] }],
      ['screw', { position: [0, 0, 0], quaternion: [0, 0, 0, 1] }],
      ['piston', { position: [0, 0, -10], quaternion: [0, 0, 0, 1] }],
      ['arm', { position: [0, 4, 0], quaternion: [0, 0, 0, 1] }],
    ]);
    // Driver is the rocker hinge (~1:1 arm swing, 64x screw turns): +4 screw turns -> +1.57 studs succeeds
    const loopScrewRatio = Math.abs(loopMech.members.find((m) => m.partId === 'screw')!.ratio);
    const valid = solveKinematicComponent(loopMob.components[0], loopRest, {
      [`mode-${loopMech.id}`]: (Math.PI * 8) / loopScrewRatio,
    });
    expect(valid).not.toBeNull();
    expect(valid!.feasible).toBe(true);
    // Past physical extended/retracted stop returns feasible=false cleanly
    const overStroke = solveKinematicComponent(loopMob.components[0], loopRest, { [`mode-${loopMech.id}`]: 200 });
    expect(overStroke).not.toBeNull();
    expect(overStroke!.feasible).toBe(false);
  });

  it('transmits 1:1 homokinetic rotation across a 30° bent CV ball/socket joint', () => {
    const qBend = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 6);
    const frame: MatePart = {
      id: 'frame',
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'h1', kind: 'pin_hole', origin: [0, 0, -1], axis: [0, 0, 1], length: 1, source: 'override' },
        { id: 'h2', kind: 'pin_hole', origin: [0.5, 0, Math.sqrt(3) * 0.5], axis: [0.5, 0, Math.sqrt(3) * 0.5], length: 1, source: 'override' },
      ],
    };
    const shaftIn: MatePart = {
      id: 'in',
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      connectors: [
        { id: 'ax', kind: 'axle_shaft', origin: [0, 0, -1], axis: [0, 0, 1], length: 1, source: 'override' },
        { id: 'cvM', kind: 'ball_stud', origin: [0, 0, 0], axis: [0, 0, 1], length: 0, radius: 0.3, cv: true, source: 'override' },
      ],
    };
    const shaftOut: MatePart = {
      id: 'out',
      position: [0, 0, 0],
      quaternion: [qBend.x, qBend.y, qBend.z, qBend.w],
      connectors: [
        { id: 'ax', kind: 'axle_shaft', origin: [0, 0, 1], axis: [0, 0, 1], length: 1, source: 'override' },
        { id: 'cvF', kind: 'ball_socket', origin: [0, 0, 0], axis: [0, 0, 1], length: 0, radius: 0.3, cv: true, source: 'override' },
      ],
    };
    const { mates } = detectMates([frame, shaftIn, shaftOut]);
    const mob = analyzeMobility(
      [
        { id: 'frame', position: [0, 0, 0], fixed: true, weight: 10 },
        { id: 'in', position: [0, 0, 0], weight: 2 },
        { id: 'out', position: [0, 0, 0], weight: 2 },
      ],
      mates
    );
    expect(mob.dof).toBe(1);
    const mIn = mob.mechanisms[0].members.find((m) => m.partId === 'in')!;
    const mOut = mob.mechanisms[0].members.find((m) => m.partId === 'out')!;
    expect(Math.abs(mOut.ratio / mIn.ratio)).toBeCloseTo(1.0, 3);
  });

  it('couples a 6542b clutch gear via driving ring 6539 ONLY when shifted into engagement', () => {
    const buildGearbox = (ringZ: number): MatePart[] => [
      {
        id: 'axle',
        position: [0, 0, 0],
        quaternion: [0, 0, 0, 1],
        connectors: [{ id: 's', kind: 'axle_shaft', origin: [0, 0, 0], axis: [0, 0, 1], length: 5, source: 'override' }],
      },
      {
        id: 'joiner',
        position: [0, 0, 0],
        quaternion: [0, 0, 0, 1],
        connectors: [
          { id: 'b', kind: 'axle_bore', origin: [0, 0, 0], axis: [0, 0, 1], length: 2, source: 'override' },
          { id: 'cf', kind: 'clutch_female', origin: [0, 0, 0], axis: [0, 0, 1], length: 1.8, source: 'override' },
        ],
      },
      {
        id: 'ring',
        position: [0, 0, ringZ],
        quaternion: [0, 0, 0, 1],
        connectors: [{ id: 'cm', kind: 'clutch_male', origin: [0, 0, 0], axis: [0, 0, 1], length: 1.9, source: 'override' }],
      },
      {
        id: 'clutchGear',
        position: [0, 0, -1.5],
        quaternion: [0, 0, 0, 1],
        connectors: [
          { id: 'ph', kind: 'pin_hole', origin: [0, 0, 0], axis: [0, 0, 1], length: 1, source: 'override' },
          { id: 'cf', kind: 'clutch_female', origin: [0, 0, 0], axis: [0, 0, 1], length: 0.9, source: 'override' },
          { id: 'gr', kind: 'gear', origin: [0, 0, 0], axis: [0, 0, 1], length: 0, gear: { teeth: 16, type: 'spur', pitchRadius: 1 }, source: 'override' },
        ],
      },
    ];

    const neutral = analyzeMobility(
      [
        { id: 'axle', position: [0, 0, 0], weight: 2 },
        { id: 'joiner', position: [0, 0, 0], weight: 1 },
        { id: 'ring', position: [0, 0, 0], weight: 1 },
        { id: 'clutchGear', position: [0, 0, -1.5], fixed: true, weight: 5 },
      ],
      detectMates(buildGearbox(0)).mates
    );
    expect(neutral.movingPartIds).toContain('axle');
    expect(neutral.movingPartIds).toContain('ring');

    const engaged = analyzeMobility(
      [
        { id: 'axle', position: [0, 0, 0], weight: 2 },
        { id: 'joiner', position: [0, 0, 0], weight: 1 },
        { id: 'ring', position: [0, 0, -0.5], weight: 1 },
        { id: 'clutchGear', position: [0, 0, -1.5], fixed: true, weight: 5 },
      ],
      detectMates(buildGearbox(-0.5)).mates
    );
    expect(engaged.dof).toBe(0);
  });

  it('Excavator with Claw (42006-1.mpd): activates all 3 LA pistons, 10 bevel pairs, 360° turntable, Boom/Dipper/Claw loops, and 3-function gearbox shifting', async () => {
    const mpdPath = path.resolve(process.cwd(), 'public', 'ldraw', 'models', '42006-1.mpd');
    const project = await importMPDNode(fs.readFileSync(mpdPath, 'utf8'), '42006-1');
    await preloadNodeProjectGeometries(project.scene.parts);
    const parts = project.scene.parts;
    const partById = new Map(parts.map((p) => [p.id, p]));
    const rest = new Map(parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));

    const analysis = analyzeMechanisms(parts, []);
    const ctx = buildCollisionContext(parts, analysis.mates ?? [], { checkRestOverlaps: false });

    // 1. All 3 Linear Actuators (pistons + screws + housings) + Turntable Top must be movable
    const pistonParts = parts.filter((p) => p.partId === 'ldraw-62274c01' || p.partId === 'ldraw-92696');
    const screwParts = parts.filter((p) => p.partId === 'ldraw-47157' || p.partId === 'ldraw-92695');
    expect(pistonParts).toHaveLength(3);
    expect(screwParts).toHaveLength(3);
    for (const p of [...pistonParts, ...screwParts]) {
      expect(analysis.movableIds.has(p.id), `${p.partId} @ ${p.position} should be movable`).toBe(true);
    }

    // 2. All 10 single-bevel 90° gear pairs (6589 12T <-> 87407 20T) must be detected
    const bevel12x20 = (analysis.mates ?? []).filter((m) => {
      if (m.joint !== 'gear' || m.gear?.kind !== 'perpendicular') return false;
      const a = partById.get(m.partAId)?.partId ?? '';
      const b = partById.get(m.partBId)?.partId ?? '';
      return (a === 'ldraw-6589' && b === 'ldraw-87407') || (b === 'ldraw-6589' && a === 'ldraw-87407');
    });
    expect(bevel12x20).toHaveLength(10);

    // 3. Turntable (48452 over grounded 48168): exactly 1 mode moving 48452, full ±180° slew
    const allModes = analysis.assemblies.flatMap(getAssemblyModes);
    const turntableModes = allModes.filter((m) =>
      m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-48452')
    );
    expect(turntableModes).toHaveLength(1);
    const ttMode = turntableModes[0];
    const ttIds = new Set(ttMode.members.map((m) => m.partId));
    const ttStat = new Set(parts.filter((p) => !ttIds.has(p.id)).map((p) => p.id));
    let ttFeas = true;
    const ttLimits = findMotionLimits(
      (rad) => {
        const r = composePreviewPosesWithMeta(analysis, rest, { [ttMode.id]: rad });
        ttFeas = r.feasible;
        return r.updates.filter((u) => ttIds.has(u.id));
      },
      parts,
      ctx,
      ttStat,
      Math.PI,
      () => ttFeas
    );
    expect(ttLimits.boundedNeg).toBe(false);
    expect(ttLimits.boundedPos).toBe(false);

    // 4. Main Boom (LA #1): single unified mode with wide collision-free & tear-free travel
    const pickMinMode = (pred: (m: (typeof allModes)[number]) => boolean) =>
      allModes.filter(pred).sort((a, b) => a.members.length - b.members.length)[0]!;

    const mBoom = pickMinMode((m) =>
      m.members.some((mem) => {
        const p = partById.get(mem.partId);
        return p?.partId === 'ldraw-62274c01' && p.position[1] < 25;
      })
    );
    expect(mBoom).toBeDefined();
    const boomIds = new Set(mBoom.members.map((m) => m.partId));
    const boomStat = new Set(parts.filter((p) => !boomIds.has(p.id)).map((p) => p.id));
    let boomFeas = true;
    const boomLimits = findMotionLimits(
      (rad) => {
        const r = composePreviewPosesWithMeta(analysis, rest, { [mBoom.id]: rad });
        boomFeas = r.feasible;
        return r.updates.filter((u) => boomIds.has(u.id));
      },
      parts,
      ctx,
      boomStat,
      Math.PI,
      () => boomFeas
    );
    expect(boomLimits.maxRad - boomLimits.minRad).toBeGreaterThan((40 * Math.PI) / 180);

    // 5. Dipper Arm (LA #2): retracts smoothly > 35° via LA #2 + CV joint with near-zero tearing
    const dipperBeam = parts.find((p) => p.partId === 'ldraw-41239' && p.position[2] > 25)!;
    const mDipper = pickMinMode((m) => m.members.some((mem) => mem.partId === dipperBeam.id));
    expect(mDipper).toBeDefined();
    const dipComp = (analysis.kinematicComponents ?? []).find((c) =>
      c.drivers.some((d) => `mode-${d.mechanismId}` === mDipper.id)
    )!;
    const dipTest = composePreviewPosesWithMeta(analysis, rest, { [mDipper.id]: -Math.PI * 12 });
    expect(dipTest.feasible).toBe(true);
    const dipPoseMap = new Map(dipTest.updates.map((u) => [u.id, { position: new THREE.Vector3(...u.position), quaternion: new THREE.Quaternion(...u.quaternion) }]));
    for (const p of parts) {
      if (!dipPoseMap.has(p.id)) {
        dipPoseMap.set(p.id, { position: new THREE.Vector3(...p.position), quaternion: new THREE.Quaternion(...p.quaternion) });
      }
    }
    expect(measureMaxRigidBodyTear(dipComp.bodies, rest, dipPoseMap)).toBeLessThan(1e-3);
    const qDipDelta = dipPoseMap
      .get(dipperBeam.id)!
      .quaternion.clone()
      .multiply(new THREE.Quaternion(...dipperBeam.quaternion).invert());
    const dipCurlDeg = (2 * Math.acos(Math.min(1, Math.abs(qDipDelta.w))) * 180) / Math.PI;
    expect(dipCurlDeg).toBeGreaterThan(25);

    // 6. Grabber Claw (Mini LA #3): drives all 4 claws (11953) over multi-turn screw travel
    const mClaw = pickMinMode((m) =>
      m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-92696' && mem.mode === 'translate')
    );
    expect(mClaw).toBeDefined();
    const clawProngs = parts.filter((p) => p.partId === 'ldraw-11953');
    expect(clawProngs).toHaveLength(4);
    for (const prong of clawProngs) {
      expect(mClaw.members.some((mem) => mem.partId === prong.id && mem.mode === 'rotate')).toBe(true);
    }
    const clawIds = new Set(mClaw.members.map((m) => m.partId));
    const clawStat = new Set(parts.filter((p) => !clawIds.has(p.id)).map((p) => p.id));
    let clawFeas = true;
    const clawLimits = findMotionLimits(
      (rad) => {
        const r = composePreviewPosesWithMeta(analysis, rest, { [mClaw.id]: rad });
        clawFeas = r.feasible;
        return r.updates.filter((u) => clawIds.has(u.id));
      },
      parts,
      ctx,
      clawStat,
      Math.PI * 16,
      () => clawFeas
    );
    expect(clawLimits.maxRad - clawLimits.minRad).toBeGreaterThan(Math.PI * 8);

    // 7. Two Generic Driving-Ring Gearbox Selectors couple rear hand crank to Boom, Dipper, and Claw
    const selectors = analysis.gearboxSelectors ?? [];
    expect(selectors).toHaveLength(2);
    expect(selectors[0].negGearPartId).toBeDefined();
    expect(selectors[0].posGearPartId).toBeDefined();
    expect(selectors[0].catchCluster?.partIds.length).toBeGreaterThan(1);
    expect(selectors[1].negGearPartId).toBeDefined();

    const crank = parts.find((p) => p.partId === 'ldraw-32270' && p.position[2] < -10)!;
    const la1Rod = parts.find((p) => p.partId === 'ldraw-62274c01' && p.position[1] < 25)!;
    const la2Screw = parts.find((p) => p.partId === 'ldraw-47157' && p.position[1] > 25)!;
    const miniRod = parts.find((p) => p.partId === 'ldraw-92696')!;

    // Rings are analysed in neutral: an engaged ring joins the crank's mode to its clutch gear's
    const crankMode = allModes
      .filter(
        (m) =>
          m.members.some((mem) => mem.partId === crank.id && Math.abs(mem.ratio) > 0.01) &&
          !m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-48452')
      )
      .sort((a, b) => a.members.length - b.members.length)[0]!;
    const crankTable = buildGearboxCouplingTable(analysis);
    const crankModeFor = (states: Record<string, -1 | 0 | 1>) => {
      const train = engagedDriveTrain(crankTable, states, crankMode.id)!;
      return {
        members: allModes
          .filter((m) => train.has(m.id))
          .flatMap((m) => m.members.map((mem) => ({ ...mem, ratio: mem.ratio * train.get(m.id)! }))),
      };
    };

    const mSelBoom = crankModeFor({ [selectors[0].id]: -1 });
    expect(mSelBoom.members.some((m) => m.partId === la1Rod.id)).toBe(true);

    const mSelDipper = crankModeFor({ [selectors[0].id]: 1 });
    expect(mSelDipper.members.some((m) => m.partId === la2Screw.id && Math.abs(m.ratio) > 0.5)).toBe(true);
    expect(mSelDipper.members.some((m) => m.partId === la1Rod.id)).toBe(false);

    const mSelClaw = crankModeFor({ [selectors[1].id]: -1 });
    expect(mSelClaw.members.some((m) => m.partId === miniRod.id && m.mode === 'translate')).toBe(true);
    expect(mSelClaw.members.some((m) => m.partId === la1Rod.id)).toBe(false);
    expect(mSelClaw.members.some((m) => m.partId === la2Screw.id)).toBe(false);

    // 8. Stretched flexible cabin hoses preserve non-unit scale, scaled world bounds, and cabin attachment
    const scaledHoses = parts.filter((p) => p.scale && p.scale[1] > 3);
    expect(scaledHoses.length).toBeGreaterThanOrEqual(60);
    for (const h of scaledHoses) {
      expect(analysis.movableIds.has(h.id)).toBe(true);
      const bounds = getPartWorldBounds(h, getPartDefinition(h.partId));
      expect(bounds.max.distanceTo(bounds.min)).toBeGreaterThan(0.15);
    }

    // 9. Selector changeover catch lever rotation translates its driving ring along slideAxis
    for (const sel of selectors) {
      expect(sel.negLabel).toBeTruthy();
      expect(sel.catchCluster?.modeId).toBeDefined();
      const catchModeId = sel.catchCluster!.modeId!;
      const stepRad = sel.catchCluster!.angleForPosShift / (sel.catchCluster!.modeAxisSign ?? 1);
      const shiftedRing = composePreviewPosesWithMeta(analysis, rest, { [catchModeId]: stepRad });
      const uRing = shiftedRing.updates.find((u) => u.id === sel.ringPartId)!;
      expect(uRing).toBeDefined();
      const ringRest = rest.get(sel.ringPartId)!.position;
      const movedVec = new THREE.Vector3(
        uRing.position[0] - ringRest[0],
        uRing.position[1] - ringRest[1],
        uRing.position[2] - ringRest[2]
      );
      expect(movedVec.dot(new THREE.Vector3(...sel.slideAxis))).toBeCloseTo(sel.shiftDistance, 2);
    }

    // 10. Generic Remote Control discovery deduplicates controls across neutral & engaged gearbox states
    const rcNeutral = discoverRemoteControls(analysis, parts, selectors, {}, false);
    expect(rcNeutral.selectors).toHaveLength(2);
    expect(rcNeutral.selectors[0].negLabel).toBeTruthy();
    expect(rcNeutral.selectors[0].posLabel).toBeTruthy();
    expect(rcNeutral.channels.map((c) => c.role)).toEqual(['drive', 'turntable', 'tread', 'tread']);
    expect(rcNeutral.pairedTreads).toBeDefined();
    expect(rcNeutral.channels.some((c) => c.modeId === mClaw.id)).toBe(false);

    // Shifting changes no geometry analysis: the engaged train turns together from the neutral one
    const trainValues = (states: Record<string, -1 | 0 | 1>, modeId: string, v: number) =>
      Object.fromEntries([...engagedDriveTrain(crankTable, states, modeId)!].map(([id, f]) => [id, v * f]));
    const engagedStates = { [selectors[0].id]: -1 as const };
    const rcEngaged = discoverRemoteControls(analysis, parts, selectors, engagedStates, false);
    const engagedDrive = rcEngaged.channels.find((c) => c.role === 'drive')!;
    expect(engagedDrive).toBeDefined();
    expect(engagedDrive.memberCount).toBeGreaterThanOrEqual(245);

    // 11. Upper Linear Actuator #2 keeps exact coaxial rod-in-barrel alignment (radial error < 0.01 studs)
    const la2Rod = parts.find((p) => p.partId === 'ldraw-62274c01' && p.position[1] > 25)!;
    const la2Body = parts.find((p) => p.partId === 'ldraw-62271c01' && p.position[1] > 25)!;
    const la2Bore = getPartLocalConnectors(la2Body).find((c) => c.kind === 'slider_bore')!;
    const la2Slider = getPartLocalConnectors(la2Rod).find((c) => c.kind === 'slider')!;
    const measureLa2RadialError = (updates: Array<{ id: string; position: Vec3; quaternion: Quat }>) => {
      const um = new Map(updates.map((u) => [u.id, u]));
      const pR = um.get(la2Rod.id) ?? rest.get(la2Rod.id)!;
      const pB = um.get(la2Body.id) ?? rest.get(la2Body.id)!;
      const qB = new THREE.Quaternion(...pB.quaternion);
      const qR = new THREE.Quaternion(...pR.quaternion);
      const boreO = new THREE.Vector3(...la2Bore.origin).applyQuaternion(qB).add(new THREE.Vector3(...pB.position));
      const boreA = new THREE.Vector3(...la2Bore.axis).applyQuaternion(qB).normalize();
      const slidO = new THREE.Vector3(...la2Slider.origin).applyQuaternion(qR).add(new THREE.Vector3(...pR.position));
      const d = slidO.sub(boreO);
      return d.addScaledVector(boreA, -d.dot(boreA)).length();
    };
    expect(measureLa2RadialError(dipTest.updates)).toBeLessThan(0.01);

    const s1PosStates = { [selectors[0].id]: 1 as const };
    const rcDipper = discoverRemoteControls(analysis, parts, selectors, s1PosStates, false);
    const dipDrive = rcDipper.channels.find((c) => c.role === 'drive')!;
    const dipDrivenRes = composePreviewPosesWithMeta(
      analysis,
      rest,
      // the dipper's actuator extends this way (the other way it is at its stop)
      trainValues(s1PosStates, dipDrive.modeId, -Math.PI * 12),
      s1PosStates
    );
    expect(dipDrivenRes.feasible).toBe(true);
    expect(measureLa2RadialError(dipDrivenRes.updates)).toBeLessThan(0.01);

    // 12. Rotating Turntable synchronously with lifted Boom preserves Boom elevation cleanly
    const ttEngaged = rcEngaged.channels.find((c) => c.role === 'turntable')!;
    const clawSample = parts.find((p) => p.partId === 'ldraw-11953')!;
    const boomValues = trainValues(engagedStates, engagedDrive.modeId, 0.3);
    const boomOnly = composePreviewPosesWithMeta(analysis, rest, boomValues, engagedStates);
    const boomAndTt = composePreviewPosesWithMeta(
      analysis,
      rest,
      { ...boomValues, [ttEngaged.modeId]: Math.PI / 2 },
      engagedStates
    );
    expect(boomOnly.feasible).toBe(true);
    expect(boomAndTt.feasible).toBe(true);
    const yBoomOnly = boomOnly.updates.find((u) => u.id === clawSample.id)!.position[1] - clawSample.position[1];
    const yBoomAndTt = boomAndTt.updates.find((u) => u.id === clawSample.id)!.position[1] - clawSample.position[1];
    expect(Math.abs(yBoomAndTt - yBoomOnly)).toBeLessThan(0.05);

    // 13. Sloped terrain heightfield & zero-slip differential tracked locomotion kinematics
    expect(sampleTerrainHeight('sloped_site', 0, 0)).toBe(0);
    expect(sampleTerrainHeight('sloped_site', 0, -42)).toBeGreaterThan(2.0);
    const footprint = computeVehicleFootprint(parts, rcNeutral, analysis)!;
    expect(footprint).not.toBeNull();
    expect(footprint.forwardAxis).toBe('z');
    expect(footprint.forwardSign).toBe(1);
    const pt = rcNeutral.pairedTreads!;

    const pickMidBottomLink = (cl: NonNullable<typeof analysis.chainLoops>[number]) => {
      const minY = Math.min(...cl.links.map((l) => l.position[1]));
      const bots = cl.links.filter((l) => l.position[1] <= minY + 0.55);
      const avgZ = bots.reduce((s, l) => s + l.position[2], 0) / bots.length;
      return bots.sort((a, b) => Math.abs(a.position[2] - avgZ) - Math.abs(b.position[2] - avgZ))[0];
    };

    const fwdStepRad = 0.1;
    const fwdStepVals = {
      [pt.leftModeId]: pt.leftSign * fwdStepRad,
      [pt.rightModeId]: pt.rightSign * fwdStepRad,
    };
    const fwdStepPose = integrateVehicleMotion(
      ZERO_VEHICLE_POSE,
      {},
      fwdStepVals,
      rcNeutral,
      analysis,
      footprint,
      'flat_arena'
    )!;
    expect(fwdStepPose.z).toBeGreaterThan(0.2);
    const fwdComposed = composePreviewPosesWithMeta(analysis, rest, fwdStepVals);
    const fwdUpdMap = new Map(fwdComposed.updates.map((u) => [u.id, u]));
    for (const cl of analysis.chainLoops ?? []) {
      const bot = pickMidBottomLink(cl);
      const uBot = fwdUpdMap.get(bot.partId)!;
      const dBotX = uBot.position[0] - bot.position[0];
      const dBotZ = uBot.position[2] - bot.position[2];
      expect(Math.hypot(fwdStepPose.x + dBotX, fwdStepPose.z + dBotZ)).toBeLessThan(1e-4);
    }

    const turnStepVals = {
      [pt.leftModeId]: pt.leftSign * fwdStepRad,
      [pt.rightModeId]: -pt.rightSign * fwdStepRad,
    };
    const turnStepPose = integrateVehicleMotion(
      ZERO_VEHICLE_POSE,
      {},
      turnStepVals,
      rcNeutral,
      analysis,
      footprint,
      'flat_arena'
    )!;
    expect(turnStepPose.yaw).toBeLessThan(-0.01);
    const turnComposed = composePreviewPosesWithMeta(analysis, rest, turnStepVals);
    const turnUpdMap = new Map(turnComposed.updates.map((u) => [u.id, u]));
    const qTurn = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), turnStepPose.yaw);
    const pivotTurn = new THREE.Vector3(footprint.centerX, 0, footprint.centerZ);
    for (const cl of analysis.chainLoops ?? []) {
      const bot = pickMidBottomLink(cl);
      const uBot = turnUpdMap.get(bot.partId)!;
      const worldPos = new THREE.Vector3(uBot.position[0], 0, uBot.position[2])
        .sub(pivotTurn)
        .applyQuaternion(qTurn)
        .add(pivotTurn);
      const tangentialSlip = Math.abs(worldPos.z + turnStepPose.z - bot.position[2]);
      const worldSlip = Math.hypot(
        worldPos.x + turnStepPose.x - bot.position[0],
        worldPos.z + turnStepPose.z - bot.position[2]
      );
      expect(tangentialSlip).toBeLessThan(2e-4);
      expect(worldSlip).toBeLessThan(1e-2);
    }

    let vPose = { ...ZERO_VEHICLE_POSE };
    let vVals: Record<string, number> = {};
    let maxPitchObserved = 0;
    for (let step = 0; step < 30; step++) {
      const nxtVals = {
        ...vVals,
        [pt.leftModeId]: (vVals[pt.leftModeId] ?? 0) + pt.leftSign * 1.2,
        [pt.rightModeId]: (vVals[pt.rightModeId] ?? 0) + pt.rightSign * 1.2,
      };
      vPose =
        integrateVehicleMotion(vPose, vVals, nxtVals, rcNeutral, analysis, footprint, 'sloped_site') ??
        vPose;
      if (Math.abs(vPose.pitch) > maxPitchObserved) maxPitchObserved = Math.abs(vPose.pitch);
      vVals = nxtVals;
    }
    expect(Math.hypot(vPose.x, vPose.z)).toBeGreaterThan(18);
    expect(maxPitchObserved).toBeGreaterThan(0.05);
    const beforeTurnYaw = vPose.yaw;
    const spinVals = {
      ...vVals,
      [pt.leftModeId]: (vVals[pt.leftModeId] ?? 0) + pt.leftSign * 2.0,
      [pt.rightModeId]: (vVals[pt.rightModeId] ?? 0) - pt.rightSign * 2.0,
    };
    const turned = integrateVehicleMotion(vPose, vVals, spinVals, rcNeutral, analysis, footprint, 'sloped_site')!;
    expect(Math.abs(turned.yaw - beforeTurnYaw)).toBeGreaterThan(0.2);

    // 14. Stateful gearbox selector switching preserves actuator poses & environment presets
    const couplingTable = buildGearboxCouplingTable(analysis);
    const trainOf = (states: Record<string, -1 | 0 | 1>) => {
      const link = couplingTable.bySelectorSide.get(`${Object.keys(states)[0]}:${Object.values(states)[0]}`)!;
      return [...engagedDriveTrain(couplingTable, states, link.driveModeId)!.keys()];
    };
    expect(trainOf({ [selectors[0].id]: -1 })).toContain(mBoom.id);
    expect(trainOf({ [selectors[0].id]: 1 })).toContain(mDipper.id);
    expect(trainOf({ [selectors[1].id]: -1 })).toContain(mClaw.id);

    const store = useStudioStore.getState();
    store.loadProject(project);
    store.setEditorMode('preview');

    // Engage Selector #1 (-1 -> Boom) and raise the boom
    useStudioStore.getState().setGearboxSelectorState(selectors[0].id, -1);
    const rcStep1 = useStudioStore.getState().previewSession!.remoteLayout!;
    const boomDriveCh = rcStep1.channels.find((c) => c.role === 'drive')!;
    expect(boomDriveCh.modeId).toBe(mBoom.id);
    const boomMove = useStudioStore.getState().setPreviewModesBatch({ [boomDriveCh.modeId]: 0.28 });
    expect(boomMove.feasible).toBe(true);
    const la1YAfterBoom = useStudioStore.getState().parts.find((p) => p.id === la1Rod.id)!.position[1];
    expect(la1YAfterBoom).toBeGreaterThan(la1Rod.position[1] + 0.1);

    // Switch Selector #1 (+1 -> Dipper): Boom pose MUST remain intact (no reset!)
    useStudioStore.getState().setGearboxSelectorState(selectors[0].id, 1);
    expect(useStudioStore.getState().previewModeValues[mBoom.id]).toBeCloseTo(0.28, 4);
    const la1YAfterSwitch = useStudioStore.getState().parts.find((p) => p.id === la1Rod.id)!.position[1];
    expect(Math.abs(la1YAfterSwitch - la1YAfterBoom)).toBeLessThan(0.001);

    // Drive Dipper while Boom remains raised, preserving LA #2 coaxial alignment
    const rcStep2 = useStudioStore.getState().previewSession!.remoteLayout!;
    const dipDriveCh = rcStep2.channels.find((c) => c.role === 'drive')!;
    expect(dipDriveCh.modeId).toBe(mDipper.id);
    const dipMove = useStudioStore
      .getState()
      .setPreviewModesBatch({ [dipDriveCh.modeId]: -Math.PI * 10 });
    expect(dipMove.feasible).toBe(true);
    expect(useStudioStore.getState().previewModeValues[mBoom.id]).toBeCloseTo(0.28, 4);
    const la1YAfterDip = useStudioStore.getState().parts.find((p) => p.id === la1Rod.id)!.position[1];
    expect(Math.abs(la1YAfterDip - la1YAfterBoom)).toBeLessThan(0.001);
    expect(measureLa2RadialError(useStudioStore.getState().parts)).toBeLessThan(0.01);

    // Neutralize Selector #1, engage Selector #2 (-1 -> Claw), actuate Claw & rotate Turntable +90°
    useStudioStore.getState().setGearboxSelectorState(selectors[0].id, 0);
    useStudioStore.getState().setGearboxSelectorState(selectors[1].id, -1);
    const rcStep3 = useStudioStore.getState().previewSession!.remoteLayout!;
    const clawDriveCh = rcStep3.channels.find((c) => c.role === 'drive')!;
    const ttCh = rcStep3.channels.find((c) => c.role === 'turntable')!;
    expect(clawDriveCh.modeId).toBe(mClaw.id);
    const clawMove = useStudioStore
      .getState()
      .setPreviewModesBatch({ [clawDriveCh.modeId]: Math.PI * 6 });
    expect(clawMove.feasible).toBe(true);
    const ttMove = useStudioStore.getState().setPreviewModesBatch({ [ttCh.modeId]: Math.PI / 2 });
    expect(ttMove.feasible).toBe(true);
    const finalVals = useStudioStore.getState().previewModeValues;
    expect(finalVals[mBoom.id]).toBeCloseTo(0.28, 4);
    expect(finalVals[mDipper.id]).toBeCloseTo(-Math.PI * 10, 4);
    expect(finalVals[mClaw.id]).toBeCloseTo(Math.PI * 6, 4);
    expect(finalVals[ttCh.modeId]).toBeCloseTo(Math.PI / 2, 4);

    useStudioStore.getState().setEditorMode('edit');

    expect(TERRAIN_SURFACE_PRESETS.map((s) => s.type)).toEqual([
      'sand',
      'asphalt',
      'grass',
      'concrete',
      'dirt',
    ]);
    expect(Object.keys(ATMOSPHERE_PRESETS)).toEqual(['day', 'golden', 'overcast']);
  }, 30000);

  it('discovers clean deduplicated Remote Control channels on 8419-1.mpd and 9392-1.mpd', async () => {
    const proj8419 = await importMPDNode(
      fs.readFileSync(path.resolve(process.cwd(), 'public', 'ldraw', 'models', '8419-1.mpd'), 'utf8'),
      '8419-1'
    );
    await preloadNodeProjectGeometries(proj8419.scene.parts);
    const an8419 = analyzeMechanisms(proj8419.scene.parts, []);
    const rc8419 = discoverRemoteControls(an8419, proj8419.scene.parts);
    expect(rc8419.channels).toHaveLength(3);
    expect(rc8419.channels.map((c) => c.role)).toEqual(['turntable', 'mechanism', 'mechanism']);

    const proj9392 = await importMPDNode(
      fs.readFileSync(path.resolve(process.cwd(), 'public', 'ldraw', 'models', '9392-1.mpd'), 'utf8'),
      '9392-1'
    );
    await preloadNodeProjectGeometries(proj9392.scene.parts);
    const an9392 = analyzeMechanisms(proj9392.scene.parts, []);
    const rc9392 = discoverRemoteControls(an9392, proj9392.scene.parts);
    expect(rc9392.channels).toHaveLength(2);
    expect(rc9392.channels.every((c) => c.memberCount >= 25)).toBe(true);
  });
});
