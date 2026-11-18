import * as THREE from 'three';
import type { MirrorAxis, Quat } from '../core/types';
import { getPartConnectors } from '../ldraw/connectorRegistry';
import { getCachedLDrawGeometry } from '../ldraw/ldrawLoader';

const QUANT_SCALE = 10; // 0.1 stud bins

function key3(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function scoreGeometrySymmetry(geom: THREE.BufferGeometry): [number, number, number] | null {
  const pos = geom.getAttribute('position');
  if (!pos || pos.count === 0) return null;

  const bins = new Set<string>();
  const step = Math.max(1, Math.floor(pos.count / 1500));
  for (let i = 0; i < pos.count; i += step) {
    bins.add(
      key3(
        Math.round(pos.getX(i) * QUANT_SCALE),
        Math.round(pos.getY(i) * QUANT_SCALE),
        Math.round(pos.getZ(i) * QUANT_SCALE)
      )
    );
  }

  const sampleStep = Math.max(1, Math.floor(pos.count / 120));
  const hits: [number, number, number] = [0, 0, 0];
  let total = 0;

  for (let i = 0; i < pos.count; i += sampleStep) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const qx = Math.round(x * QUANT_SCALE);
    const qy = Math.round(y * QUANT_SCALE);
    const qz = Math.round(z * QUANT_SCALE);
    total++;

    for (let k = 0; k < 3; k++) {
      const rx = k === 0 ? -qx : qx;
      const ry = k === 1 ? -qy : qy;
      const rz = k === 2 ? -qz : qz;
      let matched = bins.has(key3(rx, ry, rz));
      if (!matched) {
        // Tolerate +/- 1 bin (0.1 stud) rounding at bin boundaries
        for (let d = -1; d <= 1 && !matched; d += 2) {
          const cx = k === 0 ? rx + d : rx;
          const cy = k === 1 ? ry + d : ry;
          const cz = k === 2 ? rz + d : rz;
          if (bins.has(key3(cx, cy, cz))) matched = true;
        }
      }
      if (matched) hits[k]++;
    }
  }

  if (total === 0) return null;
  return [hits[0] / total, hits[1] / total, hits[2] / total];
}

function scoreConnectorSymmetry(ldrawId: string): [number, number, number] | null {
  const conns = getPartConnectors(ldrawId);
  if (conns.length === 0) return null;

  const scores: [number, number, number] = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    let matched = 0;
    for (const c of conns) {
      const rox = k === 0 ? -c.origin[0] : c.origin[0];
      const roy = k === 1 ? -c.origin[1] : c.origin[1];
      const roz = k === 2 ? -c.origin[2] : c.origin[2];
      const rax = k === 0 ? -c.axis[0] : c.axis[0];
      const ray = k === 1 ? -c.axis[1] : c.axis[1];
      const raz = k === 2 ? -c.axis[2] : c.axis[2];

      const found = conns.some((other) => {
        if (other.kind !== c.kind) return false;
        const distSq =
          (other.origin[0] - rox) ** 2 +
          (other.origin[1] - roy) ** 2 +
          (other.origin[2] - roz) ** 2;
        if (distSq > 0.08 * 0.08) return false;
        const dot = other.axis[0] * rax + other.axis[1] * ray + other.axis[2] * raz;
        return Math.abs(dot) > 0.95;
      });
      if (found) matched++;
    }
    scores[k] = matched / conns.length;
  }
  return scores;
}

/**
 * Picks which local axis (0=X, 1=Y, 2=Z) of a part is its best plane of reflection symmetry,
 * so mirroring a rigid part (`R' = S * R * F_k`) preserves det = +1 without flipping asymmetric
 * parts upside-down or backwards.
 */
export function pickLocalMirrorAxis(partId: string, worldMirrorAxis: MirrorAxis): 0 | 1 | 2 {
  const fallback: 0 | 1 | 2 = worldMirrorAxis === 'z' ? 0 : 2;
  const bareId = partId.replace(/^ldraw-/i, '').replace(/__mirror_x$/i, '');

  const geom = getCachedLDrawGeometry(bareId);
  const geomScores = geom ? scoreGeometrySymmetry(geom) : null;
  const connScores = scoreConnectorSymmetry(bareId);

  if (!geomScores && !connScores) return fallback;

  const combined: [number, number, number] = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    if (geomScores && connScores) {
      combined[k] = geomScores[k] * 0.7 + connScores[k] * 0.3;
    } else if (geomScores) {
      combined[k] = geomScores[k];
    } else {
      combined[k] = connScores![k];
    }
  }

  let bestAxis: 0 | 1 | 2 = fallback;
  let bestScore = combined[fallback];
  for (const k of [0, 1, 2] as const) {
    if (combined[k] > bestScore + 0.02) {
      bestScore = combined[k];
      bestAxis = k;
    }
  }
  return bestAxis;
}

/**
 * Mirrors a part's orientation across `worldMirrorAxis` and applies a local reflection
 * along `localFlipAxis` (a symmetry plane of the part) to preserve det = +1.
 */
export function mirrorPartQuaternion(
  quaternion: Quat,
  worldMirrorAxis: MirrorAxis,
  localFlipAxis: 0 | 1 | 2
): Quat {
  const signVec = new THREE.Vector3(
    worldMirrorAxis === 'x' ? -1 : 1,
    worldMirrorAxis === 'y' ? -1 : 1,
    worldMirrorAxis === 'z' ? -1 : 1
  );

  const rotMat = new THREE.Matrix4().makeRotationFromQuaternion(new THREE.Quaternion(...quaternion));
  const bx = new THREE.Vector3();
  const by = new THREE.Vector3();
  const bz = new THREE.Vector3();
  rotMat.extractBasis(bx, by, bz);

  bx.multiply(signVec);
  by.multiply(signVec);
  bz.multiply(signVec);

  if (localFlipAxis === 0) bx.negate();
  else if (localFlipAxis === 1) by.negate();
  else bz.negate();

  const mirroredMat = new THREE.Matrix4().makeBasis(bx, by, bz);
  const q = new THREE.Quaternion().setFromRotationMatrix(mirroredMat).normalize();
  return [q.x, q.y, q.z, q.w];
}
