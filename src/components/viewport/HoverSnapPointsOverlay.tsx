import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { useThree } from '@react-three/fiber';
import { Html, Line } from '@react-three/drei';
import type { PartInstance, Vec3 } from '../../core/types';
import { usePartGeometry } from '../../geometry/usePartGeometry';
import { getPartDefinition } from '../../parts/library';
import {
  computeGroupFirstSnap,
  computeGroupSecondSnap,
  computeSnapToTargetPoint,
  getCompatibleTargetPointsForGroup,
  type WorldConnectionPoint,
} from '../../snap/snapEngine';
import { useStudioStore } from '../../store/useStudioStore';

const HIT_RADIUS_PX = 16;

interface FirstAnchorState {
  anchorWorldPos: Vec3;
  anchorPartId: string;
  anchorPointId: string;
  targetPartId: string;
  targetPointId: string;
  selectionKey: string;
}

const GhostPartMesh: React.FC<{
  part: PartInstance;
  position: Vec3;
  quaternion: [number, number, number, number];
}> = ({ part, position, quaternion }) => {
  const def = getPartDefinition(part.partId);
  const geom = usePartGeometry(def?.geometrySpec);
  if (!geom) return null;
  return (
    <mesh geometry={geom} position={position} quaternion={quaternion} renderOrder={997}>
      <meshStandardMaterial
        color="#facc15"
        transparent
        opacity={0.45}
        roughness={0.2}
        depthWrite={false}
      />
    </mesh>
  );
};

/**
 * Interactive ghost connection-point overlay:
 * - Single part selected: hover another part to see compatible connection points, hover a point
 *   to preview the snapped pose, click to snap & orient into that connection.
 * - Group / multiple parts selected: 1st click anchors the first connection point; 2nd click on
 *   another connection point rigidly rotates the group around the 1st anchor so both points align.
 *
 * Uses screen-space hit-testing on the canvas element so hovering & clicking ghost points works
 * even when a hole is occluded behind a side wall or beam.
 */
