import React, { useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { useFrame, useThree, type ThreeEvent } from '@react-three/fiber';
import { Billboard, Html, Line } from '@react-three/drei';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { useStudioStore } from '../../store/useStudioStore';
import type { Vec3 } from '../../core/types';
import { DEAD_ZONE_PX, RAD_PER_PX, WORLD_AXES, axisForDrag } from './viewRotateMath';

/**
 * View-relative rotate gizmo.
 *
 * The world axes are drawn fixed (X red, Y green, Z blue) and never turn with the part.
 * Dragging the disc up/down rotates around the world axis that points most "screen-right"
 * from the current view; dragging left/right rotates around the axis that points most
 * "screen-up". Both apply in the same drag (each with a small dead zone), and each angle
 * snaps to the rotation step unless fine transform is on. The arrow buttons turn 90°.
 * A pin/axle joint axis replaces a world axis only when it lines up with that drag
 * direction on screen (see viewRotateMath.axisForDrag).
 */

/**
 * The disc is the active tool's handle, so it must win over the part it surrounds:
 * report its hits at distance 0 so R3F delivers pointer events to it first.
 */
function raycastInFront(this: THREE.Mesh, raycaster: THREE.Raycaster, intersects: THREE.Intersection[]) {
  const start = intersects.length;
  THREE.Mesh.prototype.raycast.call(this, raycaster, intersects);
  for (let i = start; i < intersects.length; i++) intersects[i].distance = 0;
}

interface ViewRotateGizmoProps {
  pivot: Vec3;
  jointAxis?: Vec3 | null;
  orbitRef: React.RefObject<OrbitControlsImpl | null>;
  isGizmoDraggingRef: React.MutableRefObject<boolean>;
}

export const ViewRotateGizmo: React.FC<ViewRotateGizmoProps> = ({
  pivot,
  jointAxis,
  orbitRef,
  isGizmoDraggingRef,
}) => {
  const camera = useThree((s) => s.camera);
  const groupRef = useRef<THREE.Group>(null);
  const [activeAxes, setActiveAxes] = useState<string[]>([]);
  const [hover, setHover] = useState(false);
  const pivotVec = useMemo(() => new THREE.Vector3(...pivot), [pivot]);
  const jointVec = useMemo(() => (jointAxis ? new THREE.Vector3(...jointAxis) : null), [jointAxis]);

  // Constant on-screen size
  useFrame(() => {
    const g = groupRef.current;
    if (!g) return;
    let s: number;
    if ((camera as THREE.OrthographicCamera).isOrthographicCamera) {
      const oc = camera as THREE.OrthographicCamera;
      s = ((oc.top - oc.bottom) / oc.zoom) * 0.09;
    } else {
      s = camera.position.distanceTo(pivotVec) * 0.11;
    }
    g.scale.setScalar(Math.max(0.05, s));
  });

  const rotateBy = (axis: THREE.Vector3, angle: number, recordHistory: boolean) => {
    if (Math.abs(angle) < 1e-9) return;
    const q = new THREE.Quaternion().setFromAxisAngle(axis, angle);
    useStudioStore
      .getState()
      .rotateSelectionDelta([q.x, q.y, q.z, q.w], [pivot[0], pivot[1], pivot[2]], recordHistory);
  };

  const onDiscDown = (e: ThreeEvent<PointerEvent>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const startX = e.nativeEvent.clientX;
    const startY = e.nativeEvent.clientY;
    useStudioStore.getState().pushHistory();
    isGizmoDraggingRef.current = true;
    if (orbitRef.current) orbitRef.current.enabled = false;

    // Both channels are live for the whole drag: vertical movement always turns around the
    // screen-right axis, horizontal movement around the screen-up axis (each snapped on its own).
    const vAxis = axisForDrag('vertical', camera.quaternion, jointVec);
    const hAxis = axisForDrag('horizontal', camera.quaternion, jointVec);
    let appliedV = 0;
    let appliedH = 0;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      const s = useStudioStore.getState();
      const step = s.fineTransform ? 0 : THREE.MathUtils.degToRad(s.rotationStepDeg);
      const snap = (px: number) => {
        // small dead zone so a mostly-horizontal drag does not also tilt the part
        const raw = Math.abs(px) < DEAD_ZONE_PX ? 0 : (px - Math.sign(px) * DEAD_ZONE_PX) * RAD_PER_PX;
        return step > 0 ? Math.round(raw / step) * step : raw;
      };
      const targetV = snap(dy);
      const targetH = snap(dx);
      rotateBy(vAxis.axis, targetV - appliedV, false);
      appliedV = targetV;
      rotateBy(hAxis.axis, targetH - appliedH, false);
      appliedH = targetH;
      const active: string[] = [];
      if (targetV !== 0) active.push(vAxis.name);
      if (targetH !== 0) active.push(hAxis.name);
      setActiveAxes((prev) => (prev.join() === active.join() ? prev : active));
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setActiveAxes([]);
      if (orbitRef.current) orbitRef.current.enabled = true;
      setTimeout(() => {
        isGizmoDraggingRef.current = false;
      }, 50);
      useStudioStore.getState().pruneConnections();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const stepRotate = (dir: 'vertical' | 'horizontal', sign: 1 | -1) => {
    const picked = axisForDrag(dir, camera.quaternion, jointVec);
    rotateBy(picked.axis, sign * (Math.PI / 2), true);
    useStudioStore.getState().pruneConnections();
  };

  const arrow = (label: string, title: string, pos: [number, number, number], onClick: () => void) => (
    <Html position={pos} center zIndexRange={[20, 0]}>
      <button
        type="button"
        title={title}
        aria-label={title}
        onPointerDown={(ev) => ev.stopPropagation()}
        onClick={(ev) => {
          ev.stopPropagation();
          onClick();
        }}
        className="w-6 h-6 rounded-full bg-[#15181d]/90 border border-neutral-500 text-neutral-100 text-[12px] leading-none hover:bg-blue-600 hover:border-blue-400 select-none"
      >
        {label}
      </button>
    </Html>
  );

  return (
    <group ref={groupRef} position={pivot}>
      {/* Fixed world axes: colours and directions never change */}
      {WORLD_AXES.map((a) => {
        const emphasized = activeAxes.includes(a.name);
        return (
          <Line
            key={a.name}
            points={[
              a.vec.clone().multiplyScalar(-1.15).toArray() as [number, number, number],
              a.vec.clone().multiplyScalar(1.15).toArray() as [number, number, number],
            ]}
            color={a.color}
            lineWidth={emphasized ? 4 : 1.5}
            transparent
            opacity={activeAxes.length > 0 && !emphasized ? 0.35 : 0.95}
            depthTest={false}
            renderOrder={999}
          />
        );
      })}
      {jointVec && (
        <Line
          points={[
            jointVec.clone().normalize().multiplyScalar(-1.3).toArray() as [number, number, number],
            jointVec.clone().normalize().multiplyScalar(1.3).toArray() as [number, number, number],
          ]}
          color="#f59e0b"
          lineWidth={activeAxes.includes('joint') ? 4 : 2}
          depthTest={false}
          renderOrder={999}
        />
      )}

      <Billboard>
        {/* Drag disc */}
        <mesh
          raycast={raycastInFront}
          onPointerDown={onDiscDown}
          onPointerOver={() => {
            // no stopPropagation: parts behind the disc must still receive hover
            setHover(true);
            document.body.style.cursor = 'grab';
          }}
          onPointerOut={() => {
            setHover(false);
            document.body.style.cursor = '';
          }}
          renderOrder={998}
        >
          <circleGeometry args={[1, 48]} />
          <meshBasicMaterial
            color="#93c5fd"
            transparent
            opacity={hover || activeAxes.length > 0 ? 0.12 : 0.05}
            depthTest={false}
            depthWrite={false}
          />
        </mesh>
        <mesh renderOrder={999}>
          <ringGeometry args={[0.97, 1.02, 64]} />
          <meshBasicMaterial color="#e5e7eb" transparent opacity={0.7} depthTest={false} depthWrite={false} />
        </mesh>
        {arrow('↑', 'Rotește 90° în sus', [0, 1.35, 0], () => stepRotate('vertical', -1))}
        {arrow('↓', 'Rotește 90° în jos', [0, -1.35, 0], () => stepRotate('vertical', 1))}
        {arrow('←', 'Rotește 90° la stânga', [-1.35, 0, 0], () => stepRotate('horizontal', -1))}
        {arrow('→', 'Rotește 90° la dreapta', [1.35, 0, 0], () => stepRotate('horizontal', 1))}
      </Billboard>
    </group>
  );
};
