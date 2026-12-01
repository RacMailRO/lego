import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { Line, TransformControls } from '@react-three/drei';
import { useThree } from '@react-three/fiber';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { useStudioStore } from '../../store/useStudioStore';
import { sampleFlexCurve, syncFlexToMembers } from '../../flex/flexPath';
import type { FlexPathPoint, GroupInstance, Vec3 } from '../../core/types';
import { useViewportMode } from '../../hooks/useViewportMode';

/** The flexible element whose members are exactly the current selection (or null). */
export function useSelectedFlexGroup(): GroupInstance | null {
  return useStudioStore((s) => {
    if (s.selectedIds.length === 0) return null;
    const first = s.parts.find((p) => p.id === s.selectedIds[0]);
    if (!first?.groupId) return null;
    const g = s.groups.find((x) => x.id === first.groupId);
    if (!g?.flex) return null;
    const byId = new Map(s.parts.map((p) => [p.id, p]));
    for (const id of s.selectedIds) {
      if (byId.get(id)?.groupId !== g.id) return null;
    }
    return g;
  });
}

/** True while a control point of the selected flexible element has the gizmo. */
export function useFlexPointGizmoActive(): boolean {
  const group = useSelectedFlexGroup();
  const editPoint = useStudioStore((s) => s.flexEditPoint);
  return Boolean(
    group && editPoint && editPoint.groupId === group.id && editPoint.index < group.flex!.points.length
  );
}

const X_AXIS = new THREE.Vector3(1, 0, 0);

/**
 * Viewport editing for flexible elements (hoses, cables, flex axles, chains): when one is
 * selected, its path and control points are drawn; clicking a point attaches a gizmo that moves
 * it (Mută) or turns its direction (Rotește). The member parts follow the curve live.
 */
