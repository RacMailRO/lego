import * as THREE from 'three';
import type { Quat, Vec3 } from '../core/types';
import type { AssemblyMode, MechanismAnalysis, MechanismAssembly } from './mechanismGraph';
import { solveClosedLoopPoses } from './positionSolver';

export interface RestPose {
  position: Vec3;
  quaternion: Quat;
}

export interface PoseUpdate {
  id: string;
  position: Vec3;
  quaternion: Quat;
}

/** The independent motions of an assembly (older analyses expose a single implicit one). */
export function getAssemblyModes(assembly: MechanismAssembly): AssemblyMode[] {
  if (assembly.modes && assembly.modes.length > 0) return assembly.modes;
  return [
    {
      id: assembly.id,
      name: assembly.name,
      members: assembly.members,
      summary: assembly.gearRatioSummary,
    },
  ];
}

/**
 * The motion to drive when the user grabs a part: of all the motions that move it, the one
 * that moves the fewest other parts. Grabbing a wheel spins the wheel; grabbing the axle
 * beam it sits on swings the whole axle.
 */
export function pickModeForPart(
  assembly: MechanismAssembly,
  partId: string
): { mode: AssemblyMode; ratio: number } | null {
  let best: { mode: AssemblyMode; ratio: number } | null = null;
  for (const mode of getAssemblyModes(assembly)) {
    const member = mode.members.find((m) => m.partId === partId);
    if (!member || Math.abs(member.ratio) < 1e-6) continue;
    if (!best || mode.members.length < best.mode.members.length) {
      best = { mode, ratio: member.ratio };
    }
  }
  return best;
}

const modeOrderCache = new WeakMap<MechanismAnalysis, AssemblyMode[]>();

/** Every motion of the scene, the most local first. */
function orderedModes(analysis: MechanismAnalysis): AssemblyMode[] {
  let modes = modeOrderCache.get(analysis);
  if (!modes) {
    modes = analysis.assemblies.flatMap(getAssemblyModes);
    modes.sort((a, b) => a.members.length - b.members.length);
    modeOrderCache.set(analysis, modes);
  }
  return modes;
}

/**
 * Poses of all movable parts for the given motion values, always computed from the rest pose
 * so that nothing drifts and every value can be undone exactly.
 *
 * Motions are applied from the most local to the widest: a wheel is first spun about its rest
 * axis and only then carried along by the steering and by the axle swing. For joints in series
 * this is exact; closed loops remain a first-order approximation at large values.
 */
