import * as THREE from 'three';
import type { PartDefinition, PartInstance } from '../core/types';
import { getCachedLDrawGeometry } from '../ldraw/ldrawLoader';

const _boxCenter = new THREE.Vector3();
const _boxSize = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _mat = new THREE.Matrix4();

export interface PartWorldBounds {
  center: THREE.Vector3;
  halfExtents: THREE.Vector3;
  min: THREE.Vector3;
  max: THREE.Vector3;
}

/**
 * Computes a part's world-space axis-aligned bounding box and geometric center.
 * LDraw geometries keep their LDraw origin as `PartInstance.position`, so the local
 * bounding box center is rotated and added to `part.position`.
 */
export function getPartWorldBounds(
  part: Pick<PartInstance, 'position' | 'quaternion' | 'scale'>,
  def: PartDefinition | undefined
): PartWorldBounds {
  const geom =
    def?.geometrySpec.kind === 'ldraw'
      ? getCachedLDrawGeometry(def.geometrySpec.ldrawId)
      : undefined;

  if (geom) {
    if (!geom.boundingBox) geom.computeBoundingBox();
    if (geom.boundingBox && !geom.boundingBox.isEmpty()) {
      geom.boundingBox.getCenter(_boxCenter);
      geom.boundingBox.getSize(_boxSize);
    } else {
      _boxCenter.set(0, 0, 0);
      _boxSize.set(def?.dimensions[0] ?? 1, def?.dimensions[1] ?? 1, def?.dimensions[2] ?? 1);
    }
  } else {
    _boxCenter.set(0, 0, 0);
    _boxSize.set(def?.dimensions[0] ?? 1, def?.dimensions[1] ?? 1, def?.dimensions[2] ?? 1);
  }

  if (part.scale) {
    _boxCenter.set(_boxCenter.x * part.scale[0], _boxCenter.y * part.scale[1], _boxCenter.z * part.scale[2]);
    _boxSize.set(_boxSize.x * part.scale[0], _boxSize.y * part.scale[1], _boxSize.z * part.scale[2]);
  }

  const hx = _boxSize.x * 0.5;
  const hy = _boxSize.y * 0.5;
  const hz = _boxSize.z * 0.5;

  _quat.set(part.quaternion[0], part.quaternion[1], part.quaternion[2], part.quaternion[3]);
  _mat.makeRotationFromQuaternion(_quat);
  const e = _mat.elements;

  const worldHx = Math.abs(e[0]) * hx + Math.abs(e[4]) * hy + Math.abs(e[8]) * hz;
  const worldHy = Math.abs(e[1]) * hx + Math.abs(e[5]) * hy + Math.abs(e[9]) * hz;
  const worldHz = Math.abs(e[2]) * hx + Math.abs(e[6]) * hy + Math.abs(e[10]) * hz;

  const worldCenter = _boxCenter.clone().applyQuaternion(_quat);
  worldCenter.x += part.position[0];
  worldCenter.y += part.position[1];
  worldCenter.z += part.position[2];

  const halfExtents = new THREE.Vector3(worldHx, worldHy, worldHz);
  return {
    center: worldCenter,
    halfExtents,
    min: new THREE.Vector3(worldCenter.x - worldHx, worldCenter.y - worldHy, worldCenter.z - worldHz),
    max: new THREE.Vector3(worldCenter.x + worldHx, worldCenter.y + worldHy, worldCenter.z + worldHz),
  };
}