export const HoverSnapPointsOverlay: React.FC = () => {
  const { camera, gl } = useThree();
  const editorMode = useStudioStore((s) => s.editorMode);
  const activeTool = useStudioStore((s) => s.activeTool);
  const parts = useStudioStore((s) => s.parts);
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const hoveredId = useStudioStore((s) => s.hoveredId);
  const pushHistory = useStudioStore((s) => s.pushHistory);
  const applySnapCandidate = useStudioStore((s) => s.applySnapCandidate);
  const cloneAndSnapCandidate = useStudioStore((s) => s.cloneAndSnapCandidate);
  const rotateSelectionDelta = useStudioStore((s) => s.rotateSelectionDelta);
  const pruneConnections = useStudioStore((s) => s.pruneConnections);

  const [hoveredPointId, setHoveredPointId] = useState<string | null>(null);
  const [pinnedTargetId, setPinnedTargetId] = useState<string | null>(null);
  const [firstAnchor, setFirstAnchor] = useState<FirstAnchorState | null>(null);
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);

  const isEnabled =
    editorMode === 'edit' &&
    activeTool !== 'measure' &&
    activeTool !== 'connect' &&
    selectedIds.length > 0;

  const selectionKey = selectedIds.join(',');
  const activeAnchor =
    isEnabled && firstAnchor && firstAnchor.selectionKey === selectionKey ? firstAnchor : null;

  useEffect(() => {
    if (!activeAnchor) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setFirstAnchor(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeAnchor]);

  const activeTargetId = useMemo(() => {
    if (!isEnabled) return null;
    if (hoveredId && !selectedIds.includes(hoveredId)) {
      return hoveredId;
    }
    if (hoveredPointId && pinnedTargetId && !selectedIds.includes(pinnedTargetId)) {
      return pinnedTargetId;
    }
    return null;
  }, [isEnabled, hoveredId, selectedIds, hoveredPointId, pinnedTargetId]);

  const effectiveHoveredPointId = activeTargetId ? hoveredPointId : null;

  useEffect(() => {
    if (effectiveHoveredPointId) {
      document.body.style.cursor = 'pointer';
      return () => {
        document.body.style.cursor = '';
      };
    }
    return undefined;
  }, [effectiveHoveredPointId]);

  const selectedParts = useMemo(
    () => (isEnabled ? parts.filter((p) => selectedIds.includes(p.id)) : []),
    [isEnabled, parts, selectedIds]
  );

  const targetPart = useMemo(
    () => (activeTargetId ? parts.find((p) => p.id === activeTargetId) : undefined),
    [activeTargetId, parts]
  );

  const compatiblePoints = useMemo<WorldConnectionPoint[]>(() => {
    if (selectedParts.length === 0 || !targetPart) return [];
    return getCompatibleTargetPointsForGroup(selectedParts, targetPart);
  }, [selectedParts, targetPart]);

  const findPointAtScreenPos = useCallback(
    (clientX: number, clientY: number): WorldConnectionPoint | null => {
      if (!targetPart || compatiblePoints.length === 0) return null;
      const rect = gl.domElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const px = clientX - rect.left;
      const py = clientY - rect.top;

      let bestPt: WorldConnectionPoint | null = null;
      let bestScore = Infinity;
      const proj = new THREE.Vector3();

      for (const tPt of compatiblePoints) {
        if (
          activeAnchor?.targetPartId === tPt.partInstanceId &&
          activeAnchor?.targetPointId === tPt.point.id
        ) {
          continue;
        }
        proj.copy(tPt.worldPos).project(camera);
        if (proj.z < -1 || proj.z > 1) continue;
        const sx = ((proj.x + 1) * 0.5) * rect.width;
        const sy = ((1 - proj.y) * 0.5) * rect.height;
        const dist2d = Math.hypot(sx - px, sy - py);
        if (dist2d <= HIT_RADIUS_PX) {
          // Prefer closer screen hit, breaking near-ties by closer depth to camera
          const score = dist2d + (proj.z + 1) * 0.5;
          if (score < bestScore) {
            bestScore = score;
            bestPt = tPt;
          }
        }
      }
      return bestPt;
    },
    [targetPart, compatiblePoints, gl, camera, activeAnchor]
  );

  const handleSnapToPoint = useCallback(
    (tPt: WorldConnectionPoint, cloneMode = false) => {
      if (selectedParts.length === 0) return;

      if (activeAnchor) {
        const second = computeGroupSecondSnap(
          selectedParts,
          activeAnchor.anchorWorldPos,
          activeAnchor.anchorPartId,
          activeAnchor.anchorPointId,
          tPt
        );
        if (!second) return;
        pushHistory();
        rotateSelectionDelta(second.deltaQuat, second.pivot, false);
        pruneConnections();
        useStudioStore.setState((s) => ({
          connections: [
            ...s.connections,
            {
              id: crypto.randomUUID(),
              type: second.connectionType,
              partAId: second.movingPartId,
              pointAId: second.movingPointId,
              partBId: second.targetPartId,
              pointBId: second.targetPointId,
            },
          ],
          isDirty: true,
        }));
        setFirstAnchor(null);
        setHoveredPointId(null);
        setPinnedTargetId(null);
        return;
      }

      const candidate =
        selectedParts.length === 1
          ? computeSnapToTargetPoint(selectedParts[0], tPt)
          : computeGroupFirstSnap(selectedParts, tPt);
      if (!candidate) return;

      pushHistory();
      if (cloneMode) {
        cloneAndSnapCandidate(candidate);
      } else {
        applySnapCandidate(candidate);
      }

      if (selectedParts.length > 1) {
        const latestIds = useStudioStore.getState().selectedIds;
        const anchorMovingId = cloneMode ? latestIds[0] ?? candidate.movingPartId : candidate.movingPartId;
        setFirstAnchor({
          anchorWorldPos: candidate.targetWorldPos,
          anchorPartId: anchorMovingId,
          anchorPointId: candidate.movingPointId,
          targetPartId: candidate.targetPartId,
          targetPointId: candidate.targetPointId,
          selectionKey: latestIds.join(','),
        });
      }

      setHoveredPointId(null);
      setPinnedTargetId(null);
    },
    [
      selectedParts,
      activeAnchor,
      pushHistory,
      rotateSelectionDelta,
      pruneConnections,
      applySnapCandidate,
      cloneAndSnapCandidate,
    ]
  );

  useEffect(() => {
    if (!isEnabled || !targetPart || compatiblePoints.length === 0) return undefined;
    const dom = gl.domElement;

    const onPointerMove = (e: PointerEvent) => {
      const hit = findPointAtScreenPos(e.clientX, e.clientY);
      if (hit) {
        setPinnedTargetId(targetPart.id);
        setHoveredPointId(hit.point.id);
      } else {
        setHoveredPointId(null);
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      pointerDownRef.current = { x: e.clientX, y: e.clientY };
    };

    const onClickCapture = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const down = pointerDownRef.current;
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
      const hit = findPointAtScreenPos(e.clientX, e.clientY);
      if (!hit) return;
      e.stopPropagation();
      e.preventDefault();
      handleSnapToPoint(hit, e.shiftKey);
    };

    dom.addEventListener('pointermove', onPointerMove);
    dom.addEventListener('pointerdown', onPointerDown, true);
    dom.addEventListener('click', onClickCapture, true);
    return () => {
      dom.removeEventListener('pointermove', onPointerMove);
      dom.removeEventListener('pointerdown', onPointerDown, true);
      dom.removeEventListener('click', onClickCapture, true);
    };
  }, [isEnabled, targetPart, compatiblePoints.length, gl, findPointAtScreenPos, handleSnapToPoint]);

  const hoveredTargetPoint = useMemo(
    () => compatiblePoints.find((pt) => pt.point.id === effectiveHoveredPointId) ?? null,
    [compatiblePoints, effectiveHoveredPointId]
  );

  const ghostPoses = useMemo(() => {
    if (selectedParts.length === 0 || !hoveredTargetPoint) return [];

    if (activeAnchor) {
      const second = computeGroupSecondSnap(
        selectedParts,
        activeAnchor.anchorWorldPos,
        activeAnchor.anchorPartId,
        activeAnchor.anchorPointId,
        hoveredTargetPoint
      );
      if (!second) return [];
      const dq = new THREE.Quaternion(...second.deltaQuat);
      const pivot = new THREE.Vector3(...second.pivot);
      return selectedParts.map((p) => {
        const pos = new THREE.Vector3(...p.position).sub(pivot).applyQuaternion(dq).add(pivot);
        const q = dq.clone().multiply(new THREE.Quaternion(...p.quaternion)).normalize();
        return {
          part: p,
          position: [pos.x, pos.y, pos.z] as Vec3,
          quaternion: [q.x, q.y, q.z, q.w] as [number, number, number, number],
        };
      });
    }

    const cand =
      selectedParts.length === 1
        ? computeSnapToTargetPoint(selectedParts[0], hoveredTargetPoint)
        : computeGroupFirstSnap(selectedParts, hoveredTargetPoint);
    if (!cand) return [];

    const movingPart = selectedParts.find((p) => p.id === cand.movingPartId);
    if (!movingPart) return [];

    const oldQ = new THREE.Quaternion(...movingPart.quaternion);
    const newQ = new THREE.Quaternion(...cand.targetQuaternion);
    const dq = newQ.clone().multiply(oldQ.clone().invert());
    const pivot = new THREE.Vector3(...movingPart.position);
    const deltaPos = new THREE.Vector3(
      cand.targetPosition[0] - movingPart.position[0],
      cand.targetPosition[1] - movingPart.position[1],
      cand.targetPosition[2] - movingPart.position[2]
    );

    return selectedParts.map((p) => {
      if (p.id === movingPart.id) {
        return { part: p, position: cand.targetPosition, quaternion: cand.targetQuaternion };
      }
      const relPos = new THREE.Vector3(...p.position)
        .sub(pivot)
        .applyQuaternion(dq)
        .add(pivot)
        .add(deltaPos);
      const pQ = dq.clone().multiply(new THREE.Quaternion(...p.quaternion)).normalize();
      return {
        part: p,
        position: [relPos.x, relPos.y, relPos.z] as Vec3,
        quaternion: [pQ.x, pQ.y, pQ.z, pQ.w] as [number, number, number, number],
      };
    });
  }, [selectedParts, hoveredTargetPoint, activeAnchor]);

  if (!isEnabled || selectedParts.length === 0) return null;

  return (
    <group>
      {/* First-anchor marker when snapping a multi-part selection */}
      {activeAnchor && (
        <group position={activeAnchor.anchorWorldPos}>
          <mesh renderOrder={1001}>
            <sphereGeometry args={[0.18, 20, 16]} />
            <meshBasicMaterial color="#22c55e" depthTest={false} />
          </mesh>
          <Html center position={[0, 0.45, 0]}>
            <div className="px-2 py-0.5 rounded bg-emerald-950/90 border border-emerald-500/60 text-emerald-200 text-[10px] font-medium whitespace-nowrap shadow pointer-events-none">
              Ancoră 1/2 fixată — click al 2-lea punct (Esc pt. gata)
            </div>
          </Html>
        </group>
      )}

      {targetPart &&
        compatiblePoints.map((tPt) => {
          const isAnchorPoint =
            activeAnchor?.targetPartId === tPt.partInstanceId &&
            activeAnchor?.targetPointId === tPt.point.id;
          if (isAnchorPoint) return null;

          const isPointHovered = effectiveHoveredPointId === tPt.point.id;
          const pos: Vec3 = [tPt.worldPos.x, tPt.worldPos.y, tPt.worldPos.z];
          const axisHalf = 0.28;
          const axisStart: Vec3 = [
            tPt.worldPos.x - tPt.worldAxis.x * axisHalf,
            tPt.worldPos.y - tPt.worldAxis.y * axisHalf,
            tPt.worldPos.z - tPt.worldAxis.z * axisHalf,
          ];
          const axisEnd: Vec3 = [
            tPt.worldPos.x + tPt.worldAxis.x * axisHalf,
            tPt.worldPos.y + tPt.worldAxis.y * axisHalf,
            tPt.worldPos.z + tPt.worldAxis.z * axisHalf,
          ];

          return (
            <group key={tPt.point.id}>
              <mesh position={pos} renderOrder={isPointHovered ? 1000 : 998}>
                <sphereGeometry args={[isPointHovered ? 0.19 : 0.14, 20, 16]} />
                <meshBasicMaterial
                  color={isPointHovered ? '#facc15' : activeAnchor ? '#34d399' : '#38bdf8'}
                  transparent
                  opacity={isPointHovered ? 0.95 : 0.55}
                  depthTest={false}
                />
              </mesh>
              <Line
                points={[axisStart, axisEnd]}
                color={isPointHovered ? '#facc15' : activeAnchor ? '#34d399' : '#38bdf8'}
                lineWidth={isPointHovered ? 3 : 1.5}
                transparent
                opacity={isPointHovered ? 0.95 : 0.45}
                depthTest={false}
              />
            </group>
          );
        })}

      {/* Ghost preview of all selected parts in the target pose */}
      {ghostPoses.map((gp) => (
        <GhostPartMesh
          key={gp.part.id}
          part={gp.part}
          position={gp.position}
          quaternion={gp.quaternion}
        />
      ))}
    </group>
  );
};