export function composePreviewPoses(
  analysis: MechanismAnalysis,
  rest: Map<string, RestPose>,
  values: Record<string, number>
): PoseUpdate[] {
  const poses = new Map<string, { position: THREE.Vector3; quaternion: THREE.Quaternion }>();
  const poseOf = (partId: string) => {
    let pose = poses.get(partId);
    if (!pose) {
      const r = rest.get(partId);
      if (!r) return null;
      pose = {
        position: new THREE.Vector3(...r.position),
        quaternion: new THREE.Quaternion(...r.quaternion),
      };
      poses.set(partId, pose);
    }
    return pose;
  };

  const delta = new THREE.Quaternion();
  const axis = new THREE.Vector3();
  const pivot = new THREE.Vector3();
  const drivenPartIds = new Set<string>();

  for (const mode of orderedModes(analysis)) {
    const value = values[mode.id] ?? 0;
    if (value !== 0 && mode.driverPartId) {
      drivenPartIds.add(mode.driverPartId);
    }
    for (const member of mode.members) {
      const pose = poseOf(member.partId);
      if (!pose || value === 0) continue;

      let amount = value * member.ratio;
      if (member.minVal !== undefined) amount = Math.max(member.minVal, amount);
      if (member.maxVal !== undefined) amount = Math.min(member.maxVal, amount);
      axis.set(...member.axis).normalize();

      if (member.mode === 'translate') {
        pose.position.addScaledVector(axis, amount);
      } else {
        pivot.set(...member.pivot);
        delta.setFromAxisAngle(axis, amount);
        pose.position.sub(pivot).applyQuaternion(delta).add(pivot);
        pose.quaternion.premultiply(delta).normalize();
      }
    }
  }

  // Stage 4: refine closed kinematic loops (4-bar linkages, steering tie-rods) at large angles
  if (analysis.mates && analysis.mates.length > 0 && poses.size > 0) {
    // Slider-crank rods and pistons are placed exactly in Stage 6; keeping them out of the
    // iterative solver stops their first-order error from dragging the crank off its axis
    const solvedExactly = new Set<string>();
    for (const sc of analysis.sliderCranks ?? []) {
      solvedExactly.add(sc.rodPartId);
      solvedExactly.add(sc.pistonPartId);
    }
    solveClosedLoopPoses(poses, analysis.mates, analysis.anchoredIds, rest, drivenPartIds, 14, solvedExactly);
  }

  // Stage 5: advance chain/tread loops along their closed polyline driven by coupled sprockets
  if (analysis.chainLoops && analysis.chainLoops.length > 0) {
    const posA = new THREE.Vector3();
    const posB = new THREE.Vector3();
    const quatA = new THREE.Quaternion();
    const quatB = new THREE.Quaternion();
    for (const loop of analysis.chainLoops) {
      const n = loop.links.length;
      if (n < 2 || loop.totalLength <= 1e-6) continue;
      const drivers =
        loop.drivers && loop.drivers.length > 0
          ? loop.drivers
          : [{ modeId: loop.modeId, ratio: loop.driverRatio }];
      let totalAngle = 0;
      for (const d of drivers) {
        totalAngle += (values[d.modeId] ?? 0) * d.ratio;
      }
      if (Math.abs(totalAngle) < 1e-9) continue;
      const travel = totalAngle * loop.pitchRadius * loop.directionSign;

      for (let i = 0; i < n; i++) {
        const sRaw = (loop.arcLengths[i] + travel) % loop.totalLength;
        const s = sRaw < 0 ? sRaw + loop.totalLength : sRaw;

        // Find segment [segIdx, nextIdx] containing arc length s
        let segIdx = 0;
        while (segIdx + 1 < n && loop.arcLengths[segIdx + 1] <= s) {
          segIdx++;
        }
        const nextIdx = (segIdx + 1) % n;
        const sStart = loop.arcLengths[segIdx];
        const sEnd = nextIdx === 0 ? loop.totalLength : loop.arcLengths[nextIdx];
        const segLen = Math.max(1e-6, sEnd - sStart);
        const t = Math.min(1, Math.max(0, (s - sStart) / segLen));

        const linkA = loop.links[segIdx];
        const linkB = loop.links[nextIdx];
        const pose = poseOf(loop.links[i].partId);
        if (!pose) continue;

        posA.set(...linkA.position);
        posB.set(...linkB.position);
        pose.position.copy(posA).lerp(posB, t);

        quatA.set(...linkA.quaternion);
        quatB.set(...linkB.quaternion);
        if (quatA.dot(quatB) < 0) {
          quatB.set(-quatB.x, -quatB.y, -quatB.z, -quatB.w);
        }
        pose.quaternion.copy(quatA).slerp(quatB, t).normalize();
      }
    }
  }

  // Stage 6: analytical slider-crank constraint (piston 2851 slides along cylinder axis, rod 2852 tracks it)
  if (analysis.sliderCranks && analysis.sliderCranks.length > 0) {
    const cylAxis = new THREE.Vector3();
    const pinRest = new THREE.Vector3();
    const ballRest = new THREE.Vector3();
    const rodRestPos = new THREE.Vector3();
    const rodRestQuat = new THREE.Quaternion();
    const rodRestQuatInv = new THREE.Quaternion();
    const pinOffsetLocal = new THREE.Vector3();
    const pinNow = new THREE.Vector3();
    const dVec = new THREE.Vector3();
    const ballNow = new THREE.Vector3();
    const vRestDir = new THREE.Vector3();
    const vNowDir = new THREE.Vector3();
    const qAlign = new THREE.Quaternion();
    const rodDeltaQ = new THREE.Quaternion();
    const pinOffsetCur = new THREE.Vector3();

    for (const sc of analysis.sliderCranks) {
      const rodPose = poseOf(sc.rodPartId);
      const restRod = rest.get(sc.rodPartId);
      const restPiston = rest.get(sc.pistonPartId);
      const restCrank = sc.crankPartId ? rest.get(sc.crankPartId) : undefined;
      if (!rodPose || !restRod || !restPiston) continue;

      cylAxis.set(...sc.cylinderAxis).normalize();
      pinRest.set(...sc.crankPinRest);
      ballRest.set(...sc.pistonBallRest);
      const rodLen = pinRest.distanceTo(ballRest);
      if (rodLen < 1e-4) continue;

      rodRestPos.set(...restRod.position);
      rodRestQuat.set(...restRod.quaternion);
      rodRestQuatInv.copy(rodRestQuat).invert();
      pinOffsetLocal.copy(pinRest).sub(rodRestPos).applyQuaternion(rodRestQuatInv);

      // The crank pin rides on the crank, which turns about a fixed axis and is therefore
      // posed exactly; the rod's own first-order pose is not used at all
      const crankPose = sc.crankPartId ? poses.get(sc.crankPartId) : undefined;
      if (crankPose && restCrank) {
        rodDeltaQ.set(...restCrank.quaternion).invert();
        pinNow
          .copy(pinRest)
          .sub(vRestDir.set(...restCrank.position))
          .applyQuaternion(rodDeltaQ)
          .applyQuaternion(crankPose.quaternion)
          .add(crankPose.position);
      } else if (sc.crankPartId) {
        // The crank has not moved
        pinNow.copy(pinRest);
      } else {
        // No crank part is known: the pin follows the rod's own first-order pose
        pinNow.copy(pinOffsetLocal).applyQuaternion(rodPose.quaternion).add(rodPose.position);
      }

      dVec.copy(pinRest).sub(ballRest);
      const sign = -dVec.dot(cylAxis) >= 0 ? 1 : -1;

      dVec.copy(pinNow).sub(ballRest);
      const dPar = dVec.dot(cylAxis);
      const dPerp2 = dVec.lengthSq() - dPar * dPar;
      const disc = Math.max(0, rodLen * rodLen - dPerp2);
      const t = dPar + sign * Math.sqrt(disc);

      const pistonPose = poseOf(sc.pistonPartId);
      if (pistonPose) {
        pistonPose.position.set(...restPiston.position).addScaledVector(cylAxis, t);
        pistonPose.quaternion.set(...restPiston.quaternion);
      }

      // Rod: its rest orientation, swung so that it points from the pin to the piston ball
      ballNow.copy(ballRest).addScaledVector(cylAxis, t);
      vRestDir.copy(ballRest).sub(pinRest).normalize();
      vNowDir.copy(ballNow).sub(pinNow).normalize();
      qAlign.setFromUnitVectors(vRestDir, vNowDir);
      rodPose.quaternion.copy(rodRestQuat).premultiply(qAlign).normalize();
      pinOffsetCur.copy(pinOffsetLocal).applyQuaternion(rodPose.quaternion);
      rodPose.position.copy(pinNow).sub(pinOffsetCur);
    }
  }

  return Array.from(poses, ([id, pose]) => ({
    id,
    position: [pose.position.x, pose.position.y, pose.position.z] as Vec3,
    quaternion: [pose.quaternion.x, pose.quaternion.y, pose.quaternion.z, pose.quaternion.w] as Quat,
  }));
}
