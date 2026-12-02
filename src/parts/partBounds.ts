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

/** Unique vertex positions per geometry, for exact support queries (cached; geometries are immutable). */
const _uniqueVerts = new WeakMap<THREE.BufferGeometry, Float32Array>();

function uniqueVertices(geom: THREE.BufferGeometry): Float32Array | null {
  const cached = _uniqueVerts.get(geom);
  if (cached) return cached;
  const attr = geom.getAttribute('position');
  if (!attr || attr.count === 0) return null;
  const seen = new Set<string>();
  const out: number[] = [];
  for (let i = 0; i < attr.count; i++) {
    const x = attr.getX(i);
    const y = attr.getY(i);
    const z = attr.getZ(i);
    const key = `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(x, y, z);
  }
  const arr = new Float32Array(out);
  _uniqueVerts.set(geom, arr);
  return arr;
}

/**
 * Exact world height of a part's lowest point, from its mesh vertices. Unlike the rotated
 * bounding box (`getPartWorldBounds().min.y`) it does not dip when a round part such as a tyre
 * spins about its axle. Falls back to the bounding box when no geometry is cached.
 */
export function getPartWorldMinY(
  part: Pick<PartInstance, 'position' | 'quaternion' | 'scale'>,
  def: PartDefinition | undefined
): number {
  const geom =
    def?.geometrySpec.kind === 'ldraw' ? getCachedLDrawGeometry(def.geometrySpec.ldrawId) : undefined;
  const verts = geom ? uniqueVertices(geom) : null;
  if (!verts) return getPartWorldBounds(part, def).min.y;
  _quat.set(part.quaternion[0], part.quaternion[1], part.quaternion[2], part.quaternion[3]);
  _mat.makeRotationFromQuaternion(_quat);
  const e = _mat.elements;
  // World y of a local vertex v is row 1 of R times (scale * v)
  const sx = part.scale ? part.scale[0] : 1;
  const sy = part.scale ? part.scale[1] : 1;
  const sz = part.scale ? part.scale[2] : 1;
  const ax = e[1] * sx;
  const ay = e[5] * sy;
  const az = e[9] * sz;
  let min = Infinity;
  for (let i = 0; i < verts.length; i += 3) {
    const y = ax * verts[i] + ay * verts[i + 1] + az * verts[i + 2];
    if (y < min) min = y;
  }
  return min + part.position[1];
}
