import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { useThree } from '@react-three/fiber';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { getPartDefinition } from '../../parts/library';
import { getPartWorldBounds } from '../../parts/partBounds';
import { useStudioStore } from '../../store/useStudioStore';

export interface MarqueeRect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface MarqueeSelectionControllerProps {
  orbitRef: React.RefObject<OrbitControlsImpl | null>;
  isGizmoDraggingRef: React.MutableRefObject<boolean>;
  isMarqueeDraggingRef: React.MutableRefObject<boolean>;
  onMarqueeChange: (rect: MarqueeRect | null) => void;
}

/**
 * Enables rectangular box (marquee) selection over the 3D viewport:
 * - In Select tool (V): Left-drag draws a selection rectangle (Right/Middle or Alt+drag orbits).
 * - In Move/Rotate tools: Shift + Left-drag draws a selection rectangle without moving the camera.
 */
export const MarqueeSelectionController: React.FC<MarqueeSelectionControllerProps> = ({
  orbitRef,
  isGizmoDraggingRef,
  isMarqueeDraggingRef,
  onMarqueeChange,
}) => {
  const { camera, gl } = useThree();
  const dragStateRef = useRef<{
    startX: number;
    startY: number;
    additive: boolean;
    dragging: boolean;
    disabledOrbit: boolean;
  } | null>(null);

  useEffect(() => {
    const dom = gl.domElement;

    const cleanupOrbit = () => {
      if (dragStateRef.current?.disabledOrbit && orbitRef.current && !isGizmoDraggingRef.current) {
        orbitRef.current.enabled = true;
      }
      dragStateRef.current = null;
      onMarqueeChange(null);
      window.setTimeout(() => {
        isMarqueeDraggingRef.current = false;
      }, 60);
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      if (e.button !== 0) return;
      const state = useStudioStore.getState();
      if (state.editorMode !== 'edit' || state.activeTool === 'measure') return;
      if (isGizmoDraggingRef.current) return;

      const isSelectToolDrag = state.activeTool === 'select' && !e.altKey;
      const isShiftDrag = e.shiftKey && !e.altKey;
      if (!isSelectToolDrag && !isShiftDrag) return;

      const rect = dom.getBoundingClientRect();
      const startX = e.clientX - rect.left;
      const startY = e.clientY - rect.top;

      let disabledOrbit = false;
      if (orbitRef.current) {
        orbitRef.current.enabled = false;
        disabledOrbit = true;
      }

      dragStateRef.current = {
        startX,
        startY,
        additive: e.shiftKey || e.ctrlKey || e.metaKey,
        dragging: false,
        disabledOrbit,
      };
    };

    const onPointerMove = (e: PointerEvent) => {
      const ds = dragStateRef.current;
      if (!ds) return;
      if (isGizmoDraggingRef.current) {
        cleanupOrbit();
        return;
      }

      const rect = dom.getBoundingClientRect();
      const curX = e.clientX - rect.left;
      const curY = e.clientY - rect.top;

      if (!ds.dragging) {
        if (Math.hypot(curX - ds.startX, curY - ds.startY) <= 5) return;
        ds.dragging = true;
        isMarqueeDraggingRef.current = true;
      }

      onMarqueeChange({ x1: ds.startX, y1: ds.startY, x2: curX, y2: curY });
    };

    const onPointerUp = (e: PointerEvent) => {
      const ds = dragStateRef.current;
      if (!ds) return;

      if (ds.dragging) {
        const rect = dom.getBoundingClientRect();
        const curX = e.clientX - rect.left;
        const curY = e.clientY - rect.top;
        const minX = Math.min(ds.startX, curX);
        const maxX = Math.max(ds.startX, curX);
        const minY = Math.min(ds.startY, curY);
        const maxY = Math.max(ds.startY, curY);

        const state = useStudioStore.getState();
        const hiddenSet = new Set(state.hiddenPartIds);
        const matchedIds: string[] = [];
        const corner = new THREE.Vector3();

        for (const p of state.parts) {
          if (hiddenSet.has(p.id)) continue;
          const bounds = getPartWorldBounds(p, getPartDefinition(p.partId));

          let pMinX = Infinity;
          let pMaxX = -Infinity;
          let pMinY = Infinity;
          let pMaxY = -Infinity;
          let anyInFront = false;

          const xs = [bounds.min.x, bounds.max.x];
          const ys = [bounds.min.y, bounds.max.y];
          const zs = [bounds.min.z, bounds.max.z];
          for (const x of xs) {
            for (const y of ys) {
              for (const z of zs) {
                corner.set(x, y, z).project(camera);
                if (corner.z >= -1 && corner.z <= 1) anyInFront = true;
                const sx = ((corner.x + 1) * 0.5) * rect.width;
                const sy = ((1 - corner.y) * 0.5) * rect.height;
                if (sx < pMinX) pMinX = sx;
                if (sx > pMaxX) pMaxX = sx;
                if (sy < pMinY) pMinY = sy;
                if (sy > pMaxY) pMaxY = sy;
              }
            }
          }

          if (anyInFront && pMaxX >= minX && pMinX <= maxX && pMaxY >= minY && pMinY <= maxY) {
            matchedIds.push(p.id);
          }
        }

        state.setSelectedIds(matchedIds, ds.additive);
      }

      cleanupOrbit();
    };

    dom.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      dom.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
  }, [camera, gl, orbitRef, isGizmoDraggingRef, isMarqueeDraggingRef, onMarqueeChange]);

  return null;
};
