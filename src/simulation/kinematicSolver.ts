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
    solveClosedLoopPoses(poses, analysis.mates, analysis.anchoredIds, rest, drivenPartIds);
  }

  return Array.from(poses, ([id, pose]) => ({
    id,
    position: [pose.position.x, pose.position.y, pose.position.z] as Vec3,
    quaternion: [pose.quaternion.x, pose.quaternion.y, pose.quaternion.z, pose.quaternion.w] as Quat,
  }));
}
