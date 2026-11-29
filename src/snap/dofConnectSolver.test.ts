import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { PartInstance } from '../core/types';
import { getPartConnectors } from '../ldraw/connectorRegistry';
import { detectMates } from '../simulation/mateDetector';
import { findMisalignedConnectors } from '../simulation/sceneMates';
import { solveConnectWithDOF, solveSubassemblyAlignment } from './dofConnectSolver';
import { getWorldConnectionPoints } from './snapEngine';
import { splitCompleteUniversalJoints } from './universalJointSplit';
import { create507BevelGearProject } from '../simulation/movements507Demo';
import { solveRelativeConstraint } from '../simulation/relativeConstraintSolver';
import { analyzeSceneMobility } from '../simulation/sceneMobility';
import { getAssemblyModes } from '../simulation/kinematicSolver';
import { preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';

function makePart(
  id: string,
  partId: string,
  position: [number, number, number],
  quaternion: [number, number, number, number] = [0, 0, 0, 1]
): PartInstance {
  return {
    id,
    partId,
    name: id,
    color: '#9ca3af',
    position,
    quaternion,
    groupId: null,
    lockedAxes: { x: false, y: false, z: false },
  };
}

describe('dofConnectSolver + universalJointSplit', () => {
  it('splits 61903 into articulated 62520 + 62519 + 62520 and bends U-joint to reach an offset CV joint', () => {
    // Build a small chassis core (beam + 3 pins/axles so degree >= 3) + input axle + 61903 + tan axle
    const beam = makePart('beam', 'ldraw-32524', [0, 0, -3]); // 7L beam along X
    const pin1 = makePart('pin1', 'ldraw-2780', [-2, 0, -3], [0, 0.7071068, 0, 0.7071068]);
    const pin2 = makePart('pin2', 'ldraw-2780', [-1, 0, -3], [0, 0.7071068, 0, 0.7071068]);
    const axleIn = makePart('axleIn', 'ldraw-3705', [0, 0, -2], [0, 0.7071068, 0, 0.7071068]); // 4L axle along Z
    const uJoint = makePart('uj', 'ldraw-61903', [0, 0, 0]);
    const tanAxle = makePart('tanAxle', 'ldraw-4519', [0, 0, 2], [0, 0.7071068, 0, 0.7071068]); // 3L axle along Z

    // Separate hub assembly offset upward in Y (so U-joint must bend to reach it)
    const cvJoint = makePart('cv', 'ldraw-32494', [0, 1.2, 4.0]);
    const hubDisc = makePart('disc', 'ldraw-35189', [0, 1.2, 5.2]);
    const bearing = makePart('bearing', 'ldraw-11950', [0, 1.2, 5.2]);

    const rawParts = [beam, pin1, pin2, axleIn, uJoint, tanAxle, cvJoint, hubDisc, bearing];
    const tanPts = getWorldConnectionPoints(tanAxle);
    const cvPts = getWorldConnectionPoints(cvJoint);
    const tanTip = tanPts.find((p) => p.point.kind === 'axle_shaft')!;
    const cvAxleBore = cvPts.find((p) => p.point.kind === 'axle_bore')!;
    expect(tanTip).toBeDefined();
    expect(cvAxleBore).toBeDefined();

    // Test with CV joint as source and tan axle as target (the trickier order!)
    const split = splitCompleteUniversalJoints(rawParts, cvJoint, cvAxleBore, tanAxle, tanTip);
    expect(split.replacements.size).toBe(1);
    const ujParts = split.replacements.get('uj')!;
    expect(ujParts.map((p) => p.partId)).toEqual(['ldraw-62520', 'ldraw-62519', 'ldraw-62520']);

    const { mates } = detectMates(
      split.parts.map((p) => ({
        id: p.id,
        partId: p.partId,
        position: p.position,
        quaternion: p.quaternion,
        connectors: getPartConnectors(p.partId.replace(/^ldraw-/, '')),
      }))
    );
    const centreMates = mates.filter((m) => m.partAId === 'uj__ujC' || m.partBId === 'uj__ujC');
    expect(centreMates.length).toBeGreaterThanOrEqual(2);

    const solved = solveConnectWithDOF(
      split.parts,
      split.sourcePart,
      split.sourcePoint,
      split.targetPart,
      split.targetPoint
    );
    expect(solved).not.toBeNull();
    expect(solved!.usedDofSolver).toBe(true);

    // Output fork (uj__ujB) should have rotated relative to input fork (uj__ujA),
    // while chassis beam stays anchored.
    const beamT = solved!.transforms.get('beam');
    if (beamT) {
      expect(new THREE.Vector3(...beamT.position).distanceTo(new THREE.Vector3(...beam.position))).toBeLessThan(1e-3);
    }

    const forkAT = solved!.transforms.get('uj__ujA');
    const forkBT = solved!.transforms.get('uj__ujB');
    const qA = new THREE.Quaternion(...(forkAT?.quaternion ?? ujParts[0].quaternion));
    const qB = new THREE.Quaternion(...(forkBT?.quaternion ?? ujParts[2].quaternion));
    const zA = new THREE.Vector3(0, 0, -1).applyQuaternion(qA).normalize();
    const zB = new THREE.Vector3(0, 0, -1).applyQuaternion(qB).normalize();
    // Forks should no longer be collinear (angle > 2 deg)
    expect(zA.angleTo(zB)).toBeGreaterThan(0.035);

    // Fork B, tanAxle, and CV joint should all be coaxially aligned (< 1 deg residual)
    const tanT = solved!.transforms.get('tanAxle');
    const cvT = solved!.transforms.get('cv');
    const qTan = new THREE.Quaternion(...(tanT?.quaternion ?? tanAxle.quaternion));
    const qCv = new THREE.Quaternion(...(cvT?.quaternion ?? cvJoint.quaternion));
    const zTan = new THREE.Vector3(1, 0, 0).applyQuaternion(qTan).normalize();
    const zCv = new THREE.Vector3(0, 0, 1).applyQuaternion(qCv).normalize();
    const cosForkTan = Math.abs(zB.dot(zTan));
    const cosTanCv = Math.abs(zTan.dot(zCv));
    expect(cosForkTan).toBeGreaterThan(0.999);
    expect(cosTanCv).toBeGreaterThan(0.999);

    // Verify distance between engaged axle point and CV axle_bore is < 0.01 studs
    const tanSolved = { ...tanAxle, ...tanT };
    const cvSolved = { ...cvJoint, ...cvT };
    const tanWorldPts = getWorldConnectionPoints(tanSolved);
    const cvWorldPts = getWorldConnectionPoints(cvSolved);
    const cvBoreAfter = cvWorldPts.find((p) => p.point.kind === 'axle_bore')!;
    const tanShaftAfter = tanWorldPts.find((p) => p.point.kind === 'axle_shaft')!;
    // Project CV bore onto tan axle axis: perpendicular distance must be < 0.01 studs
    const delta = cvBoreAfter.worldPos.clone().sub(tanShaftAfter.worldPos);
    const perpDist = delta.clone().addScaledVector(tanShaftAfter.worldAxis, -delta.dot(tanShaftAfter.worldAxis)).length();
    expect(perpDist).toBeLessThan(0.01);
  });

  it('reproduces Bugatti 42083 Step 35: hub pinned to upper arm pivots down while 61903 bends to meet 32494', () => {
    // Upright chassis core: 32524 span (local Z) -> world Y, holes (local Y) -> world X!
    const qUpright = new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI / 2, 0, Math.PI / 2));
    const upright = makePart('upright', 'ldraw-32524', [0, 0, 0], [qUpright.x, qUpright.y, qUpright.z, qUpright.w]);
    const chPin1 = makePart('chPin1', 'ldraw-2780', [0.5, -2, 0]); // pin local X -> world X
    const chPin2 = makePart('chPin2', 'ldraw-2780', [0.5, -1, 0]);
    const chPin3 = makePart('chPin3', 'ldraw-2780', [0.5, 1, 0]);
    // Second chassis beam locked to upright via chPin1 & chPin2 (2-hop pin bridges -> must stay 100% rigid!)
    const chassisTwin = makePart('chassisTwin', 'ldraw-32524', [1, 0, 0], [qUpright.x, qUpright.y, qUpright.z, qUpright.w]);

    // Upper suspension arm: 32316 span (local Z) -> world X, holes (local Y) -> world Z!
    const qPinZ = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -Math.PI / 2, 0));
    const qPZ: [number, number, number, number] = [qPinZ.x, qPinZ.y, qPinZ.z, qPinZ.w];
    const qArm = new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI / 2, 0, -Math.PI / 2));
    const upperPin = makePart('upperPin', 'ldraw-6558', [0, 2, 0.5], qPZ);
    const upperArm = makePart('upperArm', 'ldraw-32316', [2, 2, 1], [qArm.x, qArm.y, qArm.z, qArm.w]); // holes at x=0..4, y=2, z=1
    const hubTopPin = makePart('hubTopPin', 'ldraw-6558', [4, 2, 0.5], qPZ);

    // Lower drive shaft: 4L axle along X at y=0, z=0, then 61903 at x=2, y=0, z=0, then 3L tan axle along X
    const qRotY90: [number, number, number, number] = [0, 0.7071068, 0, 0.7071068];
    const axleIn = makePart('axleIn', 'ldraw-3705', [-1, 0, 0]); // 4L along X (-3..+1)
    const uJoint = makePart('uj', 'ldraw-61903', [2, 0, 0], qRotY90); // bores at x=1 and x=3
    const tanAxle = makePart('tanAxle', 'ldraw-4519', [4, 0, 0]); // 3L along X (2.5..5.5)

    // Hub (11950 + 35189 + 32494) pinned at [4, 2, 0] (top pin hole along world Z when 11950 rotated +90 around Y)
    // Tilt hub upward around Z (so it pivots around hubTopPin at [4, 2, 0]!)
    const qHub = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.PI / 2, 0.35, 'YXZ'));
    const hubTopWorld = new THREE.Vector3(4, 2, 0);
    const hubPos = hubTopWorld.clone().sub(new THREE.Vector3(0, 1, 0).applyQuaternion(qHub));
    const bearing = makePart(
      'bearing',
      'ldraw-11950',
      [hubPos.x, hubPos.y, hubPos.z],
      [qHub.x, qHub.y, qHub.z, qHub.w]
    );
    const discPos = hubPos.clone().add(new THREE.Vector3(0, 0, 1.825).applyQuaternion(qHub));
    const disc = makePart(
      'disc',
      'ldraw-35189',
      [discPos.x, discPos.y, discPos.z],
      [qHub.x, qHub.y, qHub.z, qHub.w]
    );
    const cvPos = discPos.clone().add(new THREE.Vector3(0, 0, -1.2).applyQuaternion(qHub));
    const cvJoint = makePart(
      'cv',
      'ldraw-32494',
      [cvPos.x, cvPos.y, cvPos.z],
      [qHub.x, qHub.y, qHub.z, qHub.w]
    );

    const rawParts = [
      upright,
      chassisTwin,
      chPin1,
      chPin2,
      chPin3,
      upperPin,
      upperArm,
      hubTopPin,
      axleIn,
      uJoint,
      tanAxle,
      bearing,
      disc,
      cvJoint,
    ];

    const tanPts = getWorldConnectionPoints(tanAxle);
    const cvPts = getWorldConnectionPoints(cvJoint);
    const tanTip = tanPts.find((p) => p.point.kind === 'axle_shaft')!;
    const cvAxleBore = cvPts.find((p) => p.point.kind === 'axle_bore')!;

    const split = splitCompleteUniversalJoints(rawParts, tanAxle, tanTip, cvJoint, cvAxleBore);
    const { mates } = detectMates(
      split.parts.map((p) => ({
        id: p.id,
        partId: p.partId,
        position: p.position,
        quaternion: p.quaternion,
        connectors: getPartConnectors(p.partId.replace(/^ldraw-/, '')),
      }))
    );
    console.log('=== Step 35 Mates count:', mates.length);
    for (const m of mates) {
      console.log(`  mate: ${m.partAId} <-> ${m.partBId} (${m.joint}, freeSlide=${Boolean(m.freeSlide)})`);
    }

    const solved = solveConnectWithDOF(
      split.parts,
      split.sourcePart,
      split.sourcePoint,
      split.targetPart,
      split.targetPoint
    );
    expect(solved).not.toBeNull();

    // Check coaxiality of forkB, tanAxle, cvJoint
    const ujParts = split.replacements.get('uj')!;
    const forkBT = solved!.transforms.get('uj__ujB');
    const tanT = solved!.transforms.get('tanAxle');
    const cvT = solved!.transforms.get('cv');
    const bearingT = solved!.transforms.get('bearing');
    const upperArmT = solved!.transforms.get('upperArm');
    console.log('=== bearingT:', bearingT?.position, 'upperArmT:', upperArmT?.position);
    console.log('=== tanT:', tanT?.position, 'cvT:', cvT?.position);

    const qB = new THREE.Quaternion(...(forkBT?.quaternion ?? ujParts[2].quaternion));
    const qTan = new THREE.Quaternion(...(tanT?.quaternion ?? tanAxle.quaternion));
    const qCv = new THREE.Quaternion(...(cvT?.quaternion ?? cvJoint.quaternion));
    const axisB = new THREE.Vector3(0, 0, -1).applyQuaternion(qB).normalize();
    const axisTan = new THREE.Vector3(1, 0, 0).applyQuaternion(qTan).normalize();
    const axisCv = new THREE.Vector3(0, 0, 1).applyQuaternion(qCv).normalize();
    console.log('=== cos(forkB, tanAxle):', Math.abs(axisB.dot(axisTan)), 'cos(tanAxle, cv):', Math.abs(axisTan.dot(axisCv)));
    expect(Math.abs(axisB.dot(axisTan))).toBeGreaterThan(0.999);
    expect(Math.abs(axisTan.dot(axisCv))).toBeGreaterThan(0.999);

    // Verify upright AND chassisTwin (2-hop pin-bridged) stayed anchored with 0 deg deviation
    const uprightT = solved!.transforms.get('upright');
    const twinT = solved!.transforms.get('chassisTwin');
    expect(uprightT).toBeUndefined();
    expect(twinT).toBeUndefined();
  });

  it('aligns two pin_holes coaxially without overlapping the two parts', () => {
    const qPinY = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    const pinQuatY: [number, number, number, number] = [qPinY.x, qPinY.y, qPinY.z, qPinY.w];

    const beamA = makePart('beamA', 'ldraw-32524', [0, 0, 0]);
    // BeamB stacked 1 stud above in Y, rotated 30° around Y at the pin (z=0)
    const qStart = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.52);
    const beamB = makePart('beamB', 'ldraw-32524', [0, 1, 0], [qStart.x, qStart.y, qStart.z, qStart.w]);
    const pin = makePart('pin', 'ldraw-2780', [0, 0.5, 0], pinQuatY);

    const parts = [beamA, beamB, pin];
    const ptsA = getWorldConnectionPoints(beamA).filter((p) => p.point.kind === 'pin_hole');
    const ptsB = getWorldConnectionPoints(beamB).filter((p) => p.point.kind === 'pin_hole');
    // Pick the outermost hole on each beam (furthest from origin)
    const holeA = ptsA.reduce((best, cur) => (cur.worldPos.z > best.worldPos.z ? cur : best), ptsA[0]);
    const holeB = ptsB.reduce((best, cur) => (cur.worldPos.z > best.worldPos.z ? cur : best), ptsB[0]);

    const solved = solveConnectWithDOF(
      parts,
      beamB,
      holeB,
      beamA,
      holeA,
      undefined,
      new Set(['beamA'])
    );
    expect(solved).not.toBeNull();
    expect(solved!.isPhysicalConnection).toBe(false);

    const updatedB = solved!.transforms.get('beamB');
    expect(updatedB).toBeDefined();
    // BeamB must remain ~1 stud above beamA in Y (never pulled to Y=0 to overlap!)
    expect(updatedB!.position[1]).toBeCloseTo(1, 2);

    const beamBUpdated = { ...beamB, position: updatedB!.position, quaternion: updatedB!.quaternion };
    const newHoleB = getWorldConnectionPoints(beamBUpdated).find((p) => p.point.id === holeB.point.id)!;
    const diff = newHoleB.worldPos.clone().sub(holeA.worldPos);
    const perp = diff.clone().addScaledVector(holeA.worldAxis, -diff.dot(holeA.worldAxis)).length();
    expect(perp).toBeLessThan(0.02);
    expect(Math.abs(diff.dot(holeA.worldAxis))).toBeGreaterThanOrEqual(0.99);
  });

  it('moves an entire keyed axle subassembly together in Connect/Align IK drag, explicit stud click, and axial slide DOF mode', async () => {
    const project = create507BevelGearProject();
    const parts = project.scene.parts;
    await preloadNodeProjectGeometries(parts);

    const outAxle = parts.find((p) => p.name === 'Ax Ieșire (X)')!;
    const outGear = parts.find((p) => p.name === 'Coroană Conică 20T')!;
    const outWheel = parts.find((p) => p.name === 'Roțită Indicator Ieșire')!;
    const leftBearing = parts.find((p) => p.name === 'Lagăr Ax Ieșire St')!;
    expect(outAxle && outGear && outWheel && leftBearing).toBeTruthy();

    // 1. Mută (IK) gizmo drag on Ax Ieșire (X) by +0.5 studs along X moves all 3 keyed parts rigidly
    const ikRes = solveRelativeConstraint({
      parts,
      connections: [],
      goal: {
        kind: 'pose',
        partId: outAxle.id,
        targetPosition: new THREE.Vector3(outAxle.position[0] + 0.5, outAxle.position[1], outAxle.position[2]),
        targetQuaternion: new THREE.Quaternion(...outAxle.quaternion),
      },
    });
    expect(ikRes.ok).toBe(true);
    if (ikRes.ok) {
      const dxAxle = ikRes.transforms.get(outAxle.id)!.position[0] - outAxle.position[0];
      const dxGear = ikRes.transforms.get(outGear.id)!.position[0] - outGear.position[0];
      const dxWheel = ikRes.transforms.get(outWheel.id)!.position[0] - outWheel.position[0];
      expect(dxAxle).toBeCloseTo(0.5, 2);
      expect(dxGear).toBeCloseTo(dxAxle, 3);
      expect(dxWheel).toBeCloseTo(dxAxle, 3);
      expect(ikRes.transforms.has(leftBearing.id)).toBe(false);
    }

    // 2. Click-to-connect on an explicit @stud of Ax Ieșire (X) -> Lagăr Ax Ieșire St slides whole subassembly
    const axlePts = getWorldConnectionPoints(outAxle).filter((p) => p.point.kind === 'axle_shaft');
    const bearingHole = getWorldConnectionPoints(leftBearing).find(
      (p) => p.point.kind === 'pin_hole' && Math.hypot(p.worldPos.y - outAxle.position[1], p.worldPos.z - outAxle.position[2]) < 0.1
    )!;
    // Pick a stud point 1 stud away from bearingHole along X (x = -3.0 instead of -2.0 -> shifts axle +1.0)
    const studPt = axlePts.find((p) => Math.abs(p.worldPos.x - (-3.0)) < 0.15)!;
    expect(studPt && bearingHole).toBeTruthy();

    const connRes = solveConnectWithDOF(parts, outAxle, studPt, leftBearing, bearingHole);
    expect(connRes).not.toBeNull();
    const cAxle = connRes!.transforms.get(outAxle.id)!;
    const cGear = connRes!.transforms.get(outGear.id)!;
    const cWheel = connRes!.transforms.get(outWheel.id)!;
    expect(cAxle.position[0] - outAxle.position[0]).toBeCloseTo(1.0, 2);
    expect(cGear.position[0] - outGear.position[0]).toBeCloseTo(1.0, 2);
    expect(cWheel.position[0] - outWheel.position[0]).toBeCloseTo(1.0, 2);

    // 3. Axial slide DOF mode (used by ConnectAlignPanel) moves the entire 3-part output subassembly together
    const rep = analyzeSceneMobility(parts, { ignoreAxialSliding: false });
    const modes = rep.analysis.assemblies.flatMap(getAssemblyModes);
    const slideMode = modes.find(
      (m) =>
        m.members.some((r) => r.partId === outAxle.id && r.mode === 'translate') &&
        m.members.some((r) => r.partId === outGear.id && r.mode === 'translate') &&
        m.members.some((r) => r.partId === outWheel.id && r.mode === 'translate')
    );
    expect(slideMode).toBeDefined();
  });

  it('collapses >100 hanging dead-end bodies via Tarjan cut-vertex reduction and solves quickly via LM', () => {
    const qPinY = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    const pinQuatY: [number, number, number, number] = [qPinY.x, qPinY.y, qPinY.z, qPinY.w];

    const beamA = makePart('beamA', 'ldraw-32524', [0, 0, 0]);
    const qStart = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.52);
    const beamQuatB: [number, number, number, number] = [qStart.x, qStart.y, qStart.z, qStart.w];
    const beamB = makePart('beamB', 'ldraw-32524', [0, 1, 0], beamQuatB);
    const pivotPin = makePart('pivotPin', 'ldraw-2780', [0, 0.5, 0], pinQuatY);

    // Axle rotated 90° around Z has axle_shaft along Y, creating cylindrical mates (unmerged by rigid locking).
    const qAxleY = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    const axleQuatY: [number, number, number, number] = [qAxleY.x, qAxleY.y, qAxleY.z, qAxleY.w];

    const parts: PartInstance[] = [beamA, beamB, pivotPin];
    const hangingAxleIds: string[] = [];

    // Stack 22 extension beams rigidly onto beamB (2 pins each) and hang 5 loose axles on each -> 110 uncollapsed cylindrical bodies
    for (let layer = 1; layer <= 22; layer++) {
      const extId = `ext-${layer}`;
      parts.push(makePart(extId, 'ldraw-32524', [0, 1 + layer, 0], beamQuatB));
      for (const zLocal of [-2, -1]) {
        const p = new THREE.Vector3(0, 0.5 + layer, zLocal).applyQuaternion(qStart);
        const qPin = qStart.clone().multiply(qPinY).normalize();
        parts.push(makePart(`epin-${layer}-${zLocal}`, 'ldraw-2780', [p.x, p.y, p.z], [qPin.x, qPin.y, qPin.z, qPin.w]));
      }
      for (const zLocal of [-3, 0, 1, 2, 3]) {
        const axPos = new THREE.Vector3(0, 1 + layer, zLocal).applyQuaternion(qStart);
        const axId = `hang-axle-${layer}-${zLocal}`;
        hangingAxleIds.push(axId);
        parts.push(makePart(axId, 'ldraw-32062', [axPos.x, axPos.y, axPos.z], axleQuatY));
      }
    }

    const ptsA = getWorldConnectionPoints(beamA).filter((p) => p.point.kind === 'pin_hole');
    const ptsB = getWorldConnectionPoints(beamB).filter((p) => p.point.kind === 'pin_hole');
    const holeA = ptsA.reduce((best, cur) => (cur.worldPos.z > best.worldPos.z ? cur : best), ptsA[0]);
    const holeB = ptsB.reduce((best, cur) => (cur.worldPos.z > best.worldPos.z ? cur : best), ptsB[0]);

    const t0 = performance.now();
    const solved = solveConnectWithDOF(
      parts,
      beamB,
      holeB,
      beamA,
      holeA,
      undefined,
      new Set(['beamA'])
    );
    const elapsedMs = performance.now() - t0;

    expect(solved).not.toBeNull();
    expect(solved!.ok).toBe(true);
    expect(solved!.goalResidual!).toBeLessThan(0.01);
    expect(solved!.mateResidual!).toBeLessThan(0.01);
    expect(elapsedMs).toBeLessThan(1500);

    // Every hanging axle moved rigidly along with beamB
    for (const axId of hangingAxleIds) {
      expect(solved!.transforms.get(axId)).toBeDefined();
    }
    expect(solved!.transforms.get('beamA')).toBeUndefined();
  });

  it('respects explicit user anchors on the source assembly without deadlocking against larger targets', () => {
    const qPinY = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    const pinQuatY: [number, number, number, number] = [qPinY.x, qPinY.y, qPinY.z, qPinY.w];

    // Smaller source assembly (4 parts), explicitly anchored by user
    const beamA1 = makePart('beamA1', 'ldraw-32524', [0, 0, 0]);
    const beamA2 = makePart('beamA2', 'ldraw-32524', [0, 1, 0]);
    const pinA1 = makePart('pinA1', 'ldraw-2780', [0, 0.5, -1], pinQuatY);
    const pinA2 = makePart('pinA2', 'ldraw-2780', [0, 0.5, 1], pinQuatY);

    // Larger disconnected target assembly (7 parts, >= 4 so auto-anchoring would normally anchor subB)
    const beamB1 = makePart('beamB1', 'ldraw-32524', [5, 0, 0]);
    const beamB2 = makePart('beamB2', 'ldraw-32524', [5, 1, 0]);
    const beamB3 = makePart('beamB3', 'ldraw-32524', [5, 2, 0]);
    const pinB1 = makePart('pinB1', 'ldraw-2780', [5, 0.5, -1], pinQuatY);
    const pinB2 = makePart('pinB2', 'ldraw-2780', [5, 0.5, 1], pinQuatY);
    const pinB3 = makePart('pinB3', 'ldraw-2780', [5, 1.5, -1], pinQuatY);
    const pinB4 = makePart('pinB4', 'ldraw-2780', [5, 1.5, 1], pinQuatY);

    const parts = [beamA1, beamA2, pinA1, pinA2, beamB1, beamB2, beamB3, pinB1, pinB2, pinB3, pinB4];
    const holeA = getWorldConnectionPoints(beamA1).find(
      (p) => p.point.kind === 'pin_hole' && Math.abs(p.worldPos.z - 3) < 0.1
    )!;
    const holeB = getWorldConnectionPoints(beamB1).find(
      (p) => p.point.kind === 'pin_hole' && Math.abs(p.worldPos.z - 3) < 0.1
    )!;

    const solved = solveConnectWithDOF(
      parts,
      beamA1,
      holeA,
      beamB1,
      holeB,
      undefined,
      new Set(['beamA1'])
    );

    expect(solved).not.toBeNull();
    expect(solved!.ok).toBe(true);
    expect(solved!.goalResidual!).toBeLessThan(0.01);
    expect(solved!.mateResidual!).toBeLessThan(0.01);
    // Source assembly stayed fixed; target assembly moved over to align holeB coaxially with holeA
    expect(solved!.transforms.get('beamA1')).toBeUndefined();
    expect(solved!.transforms.get('beamA2')).toBeUndefined();
    const b1T = solved!.transforms.get('beamB1');
    expect(b1T).toBeDefined();
    const updatedB1 = { ...beamB1, position: b1T!.position, quaternion: b1T!.quaternion };
    const newHoleB = getWorldConnectionPoints(updatedB1).find((p) => p.point.id === holeB.point.id)!;
    const diff = newHoleB.worldPos.clone().sub(holeA.worldPos);
    const perpDist = diff.clone().addScaledVector(holeA.worldAxis, -diff.dot(holeA.worldAxis)).length();
    expect(perpDist).toBeLessThan(0.01);
    expect(Math.abs(newHoleB.worldAxis.dot(holeA.worldAxis))).toBeGreaterThan(0.999);
  });

  it('retries with axial prismatic sliding when a keyed cross-axle prevents strict rigid closure', () => {
    const qPinZ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -Math.PI / 2);
    const pinQuatZ: [number, number, number, number] = [qPinZ.x, qPinZ.y, qPinZ.z, qPinZ.w];

    const axle = makePart('axle', 'ldraw-3705', [0, 0, 0]); // 4L along X (-2..+2)
    const joinerA = makePart('joinerA', 'ldraw-6536', [-1.5, 0, 0]);
    const joinerB = makePart('joinerB', 'ldraw-6536', [1.0, 0, 0]); // pin_hole-0 at [1.0, -1, 0] along Z
    const targetPin = makePart('targetPin', 'ldraw-2780', [1.25, -1, 0.5], pinQuatZ); // pin_male-0 at [1.25, -1, 0]

    const parts = [axle, joinerA, joinerB, targetPin];
    const holeB = getWorldConnectionPoints(joinerB).find((p) => p.point.kind === 'pin_hole')!;
    const malePin = getWorldConnectionPoints(targetPin).find(
      (p) => p.point.kind === 'pin_male' && Math.abs(p.worldPos.z) < 0.2
    )!;

    const solved = solveConnectWithDOF(
      parts,
      joinerB,
      holeB,
      targetPin,
      malePin,
      undefined,
      new Set(['axle', 'joinerA', 'targetPin']),
      0
    );

    expect(solved).not.toBeNull();
    expect(solved!.ok).toBe(true);
    expect(solved!.usedTolerance).toBe(false);
    expect(solved!.goalResidual!).toBeLessThan(0.01);
    expect(solved!.mateResidual!).toBeLessThan(0.01);
    const jbT = solved!.transforms.get('joinerB')!;
    expect(jbT.position[0]).toBeCloseTo(1.25, 2);
  });

  function buildThreeSubassemblyL3x5Loop(grouped: boolean): PartInstance[] {
    const qPinY = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    const pinQuatY: [number, number, number, number] = [qPinY.x, qPinY.y, qPinY.z, qPinY.w];
    const qY90 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
    const beamQuatX: [number, number, number, number] = [qY90.x, qY90.y, qY90.z, qY90.w];

    const withGroup = (p: PartInstance, gid: string): PartInstance =>
      grouped ? { ...p, groupId: gid } : p;

    // Subassembly 1 (base) + 3x5 L-beam (32526) bridging toward Subassembly 2 at [2, 2, 0] & [1, 2, 0]
    const sub1: PartInstance[] = [
      withGroup(makePart('s1_beam', 'ldraw-32524', [0, 0, 0]), 'sub1'),
      withGroup(makePart('s1_brace', 'ldraw-32524', [0, 1, 0]), 'sub1'),
      withGroup(makePart('s1_pin1', 'ldraw-2780', [0, 0.5, -3], pinQuatY), 'sub1'),
      withGroup(makePart('s1_pin2', 'ldraw-2780', [0, 0.5, 0], pinQuatY), 'sub1'),
      withGroup(makePart('lBeam', 'ldraw-32526', [0, 2, 4]), 'sub1'), // pin_hole-5 at [1,2,0], pin_hole-6 at [2,2,0]
      withGroup(makePart('s1_lpin1', 'ldraw-2780', [0, 1.5, 0], pinQuatY), 'sub1'),
      withGroup(makePart('s1_lpin2', 'ldraw-2780', [0, 1.5, 1], pinQuatY), 'sub1'),
    ];

    // Subassembly 3 (bridge connecting Sub1 [x=0] to Sub2 [x=5..6] along Z=2..3 at Y=-1)
    // Two 32526 L-beams lock s3_arm (z=3) and s3_arm2 (z=2) rigidly together.
    const qY180 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
    const lQuat180: [number, number, number, number] = [qY180.x, qY180.y, qY180.z, qY180.w];
    const sub3: PartInstance[] = [
      withGroup(makePart('s3_arm', 'ldraw-32524', [3, -1, 3], beamQuatX), 'sub3'),
      withGroup(makePart('s3_arm2', 'ldraw-32524', [3, -1, 2], beamQuatX), 'sub3'),
      withGroup(makePart('s3_L1', 'ldraw-32526', [3, -2, -1], lQuat180), 'sub3'), // z=-1..3 at x=3; x=1..3 at z=3
      withGroup(makePart('s3_L2', 'ldraw-32526', [6, -2, -1], lQuat180), 'sub3'), // z=-1..3 at x=6; x=4..6 at z=3
      withGroup(makePart('s3_l1p1', 'ldraw-2780', [2, -1.5, 3], pinQuatY), 'sub3'),
      withGroup(makePart('s3_l1p2', 'ldraw-2780', [3, -1.5, 3], pinQuatY), 'sub3'),
      withGroup(makePart('s3_l1p3', 'ldraw-2780', [3, -1.5, 2], pinQuatY), 'sub3'),
      withGroup(makePart('s3_l2p1', 'ldraw-2780', [5, -1.5, 3], pinQuatY), 'sub3'),
      withGroup(makePart('s3_l2p2', 'ldraw-2780', [6, -1.5, 3], pinQuatY), 'sub3'),
      withGroup(makePart('s3_l2p3', 'ldraw-2780', [6, -1.5, 2], pinQuatY), 'sub3'),
      withGroup(makePart('s13_pin1', 'ldraw-2780', [0, -0.5, 3], pinQuatY), 'sub3'),
      withGroup(makePart('s13_pin2', 'ldraw-2780', [0, -0.5, 2], pinQuatY), 'sub3'),
    ];

    // Subassembly 2 (nominal frame rotated by 0.018 rad = 1.03° around [5.5, -0.5, 3] so s23 pins still mate
    // within 0.01 M while bridge pins at [1..2, 1.5, 0] sit ~0.09 M off from lBeam's holes!)
    // s2_cross (z=3) + s2_cross2 (z=2) locked rigidly to s2_beam (x=2) & s2_beam1 (x=1) via 2 pins each.
    const rawSub2: PartInstance[] = [
      makePart('s2_cross', 'ldraw-32524', [4, 0, 3], beamQuatX), // x=1..7, y=0, z=3
      makePart('s2_cross2', 'ldraw-32524', [4, 0, 2], beamQuatX), // x=1..7, y=0, z=2
      makePart('s2_beam', 'ldraw-32524', [2, 1, 0]), // x=2, y=1, z=-3..3
      makePart('s2_beam1', 'ldraw-32524', [1, 1, 0]), // x=1, y=1, z=-3..3
      makePart('s2_cpin1', 'ldraw-2780', [2, 0.5, 3], pinQuatY),
      makePart('s2_cpin1b', 'ldraw-2780', [2, 0.5, 2], pinQuatY),
      makePart('s2_cpin2', 'ldraw-2780', [1, 0.5, 3], pinQuatY),
      makePart('s2_cpin2b', 'ldraw-2780', [1, 0.5, 2], pinQuatY),
      makePart('s23_pin1', 'ldraw-2780', [6, -0.5, 3], pinQuatY),
      makePart('s23_pin2', 'ldraw-2780', [5, -0.5, 3], pinQuatY),
      makePart('bridgePin1', 'ldraw-2780', [1, 1.5, 0], pinQuatY),
      makePart('bridgePin2', 'ldraw-2780', [2, 1.5, 0], pinQuatY),
    ];

    const pivot = new THREE.Vector3(5.5, -0.5, 3);
    const qMisalign = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.018);
    const sub2 = rawSub2.map((p) => {
      const pos = new THREE.Vector3(...p.position).sub(pivot).applyQuaternion(qMisalign).add(pivot);
      const q = qMisalign.clone().multiply(new THREE.Quaternion(...p.quaternion)).normalize();
      return withGroup(
        {
          ...p,
          position: [pos.x, pos.y, pos.z],
          quaternion: [q.x, q.y, q.z, q.w],
        },
        'sub2'
      );
    });

    return [...sub1, ...sub3, ...sub2];
  }

  it('refuses an over-constrained 3-subassembly L-3x5 loop at 0M tolerance, and aligns cleanly with tolerance (grouped & ungrouped)', () => {
    const groupedParts = buildThreeSubassemblyL3x5Loop(true);
    const lBeamG = groupedParts.find((p) => p.id === 'lBeam')!;
    const bridgePin2G = groupedParts.find((p) => p.id === 'bridgePin2')!;
    const lHole6 = getWorldConnectionPoints(lBeamG).find(
      (p) => p.point.id.startsWith('pin_hole-6')
    )!;
    const pinTop = getWorldConnectionPoints(bridgePin2G).find(
      (p) => p.point.kind === 'pin_male' && p.worldPos.y > 1.7
    )!;

    // Strict 0M tolerance must refuse to deform the model
    const strictRes = solveConnectWithDOF(
      groupedParts,
      lBeamG,
      lHole6,
      bridgePin2G,
      pinTop,
      undefined,
      new Set(['s1_beam']),
      0
    );
    expect(strictRes).not.toBeNull();
    expect(strictRes!.ok).toBe(false);
    expect(strictRes!.transforms.size).toBe(0);

    // Grouped subassemblies with 0.05M tolerance flex cleanly at inter-subassembly joints while keeping each group rigid
    const tolGroupedRes = solveConnectWithDOF(
      groupedParts,
      lBeamG,
      lHole6,
      bridgePin2G,
      pinTop,
      undefined,
      new Set(['s1_beam']),
      0.05
    );
    expect(tolGroupedRes).not.toBeNull();
    expect(tolGroupedRes!.ok).toBe(true);
    expect(tolGroupedRes!.usedTolerance).toBe(true);
    expect(tolGroupedRes!.goalResidual!).toBeLessThan(0.02);
    expect(tolGroupedRes!.mateResidual!).toBeLessThanOrEqual(0.065);
    expect(tolGroupedRes!.transforms.get('s1_beam')).toBeUndefined();
    expect(tolGroupedRes!.transforms.get('lBeam')).toBeUndefined();

    // Ungrouped subassemblies with 0.10M tolerance also align cleanly via keep_goals_separated
    const ungroupedParts = buildThreeSubassemblyL3x5Loop(false);
    const lBeamU = ungroupedParts.find((p) => p.id === 'lBeam')!;
    const bridgePin2U = ungroupedParts.find((p) => p.id === 'bridgePin2')!;
    const lHole6U = getWorldConnectionPoints(lBeamU).find(
      (p) => p.point.id.startsWith('pin_hole-6')
    )!;
    const pinTopU = getWorldConnectionPoints(bridgePin2U).find(
      (p) => p.point.kind === 'pin_male' && p.worldPos.y > 1.7
    )!;

    const tolUngroupedRes = solveConnectWithDOF(
      ungroupedParts,
      lBeamU,
      lHole6U,
      bridgePin2U,
      pinTopU,
      undefined,
      new Set(['s1_beam']),
      0.1
    );
    expect(tolUngroupedRes).not.toBeNull();
    expect(tolUngroupedRes!.ok).toBe(true);
    expect(tolUngroupedRes!.usedTolerance).toBe(true);
    expect(tolUngroupedRes!.goalResidual!).toBeLessThan(0.02);
    expect(tolUngroupedRes!.mateResidual!).toBeLessThanOrEqual(0.115);
  });

  it('detects and simultaneously aligns multiple near-miss points across subassemblies via solveSubassemblyAlignment', () => {
    const parts = buildThreeSubassemblyL3x5Loop(true);
    const nearMisses = findMisalignedConnectors(parts);

    const bridgeItems = nearMisses.filter(
      (m) =>
        (m.partAId === 'bridgePin1' || m.partAId === 'bridgePin2') &&
        m.partBId === 'lBeam'
    );
    expect(bridgeItems.length).toBe(2);

    const res = solveSubassemblyAlignment({
      parts,
      misalignedItems: bridgeItems,
      extraAnchoredIds: new Set(['s1_beam']),
      jointTolerance: 0.05,
    });

    expect(res.ok).toBe(true);
    expect(res.alignedCount).toBe(2);
    expect(res.usedTolerance).toBe(true);
    expect(res.goalResidual).toBeLessThan(0.02);
    expect(res.mateResidual).toBeLessThanOrEqual(0.065);
    expect(res.transforms.get('s1_beam')).toBeUndefined();
    expect(res.transforms.get('bridgePin1')).toBeDefined();
    expect(res.transforms.get('bridgePin2')).toBeDefined();
  });
});
