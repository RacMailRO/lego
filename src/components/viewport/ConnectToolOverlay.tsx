import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { useThree } from '@react-three/fiber';
import { Html, Line } from '@react-three/drei';
import type { PartInstance, Vec3 } from '../../core/types';
import { usePartGeometry } from '../../geometry/usePartGeometry';
import { getPartDefinition } from '../../parts/library';
import {
  canConnectOrAlign,
  getWorldConnectionPoints,
  type WorldConnectionPoint,
} from '../../snap/snapEngine';
import { solveConnectWithDOF } from '../../snap/dofConnectSolver';
import { splitCompleteUniversalJoints } from '../../snap/universalJointSplit';
import { useStudioStore } from '../../store/useStudioStore';

const HIT_RADIUS_PX = 16;

interface SourceAnchor {
  partId: string;
  pointId: string;
  movingPartIds: string[];
}

const GhostPartPreview: React.FC<{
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
        opacity={0.42}
        roughness={0.3}
        depthWrite={false}
      />
    </mesh>
  );
};

/**
 * Interactive Connect / Align tool (`C`):
 * 1st click on any connector point (hole, axle, pin, ball, socket) picks Source A.
 * 2nd click on a compatible or same-kind connector point on another part aligns & connects
 * Source A (plus its group/selection unless Alt is held) onto Target B.
 */
