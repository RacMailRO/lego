import React, { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { useThree, type ThreeEvent } from '@react-three/fiber';
import type { PartInstance } from '../../core/types';
import { getPartDefinition } from '../../parts/library';
import { usePartGeometry, usePartPrintedGeometry } from '../../geometry/usePartGeometry';
import { getCleanEdgesGeometry } from '../../geometry/cleanEdgesGeometry';
import { useStudioStore } from '../../store/useStudioStore';
import { pickModeForPart } from '../../simulation/kinematicSolver';
import {
  getLivePreviewPose,
  registerLiveBatchSlots,
} from '../../simulation/livePreviewBridge';

interface InstancedBatchProps {
  partId: string;
  isTransparent: boolean;
  instances: PartInstance[];
  onKinematicDragStart?: (label: string) => void;
  onKinematicDragEnd?: () => void;
}

const dummy = new THREE.Object3D();
const tempColor = new THREE.Color();

function getCachedEdgesGeometry(geom: THREE.BufferGeometry): THREE.BufferGeometry | null {
  const pos = geom.getAttribute('position');
  if (!pos || pos.count === 0) return null;
  return getCleanEdgesGeometry(geom, 28);
}

const InstancedBatch: React.FC<InstancedBatchProps> = React.memo(
  ({ partId, isTransparent, instances, onKinematicDragStart, onKinematicDragEnd }) => {
  const meshRef = useRef<THREE.InstancedMesh>(null);
  const printedRef = useRef<THREE.InstancedMesh>(null);
  const linesRef = useRef<THREE.LineSegments>(null);
  const editorMode = useStudioStore((s) => s.editorMode);
  const activeTool = useStudioStore((s) => s.activeTool);
  const showEdges = useStudioStore((s) => s.showEdges);
  const renderStyle = useStudioStore((s) => s.renderStyle);
  const selectPart = useStudioStore((s) => s.selectPart);
  const setHoveredId = useStudioStore((s) => s.setHoveredId);
  const addMeasurePoint = useStudioStore((s) => s.addMeasurePoint);
  const { camera, size } = useThree();

  const def = getPartDefinition(partId);
  const geometry = usePartGeometry(def?.geometrySpec);
  const printedGeometry = usePartPrintedGeometry(def?.geometrySpec);

  const edgeSourceGeometry =
    geometry && geometry.getAttribute('position')?.count
      ? geometry
      : printedGeometry && printedGeometry.getAttribute('position')?.count
        ? printedGeometry
        : null;

  const instancedEdgeGeo = useMemo(() => {
    if (!edgeSourceGeometry || !showEdges) return null;
    const baseEdges = getCachedEdgesGeometry(edgeSourceGeometry);
    if (!baseEdges || !baseEdges.attributes.position || baseEdges.attributes.position.count === 0) {
      return null;
    }
    const ig = new THREE.InstancedBufferGeometry();
    ig.index = baseEdges.index;
    ig.attributes.position = baseEdges.attributes.position;
    ig.instanceCount = instances.length;
    return ig;
  }, [edgeSourceGeometry, showEdges, instances.length]);

  const edgeMaterial = useMemo(() => {
    return new THREE.ShaderMaterial({
      vertexShader: `
        attribute mat4 instanceMatrix;
        attribute vec4 instanceEdgeColor;
        varying vec4 vEdgeColor;
        varying float vFade;
        void main() {
          vec4 mvPos = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
          float camDist = length(mvPos.xyz);
          vFade = mix(0.45, 1.0, smoothstep(85.0, 14.0, camDist));
          vEdgeColor = instanceEdgeColor;
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: `
        varying vec4 vEdgeColor;
        varying float vFade;
        void main() {
          float alpha = vEdgeColor.a * vFade;
          if (alpha < 0.01) discard;
          gl_FragColor = vec4(vEdgeColor.rgb, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
    });
  }, []);

  useEffect(() => {
    return () => {
      instancedEdgeGeo?.dispose();
    };
  }, [instancedEdgeGeo]);

  useEffect(() => {
    return () => {
      edgeMaterial.dispose();
    };
  }, [edgeMaterial]);

  useLayoutEffect(() => {
    const mesh = meshRef.current;
    if (!mesh) return;

    const edgeColors = instancedEdgeGeo ? new Float32Array(instances.length * 4) : null;

    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];
      const live = editorMode === 'preview' ? getLivePreviewPose(inst.id) : undefined;
      const pos = live ? live.position : inst.position;
      const quat = live ? live.quaternion : inst.quaternion;
      const sx = inst.scale ? inst.scale[0] : 1;
      const sy = inst.scale ? inst.scale[1] : 1;
      const sz = inst.scale ? inst.scale[2] : 1;
      dummy.position.set(pos[0], pos[1], pos[2]);
      dummy.quaternion.set(quat[0], quat[1], quat[2], quat[3]);
      dummy.scale.set(sx, sy, sz);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      printedRef.current?.setMatrixAt(i, dummy.matrix);

      tempColor.set(renderStyle === 'clay' ? '#d4d8e0' : inst.color);
      mesh.setColorAt(i, tempColor);

      if (edgeColors) {
        const lum = 0.2126 * tempColor.r + 0.7152 * tempColor.g + 0.0722 * tempColor.b;
        const base = i * 4;
        if (sx > 1.5 || sy > 1.5 || sz > 1.5) {
          // Hide cap/segment outlines along stretched flexible hoses / scaled cylinders
          edgeColors[base] = 0;
          edgeColors[base + 1] = 0;
          edgeColors[base + 2] = 0;
          edgeColors[base + 3] = 0;
        } else if (renderStyle === 'clay') {
          edgeColors[base] = 0.15;
          edgeColors[base + 1] = 0.18;
          edgeColors[base + 2] = 0.22;
          edgeColors[base + 3] = 0.38;
        } else if (lum < 0.14) {
          // Dark parts (black beams, dark tires): subtle slate-gray edge, not harsh white
          edgeColors[base] = 0.55;
          edgeColors[base + 1] = 0.60;
          edgeColors[base + 2] = 0.68;
          edgeColors[base + 3] = 0.26;
        } else {
          // Light/medium parts: soft dark edge
          edgeColors[base] = 0.05;
          edgeColors[base + 1] = 0.07;
          edgeColors[base + 2] = 0.10;
          edgeColors[base + 3] = 0.30;
        }
      }
    }

    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    if (editorMode !== 'preview') mesh.computeBoundingSphere();

    if (printedRef.current) {
      printedRef.current.instanceMatrix.needsUpdate = true;
      if (editorMode !== 'preview') printedRef.current.computeBoundingSphere();
    }

    if (instancedEdgeGeo && edgeColors) {
      const existingMatrixAttr = instancedEdgeGeo.getAttribute('instanceMatrix') as
        | THREE.InstancedBufferAttribute
        | undefined;
      if (existingMatrixAttr && existingMatrixAttr.array.length === mesh.instanceMatrix.array.length) {
        (existingMatrixAttr.array as Float32Array).set(mesh.instanceMatrix.array);
        existingMatrixAttr.needsUpdate = true;
      } else {
        const copy = new THREE.InstancedBufferAttribute(
          new Float32Array(mesh.instanceMatrix.array),
          16
        );
        copy.setUsage(THREE.DynamicDrawUsage);
        copy.needsUpdate = true;
        instancedEdgeGeo.setAttribute('instanceMatrix', copy);
      }
      const existingColorAttr = instancedEdgeGeo.getAttribute('instanceEdgeColor') as
        | THREE.InstancedBufferAttribute
        | undefined;
      if (existingColorAttr && existingColorAttr.array.length === edgeColors.length) {
        (existingColorAttr.array as Float32Array).set(edgeColors);
        existingColorAttr.needsUpdate = true;
      } else {
        instancedEdgeGeo.setAttribute(
          'instanceEdgeColor',
          new THREE.InstancedBufferAttribute(edgeColors, 4)
        );
      }
      instancedEdgeGeo.instanceCount = instances.length;
    }

    if (editorMode === 'preview') {
      const edgeMatrixAttr =
        (instancedEdgeGeo?.getAttribute('instanceMatrix') as THREE.InstancedBufferAttribute | undefined) ?? null;
      return registerLiveBatchSlots(
        instances.map((inst, index) => ({
          id: inst.id,
          slot: {
            mesh,
            printedMesh: printedRef.current,
            edgeMatrixAttr,
            index,
            scale: inst.scale ?? ([1, 1, 1] as [number, number, number]),
          },
        }))
      );
    }
    return undefined;
  }, [instances, instancedEdgeGeo, renderStyle, editorMode]);

  if (!def || !geometry || instances.length === 0) return null;

  const handleClick = (e: ThreeEvent<MouseEvent>) => {
    if (editorMode === 'preview') return;
    e.stopPropagation();
    if (e.delta > 5) return;
    if (activeTool === 'measure') {
      addMeasurePoint([e.point.x, e.point.y, e.point.z]);
      return;
    }
    if (e.instanceId === undefined) return;
    const inst = instances[e.instanceId];
    if (!inst) return;
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    selectPart(inst.id, additive, e.altKey);
  };

  const handlePointerOver = (e: ThreeEvent<PointerEvent>) => {
    if (editorMode === 'preview') return;
    e.stopPropagation();
    if (e.instanceId === undefined) return;
    const inst = instances[e.instanceId];
    if (inst) setHoveredId(inst.id);
  };

  const handlePointerOut = (e: ThreeEvent<PointerEvent>) => {
    if (e.instanceId === undefined) return;
    const inst = instances[e.instanceId];
    if (inst && useStudioStore.getState().hoveredId === inst.id) setHoveredId(null);
  };

  const handlePointerDown = (e: ThreeEvent<PointerEvent>) => {
    if (editorMode !== 'preview' || e.button !== 0 || e.instanceId === undefined) return;
    const inst = instances[e.instanceId];
    if (!inst) return;

    const state = useStudioStore.getState();
    const selectors = state.previewSession?.analysis.gearboxSelectors ?? [];
    const matchedSel = selectors.find(
      (sel) => sel.ringPartId === inst.id || Boolean(sel.catchCluster?.partIds.includes(inst.id))
    );
    if (matchedSel?.catchCluster?.modeId) {
      const catchModeId = matchedSel.catchCluster.modeId;
      const stepRad =
        matchedSel.catchCluster.angleForPosShift / (matchedSel.catchCluster.modeAxisSign ?? 1);
      const activePointerId = e.nativeEvent.pointerId;
      e.stopPropagation();
      const startX = e.nativeEvent.clientX;
      const startY = e.nativeEvent.clientY;
      const startValue = state.previewModeValues[catchModeId] ?? 0;
      const livePos = getLivePreviewPose(inst.id)?.position ?? inst.position;
      const p0 = new THREE.Vector3(...livePos).project(camera);
      const p1 = new THREE.Vector3(
        livePos[0] + matchedSel.slideAxis[0],
        livePos[1] + matchedSel.slideAxis[1],
        livePos[2] + matchedSel.slideAxis[2]
      ).project(camera);
      const ax = ((p1.x - p0.x) * size.width) / 2;
      const ay = (-(p1.y - p0.y) * size.height) / 2;
      const axisLen = Math.hypot(ax, ay);
      const ux = axisLen > 4 ? ax / axisLen : 1;
      const uy = axisLen > 4 ? ay / axisLen : 0;

      onKinematicDragStart?.(matchedSel.label);
      useStudioStore.getState().setPreviewHeldMode(catchModeId);

      let finished = false;
      let rafId = 0;
      let pendingDx = 0;
      let pendingDy = 0;
      const flushMove = () => {
        rafId = 0;
        const along = pendingDx * ux + pendingDy * uy;
        useStudioStore
          .getState()
          .setPreviewModeValue(catchModeId, startValue + along * 0.015 * stepRad);
      };
      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== activePointerId) return;
        pendingDx = ev.clientX - startX;
        pendingDy = ev.clientY - startY;
        if (!rafId) rafId = window.requestAnimationFrame(flushMove);
      };
      const finishDrag = () => {
        if (finished) return;
        finished = true;
        if (rafId) {
          window.cancelAnimationFrame(rafId);
          flushMove();
        }
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('pointerdown', onSecondTouch);
        useStudioStore.getState().commitGearboxSelectorFromMode(catchModeId);
        useStudioStore.getState().setPreviewHeldMode(null);
        onKinematicDragEnd?.();
      };
      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== activePointerId) return;
        finishDrag();
      };
      const onSecondTouch = (ev: PointerEvent) => {
        if (ev.pointerType === 'touch' && ev.pointerId !== activePointerId) {
          finishDrag();
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('pointerdown', onSecondTouch);
      return;
    }

    const assembly = state.previewSession?.analysis.assemblyByPartId.get(inst.id);
    // Of the motions that move the grabbed part, drive the most local one
    const picked = assembly ? pickModeForPart(assembly, inst.id) : null;
    const isSlidingPart = state.previewSession?.gearboxBaseX[inst.id] !== undefined;
    if (!picked && !isSlidingPart) return;

    const activePointerId = e.nativeEvent.pointerId;
    e.stopPropagation();
    const startX = e.nativeEvent.clientX;
    const startY = e.nativeEvent.clientY;
    const startValue = picked ? (state.previewModeValues[picked.mode.id] ?? 0) : 0;
    const startSlideX = state.gearboxSlideX;

    // Project the +X shaft axis onto screen space so drag along the axis slides and perpendicular rotates
    const livePos = getLivePreviewPose(inst.id)?.position ?? inst.position;
    const p0 = new THREE.Vector3(...livePos).project(camera);
    const p1 = new THREE.Vector3(livePos[0] + 1, livePos[1], livePos[2]).project(camera);
    const ax = ((p1.x - p0.x) * size.width) / 2;
    const ay = (-(p1.y - p0.y) * size.height) / 2;
    const axisLen = Math.hypot(ax, ay) || 1;
    const ux = ax / axisLen;
    const uy = ay / axisLen;

    let gesture: 'slide' | 'rotate' | null = isSlidingPart ? null : 'rotate';
    onKinematicDragStart?.(isSlidingPart ? 'Ax culisant (glisare / rotire)' : picked!.mode.name);
    // While held, a rubber band on this motion does not pull it back
    useStudioStore.getState().setPreviewHeldMode(picked?.mode.id ?? null);

    let finished = false;
    let rafId = 0;
    let pendingDx = 0;
    let pendingDy = 0;
    const flushMove = () => {
      rafId = 0;
      const dx = pendingDx;
      const dy = pendingDy;
      if (!gesture && Math.hypot(dx, dy) > 4) {
        const along0 = Math.abs(dx * ux + dy * uy);
        const perp0 = Math.abs(dx * -uy + dy * ux);
        gesture = !picked || along0 >= perp0 ? 'slide' : 'rotate';
      }
      if (gesture === 'slide') {
        const along = dx * ux + dy * uy;
        useStudioStore.getState().setGearboxSlideX(startSlideX + along * 0.012);
      } else if (gesture === 'rotate' && picked) {
        const perp = isSlidingPart ? dx * -uy + dy * ux : dx;
        useStudioStore
          .getState()
          .setPreviewModeValue(picked.mode.id, startValue + (perp * 0.015) / picked.ratio);
      }
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      pendingDx = ev.clientX - startX;
      pendingDy = ev.clientY - startY;
      if (!rafId) {
        rafId = window.requestAnimationFrame(flushMove);
      }
    };
    const finishDrag = () => {
      if (finished) return;
      finished = true;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        flushMove();
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('pointerdown', onSecondTouch);
      // A changeover drum engages the gears its grooves have pushed the rings onto
      if (picked) useStudioStore.getState().commitGearboxSelectorFromMode(picked.mode.id);
      useStudioStore.getState().setPreviewHeldMode(null);
      onKinematicDragEnd?.();
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      finishDrag();
    };
    const onSecondTouch = (ev: PointerEvent) => {
      if (ev.pointerType === 'touch' && ev.pointerId !== activePointerId) {
        finishDrag();
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('pointerdown', onSecondTouch);
  };

  return (
    <group>
      <instancedMesh
        ref={meshRef}
        key={`${partId}:${isTransparent ? 't' : 'o'}:${instances.length}`}
        args={[geometry, undefined, instances.length]}
        frustumCulled={editorMode !== 'preview'}
        castShadow
        receiveShadow
        onClick={handleClick}
        onPointerOver={handlePointerOver}
        onPointerOut={handlePointerOut}
        onPointerDown={handlePointerDown}
      >
        <meshStandardMaterial
          roughness={
            isTransparent
              ? 0.08
              : renderStyle === 'glossy'
                ? 0.28
                : renderStyle === 'clay'
                  ? 0.88
                  : 0.72
          }
          metalness={isTransparent ? 0.1 : renderStyle === 'glossy' ? 0.04 : 0}
          envMapIntensity={renderStyle === 'glossy' ? 1.0 : 0.22}
          side={THREE.DoubleSide}
          shadowSide={THREE.FrontSide}
          polygonOffset
          polygonOffsetFactor={1}
          polygonOffsetUnits={1}
          transparent={isTransparent}
          opacity={isTransparent ? 0.55 : 1.0}
          depthWrite={!isTransparent}
        />
      </instancedMesh>
      {printedGeometry && (
        <instancedMesh
          ref={printedRef}
          key={`${partId}:printed:${instances.length}`}
          args={[printedGeometry, undefined, instances.length]}
          frustumCulled={editorMode !== 'preview'}
          onClick={handleClick}
          onPointerOver={handlePointerOver}
          onPointerOut={handlePointerOut}
          onPointerDown={handlePointerDown}
        >
          <meshStandardMaterial
            vertexColors
            roughness={0.28}
            metalness={0.04}
            side={THREE.DoubleSide}
            polygonOffset
            polygonOffsetFactor={1}
            polygonOffsetUnits={1}
          />
        </instancedMesh>
      )}
      {showEdges && instancedEdgeGeo && (
        <lineSegments
          ref={linesRef}
          key={`${partId}:edges:${instances.length}`}
          geometry={instancedEdgeGeo}
          material={edgeMaterial}
          frustumCulled={false}
        />
      )}
    </group>
  );
});

interface InstancedPartsGroupProps {
  parts: PartInstance[];
  onKinematicDragStart?: (label: string) => void;
  onKinematicDragEnd?: () => void;
}

export const InstancedPartsGroup: React.FC<InstancedPartsGroupProps> = ({
  parts,
  onKinematicDragStart,
  onKinematicDragEnd,
}) => {
  const batches = useMemo(() => {
    const map = new Map<string, { partId: string; isTransparent: boolean; list: PartInstance[] }>();
    for (const p of parts) {
      const isTrans = (p.opacity ?? 1) < 1;
      const key = `${p.partId}:${isTrans ? 't' : 'o'}`;
      const entry = map.get(key);
      if (entry) entry.list.push(p);
      else map.set(key, { partId: p.partId, isTransparent: isTrans, list: [p] });
    }
    return Array.from(map.entries());
  }, [parts]);

  return (
    <group>
      {batches.map(([key, entry]) => (
        <InstancedBatch
          key={key}
          partId={entry.partId}
          isTransparent={entry.isTransparent}
          instances={entry.list}
          onKinematicDragStart={onKinematicDragStart}
          onKinematicDragEnd={onKinematicDragEnd}
        />
      ))}
    </group>
  );
};
