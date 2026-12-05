import React from 'react';
import * as THREE from 'three';
import { Edges } from '@react-three/drei';
import type { PartInstance, Quat, Vec3 } from '../../core/types';
import { getPartDefinition } from '../../parts/library';
import { usePartGeometry } from '../../geometry/usePartGeometry';
import { getLivePreviewPose } from '../../simulation/livePreviewBridge';
import { useStudioStore } from '../../store/useStudioStore';

interface XRayPartMeshProps {
  part: PartInstance;
  position: Vec3;
  quaternion: Quat;
  role: 'moving' | 'obstacle';
}

const XRayPartMesh: React.FC<XRayPartMeshProps> = React.memo(({ part, position, quaternion, role }) => {
  const def = getPartDefinition(part.partId);
  const geometry = usePartGeometry(def?.geometrySpec);
  if (!def || !geometry) return null;

  const isMoving = role === 'moving';
  const fillColor = isMoving ? '#f97316' : '#ef4444';
  const edgeColor = isMoving ? '#fde047' : '#fca5a5';

  return (
    <group position={position} quaternion={quaternion} scale={part.scale}>
      <mesh geometry={geometry} renderOrder={isMoving ? 999 : 998}>
        <meshBasicMaterial
          color={fillColor}
          transparent
          opacity={isMoving ? 0.42 : 0.34}
          depthTest={false}
          depthWrite={false}
          side={THREE.DoubleSide}
        />
        <Edges threshold={25} color={edgeColor} lineWidth={1.5} renderOrder={1000} />
      </mesh>
    </group>
  );
});

export const CollisionXRayOverlay: React.FC = () => {
  const editorMode = useStudioStore((s) => s.editorMode);
  const parts = useStudioStore((s) => s.parts);
  const debug = useStudioStore((s) => s.previewCollisionDebug);
  const inspectedIssue = useStudioStore((s) => s.inspectedIssue);
  const showXRay = useStudioStore((s) => s.showCollisionXRay);

  const activeDebug = editorMode === 'preview' && showXRay && debug ? debug : null;
  if (!activeDebug && !inspectedIssue) return null;

  const partMap = new Map(parts.map((p) => [p.id, p]));
  const ghostMap = new Map((activeDebug?.ghostUpdates ?? []).map((g) => [g.id, g]));
  const obstacleIds = activeDebug ? activeDebug.obstacleIds : (inspectedIssue?.obstacleIds ?? []);
  const movingIds = activeDebug ? activeDebug.movingIds : (inspectedIssue?.movingIds ?? []);

  return (
    <group name="collision-xray-overlay">
      {obstacleIds.map((id) => {
        const part = partMap.get(id);
        if (!part) return null;
        const live = editorMode === 'preview' ? getLivePreviewPose(id) : undefined;
        return (
          <XRayPartMesh
            key={`obs-${id}`}
            part={part}
            position={live ? live.position : part.position}
            quaternion={live ? live.quaternion : part.quaternion}
            role="obstacle"
          />
        );
      })}
      {movingIds.map((id) => {
        const part = partMap.get(id);
        if (!part) return null;
        const ghost = ghostMap.get(id);
        const live = !ghost && editorMode === 'preview' ? getLivePreviewPose(id) : undefined;
        return (
          <XRayPartMesh
            key={`mov-${id}`}
            part={part}
            position={ghost ? ghost.position : (live ? live.position : part.position)}
            quaternion={ghost ? ghost.quaternion : (live ? live.quaternion : part.quaternion)}
            role="moving"
          />
        );
      })}
    </group>
  );
};
