import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { getPartConnectors } from '../ldraw/connectorRegistry';
import { mirrorPartQuaternion, pickLocalMirrorAxis } from './mirrorAxis';

describe('mirrorAxis', () => {
  it('picks Y as symmetry axis for bent liftarm 32140 so X-mirror does not flip it upside-down', () => {
    // Orient 32140 so its thickness (local Y) is along world X, and its bend (local X-Z) lies in world Y-Z
    const qRotZ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    const quat: [number, number, number, number] = [qRotZ.x, qRotZ.y, qRotZ.z, qRotZ.w];

    const flipAxis = pickLocalMirrorAxis('ldraw-32140', 'x');
    expect(flipAxis).toBe(1); // local Y

    const mirrored = mirrorPartQuaternion(quat, 'x', flipAxis);
    const qM = new THREE.Quaternion(...mirrored);

    // Local +X and +Z (the bent arm directions in world Y-Z) must NOT invert!
    const worldXOrig = new THREE.Vector3(1, 0, 0).applyQuaternion(qRotZ);
    const worldXMir = new THREE.Vector3(1, 0, 0).applyQuaternion(qM);
    const worldZOrig = new THREE.Vector3(0, 0, 1).applyQuaternion(qRotZ);
    const worldZMir = new THREE.Vector3(0, 0, 1).applyQuaternion(qM);

    expect(worldXMir.y).toBeCloseTo(worldXOrig.y, 5);
    expect(worldXMir.z).toBeCloseTo(worldXOrig.z, 5);
    expect(worldZMir.y).toBeCloseTo(worldZOrig.y, 5);
    expect(worldZMir.z).toBeCloseTo(worldZOrig.z, 5);
  });

  it('keeps asymmetric 4255 shock cylinder upright when mirrored across X', () => {
    // 4255 is asymmetric in Y (top hole at 0, cylinder body down to -2.9)
    const qTilt = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.3);
    const quat: [number, number, number, number] = [qTilt.x, qTilt.y, qTilt.z, qTilt.w];

    const flipAxis = pickLocalMirrorAxis('ldraw-4255', 'x');
    expect(flipAxis).not.toBe(1);

    const mirrored = mirrorPartQuaternion(quat, 'x', flipAxis);
    const qM = new THREE.Quaternion(...mirrored);

    // Local -Y (downward cylinder body) must reflect X and preserve Y
    const downOrig = new THREE.Vector3(0, -1, 0).applyQuaternion(qTilt);
    const downMir = new THREE.Vector3(0, -1, 0).applyQuaternion(qM);
    expect(downMir.x).toBeCloseTo(-downOrig.x, 5);
    expect(downMir.y).toBeCloseTo(downOrig.y, 5);
  });

  it('mirrors 35189 steering hub across X so brake disc faces outward on the opposite side', () => {
    // 35189 has ball_socket at [0, 0, -1.2] (asymmetric in Z), symmetric in X and Y
    expect(getPartConnectors('35189').length).toBeGreaterThan(0);
    const qOutX = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
    const quat: [number, number, number, number] = [qOutX.x, qOutX.y, qOutX.z, qOutX.w];

    const flipAxis = pickLocalMirrorAxis('ldraw-35189', 'x');
    expect(flipAxis).not.toBe(2); // must NOT flip local Z!

    const mirrored = mirrorPartQuaternion(quat, 'x', flipAxis);
    const qM = new THREE.Quaternion(...mirrored);

    const discOrig = new THREE.Vector3(0, 0, 1).applyQuaternion(qOutX);
    const discMir = new THREE.Vector3(0, 0, 1).applyQuaternion(qM);
    expect(discMir.x).toBeCloseTo(-discOrig.x, 5);
    expect(discMir.y).toBeCloseTo(discOrig.y, 5);
  });
});