export const ConnectToolOverlay: React.FC = () => {
  const { camera, gl } = useThree();
  const editorMode = useStudioStore((s) => s.editorMode);
  const activeTool = useStudioStore((s) => s.activeTool);
  const connectGizmoMode = useStudioStore((s) => s.connectGizmoMode);
  const parts = useStudioStore((s) => s.parts);
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const hoveredId = useStudioStore((s) => s.hoveredId);
  const alignPinnedIds = useStudioStore((s) => s.alignPinnedIds);
  const connectJointTolerance = useStudioStore((s) => s.connectJointTolerance);
  const setConnectFeedback = useStudioStore((s) => s.setConnectFeedback);
  const applySolvedConnectTransforms = useStudioStore((s) => s.applySolvedConnectTransforms);

  const extraAnchoredSet = useMemo(() => new Set(alignPinnedIds), [alignPinnedIds]);

  const [sourceAnchor, setSourceAnchor] = useState<SourceAnchor | null>(null);
  const [hoveredPointId, setHoveredPointId] = useState<string | null>(null);
  const [pinnedPartId, setPinnedPartId] = useState<string | null>(null);
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);

  const isEnabled = editorMode === 'edit' && activeTool === 'connect' && connectGizmoMode === 'off';

  const activeSource = useMemo(() => {
    if (!isEnabled || !sourceAnchor) return null;
    const part = parts.find((p) => p.id === sourceAnchor.partId);
    if (!part) return null;
    const pts = getWorldConnectionPoints(part);
    const point = pts.find((pt) => pt.point.id === sourceAnchor.pointId);
    if (!point) return null;
    return { ...sourceAnchor, part, point };
  }, [isEnabled, sourceAnchor, parts]);

  useEffect(() => {
    if (!activeSource) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setSourceAnchor(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeSource]);

  const movingIdSet = useMemo(() => {
    return new Set(activeSource ? activeSource.movingPartIds : []);
  }, [activeSource]);

  const activeTargetPartId = useMemo(() => {
    if (!isEnabled) return null;
    if (hoveredId && !movingIdSet.has(hoveredId)) return hoveredId;
    if (hoveredPointId && pinnedPartId && !movingIdSet.has(pinnedPartId)) return pinnedPartId;
    return null;
  }, [isEnabled, hoveredId, hoveredPointId, pinnedPartId, movingIdSet]);

  const displayedPoints = useMemo<WorldConnectionPoint[]>(() => {
    if (!activeTargetPartId) return [];
    const targetPart = parts.find((p) => p.id === activeTargetPartId);
    if (!targetPart) return [];
    const allPts = getWorldConnectionPoints(targetPart);
    if (!activeSource) return allPts;
    return allPts.filter((tPt) => {
      const { connectionType, alignOnly } = canConnectOrAlign(
        activeSource.point.point.kind,
        tPt.point.kind
      );
      return connectionType !== null || alignOnly;
    });
  }, [activeTargetPartId, parts, activeSource]);

  const hoveredPoint = useMemo(
    () => (hoveredPointId ? displayedPoints.find((p) => p.point.id === hoveredPointId) ?? null : null),
    [displayedPoints, hoveredPointId]
  );

  useEffect(() => {
    if (hoveredPoint) {
      document.body.style.cursor = 'pointer';
      return () => {
        document.body.style.cursor = '';
      };
    }
    return undefined;
  }, [hoveredPoint]);

  const findPointAtClientPos = useCallback(
    (clientX: number, clientY: number): WorldConnectionPoint | null => {
      if (!isEnabled || displayedPoints.length === 0) return null;
      const rect = gl.domElement.getBoundingClientRect();
      const px = clientX - rect.left;
      const py = clientY - rect.top;

      let best: WorldConnectionPoint | null = null;
      let bestDist = HIT_RADIUS_PX;
      const projected = new THREE.Vector3();

      for (const pt of displayedPoints) {
        projected.copy(pt.worldPos).project(camera);
        if (projected.z < -1 || projected.z > 1) continue;
        const sx = (projected.x + 1) * 0.5 * rect.width;
        const sy = (1 - projected.y) * 0.5 * rect.height;
        const d = Math.hypot(sx - px, sy - py);
        if (d < bestDist) {
          bestDist = d;
          best = pt;
        }
      }
      return best;
    },
    [isEnabled, displayedPoints, camera, gl]
  );

  const alignmentPreview = useMemo(() => {
    if (!activeSource || !hoveredPoint) return null;
    const targetPart = parts.find((p) => p.id === hoveredPoint.partInstanceId);
    if (!targetPart) return null;
    const split = splitCompleteUniversalJoints(
      parts,
      activeSource.part,
      activeSource.point,
      targetPart,
      hoveredPoint
    );
    const solved = solveConnectWithDOF(
      split.parts,
      split.sourcePart,
      split.sourcePoint,
      split.targetPart,
      split.targetPoint,
      activeSource.movingPartIds,
      extraAnchoredSet,
      connectJointTolerance
    );
    if (!solved) return null;
    return { ...solved, splitParts: split.parts };
  }, [activeSource, hoveredPoint, parts, extraAnchoredSet, connectJointTolerance]);

  const ghostMovingTransforms = useMemo(() => {
    if (!alignmentPreview || alignmentPreview.ok === false) return [];
    const list: Array<{
      part: PartInstance;
      position: Vec3;
      quaternion: [number, number, number, number];
    }> = [];
    for (const [id, t] of alignmentPreview.transforms) {
      const part = alignmentPreview.splitParts.find((p) => p.id === id);
      if (part) {
        list.push({ part, position: t.position, quaternion: t.quaternion });
      }
    }
    return list;
  }, [alignmentPreview]);

  useEffect(() => {
    if (!isEnabled) return undefined;
    const dom = gl.domElement;

    const onPointerMove = (e: PointerEvent) => {
      const hit = findPointAtClientPos(e.clientX, e.clientY);
      if (hit) {
        setHoveredPointId(hit.point.id);
        setPinnedPartId(hit.partInstanceId);
      } else {
        setHoveredPointId(null);
        setPinnedPartId(null);
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button === 0) {
        pointerDownRef.current = { x: e.clientX, y: e.clientY };
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (e.button !== 0 || !pointerDownRef.current) return;
      const dist = Math.hypot(
        e.clientX - pointerDownRef.current.x,
        e.clientY - pointerDownRef.current.y
      );
      pointerDownRef.current = null;
      if (dist > 5) return;

      const hit = findPointAtClientPos(e.clientX, e.clientY);
      if (!hit) return;

      if (!activeSource) {
        const hitPart = parts.find((p) => p.id === hit.partInstanceId);
        if (!hitPart) return;
        let movingPartIds = [hitPart.id];
        if (!e.altKey) {
          if (selectedIds.length > 1 && selectedIds.includes(hitPart.id)) {
            movingPartIds = [...selectedIds];
          } else if (hitPart.groupId) {
            movingPartIds = parts
              .filter((p) => p.groupId === hitPart.groupId)
              .map((p) => p.id);
          }
        }
        setSourceAnchor({
          partId: hit.partInstanceId,
          pointId: hit.point.id,
          movingPartIds,
        });
        setConnectFeedback(null);
        setHoveredPointId(null);
        setPinnedPartId(null);
        return;
      }

      const targetPart = parts.find((p) => p.id === hit.partInstanceId);
      if (!targetPart) return;
      const split = splitCompleteUniversalJoints(
        parts,
        activeSource.part,
        activeSource.point,
        targetPart,
        hit
      );
      if (split.replacements.size > 0) {
        console.info(
          '[DOF-Connect] split universal joints:',
          Array.from(split.replacements.keys())
        );
      }
      const solved = solveConnectWithDOF(
        split.parts,
        split.sourcePart,
        split.sourcePoint,
        split.targetPart,
        split.targetPoint,
        activeSource.movingPartIds,
        extraAnchoredSet,
        connectJointTolerance
      );
      if (!solved) {
        console.warn('[DOF-Connect] solveConnectWithDOF returned null');
        return;
      }
      if (solved.ok === false) {
        setConnectFeedback({
          ok: false,
          message:
            solved.reason ??
            'Alinierea nu poate fi realizată fără a deforma îmbinările curente.',
        });
        return;
      }
      applySolvedConnectTransforms(
        solved.transforms,
        solved.isPhysicalConnection
          ? {
              type: solved.connectionType,
              partAId: split.sourcePart.id,
              pointAId: split.sourcePoint.point.id,
              partBId: split.targetPart.id,
              pointBId: split.targetPoint.point.id,
            }
          : undefined,
        split.replacements.size > 0 ? split.replacements : undefined
      );
      const movedCount = solved.movedPartCount ?? solved.transforms.size;
      setConnectFeedback({
        ok: true,
        message: solved.usedTolerance
          ? `Aliniat cu toleranță ±${connectJointTolerance.toFixed(2)} M (${movedCount} piese, deviație max. ${(solved.mateResidual ?? 0).toFixed(3)} M).`
          : `Aliniat exact (${movedCount} piese ajustate).`,
      });
      setSourceAnchor(null);
      setHoveredPointId(null);
      setPinnedPartId(null);
    };

    dom.addEventListener('pointermove', onPointerMove);
    dom.addEventListener('pointerdown', onPointerDown);
    dom.addEventListener('pointerup', onPointerUp);
    return () => {
      dom.removeEventListener('pointermove', onPointerMove);
      dom.removeEventListener('pointerdown', onPointerDown);
      dom.removeEventListener('pointerup', onPointerUp);
    };
  }, [
    isEnabled,
    gl,
    findPointAtClientPos,
    activeSource,
    parts,
    selectedIds,
    extraAnchoredSet,
    connectJointTolerance,
    setConnectFeedback,
    applySolvedConnectTransforms,
  ]);

  if (!isEnabled) return null;

  return (
    <group>
      {activeSource && (
        <group position={activeSource.point.worldPos}>
          <mesh renderOrder={1000}>
            <sphereGeometry args={[0.17, 16, 16]} />
            <meshBasicMaterial color="#10b981" depthTest={false} />
          </mesh>
          <Html center distanceFactor={8} zIndexRange={[10, 0]} style={{ pointerEvents: 'none' }}>
            <div className="px-1.5 py-0.5 rounded bg-emerald-600/95 text-white text-[10px] font-semibold shadow whitespace-nowrap -translate-y-4">
              Sursă A • Click 2 pe țintă (Esc anulează)
            </div>
          </Html>
        </group>
      )}

      {displayedPoints.map((pt) => {
        const isHovered = hoveredPoint?.point.id === pt.point.id;
        const axisEnd = pt.worldPos.clone().addScaledVector(pt.worldAxis, isHovered ? 0.55 : 0.35);
        return (
          <group key={`${pt.partInstanceId}:${pt.point.id}`}>
            <mesh position={pt.worldPos} renderOrder={999}>
              <sphereGeometry args={[isHovered ? 0.16 : 0.115, 14, 14]} />
              <meshBasicMaterial
                color={isHovered ? '#facc15' : activeSource ? '#38bdf8' : '#22d3ee'}
                transparent
                opacity={isHovered ? 0.96 : 0.62}
                depthTest={false}
              />
            </mesh>
            <Line
              points={[
                [pt.worldPos.x, pt.worldPos.y, pt.worldPos.z],
                [axisEnd.x, axisEnd.y, axisEnd.z],
              ]}
              color={isHovered ? '#facc15' : '#38bdf8'}
              lineWidth={isHovered ? 2.5 : 1.2}
              transparent
              opacity={isHovered ? 0.95 : 0.5}
              depthTest={false}
            />
          </group>
        );
      })}

      {activeSource && hoveredPoint && (
        <>
          <Line
            points={[
              [activeSource.point.worldPos.x, activeSource.point.worldPos.y, activeSource.point.worldPos.z],
              [hoveredPoint.worldPos.x, hoveredPoint.worldPos.y, hoveredPoint.worldPos.z],
            ]}
            color={alignmentPreview?.ok === false ? '#f87171' : '#facc15'}
            lineWidth={2}
            dashed
            dashSize={0.25}
            gapSize={0.15}
            depthTest={false}
          />
          {alignmentPreview?.ok === false && (
            <Html
              position={hoveredPoint.worldPos}
              center
              distanceFactor={8}
              zIndexRange={[10, 0]}
              style={{ pointerEvents: 'none' }}
            >
              <div className="px-2 py-0.5 rounded bg-red-900/95 border border-red-500/60 text-red-100 text-[10px] font-medium shadow max-w-[220px] text-center translate-y-4">
                Blocat (eroare {(alignmentPreview.goalResidual ?? 0).toFixed(2)} M) — ajustează toleranța
              </div>
            </Html>
          )}
        </>
      )}

      {ghostMovingTransforms.map(({ part, position, quaternion }) => (
        <GhostPartPreview
          key={`connect-ghost-${part.id}`}
          part={part}
          position={position}
          quaternion={quaternion}
        />
      ))}
    </group>
  );
};
