import * as THREE from 'three';
import type { ThreeEvent } from '@react-three/fiber';
import type { PartInstance, Vec3 } from '../../core/types';
import { useStudioStore } from '../../store/useStudioStore';
import { pickModeForPart } from '../../simulation/kinematicSolver';
import { getLivePreviewPose } from '../../simulation/livePreviewBridge';
import { computeScreenDragDelta } from '../../simulation/previewDragMath';

interface BeginPreviewPartDragParams {
  inst: PartInstance;
  e: ThreeEvent<PointerEvent>;
  camera: THREE.Camera;
  size: { width: number; height: number };
  onKinematicDragStart?: (label: string) => void;
  onKinematicDragEnd?: () => void;
}

function computeLocalHitOffset(
  inst: PartInstance,
  hitWorld: Vec3 | undefined,
): Vec3 | null {
  if (!hitWorld) return null;
  const live = getLivePreviewPose(inst.id);
  const pos = live?.position ?? inst.position;
  const quat = live?.quaternion ?? inst.quaternion;
  const invQuat = new THREE.Quaternion(quat[0], quat[1], quat[2], quat[3]).invert();
  const local = new THREE.Vector3(
    hitWorld[0] - pos[0],
    hitWorld[1] - pos[1],
    hitWorld[2] - pos[2],
  ).applyQuaternion(invQuat);
  return [local.x, local.y, local.z];
}

export function isMovablePreviewPart(
  state: ReturnType<typeof useStudioStore.getState>,
  partId: string,
): boolean {
  const session = state.previewSession;
  if (!session) return false;
  if (session.gearboxBaseX[partId] !== undefined) return true;
  const selectors = session.analysis.gearboxSelectors ?? [];
  if (
    selectors.some(
      (sel) =>
        Boolean(sel.catchCluster?.modeId) &&
        (sel.ringPartId === partId || Boolean(sel.catchCluster?.partIds.includes(partId))),
    )
  ) {
    return true;
  }
  const assembly = session.analysis.assemblyByPartId.get(partId);
  return Boolean(assembly && pickModeForPart(assembly, partId));
}

/**
 * Starts a pointer-tracked kinematic drag on a part in Preview mode, handling gearbox
 * selector catches, sliding gearbox shafts, and 3D camera-projected mechanism dragging.
 */
export function beginPreviewPartDrag({
  inst,
  e,
  camera,
  size,
  onKinematicDragStart,
  onKinematicDragEnd,
}: BeginPreviewPartDragParams): void {
  const state = useStudioStore.getState();
  const selectors = state.previewSession?.analysis.gearboxSelectors ?? [];
  const matchedSel = selectors.find(
    (sel) => sel.ringPartId === inst.id || Boolean(sel.catchCluster?.partIds.includes(inst.id)),
  );
  const hitPt: Vec3 | undefined = e.point ? [e.point.x, e.point.y, e.point.z] : undefined;
  if (matchedSel?.catchCluster?.modeId) {
    useStudioStore.getState().setPreviewSelectedPart({
      partId: inst.id,
      localHitOffset: computeLocalHitOffset(inst, hitPt),
    });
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
      livePos[2] + matchedSel.slideAxis[2],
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

  useStudioStore.getState().setPreviewSelectedPart({
    partId: inst.id,
    localHitOffset: computeLocalHitOffset(inst, hitPt),
  });

  const activePointerId = e.nativeEvent.pointerId;
  e.stopPropagation();
  const startX = e.nativeEvent.clientX;
  const startY = e.nativeEvent.clientY;
  const startValue = picked ? (state.previewModeValues[picked.mode.id] ?? 0) : 0;
  const startSlideX = state.gearboxSlideX;

  // Project the +X shaft axis onto screen space for sliding gearbox shaft gestures
  const livePos = getLivePreviewPose(inst.id)?.position ?? inst.position;
  const hitWorld: Vec3 = e.point ? [e.point.x, e.point.y, e.point.z] : livePos;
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
      let delta: number;
      if (isSlidingPart) {
        const perp = dx * -uy + dy * ux;
        delta = (perp * 0.015) / picked.ratio;
      } else {
        delta = computeScreenDragDelta({
          kind: picked.member.mode,
          pivot: picked.member.pivot,
          axis: picked.member.axis,
          ratio: picked.ratio,
          hitWorld,
          camera,
          viewportWidth: size.width,
          viewportHeight: size.height,
          dxPx: dx,
          dyPx: dy,
        }).delta;
      }
      useStudioStore.getState().setPreviewModeValue(picked.mode.id, startValue + delta);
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
}
