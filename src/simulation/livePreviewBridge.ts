import * as THREE from 'three';
import type { Quat, Vec3 } from '../core/types';

export interface LivePreviewSlot {
  mesh: THREE.InstancedMesh;
  printedMesh: THREE.InstancedMesh | null;
  edgeMatrixAttr: THREE.InstancedBufferAttribute | null;
  index: number;
  scale: Vec3;
}

const slotRegistry = new Map<string, LivePreviewSlot>();
const livePoses = new Map<string, { position: Vec3; quaternion: Quat; scale?: Vec3 }>();
let vehicleGroupRef: THREE.Group | null = null;
let vehicleMoveListener: ((dx: number, dy: number, dz: number) => void) | null = null;
let liveVehicleTransform: { position: Vec3; quaternion: Quat } | null = null;

const _dummy = new THREE.Object3D();
const _touchedMeshes = new Set<THREE.InstancedMesh>();
const _touchedEdgeAttrs = new Set<THREE.InstancedBufferAttribute>();

export function registerVehicleGroup(
  group: THREE.Group | null,
  onMoveDelta?: (dx: number, dy: number, dz: number) => void
): () => void {
  vehicleGroupRef = group;
  vehicleMoveListener = onMoveDelta ?? null;
  if (group && liveVehicleTransform) {
    group.position.set(...liveVehicleTransform.position);
    group.quaternion.set(...liveVehicleTransform.quaternion);
    group.updateMatrixWorld(true);
  }
  return () => {
    if (vehicleGroupRef === group) {
      vehicleGroupRef = null;
      vehicleMoveListener = null;
    }
  };
}

export function applyLiveVehicleTransform(
  position: Vec3,
  quaternion: Quat,
  delta?: Vec3
): void {
  liveVehicleTransform = { position, quaternion };
  if (vehicleGroupRef) {
    vehicleGroupRef.position.set(position[0], position[1], position[2]);
    vehicleGroupRef.quaternion.set(quaternion[0], quaternion[1], quaternion[2], quaternion[3]);
    vehicleGroupRef.updateMatrixWorld(true);
  }
  if (vehicleMoveListener && delta && (Math.abs(delta[0]) > 1e-6 || Math.abs(delta[1]) > 1e-6 || Math.abs(delta[2]) > 1e-6)) {
    vehicleMoveListener(delta[0], delta[1], delta[2]);
  }
}

export function resetLiveVehicleTransform(): void {
  liveVehicleTransform = null;
  if (vehicleGroupRef) {
    vehicleGroupRef.position.set(0, 0, 0);
    vehicleGroupRef.quaternion.set(0, 0, 0, 1);
    vehicleGroupRef.updateMatrixWorld(true);
  }
}

export function registerLiveBatchSlots(
  entries: Array<{ id: string; slot: LivePreviewSlot }>
): () => void {
  for (const entry of entries) {
    slotRegistry.set(entry.id, entry.slot);
  }
  return () => {
    for (const entry of entries) {
      if (slotRegistry.get(entry.id) === entry.slot) {
        slotRegistry.delete(entry.id);
      }
    }
  };
}

export function hasLivePreviewSlots(): boolean {
  return slotRegistry.size > 0;
}

export function getLivePreviewPose(
  id: string
): { position: Vec3; quaternion: Quat; scale?: Vec3 } | undefined {
  return livePoses.get(id);
}

export function getLivePreviewMovedIds(): string[] {
  return Array.from(livePoses.keys());
}

export function clearLivePreviewPoses(): void {
  livePoses.clear();
}

export function applyLivePreviewPoses(
  updates: Array<{ id: string; position: Vec3; quaternion: Quat; scale?: Vec3 }>
): void {
  _touchedMeshes.clear();
  _touchedEdgeAttrs.clear();

  for (let i = 0; i < updates.length; i++) {
    const u = updates[i];
    livePoses.set(u.id, u.scale ? { position: u.position, quaternion: u.quaternion, scale: u.scale } : { position: u.position, quaternion: u.quaternion });
    const slot = slotRegistry.get(u.id);
    if (!slot) continue;

    _dummy.position.set(u.position[0], u.position[1], u.position[2]);
    _dummy.quaternion.set(u.quaternion[0], u.quaternion[1], u.quaternion[2], u.quaternion[3]);
    // A stretched rubber band carries its own scale; every other part keeps its slot's
    const sc = u.scale ?? slot.scale;
    _dummy.scale.set(sc[0], sc[1], sc[2]);
    _dummy.updateMatrix();

    slot.mesh.setMatrixAt(slot.index, _dummy.matrix);
    _touchedMeshes.add(slot.mesh);

    if (slot.printedMesh) {
      slot.printedMesh.setMatrixAt(slot.index, _dummy.matrix);
      _touchedMeshes.add(slot.printedMesh);
    }

    if (slot.edgeMatrixAttr) {
      (slot.edgeMatrixAttr.array as Float32Array).set(
        _dummy.matrix.elements,
        slot.index * 16
      );
      _touchedEdgeAttrs.add(slot.edgeMatrixAttr);
    }
  }

  for (const mesh of _touchedMeshes) {
    mesh.instanceMatrix.needsUpdate = true;
  }
  for (const attr of _touchedEdgeAttrs) {
    attr.needsUpdate = true;
  }
}
