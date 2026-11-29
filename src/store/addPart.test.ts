import { describe, it, expect, beforeEach } from 'vitest';
import * as THREE from 'three';
import { useStudioStore } from './useStudioStore';
import { getPartDefinition } from '../parts/library';
import { getPartWorldBounds } from '../parts/partBounds';
import { preloadNodeProjectGeometries } from '../ldraw/nodeLDrawLoader';
import type { Quat } from '../core/types';

describe('useStudioStore.addPart non-overlapping placement', () => {
  beforeEach(() => {
    useStudioStore.getState().newProject();
  });

  it('places newly added parts above existing parts without intersection', () => {
    const store = useStudioStore.getState();
    const id1 = store.addPart('beam-5m');
    const id2 = store.addPart('pin-2m');
    const id3 = store.addPart('beam-3m');

    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();
    expect(id3).toBeTruthy();

    const parts = useStudioStore.getState().parts;
    expect(parts).toHaveLength(3);

    const b1 = getPartWorldBounds(parts[0], getPartDefinition(parts[0].partId));
    const b2 = getPartWorldBounds(parts[1], getPartDefinition(parts[1].partId));
    const b3 = getPartWorldBounds(parts[2], getPartDefinition(parts[2].partId));

    // Each subsequent part must sit strictly above the previous one
    expect(b2.min.y).toBeGreaterThan(b1.max.y);
    expect(b3.min.y).toBeGreaterThan(b2.max.y);
  });

  it('auto-phases gear and coaxial axle together when snapped via applySnapCandidate', async () => {
    const qAxleZ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -Math.PI / 2);
    const qAxle: Quat = [qAxleZ.x, qAxleZ.y, qAxleZ.z, qAxleZ.w];
    const parts = [
      {
        id: 'g1',
        partId: 'ldraw-4019',
        name: 'Drive 16T',
        position: [0, 0, 0] as [number, number, number],
        quaternion: [0, 0, 0, 1] as Quat,
        color: '#888',
        groupId: null,
        lockedAxes: { x: false, y: false, z: false },
        mechanical: { fixed: true },
      },
      {
        id: 'a1',
        partId: 'ldraw-3705',
        name: 'Drive Axle',
        position: [0, 0, 0] as [number, number, number],
        quaternion: qAxle,
        color: '#222',
        groupId: null,
        lockedAxes: { x: false, y: false, z: false },
        mechanical: { fixed: true },
      },
      {
        id: 'g2',
        partId: 'ldraw-4019',
        name: 'Driven 16T',
        position: [4, 0, 0] as [number, number, number],
        quaternion: [0, 0, 0, 1] as Quat,
        color: '#888',
        groupId: null,
        lockedAxes: { x: false, y: false, z: false },
      },
      {
        id: 'a2',
        partId: 'ldraw-3705',
        name: 'Driven Axle',
        position: [4, 0, 0] as [number, number, number],
        quaternion: qAxle,
        color: '#222',
        groupId: null,
        lockedAxes: { x: false, y: false, z: false },
      },
    ];
    await preloadNodeProjectGeometries(parts);
    useStudioStore.setState({ parts, connections: [], selectedIds: ['g2', 'a2'] });

    useStudioStore.getState().applySnapCandidate({
      movingPartId: 'g2',
      movingPointId: 'gear-0',
      movingWorldPos: [4, 0, 0],
      targetPartId: 'g1',
      targetPointId: 'gear-0',
      targetWorldPos: [0, 0, 0],
      connectionType: 'gear',
      targetPosition: [2, 0, 0],
      targetQuaternion: [0, 0, 0, 1],
      distance: 0,
    });

    const out = useStudioStore.getState().parts;
    const g2Out = out.find((p) => p.id === 'g2')!;
    const a2Out = out.find((p) => p.id === 'a2')!;
    const qGearDelta = new THREE.Quaternion(...g2Out.quaternion);
    const rotAngle = 2 * Math.acos(Math.min(1, Math.abs(qGearDelta.w)));
    expect(rotAngle).toBeCloseTo(Math.PI / 16, 2);

    const qAxleDelta = new THREE.Quaternion(...a2Out.quaternion).multiply(
      new THREE.Quaternion(...qAxle).invert()
    );
    expect(Math.abs(qGearDelta.dot(qAxleDelta))).toBeCloseTo(1, 4);
  });

  it('switches activeTool from select to move on addPart and selects geometrically mated assembly on selectConnectedAssembly', () => {
    useStudioStore.getState().setActiveTool('select');
    const added = useStudioStore.getState().addPart('beam-5m');
    expect(added).toBeTruthy();
    expect(useStudioStore.getState().activeTool).toBe('move');

    // Reset scene with a pin engaging beamA (connections array empty!) + an unrelated disconnected beamB
    useStudioStore.getState().newProject();
    const qPinY = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
    useStudioStore.setState({
      parts: [
        {
          id: 'beam-a',
          partId: 'ldraw-32524',
          name: 'Beam A',
          position: [0, 0, 0],
          quaternion: [0, 0, 0, 1],
          color: '#9ca3af',
          groupId: null,
          lockedAxes: { x: false, y: false, z: false },
        },
        {
          id: 'pin-ab',
          partId: 'ldraw-2780',
          name: 'Pin AB',
          position: [0, 0.5, 0],
          quaternion: [qPinY.x, qPinY.y, qPinY.z, qPinY.w],
          color: '#111827',
          groupId: null,
          lockedAxes: { x: false, y: false, z: false },
        },
        {
          id: 'beam-free',
          partId: 'ldraw-32524',
          name: 'Free Beam',
          position: [12, 0, 0],
          quaternion: [0, 0, 0, 1],
          color: '#9ca3af',
          groupId: null,
          lockedAxes: { x: false, y: false, z: false },
        },
      ],
      connections: [],
      selectedIds: ['beam-a'],
    });

    useStudioStore.getState().selectConnectedAssembly();
    const sel = new Set(useStudioStore.getState().selectedIds);
    expect(sel.has('beam-a')).toBe(true);
    expect(sel.has('pin-ab')).toBe(true);
    expect(sel.has('beam-free')).toBe(false);
  });
});
