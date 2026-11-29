import * as THREE from 'three';

/** Pure math for ViewRotateGizmo: screen drag direction → world rotation axis. */

export const WORLD_AXES: { name: 'x' | 'y' | 'z'; vec: THREE.Vector3; color: string }[] = [
  { name: 'x', vec: new THREE.Vector3(1, 0, 0), color: '#ef4444' },
  { name: 'y', vec: new THREE.Vector3(0, 1, 0), color: '#22c55e' },
  { name: 'z', vec: new THREE.Vector3(0, 0, 1), color: '#3b82f6' },
];
export const RAD_PER_PX = 0.01;
/** Pixels of movement ignored on each drag channel, so a sideways drag does not also tilt. */
export const DEAD_ZONE_PX = 10;
/** |cos| between the joint axis and a drag's screen axis needed to rotate around the joint. */
export const JOINT_ALIGN_MIN = 0.7;

/** World axis most aligned with `v`, signed so it points the same way as `v`. */
export function nearestWorldAxis(v: THREE.Vector3): { name: 'x' | 'y' | 'z'; axis: THREE.Vector3 } {
  let best = WORLD_AXES[0];
  let bestDot = 0;
  for (const a of WORLD_AXES) {
    const d = v.dot(a.vec);
    if (Math.abs(d) > Math.abs(bestDot)) {
      best = a;
      bestDot = d;
    }
  }
  return { name: best.name, axis: best.vec.clone().multiplyScalar(bestDot < 0 ? -1 : 1) };
}

/**
 * Rotation axis for a screen drag direction: vertical drags turn around the screen-right
 * axis, horizontal drags around the screen-up axis (both snapped to world axes).
 * Positive angle = drag down / drag right with the right-hand rule.
 */
export function axisForDrag(
  direction: 'vertical' | 'horizontal',
  cameraQuaternion: THREE.Quaternion,
  jointAxis?: THREE.Vector3 | null
): { name: 'x' | 'y' | 'z' | 'joint'; axis: THREE.Vector3 } {
  const camRight = new THREE.Vector3(1, 0, 0).applyQuaternion(cameraQuaternion);
  const camUp = new THREE.Vector3(0, 1, 0).applyQuaternion(cameraQuaternion);
  const ref = direction === 'vertical' ? camRight : camUp;
  // A pin/axle joint axis is used only when it lines up with this drag direction's
  // screen axis; otherwise (e.g. an axle pointing at the camera) the drag would just spin
  // the part around itself, so the view-relative world axis is used instead.
  if (jointAxis && jointAxis.lengthSq() > 1e-9) {
    const j = jointAxis.clone().normalize();
    const d = j.dot(ref);
    if (Math.abs(d) >= JOINT_ALIGN_MIN) return { name: 'joint', axis: d < 0 ? j.negate() : j };
  }
  return nearestWorldAxis(ref);
}

