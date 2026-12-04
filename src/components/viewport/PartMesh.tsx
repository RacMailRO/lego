import React, { useMemo } from 'react';
import * as THREE from 'three';
import { useThree, type ThreeEvent } from '@react-three/fiber';
import type { PartInstance } from '../../core/types';
import { getPartDefinition } from '../../parts/library';
import { usePartGeometry, usePartPrintedGeometry } from '../../geometry/usePartGeometry';
import { getCleanEdgesGeometry } from '../../geometry/cleanEdgesGeometry';
import { useStudioStore } from '../../store/useStudioStore';
import { beginPreviewPartDrag } from './previewDrag';

// Edge outlines are drawn inside the part's mesh, so their hits would bubble to its pointer
// handlers; three.js lines hit within 1 unit (= 1 stud), which made a selected part grab
// hover and clicks meant for its neighbours. Outlines are visual only.
const noRaycast = () => null;

interface PartMeshProps {
  instance: PartInstance;
  onKinematicDragStart?: (label: string) => void;
  onKinematicDragEnd?: () => void;
}

export const PartMesh: React.FC<PartMeshProps> = React.memo(
  ({ instance, onKinematicDragStart, onKinematicDragEnd }) => {
  const def = getPartDefinition(instance.partId);
  const editorMode = useStudioStore((s) => s.editorMode);
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const hoveredId = useStudioStore((s) => s.hoveredId);
  const activeTool = useStudioStore((s) => s.activeTool);
  const showEdges = useStudioStore((s) => s.showEdges);
  const renderStyle = useStudioStore((s) => s.renderStyle);
  const selectPart = useStudioStore((s) => s.selectPart);
  const setHoveredId = useStudioStore((s) => s.setHoveredId);
  const addMeasurePoint = useStudioStore((s) => s.addMeasurePoint);
  const { camera, size } = useThree();

  const isSelected = selectedIds.includes(instance.id);
  const isHovered = hoveredId === instance.id;

  const geometry = usePartGeometry(def?.geometrySpec);
  const printedGeometry = usePartPrintedGeometry(def?.geometrySpec);

  const hasMainPositions = Boolean(geometry?.getAttribute('position')?.count);
  const hasPrintedPositions = Boolean(printedGeometry?.getAttribute('position')?.count);

  const mainEdgesGeometry = useMemo(
    () => (geometry && hasMainPositions && (isSelected || showEdges) ? getCleanEdgesGeometry(geometry, 28) : null),
    [geometry, hasMainPositions, isSelected, showEdges]
  );

  const printedEdgesGeometry = useMemo(
    () =>
      printedGeometry && !hasMainPositions && hasPrintedPositions && isSelected
        ? getCleanEdgesGeometry(printedGeometry, 28)
        : null,
    [printedGeometry, hasMainPositions, hasPrintedPositions, isSelected]
  );

  if (!def || !geometry) return null;

  const handleClick = (e: ThreeEvent<MouseEvent>) => {
    e.stopPropagation();
    if (e.delta > 5) return;
    if (activeTool === 'measure') {
      addMeasurePoint([e.point.x, e.point.y, e.point.z]);
      return;
    }
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    selectPart(instance.id, additive, e.altKey);
  };

  const handlePointerOver = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    setHoveredId(instance.id);
  };

  const handlePointerOut = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    if (hoveredId === instance.id) setHoveredId(null);
  };

  const handlePointerDown = (e: ThreeEvent<PointerEvent>) => {
    if (editorMode !== 'preview' || e.button !== 0) return;
    beginPreviewPartDrag({
      inst: instance,
      e,
      camera,
      size,
      onKinematicDragStart,
      onKinematicDragEnd,
    });
  };

  return (
    <group position={instance.position} quaternion={instance.quaternion} scale={instance.scale}>
      <mesh
        geometry={geometry}
        castShadow
        receiveShadow
        onClick={handleClick}
        onPointerOver={handlePointerOver}
        onPointerOut={handlePointerOut}
        onPointerDown={handlePointerDown}
      >
        <meshStandardMaterial
          color={renderStyle === 'clay' ? '#d4d8e0' : instance.color}
          roughness={
            (instance.opacity ?? 1) < 1
              ? 0.08
              : renderStyle === 'glossy'
                ? 0.28
                : renderStyle === 'clay'
                  ? 0.88
                  : 0.72
          }
          metalness={(instance.opacity ?? 1) < 1 ? 0.1 : renderStyle === 'glossy' ? 0.05 : 0}
          envMapIntensity={renderStyle === 'glossy' ? 1.0 : 0.22}
          side={THREE.DoubleSide}
          polygonOffset
          polygonOffsetFactor={1}
          polygonOffsetUnits={1}
          transparent={(instance.opacity ?? 1) < 1}
          opacity={instance.opacity ?? 1}
          depthWrite={!((instance.opacity ?? 1) < 1)}
          emissive={isSelected ? '#1d4ed8' : isHovered ? '#334155' : '#000000'}
          emissiveIntensity={isSelected ? 0.32 : isHovered ? 0.18 : 0}
        />
        {mainEdgesGeometry && (
          <lineSegments geometry={mainEdgesGeometry} raycast={noRaycast}>
            <lineBasicMaterial
              color={isSelected ? '#60a5fa' : renderStyle === 'clay' ? '#2c3440' : '#475569'}
              transparent={!isSelected}
              opacity={isSelected ? 1 : 0.32}
            />
          </lineSegments>
        )}
      </mesh>
      {printedGeometry && (
        <mesh
          geometry={printedGeometry}
          castShadow
          receiveShadow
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
          {printedEdgesGeometry && (
            <lineSegments geometry={printedEdgesGeometry} raycast={noRaycast}>
              <lineBasicMaterial color="#60a5fa" />
            </lineSegments>
          )}
        </mesh>
      )}
    </group>
  );
});
