import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { useThree } from '@react-three/fiber';
import { Html, Line } from '@react-three/drei';
import type { ConnectorKind, PartInstance, SnapCandidate, Vec3 } from '../../core/types';
import { usePartGeometry } from '../../geometry/usePartGeometry';
import { getPartDefinition } from '../../parts/library';
import {
  computeGroupFirstSnap,
  computeGroupSecondSnap,
  computeSnapForSpecificPoints,
  getCompatibleSourcePoints,
  getCompatibleTargetPointsForGroup,
  getWorldConnectionPoints,
  hasNonCollinearAnchorPoints,
  type WorldConnectionPoint,
} from '../../snap/snapEngine';
import { useStudioStore } from '../../store/useStudioStore';

const TARGET_HIT_RADIUS_PX = 16;
const SOURCE_HIT_RADIUS_PX = 13;

const SOURCE_PICKABLE_KINDS = new Set<ConnectorKind>([
  'pin_hole',
  'pin_male',
  'axle_shaft',
  'axle_bore',
  'ball_stud',
  'ball_socket',
  'stud',
  'anti_stud',
  'tyre',
  'rim',
]);

interface FirstAnchorState {
  anchorWorldPos: Vec3;
  anchorPartId: string;
  anchorPointId: string;
  targetPartId: string;
  targetPointId: string;
  selectionKey: string;
  anchorTransformKey: string;
}

function serializeTransformKey(part: PartInstance): string {
  return `${part.position.join(',')}|${part.quaternion.join(',')}`;
}

