import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { Line, TransformControls } from '@react-three/drei';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { useStudioStore } from '../../store/useStudioStore';
import { findBestSnapCandidate } from '../../snap/snapEngine';
import { getRotationPivotForSelection } from '../../snap/pivotSolver';
import { solveRelativeConstraint } from '../../simulation/relativeConstraintSolver';
import type { PartInstance, Quat, Vec3 } from '../../core/types';
import { ViewRotateGizmo } from './ViewRotateGizmo';
import { useViewportMode } from '../../hooks/useViewportMode';

interface TransformGizmoProps {
  orbitRef: React.RefObject<OrbitControlsImpl | null>;
  isGizmoDraggingRef: React.MutableRefObject<boolean>;
}

export const TransformGizmo: React.FC<TransformGizmoProps> = ({
  orbitRef,
  isGizmoDraggingRef,
}) => {
  // Fingers need a bigger grab area than a mouse cursor.
  const { isCoarsePointer } = useViewportMode();
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const activeTool = useStudioStore((s) => s.activeTool);
  const connectGizmoMode = useStudioStore((s) => s.connectGizmoMode);
  const snapEnabled = useStudioStore((s) => s.snapEnabled);
  const rotationStepDeg = useStudioStore((s) => s.rotationStepDeg);
  const fineTransform = useStudioStore((s) => s.fineTransform);
  const rotationPivotMode = useStudioStore((s) => s.rotationPivotMode);
  const activePivotConnectionId = useStudioStore((s) => s.activePivotConnectionId);
  const parts = useStudioStore((s) => s.parts);
  const connections = useStudioStore((s) => s.connections);

  const pushHistory = useStudioStore((s) => s.pushHistory);
  const moveSelectionDelta = useStudioStore((s) => s.moveSelectionDelta);
  const rotateSelectionDelta = useStudioStore((s) => s.rotateSelectionDelta);
  const setActiveSnapCandidate = useStudioStore((s) => s.setActiveSnapCandidate);
  const applySnapCandidate = useStudioStore((s) => s.applySnapCandidate);
  const pruneConnections = useStudioStore((s) => s.pruneConnections);
  const applyKinematicTransforms = useStudioStore((s) => s.applyKinematicTransforms);
  const markDirty = useStudioStore((s) => s.markDirty);

  const [pivotObj, setPivotObj] = useState<THREE.Group | null>(null);
  const pivotRef = useRef<THREE.Group | null>(null);
  const lastPosRef = useRef(new THREE.Vector3());
  const lastQuatRef = useRef(new THREE.Quaternion());
  const dragStartPartsRef = useRef<PartInstance[] | null>(null);
  const dragStartPivotPosRef = useRef(new THREE.Vector3());
  const dragStartPivotQuatRef = useRef(new THREE.Quaternion());

  const handlePivotRef = useCallback((el: THREE.Group | null) => {
    pivotRef.current = el;
    setPivotObj(el);
  }, []);

  const selectedParts = useMemo(
    () => parts.filter((p) => selectedIds.includes(p.id)),
    [parts, selectedIds]
  );

  const lockedAxes = useMemo(() => {
    const locked = { x: false, y: false, z: false };
    for (const p of selectedParts) {
      if (p.lockedAxes.x) locked.x = true;
      if (p.lockedAxes.y) locked.y = true;
      if (p.lockedAxes.z) locked.z = true;
    }
    return locked;
  }, [selectedParts]);

  const pivotInfo = useMemo(() => {
    if (selectedIds.length === 0) return null;
    const mode = activeTool === 'rotate' ? rotationPivotMode : 'center';
    return getRotationPivotForSelection(
      selectedIds,
      parts,
      connections,
      mode,
      activePivotConnectionId
    );
  }, [selectedIds, parts, connections, activeTool, rotationPivotMode, activePivotConnectionId]);

  const syncPivotToTarget = useCallback(() => {
    if (!pivotRef.current) return;
    const state = useStudioStore.getState();
    const mode = state.activeTool === 'rotate' ? state.rotationPivotMode : 'center';
    const info = getRotationPivotForSelection(
      state.selectedIds,
      state.parts,
      state.connections,
      mode,
      state.activePivotConnectionId
    );
    if (!info) return;

    const singlePart = state.selectedIds.length === 1
      ? state.parts.find((p) => p.id === state.selectedIds[0])
      : undefined;
    const targetQuat = singlePart
      ? new THREE.Quaternion(...singlePart.quaternion)
      : new THREE.Quaternion(0, 0, 0, 1);

    pivotRef.current.position.set(info.position[0], info.position[1], info.position[2]);
    pivotRef.current.quaternion.copy(targetQuat);
    lastPosRef.current.copy(pivotRef.current.position);
    lastQuatRef.current.copy(targetQuat);
  }, []);

  // Sync pivot position & orientation ONLY when not actively dragging
  useEffect(() => {
    if (!pivotRef.current || isGizmoDraggingRef.current || !pivotInfo) return;
    const singlePart = selectedParts.length === 1 ? selectedParts[0] : undefined;
    const targetQuat = singlePart
      ? new THREE.Quaternion(...singlePart.quaternion)
      : new THREE.Quaternion(0, 0, 0, 1);

    pivotRef.current.position.set(
      pivotInfo.position[0],
      pivotInfo.position[1],
      pivotInfo.position[2]
    );
    pivotRef.current.quaternion.copy(targetQuat);
    lastPosRef.current.copy(pivotRef.current.position);
    lastQuatRef.current.copy(targetQuat);
  }, [pivotInfo, selectedParts, pivotObj, isGizmoDraggingRef]);

  const isConnectGizmo = activeTool === 'connect' && connectGizmoMode !== 'off';
  const showGizmo =
    selectedIds.length > 0 &&
    (activeTool === 'move' || activeTool === 'rotate' || isConnectGizmo);

  const mode = isConnectGizmo
    ? connectGizmoMode === 'rotate'
      ? 'rotate'
      : 'translate'
    : activeTool === 'rotate'
      ? 'rotate'
      : 'translate';

  const handleMouseDown = useCallback(() => {
    if (!pivotRef.current) return;
    isGizmoDraggingRef.current = true;
    pushHistory();
    lastPosRef.current.copy(pivotRef.current.position);
    lastQuatRef.current.copy(pivotRef.current.quaternion);
    dragStartPivotPosRef.current.copy(pivotRef.current.position);
    dragStartPivotQuatRef.current.copy(pivotRef.current.quaternion);
    const state = useStudioStore.getState();
    dragStartPartsRef.current =
      state.activeTool === 'connect' && state.connectGizmoMode !== 'off' ? state.parts : null;
    if (orbitRef.current) {
      orbitRef.current.enabled = false;
    }
  }, [isGizmoDraggingRef, orbitRef, pushHistory]);

  const handleMouseUp = useCallback(() => {
    setTimeout(() => {
      isGizmoDraggingRef.current = false;
    }, 50);
    dragStartPartsRef.current = null;

    if (orbitRef.current) {
      orbitRef.current.enabled = true;
    }
    const state = useStudioStore.getState();
    if (state.activeTool === 'connect') {
      syncPivotToTarget();
      return;
    }
    const candidate = state.activeSnapCandidate;
    if (candidate) {
      applySnapCandidate(candidate);
    } else {
      pruneConnections();
    }

    syncPivotToTarget();
  }, [applySnapCandidate, isGizmoDraggingRef, orbitRef, pruneConnections, syncPivotToTarget]);

  const handleObjectChange = useCallback(() => {
    if (!pivotRef.current || !isGizmoDraggingRef.current) return;

    const currentPos = pivotRef.current.position;
    const currentQuat = pivotRef.current.quaternion;
    const state = useStudioStore.getState();

    if (state.activeTool === 'connect' && state.connectGizmoMode !== 'off') {
      const targetPartId = state.selectedIds[0];
      const baseParts = dragStartPartsRef.current ?? state.parts;
      const basePart = targetPartId ? baseParts.find((p) => p.id === targetPartId) : undefined;
      if (!basePart) return;

      const deltaPos = currentPos.clone().sub(dragStartPivotPosRef.current);
      const deltaQuat = currentQuat
        .clone()
        .multiply(dragStartPivotQuatRef.current.clone().invert())
        .normalize();

      const targetPos = new THREE.Vector3(...basePart.position);
      if (state.connectGizmoMode === 'move') {
        targetPos.add(deltaPos);
      } else {
        targetPos
          .sub(dragStartPivotPosRef.current)
          .applyQuaternion(deltaQuat)
          .add(dragStartPivotPosRef.current);
      }
      const targetQuat = deltaQuat
        .clone()
        .multiply(new THREE.Quaternion(...basePart.quaternion))
        .normalize();

      const res = solveRelativeConstraint({
        parts: baseParts,
        connections: state.connections,
        goal: {
          kind: 'pose',
          partId: basePart.id,
          targetPosition: targetPos,
          targetQuaternion: targetQuat,
        },
        extraAnchoredIds: new Set(state.alignPinnedIds),
      });

      if (res.ok) {
        const updates: Array<{ id: string; position: Vec3; quaternion: Quat }> = [];
        for (const [id, t] of res.transforms) {
          updates.push({ id, position: t.position, quaternion: t.quaternion });
        }
        applyKinematicTransforms(updates);
        markDirty();
      }
      return;
    }

    if (state.activeTool === 'move') {
      const delta = currentPos.clone().sub(lastPosRef.current);
      if (delta.lengthSq() > 1e-10) {
        moveSelectionDelta([delta.x, delta.y, delta.z], false);
        lastPosRef.current.copy(currentPos);
      }

      if (state.snapEnabled) {
        const latest = useStudioStore.getState();
        const primary = latest.parts.find((p) => p.id === latest.selectedIds[0]);
        if (primary) {
          const candidate = findBestSnapCandidate(
            primary,
            latest.parts,
            new Set(latest.selectedIds),
            latest.snapDistance
          );
          setActiveSnapCandidate(candidate);
        }
      } else {
        setActiveSnapCandidate(null);
      }
    } else if (state.activeTool === 'rotate') {
      const deltaQuat = currentQuat.clone().multiply(lastQuatRef.current.clone().invert());
      if (Math.abs(deltaQuat.w) < 0.9999999) {
        rotateSelectionDelta(
          [deltaQuat.x, deltaQuat.y, deltaQuat.z, deltaQuat.w],
          [currentPos.x, currentPos.y, currentPos.z],
          false
        );
        lastQuatRef.current.copy(currentQuat);
      }
    }
  }, [
    isGizmoDraggingRef,
    moveSelectionDelta,
    rotateSelectionDelta,
    setActiveSnapCandidate,
    applyKinematicTransforms,
    markDirty,
  ]);

  if (!showGizmo) return null;

  const isJointPivot = activeTool === 'rotate' && Boolean(pivotInfo?.activeConnection);
  // Rotate tool: view-relative gizmo with fixed world axes (see ViewRotateGizmo).
  const useViewRotate = !isConnectGizmo && mode === 'rotate';

  return (
    <>
      <group ref={handlePivotRef} />

      {/* Visual Pin/Joint Pivot Indicator when rotating around a connected pin */}
      {isJointPivot && pivotInfo && (
        <group>
          <mesh position={pivotInfo.position}>
            <sphereGeometry args={[0.14, 24, 24]} />
            <meshBasicMaterial color="#f59e0b" />
          </mesh>
          {pivotInfo.axis && (
            <Line
              points={[
                [
                  pivotInfo.position[0] - pivotInfo.axis[0] * 1.4,
                  pivotInfo.position[1] - pivotInfo.axis[1] * 1.4,
                  pivotInfo.position[2] - pivotInfo.axis[2] * 1.4,
                ],
                [
                  pivotInfo.position[0] + pivotInfo.axis[0] * 1.4,
                  pivotInfo.position[1] + pivotInfo.axis[1] * 1.4,
                  pivotInfo.position[2] + pivotInfo.axis[2] * 1.4,
                ],
              ]}
              color="#f59e0b"
              lineWidth={2}
            />
          )}
        </group>
      )}

      {useViewRotate && pivotInfo && (
        <ViewRotateGizmo
          pivot={pivotInfo.position}
          jointAxis={pivotInfo.activeConnection ? pivotInfo.axis : null}
          orbitRef={orbitRef}
          isGizmoDraggingRef={isGizmoDraggingRef}
        />
      )}

      {pivotObj && !useViewRotate && (
        <TransformControls
          object={pivotObj}
          mode={mode}
          space={selectedParts.length === 1 ? 'local' : 'world'}
          size={isCoarsePointer ? 1.25 : 0.85}
          showX={!lockedAxes.x}
          showY={!lockedAxes.y}
          showZ={!lockedAxes.z}
          translationSnap={
            !isConnectGizmo && mode === 'translate' && !snapEnabled && !fineTransform ? 0.5 : null
          }
          rotationSnap={
            !isConnectGizmo && mode === 'rotate' && !fineTransform
              ? THREE.MathUtils.degToRad(rotationStepDeg)
              : null
          }
          onMouseDown={handleMouseDown}
          onMouseUp={handleMouseUp}
          onObjectChange={handleObjectChange}
        />
      )}
    </>
  );
};
