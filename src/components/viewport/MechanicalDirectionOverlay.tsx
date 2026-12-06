import React, { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { useFrame, useThree, type ThreeEvent } from '@react-three/fiber';
import type { PartInstance } from '../../core/types';
import { getPartDefinition } from '../../parts/library';
import { getPartWorldBounds } from '../../parts/partBounds';
import type { MotionLimits } from '../../simulation/collision';
import {
  computePartDirectionCues,
  type DirectionArrowCue,
} from '../../simulation/directionArrowsMath';
import { getAssemblyModes, pickModeForPart } from '../../simulation/kinematicSolver';
import { getLivePreviewPose } from '../../simulation/livePreviewBridge';
import { getPreviewModeLimits } from '../../simulation/previewSession';
import { useStudioStore } from '../../store/useStudioStore';
import { beginPreviewPartDrag } from './previewDrag';

interface MechanicalDirectionOverlayProps {
  onKinematicDragStart?: (label: string) => void;
  onKinematicDragEnd?: () => void;
}

const COLOR_ROTATE = '#38bdf8';
const COLOR_TRANSLATE = '#34d399';
const COLOR_GEARBOX_SLIDE = '#fbbf24';
const COLOR_BLOCKED = '#64748b';
const UP_Y = new THREE.Vector3(0, 1, 0);

interface CueRenderResources {
  cue: DirectionArrowCue;
  activeColor: string;
  shaftGeoms: Array<{ geometry: THREE.BufferGeometry; pos?: [number, number, number]; quat?: THREE.Quaternion }>;
  posHeadGeom: THREE.BufferGeometry;
  posHeadPos: [number, number, number];
  posHeadQuat: THREE.Quaternion;
  negHeadGeom: THREE.BufferGeometry;
  negHeadPos: [number, number, number];
  negHeadQuat: THREE.Quaternion;
  extras: Array<{ geometry: THREE.BufferGeometry; pos: [number, number, number]; quat?: THREE.Quaternion }>;
  posMat: THREE.MeshBasicMaterial;
  negMat: THREE.MeshBasicMaterial;
  shaftMat: THREE.MeshBasicMaterial;
  extraMat: THREE.MeshBasicMaterial;
  limits: MotionLimits | null;
}

function makeArcTube(
  center: THREE.Vector3,
  radial: THREE.Vector3,
  tangentPos: THREE.Vector3,
  radius: number,
  startTheta: number,
  endTheta: number,
  tubeRadius: number,
): THREE.TubeGeometry {
  const pts: THREE.Vector3[] = [];
  const segs = 24;
  for (let i = 0; i <= segs; i++) {
    const theta = startTheta + ((endTheta - startTheta) * i) / segs;
    const p = center
      .clone()
      .addScaledVector(radial, Math.cos(theta) * radius)
      .addScaledVector(tangentPos, Math.sin(theta) * radius);
    pts.push(p);
  }
  const curve = new THREE.CatmullRomCurve3(pts);
  return new THREE.TubeGeometry(curve, segs, tubeRadius, 10, false);
}

function buildCueResources(
  cue: DirectionArrowCue,
  limits: MotionLimits | null,
): CueRenderResources {
  const center = new THREE.Vector3(...cue.localCenter);
  const axis = new THREE.Vector3(...cue.localAxis).normalize();
  const radial = new THREE.Vector3(...cue.localRadial).normalize();
  const tangentPos = new THREE.Vector3(...cue.localTangentPos).normalize();
  const anchor = new THREE.Vector3(...cue.localAnchor);

  const activeColor = cue.isSlidingGearbox
    ? COLOR_GEARBOX_SLIDE
    : cue.kind === 'translate'
      ? COLOR_TRANSLATE
      : COLOR_ROTATE;

  const makeMat = (color: string, opacity: number) =>
    new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity,
      depthTest: false,
      depthWrite: false,
    });

  const posMat = makeMat(cue.canMovePos ? activeColor : COLOR_BLOCKED, cue.canMovePos ? 0.96 : 0.42);
  const negMat = makeMat(cue.canMoveNeg ? activeColor : COLOR_BLOCKED, cue.canMoveNeg ? 0.96 : 0.42);
  const shaftMat = makeMat(activeColor, 0.85);
  const extraMat = makeMat(activeColor, 0.55);

  const shaftGeoms: CueRenderResources['shaftGeoms'] = [];
  const extras: CueRenderResources['extras'] = [];

  if (cue.kind === 'translate') {
    const shaftLen = Math.max(0.25, 2 * cue.halfLength - 0.55);
    const cyl = new THREE.CylinderGeometry(0.07, 0.07, shaftLen, 12);
    const axisQuat = new THREE.Quaternion().setFromUnitVectors(UP_Y, axis);
    shaftGeoms.push({ geometry: cyl, pos: [anchor.x, anchor.y, anchor.z], quat: axisQuat });

    const posHeadPosVec = anchor.clone().addScaledVector(axis, cue.halfLength);
    const negHeadPosVec = anchor.clone().addScaledVector(axis, -cue.halfLength);
    const posHeadQuat = new THREE.Quaternion().setFromUnitVectors(UP_Y, axis);
    const negHeadQuat = new THREE.Quaternion().setFromUnitVectors(UP_Y, axis.clone().negate());

    return {
      cue,
      activeColor,
      shaftGeoms,
      posHeadGeom: new THREE.ConeGeometry(0.21, 0.54, 16),
      posHeadPos: [posHeadPosVec.x, posHeadPosVec.y, posHeadPosVec.z],
      posHeadQuat,
      negHeadGeom: new THREE.ConeGeometry(0.21, 0.54, 16),
      negHeadPos: [negHeadPosVec.x, negHeadPosVec.y, negHeadPosVec.z],
      negHeadQuat,
      extras,
      posMat,
      negMat,
      shaftMat,
      extraMat,
      limits,
    };
  }

  if (cue.kind === 'rotate-arc') {
    const arcTube = makeArcTube(
      center,
      radial,
      tangentPos,
      cue.radius,
      -cue.arcHalfAngle,
      cue.arcHalfAngle,
      0.075,
    );
    shaftGeoms.push({ geometry: arcTube });

    const posEnd = center
      .clone()
      .addScaledVector(radial, Math.cos(cue.arcHalfAngle) * cue.radius)
      .addScaledVector(tangentPos, Math.sin(cue.arcHalfAngle) * cue.radius);
    const posTangent = radial
      .clone()
      .multiplyScalar(-Math.sin(cue.arcHalfAngle))
      .addScaledVector(tangentPos, Math.cos(cue.arcHalfAngle))
      .normalize();

    const negEnd = center
      .clone()
      .addScaledVector(radial, Math.cos(-cue.arcHalfAngle) * cue.radius)
      .addScaledVector(tangentPos, Math.sin(-cue.arcHalfAngle) * cue.radius);
    const negTangent = radial
      .clone()
      .multiplyScalar(-Math.sin(cue.arcHalfAngle))
      .addScaledVector(tangentPos, -Math.cos(cue.arcHalfAngle))
      .normalize();

    const axisPin = new THREE.CylinderGeometry(0.035, 0.035, 1.8, 10);
    const axisQuat = new THREE.Quaternion().setFromUnitVectors(UP_Y, axis);
    extras.push({ geometry: axisPin, pos: [center.x, center.y, center.z], quat: axisQuat });
    extras.push({
      geometry: new THREE.SphereGeometry(0.11, 12, 12),
      pos: [anchor.x, anchor.y, anchor.z],
    });

    return {
      cue,
      activeColor,
      shaftGeoms,
      posHeadGeom: new THREE.ConeGeometry(0.2, 0.52, 16),
      posHeadPos: [posEnd.x, posEnd.y, posEnd.z],
      posHeadQuat: new THREE.Quaternion().setFromUnitVectors(UP_Y, posTangent),
      negHeadGeom: new THREE.ConeGeometry(0.2, 0.52, 16),
      negHeadPos: [negEnd.x, negEnd.y, negEnd.z],
      negHeadQuat: new THREE.Quaternion().setFromUnitVectors(UP_Y, negTangent),
      extras,
      posMat,
      negMat,
      shaftMat,
      extraMat,
      limits,
    };
  }

  // 'rotate-ring': two 135° arcs on opposite sides showing + and - spin around axis
  const ringSpan = Math.PI * 0.375;
  const posArc = makeArcTube(center, radial, tangentPos, cue.radius, -ringSpan, ringSpan, 0.07);
  const negArc = makeArcTube(
    center,
    radial,
    tangentPos,
    cue.radius,
    Math.PI - ringSpan,
    Math.PI + ringSpan,
    0.07,
  );
  shaftGeoms.push({ geometry: posArc }, { geometry: negArc });

  const posEnd = center
    .clone()
    .addScaledVector(radial, Math.cos(ringSpan) * cue.radius)
    .addScaledVector(tangentPos, Math.sin(ringSpan) * cue.radius);
  const posTangent = radial
    .clone()
    .multiplyScalar(-Math.sin(ringSpan))
    .addScaledVector(tangentPos, Math.cos(ringSpan))
    .normalize();

  const negTheta = Math.PI - ringSpan;
  const negEnd = center
    .clone()
    .addScaledVector(radial, Math.cos(negTheta) * cue.radius)
    .addScaledVector(tangentPos, Math.sin(negTheta) * cue.radius);
  // Reverse tangent along the opposite arc to point in the -theta direction
  const negTangent = radial
    .clone()
    .multiplyScalar(Math.sin(negTheta))
    .addScaledVector(tangentPos, -Math.cos(negTheta))
    .normalize();

  const axisPin = new THREE.CylinderGeometry(0.035, 0.035, 1.8, 10);
  const axisQuat = new THREE.Quaternion().setFromUnitVectors(UP_Y, axis);
  extras.push({ geometry: axisPin, pos: [center.x, center.y, center.z], quat: axisQuat });

  return {
    cue,
    activeColor,
    shaftGeoms,
    posHeadGeom: new THREE.ConeGeometry(0.19, 0.5, 16),
    posHeadPos: [posEnd.x, posEnd.y, posEnd.z],
    posHeadQuat: new THREE.Quaternion().setFromUnitVectors(UP_Y, posTangent),
    negHeadGeom: new THREE.ConeGeometry(0.19, 0.5, 16),
    negHeadPos: [negEnd.x, negEnd.y, negEnd.z],
    negHeadQuat: new THREE.Quaternion().setFromUnitVectors(UP_Y, negTangent),
    extras,
    posMat,
    negMat,
    shaftMat,
    extraMat,
    limits,
  };
}