function pickNearestScreenPoint(
  points: WorldConnectionPoint[],
  clientX: number,
  clientY: number,
  hitRadiusPx: number,
  camera: THREE.Camera,
  gl: THREE.WebGLRenderer,
  shouldSkip?: (pt: WorldConnectionPoint) => boolean
): WorldConnectionPoint | null {
  if (points.length === 0) return null;
  const rect = gl.domElement.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const px = clientX - rect.left;
  const py = clientY - rect.top;

  let bestPt: WorldConnectionPoint | null = null;
  let bestScore = Infinity;
  const proj = new THREE.Vector3();

  for (const pt of points) {
    if (shouldSkip?.(pt)) continue;
    proj.copy(pt.worldPos).project(camera);
    if (proj.z < -1 || proj.z > 1) continue;
    const sx = (proj.x + 1) * 0.5 * rect.width;
    const sy = (1 - proj.y) * 0.5 * rect.height;
    const dist2d = Math.hypot(sx - px, sy - py);
    if (dist2d <= hitRadiusPx) {
      const score = dist2d + (proj.z + 1) * 0.5;
      if (score < bestScore) {
        bestScore = score;
        bestPt = pt;
      }
    }
  }
  return bestPt;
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
 * - Single part selected: click emerald dots on the part to pin a specific hole, or hover
 *   another part's compatible connection points and use Tab / Q / E / F to pick the hole,
 *   rotate 90° (or 15° with Shift), and flip 180° before clicking to place (or Shift+Click to clone).
 * - Multi-hole part or group: after placing the 1st anchor, optionally click a 2nd point
 *   to rigidly rotate around the 1st anchor so both points align (Esc finishes after 1 point).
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
  const [snapPrefs, setSnapPrefs] = useState<{
    forKey: string;
    pinnedSourcePointId: string | null;
    ghostRollDeg: number;
    ghostFlipAxis: boolean;
    secondCandidateOffset: number;
  }>({
    forKey: '',
    pinnedSourcePointId: null,
    ghostRollDeg: 0,
    ghostFlipAxis: false,
    secondCandidateOffset: 0,
  });
  const [hoveredSourceState, setHoveredSourceState] = useState<{
    forKey: string;
    pointId: string | null;
  }>({ forKey: '', pointId: null });
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);

  const isEnabled =
    editorMode === 'edit' &&
    activeTool !== 'measure' &&
    activeTool !== 'connect' &&
    selectedIds.length > 0;

  const selectionKey = selectedIds.join(',');

  const prefsActive = snapPrefs.forKey === selectionKey;
  const pinnedSourcePointId = prefsActive ? snapPrefs.pinnedSourcePointId : null;
  const ghostRollDeg = prefsActive ? snapPrefs.ghostRollDeg : 0;
  const ghostFlipAxis = prefsActive ? snapPrefs.ghostFlipAxis : false;
  const secondCandidateOffset = prefsActive ? snapPrefs.secondCandidateOffset : 0;
  const hoveredSourcePointId =
    hoveredSourceState.forKey === selectionKey ? hoveredSourceState.pointId : null;

  const activeAnchor = useMemo(() => {
    if (!isEnabled || !firstAnchor || firstAnchor.selectionKey !== selectionKey) return null;
    const anchoredPart = parts.find((p) => p.id === firstAnchor.anchorPartId);
    if (!anchoredPart) return null;
    if (serializeTransformKey(anchoredPart) !== firstAnchor.anchorTransformKey) return null;
    return firstAnchor;
  }, [isEnabled, firstAnchor, selectionKey, parts]);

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

  const selectedParts = useMemo(
    () => (isEnabled ? parts.filter((p) => selectedIds.includes(p.id)) : []),
    [isEnabled, parts, selectedIds]
  );

  const singleSelectedPart = useMemo(
    () => (selectedParts.length === 1 && !activeAnchor ? selectedParts[0] : null),
    [selectedParts, activeAnchor]
  );

  const sourcePoints = useMemo<WorldConnectionPoint[]>(() => {
    if (!singleSelectedPart) return [];
    return getWorldConnectionPoints(singleSelectedPart).filter((pt) =>
      SOURCE_PICKABLE_KINDS.has(pt.point.kind)
    );
  }, [singleSelectedPart]);

  const canPickSourcePoints = Boolean(
    singleSelectedPart &&
      sourcePoints.length > 0 &&
      (hoveredId === singleSelectedPart.id || pinnedSourcePointId !== null)
  );

  useEffect(() => {
    if (effectiveHoveredPointId || (canPickSourcePoints && hoveredSourcePointId)) {
      document.body.style.cursor = 'pointer';
      return () => {
        document.body.style.cursor = '';
      };
    }
    return undefined;
  }, [effectiveHoveredPointId, canPickSourcePoints, hoveredSourcePointId]);

  const targetPart = useMemo(
    () => (activeTargetId ? parts.find((p) => p.id === activeTargetId) : undefined),
    [activeTargetId, parts]
  );

  const compatiblePoints = useMemo<WorldConnectionPoint[]>(() => {
    if (selectedParts.length === 0 || !targetPart) return [];
    return getCompatibleTargetPointsForGroup(selectedParts, targetPart);
  }, [selectedParts, targetPart]);

  // Every connection point of the hovered part, so the user always sees where it can connect;
  // the ones that fit the selection are drawn bright and are clickable, the rest are greyed out.
  const targetAllPoints = useMemo<WorldConnectionPoint[]>(() => {
    if (!targetPart) return [];
    return getWorldConnectionPoints(targetPart).filter((pt) => SOURCE_PICKABLE_KINDS.has(pt.point.kind));
  }, [targetPart]);

  const compatiblePointIds = useMemo(
    () => new Set(compatiblePoints.map((pt) => pt.point.id)),
    [compatiblePoints]
  );

  const hoveredTargetPoint = useMemo(
    () => compatiblePoints.find((pt) => pt.point.id === effectiveHoveredPointId) ?? null,
    [compatiblePoints, effectiveHoveredPointId]
  );

  const computeSinglePartCandidate = useCallback(
    (part: PartInstance, tPt: WorldConnectionPoint) => {
      const compat = getCompatibleSourcePoints(part, tPt);
      if (compat.length === 0) {
        return {
          candidate: null as SnapCandidate | null,
          compat,
          activeIndex: -1,
          activeSourcePt: null as WorldConnectionPoint | null,
        };
      }
      let activeIndex = pinnedSourcePointId
        ? compat.findIndex((pt) => pt.point.id === pinnedSourcePointId)
        : -1;
      if (activeIndex < 0) {
        let bestDist = Infinity;
        activeIndex = 0;
        for (let i = 0; i < compat.length; i++) {
          const d = compat[i].worldPos.distanceTo(tPt.worldPos);
          if (d < bestDist) {
            bestDist = d;
            activeIndex = i;
          }
        }
      }
      const activeSourcePt = compat[activeIndex];
      const candidate = computeSnapForSpecificPoints(part, activeSourcePt, tPt, {
        rollDeg: ghostRollDeg,
        flipAxis: ghostFlipAxis,
      });
      return { candidate, compat, activeIndex, activeSourcePt };
    },
    [pinnedSourcePointId, ghostRollDeg, ghostFlipAxis]
  );

  const activeHoverPreview = useMemo(() => {
    if (!singleSelectedPart || !hoveredTargetPoint) return null;
    return computeSinglePartCandidate(singleSelectedPart, hoveredTargetPoint);
  }, [singleSelectedPart, hoveredTargetPoint, computeSinglePartCandidate]);

  useEffect(() => {
    if (!isEnabled) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"]')) return;

      const ctrl = e.ctrlKey || e.metaKey;

      if (e.key === 'Escape') {
        if (activeAnchor) {
          e.preventDefault();
          e.stopPropagation();
          setFirstAnchor(null);
          setSnapPrefs((prev) =>
            prev.forKey === selectionKey ? { ...prev, secondCandidateOffset: 0 } : prev
          );
          return;
        }
        if (pinnedSourcePointId) {
          e.preventDefault();
          e.stopPropagation();
          setSnapPrefs({
            forKey: selectionKey,
            pinnedSourcePointId: null,
            ghostRollDeg: 0,
            ghostFlipAxis: false,
            secondCandidateOffset: 0,
          });
          return;
        }
      }

      if (!hoveredTargetPoint || ctrl || e.altKey) return;

      const key = e.key.toLowerCase();
      if (e.key === 'Tab' || e.code === 'Tab') {
        if (activeAnchor) {
          e.preventDefault();
          e.stopPropagation();
          const delta = e.shiftKey ? -1 : 1;
          setSnapPrefs((prev) => ({
            forKey: selectionKey,
            pinnedSourcePointId: prev.forKey === selectionKey ? prev.pinnedSourcePointId : null,
            ghostRollDeg: prev.forKey === selectionKey ? prev.ghostRollDeg : 0,
            ghostFlipAxis: prev.forKey === selectionKey ? prev.ghostFlipAxis : false,
            secondCandidateOffset:
              (prev.forKey === selectionKey ? prev.secondCandidateOffset : 0) + delta,
          }));
          return;
        }
        if (activeHoverPreview && activeHoverPreview.compat.length > 1) {
          e.preventDefault();
          e.stopPropagation();
          const len = activeHoverPreview.compat.length;
          const nextIdx = (activeHoverPreview.activeIndex + (e.shiftKey ? -1 : 1) + len) % len;
          const nextId = activeHoverPreview.compat[nextIdx].point.id;
          setSnapPrefs((prev) => ({
            forKey: selectionKey,
            pinnedSourcePointId: nextId,
            ghostRollDeg: prev.forKey === selectionKey ? prev.ghostRollDeg : 0,
            ghostFlipAxis: prev.forKey === selectionKey ? prev.ghostFlipAxis : false,
            secondCandidateOffset:
              prev.forKey === selectionKey ? prev.secondCandidateOffset : 0,
          }));
          return;
        }
      }

      if (!activeAnchor && singleSelectedPart) {
        if (key === 'q' || e.code === 'KeyQ' || key === 'e' || e.code === 'KeyE') {
          e.preventDefault();
          e.stopPropagation();
          const step = e.shiftKey ? 15 : 90;
          const deltaDeg = key === 'q' || e.code === 'KeyQ' ? -step : step;
          setSnapPrefs((prev) => ({
            forKey: selectionKey,
            pinnedSourcePointId: prev.forKey === selectionKey ? prev.pinnedSourcePointId : null,
            ghostRollDeg: (prev.forKey === selectionKey ? prev.ghostRollDeg : 0) + deltaDeg,
            ghostFlipAxis: prev.forKey === selectionKey ? prev.ghostFlipAxis : false,
            secondCandidateOffset:
              prev.forKey === selectionKey ? prev.secondCandidateOffset : 0,
          }));
          return;
        }
        if (key === 'f' || e.code === 'KeyF') {
          e.preventDefault();
          e.stopPropagation();
          setSnapPrefs((prev) => ({
            forKey: selectionKey,
            pinnedSourcePointId: prev.forKey === selectionKey ? prev.pinnedSourcePointId : null,
            ghostRollDeg: prev.forKey === selectionKey ? prev.ghostRollDeg : 0,
            ghostFlipAxis: !(prev.forKey === selectionKey ? prev.ghostFlipAxis : false),
            secondCandidateOffset:
              prev.forKey === selectionKey ? prev.secondCandidateOffset : 0,
          }));
          return;
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    isEnabled,
    selectionKey,
    activeAnchor,
    pinnedSourcePointId,
    hoveredTargetPoint,
    activeHoverPreview,
    singleSelectedPart,
  ]);

  const findPointAtScreenPos = useCallback(
    (clientX: number, clientY: number): WorldConnectionPoint | null => {
      if (!targetPart || compatiblePoints.length === 0) return null;
      return pickNearestScreenPoint(
        compatiblePoints,
        clientX,
        clientY,
        TARGET_HIT_RADIUS_PX,
        camera,
        gl,
        (tPt) =>
          Boolean(
            activeAnchor?.targetPartId === tPt.partInstanceId &&
              activeAnchor?.targetPointId === tPt.point.id
          )
      );
    },
    [targetPart, compatiblePoints, gl, camera, activeAnchor]
  );

  const findSourcePointAtScreenPos = useCallback(
    (clientX: number, clientY: number): WorldConnectionPoint | null => {
      if (!canPickSourcePoints) return null;
      return pickNearestScreenPoint(
        sourcePoints,
        clientX,
        clientY,
        SOURCE_HIT_RADIUS_PX,
        camera,
        gl
      );
    },
    [canPickSourcePoints, sourcePoints, camera, gl]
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
          tPt,
          secondCandidateOffset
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
        setSnapPrefs((prev) =>
          prev.forKey === selectionKey ? { ...prev, secondCandidateOffset: 0 } : prev
        );
        setHoveredPointId(null);
        setPinnedTargetId(null);
        return;
      }

      const candidate =
        selectedParts.length === 1
          ? computeSinglePartCandidate(selectedParts[0], tPt).candidate
          : computeGroupFirstSnap(selectedParts, tPt);
      if (!candidate) return;

      pushHistory();
      if (cloneMode) {
        cloneAndSnapCandidate(candidate);
        const clonedKey = useStudioStore.getState().selectedIds.join(',');
        setSnapPrefs((prev) => ({
          forKey: clonedKey,
          pinnedSourcePointId: prev.forKey === selectionKey ? prev.pinnedSourcePointId : null,
          ghostRollDeg: prev.forKey === selectionKey ? prev.ghostRollDeg : 0,
          ghostFlipAxis: prev.forKey === selectionKey ? prev.ghostFlipAxis : false,
          secondCandidateOffset: 0,
        }));
      } else {
        applySnapCandidate(candidate);

        const latest = useStudioStore.getState();
        const nextSelectionKey = latest.selectedIds.join(',');
        setSnapPrefs({
          forKey: nextSelectionKey,
          pinnedSourcePointId: null,
          ghostRollDeg: 0,
          ghostFlipAxis: false,
          secondCandidateOffset: 0,
        });

        const placedPart = latest.parts.find((p) => p.id === candidate.movingPartId);
        if (
          placedPart &&
          (selectedParts.length > 1 ||
            hasNonCollinearAnchorPoints(placedPart, candidate.movingPointId))
        ) {
          setFirstAnchor({
            anchorWorldPos: candidate.targetWorldPos,
            anchorPartId: placedPart.id,
            anchorPointId: candidate.movingPointId,
            targetPartId: candidate.targetPartId,
            targetPointId: candidate.targetPointId,
            selectionKey: nextSelectionKey,
            anchorTransformKey: serializeTransformKey(placedPart),
          });
        }
      }

      setHoveredPointId(null);
      setPinnedTargetId(null);
    },
    [
      selectedParts,
      activeAnchor,
      selectionKey,
      secondCandidateOffset,
      pushHistory,
      rotateSelectionDelta,
      pruneConnections,
      computeSinglePartCandidate,
      applySnapCandidate,
      cloneAndSnapCandidate,
    ]
  );

  useEffect(() => {
    const hasTargetPts = Boolean(targetPart && compatiblePoints.length > 0);
    if (!isEnabled || (!hasTargetPts && !canPickSourcePoints)) return undefined;
    const dom = gl.domElement;

    const onPointerMove = (e: PointerEvent) => {
      const hitTarget = findPointAtScreenPos(e.clientX, e.clientY);
      if (hitTarget && targetPart) {
        setPinnedTargetId(targetPart.id);
        setHoveredPointId(hitTarget.point.id);
        setHoveredSourceState({ forKey: selectionKey, pointId: null });
        return;
      }
      setHoveredPointId(null);

      const hitSrc = findSourcePointAtScreenPos(e.clientX, e.clientY);
      setHoveredSourceState({ forKey: selectionKey, pointId: hitSrc ? hitSrc.point.id : null });
    };

    const onPointerDown = (e: PointerEvent) => {
      pointerDownRef.current = { x: e.clientX, y: e.clientY };
    };

    const onClickCapture = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const down = pointerDownRef.current;
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;

      const hitTarget = findPointAtScreenPos(e.clientX, e.clientY);
      if (hitTarget) {
        e.stopPropagation();
        e.preventDefault();
        handleSnapToPoint(hitTarget, e.shiftKey);
        return;
      }

      const hitSrc = findSourcePointAtScreenPos(e.clientX, e.clientY);
      if (hitSrc) {
        e.stopPropagation();
        e.preventDefault();
        setSnapPrefs((prev) => {
          const curPinned = prev.forKey === selectionKey ? prev.pinnedSourcePointId : null;
          return {
            forKey: selectionKey,
            pinnedSourcePointId: curPinned === hitSrc.point.id ? null : hitSrc.point.id,
            ghostRollDeg: 0,
            ghostFlipAxis: false,
            secondCandidateOffset: 0,
          };
        });
      }
    };

    dom.addEventListener('pointermove', onPointerMove);
    dom.addEventListener('pointerdown', onPointerDown, true);
    dom.addEventListener('click', onClickCapture, true);
    return () => {
      dom.removeEventListener('pointermove', onPointerMove);
      dom.removeEventListener('pointerdown', onPointerDown, true);
      dom.removeEventListener('click', onClickCapture, true);
    };
  }, [
    isEnabled,
    selectionKey,
    targetPart,
    compatiblePoints.length,
    canPickSourcePoints,
    gl,
    findPointAtScreenPos,
    findSourcePointAtScreenPos,
    handleSnapToPoint,
  ]);

  const ghostPoses = useMemo(() => {
    if (selectedParts.length === 0 || !hoveredTargetPoint) return [];

    if (activeAnchor) {
      const second = computeGroupSecondSnap(
        selectedParts,
        activeAnchor.anchorWorldPos,
        activeAnchor.anchorPartId,
        activeAnchor.anchorPointId,
        hoveredTargetPoint,
        secondCandidateOffset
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
        ? activeHoverPreview?.candidate ?? null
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
  }, [selectedParts, hoveredTargetPoint, activeAnchor, secondCandidateOffset, activeHoverPreview]);

  if (!isEnabled || selectedParts.length === 0) return null;

  const isHoveringSelectedPart = Boolean(singleSelectedPart && hoveredId === singleSelectedPart.id);

  return (
    <group>
      {/* Clickable emerald source connection dots on the selected single part */}
      {singleSelectedPart &&
        sourcePoints.map((sPt) => {
          const isPinned = pinnedSourcePointId === sPt.point.id;
          if (!isHoveringSelectedPart && !isPinned) return null;
          const isHovered = hoveredSourcePointId === sPt.point.id;
          const pos: Vec3 = [sPt.worldPos.x, sPt.worldPos.y, sPt.worldPos.z];
          return (
            <group key={`src-${sPt.point.id}`} position={pos}>
              <mesh renderOrder={isPinned ? 1001 : 998}>
                <sphereGeometry args={[isPinned ? 0.16 : isHovered ? 0.15 : 0.11, 16, 14]} />
                <meshBasicMaterial
                  color={isPinned ? '#22c55e' : isHovered ? '#34d399' : '#10b981'}
                  transparent
                  opacity={isPinned || isHovered ? 0.96 : 0.65}
                  depthTest={false}
                />
              </mesh>
              {isPinned && !hoveredTargetPoint && (
                <Html center distanceFactor={8} zIndexRange={[10, 0]} style={{ pointerEvents: 'none' }}>
                  <div className="px-1.5 py-0.5 rounded bg-emerald-700/95 border border-emerald-400/60 text-white text-[10px] font-semibold shadow whitespace-nowrap -translate-y-4">
                    Ancoră activă (Esc anulează)
                  </div>
                </Html>
              )}
            </group>
          );
        })}

      {/* First-anchor marker when aligning the 2nd point of a multi-hole part or group */}
      {activeAnchor && (
        <group position={activeAnchor.anchorWorldPos}>
          <mesh renderOrder={1001}>
            <sphereGeometry args={[0.18, 20, 16]} />
            <meshBasicMaterial color="#22c55e" depthTest={false} />
          </mesh>
          <Html center position={[0, 0.45, 0]} style={{ pointerEvents: 'none' }}>
            <div className="px-2 py-0.5 rounded bg-emerald-950/90 border border-emerald-500/60 text-emerald-200 text-[10px] font-medium whitespace-nowrap shadow">
              Ancoră 1/2 fixată — click al 2-lea punct (Esc pt. gata)
            </div>
          </Html>
        </group>
      )}

      {/* Hovered part: points that do not fit the selected part (greyed, not clickable) */}
      {targetPart &&
        targetAllPoints
          .filter((tPt) => !compatiblePointIds.has(tPt.point.id))
          .map((tPt) => (
            <mesh
              key={`inc-${tPt.point.id}`}
              position={[tPt.worldPos.x, tPt.worldPos.y, tPt.worldPos.z]}
              renderOrder={997}
            >
              <sphereGeometry args={[0.09, 14, 12]} />
              <meshBasicMaterial color="#9ca3af" transparent opacity={0.55} depthTest={false} />
            </mesh>
          ))}
      {targetPart && compatiblePoints.length === 0 && targetAllPoints.length > 0 && (
        <Html
          center
          position={[targetAllPoints[0].worldPos.x, targetAllPoints[0].worldPos.y + 0.6, targetAllPoints[0].worldPos.z]}
          zIndexRange={[10, 0]}
          style={{ pointerEvents: 'none' }}
        >
          <div className="px-2 py-0.5 rounded bg-neutral-900/90 border border-neutral-600 text-neutral-200 text-[10px] whitespace-nowrap shadow">
            Niciun punct al acestei piese nu se potrivește cu piesa selectată
          </div>
        </Html>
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

      {/* Dashed link from active source hole on the real part to hovered target pin + HUD pill */}
      {hoveredTargetPoint && activeHoverPreview?.activeSourcePt && activeHoverPreview.candidate && (
        <>
          <mesh position={activeHoverPreview.activeSourcePt.worldPos} renderOrder={1001}>
            <sphereGeometry args={[0.16, 16, 16]} />
            <meshBasicMaterial color="#22c55e" depthTest={false} />
          </mesh>
          <Line
            points={[
              [
                activeHoverPreview.activeSourcePt.worldPos.x,
                activeHoverPreview.activeSourcePt.worldPos.y,
                activeHoverPreview.activeSourcePt.worldPos.z,
              ],
              [hoveredTargetPoint.worldPos.x, hoveredTargetPoint.worldPos.y, hoveredTargetPoint.worldPos.z],
            ]}
            color="#34d399"
            lineWidth={2}
            dashed
            dashSize={0.22}
            gapSize={0.14}
            depthTest={false}
          />
          <Html
            position={hoveredTargetPoint.worldPos}
            center
            zIndexRange={[10, 0]}
            style={{ pointerEvents: 'none' }}
          >
            <div className="px-2 py-0.5 rounded bg-neutral-900/95 border border-emerald-500/60 text-neutral-100 text-[10px] font-medium whitespace-nowrap shadow-lg -translate-y-7">
              <span className="text-emerald-300 font-semibold">
                Gaura {activeHoverPreview.activeIndex + 1}/{activeHoverPreview.compat.length}
              </span>
              {' • '}Tab: altă gaură • Q/E: rotește 90° • F: întoarce • Click: plasează (Shift: clonă)
            </div>
          </Html>
        </>
      )}

      {hoveredTargetPoint && activeAnchor && (
        <Html
          position={hoveredTargetPoint.worldPos}
          center
          zIndexRange={[10, 0]}
          style={{ pointerEvents: 'none' }}
        >
          <div className="px-2 py-0.5 rounded bg-neutral-900/95 border border-emerald-500/60 text-neutral-100 text-[10px] font-medium whitespace-nowrap shadow-lg -translate-y-7">
            <span className="text-emerald-300 font-semibold">Punct 2/2</span>
            {' • '}Tab: altă gaură • Click: aliniază • Esc: gata
          </div>
        </Html>
      )}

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
