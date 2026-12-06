import * as THREE from 'three';
import type { Quat, Vec3 } from '../core/types';
import type { AssemblyMode, GearboxSelectorSpec, MechanismAnalysis, MechanismAssembly } from './mechanismGraph';
import type { MechanismMember } from './mobility';
import { solveClosedLoopPoses } from './positionSolver';
import { grooveOffsetAt } from './shiftDrums';
import { camRimDistance } from './sceneMobility';
import {
  findRigidCarrierDriverIds,
  needsNonlinearSolve,
  solveKinematicComponent,
} from './rigidBodySolver';

export interface RestPose {
  position: Vec3;
  quaternion: Quat;
}

export interface PoseUpdate {
  id: string;
  position: Vec3;
  quaternion: Quat;
}

export interface ComposePreviewResult {
  updates: PoseUpdate[];
  feasible: boolean;
  activePartIds: Set<string>;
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
): { mode: AssemblyMode; ratio: number; member: MechanismMember } | null {
  let best: { mode: AssemblyMode; ratio: number; member: MechanismMember } | null = null;
  for (const mode of getAssemblyModes(assembly)) {
    const member = mode.members.find((m) => m.partId === partId);
    if (!member || Math.abs(member.ratio) < 1e-6) continue;
    if (!best || mode.members.length < best.mode.members.length) {
      best = { mode, ratio: member.ratio, member };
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
 * Closed-loop rigid-body components are solved with exact finite-displacement continuation
 * on SE(3)^N; open chains and single-body motions use local-to-wide twist composition, and
 * chain loops / slider-cranks are placed analytically in Stages 5-6.
 */
export function composePreviewPosesWithMeta(
  analysis: MechanismAnalysis,
  rest: Map<string, RestPose>,
  values: Record<string, number>,
  selectorStates?: Record<string, -1 | 0 | 1>
): ComposePreviewResult {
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

  const solvedExactly = new Set<string>();
  for (const sc of analysis.sliderCranks ?? []) {
    solvedExactly.add(sc.rodPartId);
    solvedExactly.add(sc.pistonPartId);
  }

  // One catch axle may carry the catches of several rings (42232 R/N/D: D on one side, R on the other)
  const selByCatchModeId = new Map<string, GearboxSelectorSpec[]>();
  for (const sel of analysis.gearboxSelectors ?? []) {
    const modeId = sel.catchCluster?.modeId;
    if (modeId) selByCatchModeId.set(modeId, [...(selByCatchModeId.get(modeId) ?? []), sel]);
  }

  // Ensure every movable mode part starts with a rest pose entry so resetting a mode back
  // to 0 always restores its parts, without marking inactive modes as active in Stage 4.
  const modes = orderedModes(analysis);
  for (const mode of modes) {
    for (const member of mode.members) {
      poseOf(member.partId);
    }
  }
  for (const sels of selByCatchModeId.values()) {
    for (const sel of sels) for (const id of shiftedIds(sel)) poseOf(id);
  }
  const drumSelectors = (analysis.gearboxSelectors ?? []).filter((sel) => sel.drum?.modeId);
  for (const sel of drumSelectors) {
    poseOf(sel.ringPartId);
    for (const id of sel.drum!.followerPartIds) poseOf(id);
  }

  const camFollowers = (analysis.camFollowers ?? []).filter((c) => c.modeId);
  for (const cam of camFollowers) for (const id of cam.followerPartIds) poseOf(id);

  const rigidCarrierModeIds = new Set<string>();
  for (const comp of analysis.kinematicComponents ?? []) {
    for (const id of findRigidCarrierDriverIds(comp, values, solvedExactly)) {
      rigidCarrierModeIds.add(id);
    }
  }
  const innerValues: Record<string, number> =
    rigidCarrierModeIds.size > 0 ? { ...values } : values;
  if (rigidCarrierModeIds.size > 0) {
    for (const id of rigidCarrierModeIds) innerValues[id] = 0;
  }

  let feasible = true;
  const nonlinearSolvedPartIds = new Set<string>();
  const rigidCarrierSolvedPartIds = new Set<string>();
  const activePartIds = new Set<string>();

  for (const comp of analysis.kinematicComponents ?? []) {
    if (!needsNonlinearSolve(comp, innerValues, solvedExactly)) continue;
    const solved = solveKinematicComponent(comp, rest, innerValues, solvedExactly);
    if (!solved) continue;
    if (!solved.feasible) feasible = false;
    for (const [partId, pose] of solved.partPoses) {
      poses.set(partId, pose);
      nonlinearSolvedPartIds.add(partId);
      activePartIds.add(partId);
    }
  }

  const delta = new THREE.Quaternion();
  const axis = new THREE.Vector3();
  const pivot = new THREE.Vector3();
  const drivenPartIds = new Set<string>();
  const selectorDrivenRingIds = new Set<string>();

  if (selectorStates) {
    for (const sel of analysis.gearboxSelectors ?? []) {
      // Lever- and drum-driven rings are placed by their lever or drum below
      if (sel.catchCluster?.modeId || sel.drum?.modeId) continue;
      const shift = (selectorStates[sel.id] ?? sel.restState ?? 0) - (sel.restState ?? 0);
      if (shift === 0) continue;
      axis.set(...sel.slideAxis).normalize();
      for (const id of shiftedIds(sel)) {
        const pose = poseOf(id);
        if (!pose) continue;
        pose.position.addScaledVector(axis, shift * sel.shiftDistance);
        activePartIds.add(id);
        selectorDrivenRingIds.add(id);
      }
    }
  }

  for (const mode of modes) {
    const value = values[mode.id] ?? 0;
    if (value === 0) continue;
    const isRigidCarrier = rigidCarrierModeIds.has(mode.id);
    if (mode.driverPartId && !isRigidCarrier) {
      drivenPartIds.add(mode.driverPartId);
    }
    for (const member of mode.members) {
      if (!isRigidCarrier && nonlinearSolvedPartIds.has(member.partId)) continue;
      const pose = poseOf(member.partId);
      if (!pose) continue;
      activePartIds.add(member.partId);
      if (isRigidCarrier) rigidCarrierSolvedPartIds.add(member.partId);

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

    for (const sel of selByCatchModeId.get(mode.id) ?? []) {
      if (!sel.catchCluster || Math.abs(sel.catchCluster.angleForPosShift) < 1e-6) continue;
      const leverAngle = value * (sel.catchCluster.modeAxisSign ?? 1);
      const shiftFrac = Math.max(-2, Math.min(2, leverAngle / sel.catchCluster.angleForPosShift));
      axis.set(...sel.slideAxis).normalize();
      for (const id of shiftedIds(sel)) {
        const pose = poseOf(id);
        if (!pose) continue;
        pose.position.addScaledVector(axis, shiftFrac * sel.shiftDistance);
        activePartIds.add(id);
        selectorDrivenRingIds.add(id);
      }
    }
  }

  // Changeover drums: the towball in the turning drum's groove slides its fork and ring along the
  // drum axis by the groove's offset from where it sat at rest
  for (const sel of drumSelectors) {
    const drum = sel.drum!;
    const value = values[drum.modeId!] ?? 0;
    if (value === 0) continue;
    const turn = value * (drum.modeAxisSign ?? 1);
    const offset = grooveOffsetAt({ samples: drum.samples }, drum.followerAngle - turn) - drum.restOffset;
    if (Math.abs(offset) < 1e-6) continue;
    axis.set(...drum.axis).normalize();
    for (const id of [sel.ringPartId, ...drum.followerPartIds]) {
      const pose = poseOf(id);
      if (!pose) continue;
      pose.position.addScaledVector(axis, offset);
      activePartIds.add(id);
      selectorDrivenRingIds.add(id);
    }
  }

  // Crank disks: each piston slides along its own line to stay on the turning eccentric rim
  for (const cam of camFollowers) {
    const value = values[cam.modeId!] ?? 0;
    if (value === 0) continue;
    const turn = value * (cam.modeAxisSign ?? 1);
    cam.followerPartIds.forEach((id, i) => {
      const offset = camRimDistance(cam, i, turn) - cam.restDistances[i];
      const pose = poseOf(id);
      if (!pose || Math.abs(offset) < 1e-6) return;
      axis.set(...cam.followerDirs[i]).normalize();
      pose.position.addScaledVector(axis, offset);
      activePartIds.add(id);
      selectorDrivenRingIds.add(id);
    });
  }

  // Stage 4 fallback: refine closed loops for synthetic analyses or oversized (>48-body) components
  let hasUncoveredActive = false;
  for (const id of activePartIds) {
    if (!nonlinearSolvedPartIds.has(id) && !rigidCarrierSolvedPartIds.has(id) && !solvedExactly.has(id)) {
      hasUncoveredActive = true;
      break;
    }
  }
  if (hasUncoveredActive && analysis.mates && analysis.mates.length > 0 && poses.size > 0) {
    const fallbackExcluded = new Set<string>(solvedExactly);
    for (const id of nonlinearSolvedPartIds) fallbackExcluded.add(id);
    for (const id of rigidCarrierSolvedPartIds) fallbackExcluded.add(id);
    for (const id of selectorDrivenRingIds) fallbackExcluded.add(id);
    const effectiveAnchored = new Set<string>(analysis.anchoredIds);
    for (const id of poses.keys()) {
      if (!activePartIds.has(id)) effectiveAnchored.add(id);
    }
    solveClosedLoopPoses(poses, analysis.mates, effectiveAnchored, rest, drivenPartIds, 14, fallbackExcluded);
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
      if (Math.abs(totalAngle) < 1e-9) {
        for (let i = 0; i < n; i++) poseOf(loop.links[i].partId);
        continue;
      }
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
        activePartIds.add(loop.links[i].partId);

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

      if ((sc.crankPartId && activePartIds.has(sc.crankPartId)) || (!sc.crankPartId && activePartIds.has(sc.rodPartId))) {
        activePartIds.add(sc.rodPartId);
        activePartIds.add(sc.pistonPartId);
      }
    }
  }

  return {
    updates: Array.from(poses, ([id, pose]) => ({
      id,
      position: [pose.position.x, pose.position.y, pose.position.z] as Vec3,
      quaternion: [pose.quaternion.x, pose.quaternion.y, pose.quaternion.z, pose.quaternion.w] as Quat,
    })),
    feasible,
    activePartIds,
  };
}

export function composePreviewPoses(
  analysis: MechanismAnalysis,
  rest: Map<string, RestPose>,
  values: Record<string, number>,
  selectorStates?: Record<string, -1 | 0 | 1>
): PoseUpdate[] {
  return composePreviewPosesWithMeta(analysis, rest, values, selectorStates).updates;
}

/** The parts a selector shift slides: its ring, and the ring that pushes it. */
function shiftedIds(sel: GearboxSelectorSpec): string[] {
  return sel.pusherPartId ? [sel.ringPartId, sel.pusherPartId] : [sel.ringPartId];
}
