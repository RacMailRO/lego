import React, { useMemo } from 'react';
import { Line } from '@react-three/drei';
import { usePartGeometry } from '../../geometry/usePartGeometry';
import { getPartDefinition } from '../../parts/library';
import { useStudioStore } from '../../store/useStudioStore';

export const SnapOverlay: React.FC = () => {
  const candidate = useStudioStore((s) => s.activeSnapCandidate);
  const parts = useStudioStore((s) => s.parts);

  const movingPart = useMemo(
    () => (candidate ? parts.find((p) => p.id === candidate.movingPartId) : undefined),
    [candidate, parts]
  );

  const movingDef = movingPart ? getPartDefinition(movingPart.partId) : undefined;
  const ghostGeometry = usePartGeometry(movingDef?.geometrySpec);

  if (!candidate || !ghostGeometry) return null;

  return (
    <group>
      {/* Transparent ghost preview at the exact snapped pose */}
      <mesh
        geometry={ghostGeometry}
        position={candidate.targetPosition}
        quaternion={candidate.targetQuaternion}
      >
        <meshStandardMaterial
          color="#38bdf8"
          transparent
          opacity={0.42}
          roughness={0.2}
          depthWrite={false}
        />
      </mesh>

      {/* Highlighted source connection point */}
      <mesh position={candidate.movingWorldPos}>
        <sphereGeometry args={[0.12, 24, 24]} />
        <meshBasicMaterial color="#fbbf24" />
      </mesh>

      {/* Highlighted target connection point */}
      <mesh position={candidate.targetWorldPos}>
        <sphereGeometry args={[0.14, 24, 24]} />
        <meshBasicMaterial color="#22d3ee" />
      </mesh>

      {/* Snap vector line */}
      <Line
        points={[candidate.movingWorldPos, candidate.targetWorldPos]}
        color="#22d3ee"
        lineWidth={2}
        dashed
        dashSize={0.12}
        gapSize={0.08}
      />
    </group>
  );
};
