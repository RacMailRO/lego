import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { importMPDNode, preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import { getModelLibraryEntries } from '../models/modelLibrary';
import { analyzeMechanisms } from './mechanismGraph';
import { composePreviewPosesWithMeta, getAssemblyModes } from './kinematicSolver';
import { measureMateResidual, type BodyPose } from './positionSolver';
import { solveKinematicComponent } from './rigidBodySolver';
import { buildCollisionContext, findMotionLimits, probeBoundaryCollisions } from './collision';
import type { KinematicComponentSpec } from './mobility';
import type { PartInstance, Quat, Vec3 } from '../core/types';

function makeRestMap(entries: Array<[string, Vec3, Quat?]>): Map<string, { position: Vec3; quaternion: Quat }> {
  return new Map(entries.map(([id, pos, quat]) => [id, { position: pos, quaternion: quat ?? [0, 0, 0, 1] }]));
}

function buildPoseMap(
  parts: PartInstance[],
  updates: Array<{ id: string; position: Vec3; quaternion: Quat }>
): Map<string, BodyPose> {
  const map = new Map<string, BodyPose>(
    parts.map((p) => [
      p.id,
      {
        position: new THREE.Vector3(...p.position),
        quaternion: new THREE.Quaternion(...p.quaternion),
      },
    ])
  );
  for (const u of updates) {
    map.set(u.id, {
      position: new THREE.Vector3(...u.position),
      quaternion: new THREE.Quaternion(...u.quaternion),
    });
  }
  return map;
}

function measureMaxRigidBodyTear(
  bodies: KinematicComponentSpec['bodies'],
  rest: Map<string, { position: Vec3; quaternion: Quat }>,
  poseMap: Map<string, BodyPose>
): number {
  let maxTear = 0;
  for (const body of bodies) {
    if (body.partIds.length < 2) continue;
    const r0 = rest.get(body.partIds[0]);
    const c0 = poseMap.get(body.partIds[0]);
    if (!r0 || !c0) continue;

    const q0r = new THREE.Quaternion(...r0.quaternion);
    const dq = c0.quaternion.clone().multiply(q0r.invert());
    const p0r = new THREE.Vector3(...r0.position);

    for (let i = 1; i < body.partIds.length; i++) {
      const ri = rest.get(body.partIds[i]);
      const ci = poseMap.get(body.partIds[i]);
      if (!ri || !ci) continue;

      const expectedPos = new THREE.Vector3(...ri.position).sub(p0r).applyQuaternion(dq).add(c0.position);
      const posErr = expectedPos.distanceTo(ci.position);
      const expectedQuat = dq.clone().multiply(new THREE.Quaternion(...ri.quaternion)).normalize();
      const angErr = 2 * Math.acos(Math.min(1, Math.abs(expectedQuat.dot(ci.quaternion))));
      if (posErr > maxTear) maxTear = posErr;
      if (angErr > maxTear) maxTear = angErr;
    }
  }
  return maxTear;
}

function signedAngleAboutAxis(
  quat: THREE.Quaternion,
  restRefPerp: THREE.Vector3,
  worldAxis: THREE.Vector3
): number {
  const rotated = restRefPerp.clone().applyQuaternion(quat);
  const cross = new THREE.Vector3().crossVectors(restRefPerp, rotated);
  return Math.atan2(worldAxis.dot(cross), restRefPerp.dot(rotated));
}

function wrapAngleDiff(a: number, b: number): number {
  return Math.atan2(Math.sin(a - b), Math.cos(a - b));
}

describe('rigidBodySolver (exact SE(3)^N continuation for closed-loop mechanisms)', () => {
  it('reproduces exact Hooke law nonlinear kinematics on a 45° Cardan universal joint across ±170°', () => {
    const beta = Math.PI / 4;
    const uIn: [number, number, number] = [0, 0, 1];
    const uOut: [number, number, number] = [Math.sin(beta), 0, Math.cos(beta)];
    const e1: [number, number, number] = [0, 1, 0];
    const e2: [number, number, number] = [-Math.cos(beta), 0, Math.sin(beta)];

    const component: KinematicComponentSpec = {
      componentId: 0,
      hasClosedLoop: true,
      bodies: [
        { id: 'base', partIds: ['base'], centre: [0, 0, 0], grounded: true },
        { id: 'inFork', partIds: ['inFork'], centre: [0, 0, -2], grounded: false },
        { id: 'spider', partIds: ['spider'], centre: [0, 0, 0], grounded: false },
        {
          id: 'outFork',
          partIds: ['outFork'],
          centre: [2 * uOut[0], 2 * uOut[1], 2 * uOut[2]],
          grounded: false,
        },
      ],
      joints: [
        { type: 'revolute', bodyA: 0, bodyB: 1, point: [0, 0, 0], axis: uIn, carrierBody: -1 },
        { type: 'revolute', bodyA: 1, bodyB: 2, point: [0, 0, 0], axis: e1, carrierBody: -1 },
        { type: 'revolute', bodyA: 2, bodyB: 3, point: [0, 0, 0], axis: e2, carrierBody: -1 },
        { type: 'revolute', bodyA: 0, bodyB: 3, point: [0, 0, 0], axis: uOut, carrierBody: -1 },
      ],
      drivers: [
        {
          mechanismId: 'cardan',
          passive: false,
          movingBodyIndices: [1, 2, 3],
          jointDriver: {
            kind: 'rotate',
            bodyA: 1,
            bodyB: 0,
            point: [0, 0, 0],
            axis: uIn,
            spherical: false,
          },
        },
      ],
    };

    const rest = makeRestMap([
      ['base', [0, 0, 0]],
      ['inFork', [0, 0, -2]],
      ['spider', [0, 0, 0]],
      ['outFork', [2 * uOut[0], 2 * uOut[1], 2 * uOut[2]]],
    ]);

    const refIn = new THREE.Vector3(1, 0, 0);
    const axisIn = new THREE.Vector3(...uIn);
    const refOut = new THREE.Vector3(0, 1, 0);
    const axisOut = new THREE.Vector3(...uOut);

    for (const deg of [-170, -150, -120, -90, -60, -30, 30, 60, 90, 120, 150, 170]) {
      const rad = (deg * Math.PI) / 180;
      const res = solveKinematicComponent(component, rest, { 'mode-cardan': rad });
      expect(res).not.toBeNull();
      expect(res!.feasible).toBe(true);
      expect(res!.maxPosErr).toBeLessThan(1e-4);
      expect(res!.maxAngErr).toBeLessThan(1e-4);

      const inPose = res!.partPoses.get('inFork')!;
      const outPose = res!.partPoses.get('outFork')!;
      const inAngle = signedAngleAboutAxis(inPose.quaternion, refIn, axisIn);
      const outAngle = signedAngleAboutAxis(outPose.quaternion, refOut, axisOut);
      const expectedOut = Math.atan2(Math.cos(beta) * Math.sin(inAngle), Math.cos(inAngle));

      expect(Math.abs(wrapAngleDiff(inAngle, rad))).toBeLessThan(1e-3);
      expect(Math.abs(wrapAngleDiff(outAngle, expectedOut))).toBeLessThan(0.01);
    }
  });

  it('keeps a multi-part rigid rocker tear-free on a 4-bar linkage and detects geometric toggle without tearing', () => {
    // Ground pivots A=(0,0,0), D=(4,0,0). Rest pins B=(0,4,0), C=(3,4,0):
    // L1=4, L2=3, L3=sqrt(17)~=4.123, L0=4 -> reachable for -45°..+20°, impossible at +50° (dist=8 > L2+L3).
    const component: KinematicComponentSpec = {
      componentId: 0,
      hasClosedLoop: true,
      bodies: [
        { id: 'base', partIds: ['base'], centre: [2, 0, 0], grounded: true },
        { id: 'crank', partIds: ['crank'], centre: [0, 2, 0], grounded: false },
        { id: 'coupler', partIds: ['coupler'], centre: [1.5, 4, 0], grounded: false },
        {
          id: 'rocker',
          partIds: ['rocker-a', 'rocker-b', 'rocker-c'],
          centre: [3.5, 2, 0],
          grounded: false,
        },
      ],
      joints: [
        { type: 'revolute', bodyA: 0, bodyB: 1, point: [0, 0, 0], axis: [0, 0, 1], carrierBody: -1 },
        { type: 'revolute', bodyA: 1, bodyB: 2, point: [0, 4, 0], axis: [0, 0, 1], carrierBody: -1 },
        { type: 'revolute', bodyA: 2, bodyB: 3, point: [3, 4, 0], axis: [0, 0, 1], carrierBody: -1 },
        { type: 'revolute', bodyA: 0, bodyB: 3, point: [4, 0, 0], axis: [0, 0, 1], carrierBody: -1 },
      ],
      drivers: [
        {
          mechanismId: 'fourbar',
          passive: false,
          movingBodyIndices: [1, 2, 3],
          jointDriver: {
            kind: 'rotate',
            bodyA: 1,
            bodyB: 0,
            point: [0, 0, 0],
            axis: [0, 0, 1],
            spherical: false,
          },
        },
      ],
    };

    const rest = makeRestMap([
      ['base', [2, 0, 0]],
      ['crank', [0, 2, 0]],
      ['coupler', [1.5, 4, 0]],
      ['rocker-a', [4, 0.5, 0]],
      ['rocker-b', [3.5, 2, 0]],
      ['rocker-c', [3, 3.5, 0]],
    ]);
    const restParts: PartInstance[] = Array.from(rest.entries()).map(([id, pose]) => ({
      id,
      partId: 'beam-5m',
      name: id,
      position: pose.position,
      quaternion: pose.quaternion,
      color: '#ffffff',
      groupId: null,
      lockedAxes: { x: false, y: false, z: false },
    }));

    for (const deg of [-45, -25, 15, 20]) {
      const res = solveKinematicComponent(component, rest, { 'mode-fourbar': (deg * Math.PI) / 180 });
      expect(res).not.toBeNull();
      expect(res!.feasible).toBe(true);
      expect(res!.maxPosErr).toBeLessThan(1e-4);
      expect(res!.maxAngErr).toBeLessThan(1e-4);

      const updates = Array.from(res!.partPoses.entries()).map(([id, p]) => ({
        id,
        position: [p.position.x, p.position.y, p.position.z] as Vec3,
        quaternion: [p.quaternion.x, p.quaternion.y, p.quaternion.z, p.quaternion.w] as Quat,
      }));
      const poseMap = buildPoseMap(restParts, updates);
      expect(measureMaxRigidBodyTear(component.bodies, rest, poseMap)).toBeLessThan(1e-6);
    }

    // Past the geometric toggle limit (+50°): must stop cleanly with feasible=false and 0 internal tearing
    const toggleRes = solveKinematicComponent(component, rest, {
      'mode-fourbar': (50 * Math.PI) / 180,
    });
    expect(toggleRes).not.toBeNull();
    expect(toggleRes!.feasible).toBe(false);
    const toggleUpdates = Array.from(toggleRes!.partPoses.entries()).map(([id, p]) => ({
      id,
      position: [p.position.x, p.position.y, p.position.z] as Vec3,
      quaternion: [p.quaternion.x, p.quaternion.y, p.quaternion.z, p.quaternion.w] as Quat,
    }));
    const togglePoses = buildPoseMap(restParts, toggleUpdates);
    for (const pose of togglePoses.values()) {
      expect(Number.isFinite(pose.position.x)).toBe(true);
      expect(Number.isFinite(pose.quaternion.w)).toBe(true);
    }
    expect(measureMaxRigidBodyTear(component.bodies, rest, togglePoses)).toBeLessThan(1e-6);
  });

  it('keeps Mini Excavator (8419-1.mpd) boom lift and Turntable Type 2 tear-free with exact Image 2 subassembly alignment', async () => {
    const mpdPath = path.resolve(process.cwd(), 'public', 'ldraw', 'models', '8419-1.mpd');
    const project = await importMPDNode(fs.readFileSync(mpdPath, 'utf8'), '8419-1');
    await preloadNodeProjectGeometries(project.scene.parts);
    const parts = project.scene.parts;
    const partById = new Map(parts.map((p) => [p.id, p]));
    const rest = new Map(parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));
    const analysis = analyzeMechanisms(parts, []);
    const ctx = buildCollisionContext(parts, analysis.mates ?? [], { checkRestOverlaps: false });

    const allModes = analysis.assemblies.flatMap(getAssemblyModes);
    const modeTurntable = allModes.find((m) =>
      m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-48452')
    )!;
    expect(modeTurntable).toBeDefined();
    const ttMovedIds = new Set(modeTurntable.members.map((m) => m.partId));
    const ttStatIds = new Set(parts.filter((p) => !ttMovedIds.has(p.id)).map((p) => p.id));
    let ttFeas = true;
    const ttLimits = findMotionLimits(
      (rad) => {
        const r = composePreviewPosesWithMeta(analysis, rest, { [modeTurntable.id]: rad });
        ttFeas = r.feasible;
        return r.updates.filter((u) => ttMovedIds.has(u.id));
      },
      parts,
      ctx,
      ttStatIds,
      Math.PI,
      () => ttFeas
    );
    expect(ttLimits.boundedNeg).toBe(false);
    expect(ttLimits.boundedPos).toBe(false);

    const modeBoom = allModes
      .filter(
        (m) =>
          m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-32449') &&
          m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-3749') &&
          m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-6629')
      )
      .sort((a, b) => a.members.length - b.members.length)[0]!;
    expect(modeBoom).toBeDefined();
    const boomMechId = modeBoom.id.replace(/^mode-/, '');
    const comp = (analysis.kinematicComponents ?? []).find((c) =>
      c.drivers.some((d) => d.mechanismId === boomMechId)
    )!;
    expect(comp).toBeDefined();
    expect(comp.hasClosedLoop).toBe(true);

    // Image 2 subassembly body: twin 32449 liftarms + 6538b joiners + tan pin 3749 + 33299 crank
    const image2Body = comp.bodies.find(
      (b) =>
        !b.grounded &&
        b.partIds.some((id) => partById.get(id)?.partId === 'ldraw-32449') &&
        b.partIds.some((id) => partById.get(id)?.partId === 'ldraw-3749') &&
        b.partIds.some((id) => partById.get(id)?.partId === 'ldraw-6538b')
    )!;
    expect(image2Body).toBeDefined();
    const tanPinId = image2Body.partIds.find((id) => partById.get(id)?.partId === 'ldraw-3749')!;
    const restPin = rest.get(tanPinId)!;
    const img2Idx = comp.bodies.indexOf(image2Body);
    const boomDrv = comp.drivers.find((d) => d.mechanismId === boomMechId)!;
    const boomActiveSet = new Set(boomDrv.movingBodyIndices);
    const groundJoint = comp.joints.find((j) => {
      if (j.type !== 'revolute') return false;
      if (j.bodyA === img2Idx) {
        return comp.bodies[j.bodyB].grounded || !boomActiveSet.has(j.bodyB);
      }
      if (j.bodyB === img2Idx) {
        return comp.bodies[j.bodyA].grounded || !boomActiveSet.has(j.bodyA);
      }
      return false;
    })!;
    expect(groundJoint).toBeDefined();
    const bearingAxis = new THREE.Vector3(...groundJoint.axis).normalize();

    const modeMovedIds = new Set(modeBoom.members.map((m) => m.partId));
    const stationaryIds = new Set(parts.filter((p) => !modeMovedIds.has(p.id)).map((p) => p.id));
    let lastFeas = true;
    const limits = findMotionLimits(
      (rad) => {
        const r = composePreviewPosesWithMeta(analysis, rest, { [modeBoom.id]: rad });
        lastFeas = r.feasible;
        return r.updates.filter((u) => modeMovedIds.has(u.id));
      },
      parts,
      ctx,
      stationaryIds,
      Math.PI,
      () => lastFeas
    );
    expect(limits.boundedNeg).toBe(true);
    expect(limits.boundedPos).toBe(true);
    // Mode direction sign depends on canonical ordering; keep travel check sign-agnostic.
    const boomSign = Math.abs(limits.minRad) >= Math.abs(limits.maxRad) ? 1 : -1;
    expect(boomSign === 1 ? -limits.minRad : limits.maxRad).toBeGreaterThan((32 * Math.PI) / 180);
    expect(boomSign === 1 ? limits.maxRad : -limits.minRad).toBeGreaterThan((8 * Math.PI) / 180);

    for (const deg of [-35, -19, 0, 10]) {
      const r = composePreviewPosesWithMeta(analysis, rest, {
        [modeBoom.id]: ((deg * boomSign) * Math.PI) / 180,
      });
      expect(r.feasible).toBe(true);
      const poseMap = buildPoseMap(parts, r.updates);
      expect(measureMaxRigidBodyTear(comp.bodies, rest, poseMap)).toBeLessThan(1e-4);
      expect(measureMateResidual(poseMap, analysis.mates ?? [], rest)).toBeLessThan(0.01);

      // Tan pin 3749 turns strictly around its X bearing axis with zero out-of-axis drift/tilt
      const pinPose = poseMap.get(tanPinId)!;
      const pinDeltaQ = pinPose.quaternion
        .clone()
        .multiply(new THREE.Quaternion(...restPin.quaternion).invert());
      const bearingAxisAfter = bearingAxis.clone().applyQuaternion(pinDeltaQ).normalize();
      const axisTiltDeg =
        (Math.acos(Math.min(1, Math.abs(bearingAxisAfter.dot(bearingAxis)))) * 180) / Math.PI;
      expect(pinPose.position.distanceTo(new THREE.Vector3(...restPin.position))).toBeLessThan(0.002);
      expect(axisTiltDeg).toBeLessThan(0.1);
    }

    // Past positive toggle (+25°): returns feasible=false cleanly with zero tearing
    const pastToggle = composePreviewPosesWithMeta(analysis, rest, {
      [modeBoom.id]: ((25 * boomSign) * Math.PI) / 180,
    });
    expect(pastToggle.feasible).toBe(false);
    expect(measureMaxRigidBodyTear(comp.bodies, rest, buildPoseMap(parts, pastToggle.updates))).toBeLessThan(
      1e-4
    );
  });

  it('solves Mini Excavator (8419-1.mpd) Cardan + worm + bucket without tearing and finds real limits', async () => {
    const mpdPath = path.resolve(process.cwd(), 'public', 'ldraw', 'models', '8419-1.mpd');
    const project = await importMPDNode(fs.readFileSync(mpdPath, 'utf8'), '8419-1');
    await preloadNodeProjectGeometries(project.scene.parts);
    const parts = project.scene.parts;
    const partById = new Map(parts.map((p) => [p.id, p]));
    const rest = new Map(parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));
    const analysis = analyzeMechanisms(parts, []);
    const ctx = buildCollisionContext(parts, analysis.mates ?? [], { checkRestOverlaps: false });

    const allModes = analysis.assemblies.flatMap(getAssemblyModes);
    const modeBoom = allModes
      .filter(
        (m) =>
          m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-32449') &&
          m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-3749') &&
          m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-6629')
      )
      .sort((a, b) => a.members.length - b.members.length)[0]!;
    const modeBucket = allModes
      .filter(
        (m) =>
          m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-2950') &&
          m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-32525')
      )
      .sort((a, b) => a.members.length - b.members.length)[0]!;
    expect(modeBoom).toBeDefined();
    expect(modeBucket).toBeDefined();
    const bucketMechId = modeBucket.id.replace(/^mode-/, '');
    const comp = (analysis.kinematicComponents ?? []).find((c) =>
      c.drivers.some((d) => d.mechanismId === bucketMechId)
    )!;
    const modeMovedIds = new Set(modeBucket.members.map((m) => m.partId));
    const stationaryIds = new Set(parts.filter((p) => !modeMovedIds.has(p.id)).map((p) => p.id));

    let lastFeas = true;
    const evalBucket = (rad: number) => {
      const r = composePreviewPosesWithMeta(analysis, rest, { [modeBucket.id]: rad });
      lastFeas = r.feasible;
      return r.updates.filter((u) => modeMovedIds.has(u.id));
    };

    const limits = findMotionLimits(evalBucket, parts, ctx, stationaryIds, Math.PI * 2, () => lastFeas);
    expect(limits.boundedNeg).toBe(true);
    expect(limits.boundedPos).toBe(true);
    const flipSign: 1 | -1 = Math.abs(limits.minRad) < Math.abs(limits.maxRad) ? -1 : 1;
    const shortLimit = flipSign > 0 ? limits.maxRad : -limits.minRad;
    const longLimit = flipSign > 0 ? -limits.minRad : limits.maxRad;
    expect(longLimit).toBeGreaterThan((220 * Math.PI) / 180);
    expect(shortLimit).toBeGreaterThan((105 * Math.PI) / 180);
    expect(shortLimit).toBeLessThan((145 * Math.PI) / 180);

    // Real sibling-DOF collision at short-travel boundary: dipper 32525 hits stationary boom 32140
    const boundaryRad = flipSign > 0 ? limits.maxRad : limits.minRad;
    const probe = probeBoundaryCollisions(evalBucket, boundaryRad, flipSign, parts, ctx, stationaryIds);
    expect(probe).not.toBeNull();
    expect(probe!.movingIds.some((id) => partById.get(id)?.partId === 'ldraw-32525')).toBe(true);
    expect(probe!.obstacleIds.some((id) => partById.get(id)?.partId === 'ldraw-32140')).toBe(true);

    // Stationary boom bodies not driven by bucket mode (excluding undercarriage/turntable) must stay motionless
    const turntableOnlyIds = new Set(
      (allModes.find((m) => m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-48452'))?.members ?? [])
        .map((m) => m.partId)
    );
    const stationaryBoomPartIds = comp.bodies
      .filter(
        (b) =>
          !b.grounded &&
          b.partIds.every((id) => !modeMovedIds.has(id)) &&
          b.partIds.some((id) => modeBoom.members.some((m) => m.partId === id) && turntableOnlyIds.has(id))
      )
      .flatMap((b) => b.partIds);
    expect(stationaryBoomPartIds.length).toBeGreaterThan(0);

    for (const deg of [-240, -180, -90, 60, 120].map((d) => d * flipSign)) {
      const r = composePreviewPosesWithMeta(analysis, rest, { [modeBucket.id]: (deg * Math.PI) / 180 });
      expect(r.feasible).toBe(true);
      const poseMap = buildPoseMap(parts, r.updates);
      expect(measureMateResidual(poseMap, analysis.mates ?? [], rest)).toBeLessThan(0.01);
      expect(measureMaxRigidBodyTear(comp.bodies, rest, poseMap)).toBeLessThan(1e-4);

      for (const sId of stationaryBoomPartIds) {
        const rp = rest.get(sId)!;
        const cp = poseMap.get(sId)!;
        const drift = cp.position.distanceTo(new THREE.Vector3(...rp.position));
        const rotDeg =
          (2 * Math.acos(Math.min(1, Math.abs(cp.quaternion.dot(new THREE.Quaternion(...rp.quaternion))))) * 180) /
          Math.PI;
        expect(drift).toBeLessThan(1e-4);
        expect(rotDeg).toBeLessThan(0.01);
      }
    }

    // Combined multi-DOF check: raise/lower boom AND curl/uncurl bucket simultaneously
    const boomSign = composePreviewPosesWithMeta(analysis, rest, {
      [modeBoom.id]: (-20 * Math.PI) / 180,
    }).feasible
      ? 1
      : -1;
    for (const [dBoom, dBucket] of [
      [-20 * boomSign, -150 * flipSign],
      [-20 * boomSign, 100 * flipSign],
    ]) {
      const comb = composePreviewPosesWithMeta(analysis, rest, {
        [modeBoom.id]: (dBoom * Math.PI) / 180,
        [modeBucket.id]: (dBucket * Math.PI) / 180,
      });
      expect(comb.feasible).toBe(true);
      const poseMap = buildPoseMap(parts, comb.updates);
      expect(measureMateResidual(poseMap, analysis.mates ?? [], rest)).toBeLessThan(0.01);
      expect(measureMaxRigidBodyTear(comp.bodies, rest, poseMap)).toBeLessThan(1e-4);
    }
  });

  it('prevents voxel-corner aliasing false lockups on 9392-1.mpd wheels and solves 8419-bucket solution cleanly', async () => {
    const mpdPath = path.resolve(process.cwd(), 'public', 'ldraw', 'models', '9392-1.mpd');
    const project = await importMPDNode(fs.readFileSync(mpdPath, 'utf8'), '9392-1');
    await preloadNodeProjectGeometries(project.scene.parts);
    const parts = project.scene.parts;
    const partById = new Map(parts.map((p) => [p.id, p]));
    const rest = new Map(parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));
    const analysis = analyzeMechanisms(parts, []);
    const ctx = buildCollisionContext(parts, analysis.mates ?? [], { checkRestOverlaps: false });

    const allModes = analysis.assemblies.flatMap(getAssemblyModes);
    const wheelSpinModes = allModes.filter(
      (m) => m.members.length <= 6 && m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-56145')
    );
    expect(wheelSpinModes.length).toBeGreaterThanOrEqual(2);

    const t0 = performance.now();
    for (const mode of allModes) {
      const mIds = new Set(mode.members.map((m) => m.partId));
      const statIds = new Set(parts.filter((p) => !mIds.has(p.id)).map((p) => p.id));
      let lastFeas = true;
      const lim = findMotionLimits(
        (rad) => {
          const r = composePreviewPosesWithMeta(analysis, rest, { [mode.id]: rad });
          lastFeas = r.feasible;
          return r.updates.filter((u) => mIds.has(u.id));
        },
        parts,
        ctx,
        statIds,
        Math.PI,
        () => lastFeas
      );
      if (wheelSpinModes.includes(mode)) {
        expect(lim.boundedNeg, mode.id).toBe(false);
        expect(lim.boundedPos, mode.id).toBe(false);
        expect(lim.minRad, mode.id).toBeCloseTo(-Math.PI, 4);
        expect(lim.maxRad, mode.id).toBeCloseTo(Math.PI, 4);
      }
    }
    expect(performance.now() - t0).toBeLessThan(250);

    // Steering closed-loop accuracy on 9392-1.mpd
    const steerMode = allModes
      .filter((m) => m.members.some((mem) => partById.get(mem.partId)?.partId === 'ldraw-56145'))
      .sort((a, b) => b.members.length - a.members.length)[0];
    const steerComp = (analysis.kinematicComponents ?? []).find((c) =>
      c.drivers.some((d) => `mode-${d.mechanismId}` === steerMode.id)
    )!;
    const steerRes = composePreviewPosesWithMeta(analysis, rest, { [steerMode.id]: (10 * Math.PI) / 180 });
    expect(steerRes.feasible).toBe(true);
    const steerMap = buildPoseMap(parts, steerRes.updates);
    expect(measureMateResidual(steerMap, analysis.mates ?? [], rest)).toBeLessThan(0.005);
    expect(measureMaxRigidBodyTear(steerComp.bodies, rest, steerMap)).toBeLessThan(1e-4);

    // Extracted technical solution: 8419 Cardan + worm bucket
    const bucketEntry = getModelLibraryEntries().find((e) => e.id === 'builtin-sol-8419-bucket')!;
    const bucketProj = bucketEntry.project ?? bucketEntry.projectFactory!();
    await preloadNodeProjectGeometries(bucketProj.scene.parts);
    const bParts = bucketProj.scene.parts;
    const bRest = new Map(bParts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));
    const bAnalysis = analyzeMechanisms(bParts, []);
    const bDriveMode = bAnalysis.assemblies
      .flatMap(getAssemblyModes)
      .slice()
      .sort((a, b) => b.members.length - a.members.length)[0];
    const bComp = bAnalysis.kinematicComponents![0];
    const bRes = composePreviewPosesWithMeta(bAnalysis, bRest, { [bDriveMode.id]: Math.PI });
    expect(bRes.feasible).toBe(true);
    const bPoseMap = buildPoseMap(bParts, bRes.updates);
    expect(measureMateResidual(bPoseMap, bAnalysis.mates ?? [], bRest)).toBeLessThan(0.005);
    expect(measureMaxRigidBodyTear(bComp.bodies, bRest, bPoseMap)).toBeLessThan(1e-4);
  });
});