export const MechanicalDirectionOverlay: React.FC<MechanicalDirectionOverlayProps> = ({
  onKinematicDragStart,
  onKinematicDragEnd,
}) => {
  const editorMode = useStudioStore((s) => s.editorMode);
  const previewSession = useStudioStore((s) => s.previewSession);
  const previewSelectedPart = useStudioStore((s) => s.previewSelectedPart);
  const isolatedAssemblyId = useStudioStore((s) => s.isolatedAssemblyId);
  const { camera, size } = useThree();

  const partGroupRef = useRef<THREE.Group>(null);

  const resolved = useMemo<{
    targetPart: PartInstance;
    cues: DirectionArrowCue[];
    limitsByModeId: Map<string, MotionLimits | null>;
  } | null>(() => {
    if (editorMode !== 'preview' || !previewSession) return null;

    const restById = new Map(previewSession.restParts.map((p) => [p.id, p]));
    let targetPart: PartInstance | undefined;
    let localHitOffset = previewSelectedPart?.localHitOffset ?? null;

    if (previewSelectedPart) {
      targetPart = restById.get(previewSelectedPart.partId);
    }

    if (!targetPart && isolatedAssemblyId) {
      const asm = previewSession.analysis.assemblies.find((a) => a.id === isolatedAssemblyId);
      const firstMode = asm ? getAssemblyModes(asm)[0] : undefined;
      const fallbackId = firstMode?.driverPartId ?? firstMode?.members[0]?.partId;
      if (fallbackId) {
        targetPart = restById.get(fallbackId);
        localHitOffset = null;
      }
    }

    if (!targetPart) return null;

    const assembly = previewSession.analysis.assemblyByPartId.get(targetPart.id);
    const picked = assembly ? pickModeForPart(assembly, targetPart.id) : null;
    const selectors = previewSession.analysis.gearboxSelectors ?? [];
    const matchedSelector =
      selectors.find(
        (sel) =>
          sel.ringPartId === targetPart.id ||
          Boolean(sel.catchCluster?.partIds.includes(targetPart.id)),
      ) ?? null;
    const isSlidingPart = previewSession.gearboxBaseX[targetPart.id] !== undefined;

    if (!picked && !matchedSelector?.catchCluster?.modeId && !isSlidingPart) return null;

    const limitsByModeId = new Map<string, MotionLimits | null>();
    if (matchedSelector?.catchCluster?.modeId) {
      const modeId = matchedSelector.catchCluster.modeId;
      limitsByModeId.set(
        modeId,
        previewSession.modeLimits.get(modeId) ?? getPreviewModeLimits(previewSession, modeId),
      );
    }
    if (picked) {
      const modeId = picked.mode.id;
      limitsByModeId.set(
        modeId,
        previewSession.modeLimits.get(modeId) ?? getPreviewModeLimits(previewSession, modeId),
      );
    }

    const bounds = getPartWorldBounds(targetPart, getPartDefinition(targetPart.partId));
    const partRadius =
      Math.hypot(
        bounds.max.x - bounds.min.x,
        bounds.max.y - bounds.min.y,
        bounds.max.z - bounds.min.z,
      ) * 0.5;
    const primaryModeId = matchedSelector?.catchCluster?.modeId ?? picked?.mode.id;
    const state = useStudioStore.getState();

    const cues = computePartDirectionCues({
      restPart: targetPart,
      localHitOffset,
      partRadius,
      picked,
      matchedSelector,
      isSlidingPart,
      modeValue: primaryModeId ? (state.previewModeValues[primaryModeId] ?? 0) : 0,
      limits: primaryModeId ? (limitsByModeId.get(primaryModeId) ?? null) : null,
    });

    if (cues.length === 0) return null;
    return { targetPart, cues, limitsByModeId };
  }, [editorMode, previewSession, previewSelectedPart, isolatedAssemblyId]);

  const resources = useMemo<CueRenderResources[]>(() => {
    if (!resolved) return [];
    return resolved.cues.map((cue) =>
      buildCueResources(cue, resolved.limitsByModeId.get(cue.modeId) ?? null),
    );
  }, [resolved]);

  useEffect(() => {
    return () => {
      for (const r of resources) {
        for (const s of r.shaftGeoms) s.geometry.dispose();
        for (const ex of r.extras) ex.geometry.dispose();
        r.posHeadGeom.dispose();
        r.negHeadGeom.dispose();
        r.posMat.dispose();
        r.negMat.dispose();
        r.shaftMat.dispose();
        r.extraMat.dispose();
      }
    };
  }, [resources]);

  useFrame(() => {
    const grp = partGroupRef.current;
    if (!grp || !resolved) return;
    const { targetPart } = resolved;
    const live = getLivePreviewPose(targetPart.id);
    const pos = live?.position ?? targetPart.position;
    const quat = live?.quaternion ?? targetPart.quaternion;
    grp.position.set(pos[0], pos[1], pos[2]);
    grp.quaternion.set(quat[0], quat[1], quat[2], quat[3]);

    const state = useStudioStore.getState();
    for (const r of resources) {
      let canPos = true;
      let canNeg = true;
      if (r.cue.isSlidingGearbox) {
        canNeg = state.gearboxSlideX > 0.02;
        canPos = state.gearboxSlideX < 1.98;
      } else {
        const val = state.previewModeValues[r.cue.modeId] ?? 0;
        if (r.limits) {
          canPos = !(r.limits.boundedPos && val >= r.limits.maxRad - 0.02);
          canNeg = !(r.limits.boundedNeg && val <= r.limits.minRad + 0.02);
        }
      }
      r.posMat.color.set(canPos ? r.activeColor : COLOR_BLOCKED);
      r.posMat.opacity = canPos ? 0.96 : 0.42;
      r.negMat.color.set(canNeg ? r.activeColor : COLOR_BLOCKED);
      r.negMat.opacity = canNeg ? 0.96 : 0.42;
    }
  });

  if (!resolved || resources.length === 0) return null;

  const { targetPart } = resolved;
  const liveInit = getLivePreviewPose(targetPart.id);
  const initPos = liveInit?.position ?? targetPart.position;
  const initQuat = liveInit?.quaternion ?? targetPart.quaternion;

  const handleCuePointerDown = (e: ThreeEvent<PointerEvent>) => {
    if (e.button !== 0) return;
    beginPreviewPartDrag({
      inst: targetPart,
      e,
      camera,
      size,
      onKinematicDragStart,
      onKinematicDragEnd,
    });
  };

  const handleCuePointerOver = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    document.body.style.cursor = 'grab';
  };

  const handleCuePointerOut = () => {
    if (document.body.style.cursor === 'grab') {
      document.body.style.cursor = 'auto';
    }
  };

  return (
    <group
      ref={partGroupRef}
      name="mechanical-direction-overlay"
      position={initPos}
      quaternion={initQuat}
    >
      {resources.map((r, idx) => (
        <group key={`${r.cue.modeId}-${idx}`}>
          {r.shaftGeoms.map((s, si) => (
            <mesh
              key={`shaft-${si}`}
              geometry={s.geometry}
              material={r.shaftMat}
              position={s.pos}
              quaternion={s.quat}
              renderOrder={1010}
              onPointerDown={handleCuePointerDown}
              onPointerOver={handleCuePointerOver}
              onPointerOut={handleCuePointerOut}
            />
          ))}
          <mesh
            geometry={r.posHeadGeom}
            material={r.posMat}
            position={r.posHeadPos}
            quaternion={r.posHeadQuat}
            renderOrder={1011}
            onPointerDown={handleCuePointerDown}
            onPointerOver={handleCuePointerOver}
            onPointerOut={handleCuePointerOut}
          />
          <mesh
            geometry={r.negHeadGeom}
            material={r.negMat}
            position={r.negHeadPos}
            quaternion={r.negHeadQuat}
            renderOrder={1011}
            onPointerDown={handleCuePointerDown}
            onPointerOver={handleCuePointerOver}
            onPointerOut={handleCuePointerOut}
          />
          {r.extras.map((ex, ei) => (
            <mesh
              key={`extra-${ei}`}
              geometry={ex.geometry}
              material={r.extraMat}
              position={ex.pos}
              quaternion={ex.quat}
              renderOrder={1009}
            />
          ))}
        </group>
      ))}
    </group>
  );
};
