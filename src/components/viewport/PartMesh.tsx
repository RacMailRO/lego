import React from 'react';
import * as THREE from 'three';
import type { ThreeEvent } from '@react-three/fiber';
import { Edges } from '@react-three/drei';
import type { PartInstance } from '../../core/types';
import { getPartDefinition } from '../../parts/library';
import { usePartGeometry, usePartPrintedGeometry } from '../../geometry/usePartGeometry';
import { useStudioStore } from '../../store/useStudioStore';

interface PartMeshProps {
  instance: PartInstance;
}

export const PartMesh: React.FC<PartMeshProps> = React.memo(({ instance }) => {
  const def = getPartDefinition(instance.partId);
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const hoveredId = useStudioStore((s) => s.hoveredId);
  const activeTool = useStudioStore((s) => s.activeTool);
  const selectPart = useStudioStore((s) => s.selectPart);
  const setHoveredId = useStudioStore((s) => s.setHoveredId);
  const addMeasurePoint = useStudioStore((s) => s.addMeasurePoint);

  const isSelected = selectedIds.includes(instance.id);
  const isHovered = hoveredId === instance.id;

  const geometry = usePartGeometry(def?.geometrySpec);
  const printedGeometry = usePartPrintedGeometry(def?.geometrySpec);

  if (!def || !geometry) return null;

  const handleClick = (e: ThreeEvent<MouseEvent>) => {
    e.stopPropagation();
    if (activeTool === 'measure') {
      addMeasurePoint([e.point.x, e.point.y, e.point.z]);
      return;
    }
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    selectPart(instance.id, additive);
  };

  return (
    <group position={instance.position} quaternion={instance.quaternion}>
      <mesh
        geometry={geometry}
        castShadow
        receiveShadow
        onClick={handleClick}
        onPointerOver={(e) => {
          e.stopPropagation();
          setHoveredId(instance.id);
        }}
        onPointerOut={(e) => {
          e.stopPropagation();
          if (hoveredId === instance.id) setHoveredId(null);
        }}
      >
        <meshStandardMaterial
          color={instance.color}
          roughness={(instance.opacity ?? 1) < 1 ? 0.08 : 0.28}
          metalness={(instance.opacity ?? 1) < 1 ? 0.1 : 0.05}
          side={THREE.DoubleSide}
          polygonOffset
          polygonOffsetFactor={1}
          polygonOffsetUnits={1}
          transparent={(instance.opacity ?? 1) < 1}
          opacity={instance.opacity ?? 1}
          depthWrite={(instance.opacity ?? 1) >= 1}
          emissive={isSelected ? '#1d4ed8' : isHovered ? '#334155' : '#000000'}
          emissiveIntensity={isSelected ? 0.32 : isHovered ? 0.18 : 0}
        />
        {isSelected && <Edges threshold={25} color="#60a5fa" lineWidth={1.2} />}
      </mesh>
      {printedGeometry && (
        <mesh geometry={printedGeometry} castShadow receiveShadow>
          <meshStandardMaterial
            vertexColors
            roughness={0.28}
            metalness={0.04}
            side={THREE.DoubleSide}
            polygonOffset
            polygonOffsetFactor={1}
            polygonOffsetUnits={1}
          />
        </mesh>
      )}
    </group>
  );
});