export const FlexPathEditor: React.FC<{
  orbitRef: React.RefObject<OrbitControlsImpl | null>;
  isGizmoDraggingRef: React.MutableRefObject<boolean>;
}> = ({ orbitRef, isGizmoDraggingRef }) => {
  const { isCoarsePointer } = useViewportMode();
  const group = useSelectedFlexGroup();
  const editPoint = useStudioStore((s) => s.flexEditPoint);
  const activeTool = useStudioStore((s) => s.activeTool);
  const parts = useStudioStore((s) => s.parts);
  const applyFlexPoints = useStudioStore((s) => s.applyFlexPoints);
  const pushHistory = useStudioStore((s) => s.pushHistory);
  const markDirty = useStudioStore((s) => s.markDirty);

  const [handle, setHandle] = useState<THREE.Group | null>(null);
  const draggingRef = useRef(false);

  // Path as it currently sits in the scene (follows rigid moves of the whole element)
  const flex = useMemo(() => {
    if (!group?.flex) return null;
    const members = parts.filter((p) => p.groupId === group.id && p.flexParam);
    return syncFlexToMembers(group.flex, members);
  }, [group, parts]);

  const curvePoints = useMemo(() => (flex ? sampleFlexCurve(flex, 120) : []), [flex]);
  const activeIndex =
    group && editPoint && editPoint.groupId === group.id && flex && editPoint.index < flex.points.length
      ? editPoint.index
      : null;

  // Handle size follows the element so tiny hoses and long chains are both usable
  const radius = useMemo(() => {
    if (curvePoints.length === 0) return 0.3;
    const box = new THREE.Box3().setFromPoints(curvePoints.map((p) => new THREE.Vector3(...p)));
    const size = box.getSize(new THREE.Vector3()).length();
    return THREE.MathUtils.clamp(size * 0.035, 0.32, 0.9) * (isCoarsePointer ? 1.4 : 1);
  }, [curvePoints, isCoarsePointer]);

  // Point picking in screen space, ahead of the part meshes: the hose end pieces enclose the end
  // points, so a normal raycast click would always hit the part first.
  const { camera, gl } = useThree();
  const pickRef = useRef<{
    groupId: string;
    points: FlexPathPoint[];
    active: number | null;
    radius: number;
  } | null>(null);
  useEffect(() => {
    pickRef.current =
      group && flex ? { groupId: group.id, points: flex.points, active: activeIndex, radius } : null;
  }, [group, flex, activeIndex, radius]);
  useEffect(() => {
    const canvas = gl.domElement;
    let swallowClick = false;
    const onPointerDown = (e: PointerEvent) => {
      const pick = pickRef.current;
      if (!pick || e.target !== canvas || e.button !== 0 || isGizmoDraggingRef.current) return;
      const rect = canvas.getBoundingClientRect();
      const minThreshold = e.pointerType === 'mouse' ? 12 : 24;
      let best = -1;
      let bestD = Infinity;
      const v3 = new THREE.Vector3();
      const edge = new THREE.Vector3();
      const camUp = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
      const toScreen = (v: THREE.Vector3) => [
        rect.left + ((v.x + 1) / 2) * rect.width,
        rect.top + ((1 - v.y) / 2) * rect.height,
      ];
      pick.points.forEach((p, i) => {
        v3.set(...p.position);
        edge.copy(v3).addScaledVector(camUp, pick.radius);
        v3.project(camera);
        if (v3.z > 1) return;
        const [sx, sy] = toScreen(v3);
        const [ex, ey] = toScreen(edge.project(camera));
        // The whole drawn sphere is clickable (plus a margin for fingers)
        const threshold = Math.max(minThreshold, Math.hypot(ex - sx, ey - sy) + 4);
        const d = Math.hypot(sx - e.clientX, sy - e.clientY);
        if (d <= threshold && d < bestD) {
          bestD = d;
          best = i;
        }
      });
      if (best < 0 || best === pick.active) return; // active point: let the gizmo take the drag
      e.stopPropagation();
      e.preventDefault();
      swallowClick = true;
      useStudioStore.getState().setFlexEditPoint({ groupId: pick.groupId, index: best });
    };
    const onClick = (e: MouseEvent) => {
      if (!swallowClick) return;
      swallowClick = false;
      e.stopPropagation();
      e.preventDefault();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('click', onClick, true);
    };
  }, [camera, gl, isGizmoDraggingRef]);

  // Keep the gizmo handle on the active point while not dragging
  useEffect(() => {
    if (!handle || !flex || activeIndex === null || draggingRef.current) return;
    const pt = flex.points[activeIndex];
    handle.position.set(...pt.position);
    handle.quaternion.setFromUnitVectors(X_AXIS, new THREE.Vector3(...pt.tangent).normalize());
  }, [handle, flex, activeIndex]);

  const onChange = useCallback(() => {
    if (!handle || !group || !flex || activeIndex === null || !draggingRef.current) return;
    const tangent = X_AXIS.clone().applyQuaternion(handle.quaternion).normalize();
    const points: FlexPathPoint[] = flex.points.map((p, i) =>
      i === activeIndex
        ? {
            ...p,
            position: [handle.position.x, handle.position.y, handle.position.z] as Vec3,
            tangent: [tangent.x, tangent.y, tangent.z] as Vec3,
          }
        : p
    );
    applyFlexPoints(group.id, points);
  }, [handle, group, flex, activeIndex, applyFlexPoints]);

  if (!group || !flex) return null;

  return (
    <group>
      {curvePoints.length > 1 && (
        <Line
          points={curvePoints}
          color="#f59e0b"
          lineWidth={2}
          dashed
          dashSize={0.25}
          gapSize={0.15}
          depthTest={false}
          transparent
          opacity={0.9}
          renderOrder={998}
        />
      )}
      {flex.points.map((p, i) => {
        const active = i === activeIndex;
        const end = i === 0 || i === flex.points.length - 1;
        const tip = new THREE.Vector3(...p.position).addScaledVector(
          new THREE.Vector3(...p.tangent),
          radius * 2.4
        );
        return (
          <group key={i}>
            <mesh position={p.position} renderOrder={999} raycast={() => null}>
              <sphereGeometry args={[radius, 20, 14]} />
              <meshBasicMaterial
                color={active ? '#fde047' : end ? '#f97316' : '#fbbf24'}
                depthTest={false}
                transparent
                opacity={active ? 0.95 : 0.75}
              />
            </mesh>
            <Line
              points={[p.position, [tip.x, tip.y, tip.z]]}
              color={active ? '#fde047' : '#fb923c'}
              lineWidth={2}
              depthTest={false}
              renderOrder={999}
            />
          </group>
        );
      })}

      <group ref={setHandle} />
      {handle && activeIndex !== null && (
        <TransformControls
          object={handle}
          mode={activeTool === 'rotate' ? 'rotate' : 'translate'}
          space={activeTool === 'rotate' ? 'local' : 'world'}
          size={isCoarsePointer ? 1.25 : 0.85}
          onMouseDown={() => {
            draggingRef.current = true;
            isGizmoDraggingRef.current = true;
            if (orbitRef.current) orbitRef.current.enabled = false;
            pushHistory();
          }}
          onMouseUp={() => {
            draggingRef.current = false;
            // Released on the next tick so the click that ends the drag does not clear the selection
            setTimeout(() => {
              isGizmoDraggingRef.current = false;
            }, 0);
            if (orbitRef.current) orbitRef.current.enabled = true;
            markDirty();
          }}
          onObjectChange={onChange}
        />
      )}
    </group>
  );
};
