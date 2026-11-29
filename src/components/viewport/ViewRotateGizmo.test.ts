import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { axisForDrag } from './viewRotateMath';

const camQuat = (yawDeg: number, pitchDeg = 0) =>
  new THREE.Quaternion().setFromEuler(
    new THREE.Euler(THREE.MathUtils.degToRad(pitchDeg), THREE.MathUtils.degToRad(yawDeg), 0, 'YXZ')
  );

describe('axisForDrag (view-relative rotation)', () => {
  it('front view: up/down turns around X, left/right around Y', () => {
    const q = camQuat(0);
    expect(axisForDrag('vertical', q).name).toBe('x');
    expect(axisForDrag('horizontal', q).name).toBe('y');
  });

  it('side view (camera on +X): up/down turns around Z, with the sign of screen-right', () => {
    const q = camQuat(90);
    const v = axisForDrag('vertical', q);
    expect(v.name).toBe('z');
    expect(v.axis.z).toBeCloseTo(-1);
    expect(axisForDrag('horizontal', q).name).toBe('y');
  });

  it('top-down view: left/right turns around the world axis pointing screen-up', () => {
    const q = camQuat(0, -90);
    expect(axisForDrag('vertical', q).name).toBe('x');
    expect(axisForDrag('horizontal', q).name).toBe('z');
  });

  it('uses the joint axis for the drag direction it lines up with', () => {
    // vertical axle seen from the front: left/right spins around the axle, up/down tilts around X
    const joint = new THREE.Vector3(0, 2, 0);
    const h = axisForDrag('horizontal', camQuat(0), joint);
    expect(h.name).toBe('joint');
    expect(h.axis.length()).toBeCloseTo(1);
    expect(axisForDrag('vertical', camQuat(0), joint).name).toBe('x');
  });

  it('ignores a joint axis that points at the camera (both drags still rotate)', () => {
    // gear on an axle seen end-on: the joint axis is the view direction
    const joint = new THREE.Vector3(0, 0, 1);
    expect(axisForDrag('vertical', camQuat(0), joint).name).toBe('x');
    expect(axisForDrag('horizontal', camQuat(0), joint).name).toBe('y');
  });
});
