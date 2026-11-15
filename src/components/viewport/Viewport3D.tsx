import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import {
  ContactShadows,
  Environment,
  GizmoHelper,
  GizmoViewport,
  Grid,
  Html,
  Lightformer,
  Line,
  OrbitControls,
} from '@react-three/drei';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { useStudioStore } from '../../store/useStudioStore';
import { getPartDefinition } from '../../parts/library';
import { getPartWorldBounds } from '../../parts/partBounds';
import { PartMesh } from './PartMesh';
import { InstancedPartsGroup } from './InstancedPartsGroup';
import { TransformGizmo } from './TransformGizmo';
import { ConnectorOverlay } from './ConnectorOverlay';
import { SnapOverlay } from './SnapOverlay';
import { HoverSnapPointsOverlay } from './HoverSnapPointsOverlay';
import { ConnectToolOverlay } from './ConnectToolOverlay';
import { CollisionXRayOverlay } from './CollisionXRayOverlay';
import { MarqueeSelectionController, type MarqueeRect } from './MarqueeSelectionController';
import { BuildStepsBar } from './BuildStepsBar';

let activeViewportCamera: THREE.Camera | null = null;
export function getViewportCamera(): THREE.Camera | null {
  return activeViewportCamera;
}

const CameraController: React.FC<{
  orbitRef: React.RefObject<OrbitControlsImpl | null>;
}> = ({ orbitRef }) => {
  const { camera } = useThree();
  const cameraCommand = useStudioStore((s) => s.cameraCommand);

  useEffect(() => {
    activeViewportCamera = camera;
    return () => {
      if (activeViewportCamera === camera) activeViewportCamera = null;
    };
  }, [camera]);

  useEffect(() => {
    if (!cameraCommand || !orbitRef.current) return;
    const controls = orbitRef.current;
    const state = useStudioStore.getState();

    const computeBounds = (targetParts: typeof state.parts) => {
      if (targetParts.length === 0) {
        return { center: new THREE.Vector3(0, 0.5, 0), radius: 5 };
      }
      const box = new THREE.Box3();
      for (const p of targetParts) {
        const bounds = getPartWorldBounds(p, getPartDefinition(p.partId));
        box.expandByPoint(bounds.min);
        box.expandByPoint(bounds.max);
      }
      const center = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());
      const radius = Math.max(size.length() * 0.6, 3.5);
      return { center, radius };
    };

    const preset = cameraCommand.preset;
    let target = new THREE.Vector3(0, 0.5, 0);
    let dist = 11;

    if (preset === 'fit_selection' && state.selectedIds.length > 0) {
      const selParts = state.parts.filter((p) => state.selectedIds.includes(p.id));
      const b = computeBounds(selParts);
      target = b.center;
      dist = b.radius * 1.8;
      const dir = camera.position.clone().sub(controls.target).normalize();
      if (dir.lengthSq() < 0.01) dir.set(1, 0.7, 1).normalize();
      camera.position.copy(target).addScaledVector(dir, dist);
    } else if (preset === 'fit_model') {
      const b = computeBounds(state.parts);
      target = b.center;
      dist = b.radius * 1.8;
      const dir = camera.position.clone().sub(controls.target).normalize();
      if (dir.lengthSq() < 0.01) dir.set(1, 0.7, 1).normalize();
      camera.position.copy(target).addScaledVector(dir, dist);
    } else {
      const b = computeBounds(state.parts);
      target = b.center;
      dist = Math.max(b.radius * 1.9, 10);

      switch (preset) {
        case 'front':
          camera.position.set(target.x, target.y, target.z + dist);
          break;
        case 'side':
          camera.position.set(target.x + dist, target.y, target.z);
          break;
        case 'top':
          camera.position.set(target.x, target.y + dist, target.z + 0.01);
          break;
        case 'iso':
        case 'reset':
        default:
          camera.position.set(target.x + dist * 0.65, target.y + dist * 0.5, target.z + dist * 0.75);
          break;
      }
    }

    controls.target.copy(target);
    controls.update();
  }, [cameraCommand, camera, orbitRef]);

  return null;
};

const MeasureOverlay: React.FC = () => {
  const measurePoints = useStudioStore((s) => s.measurePoints);
  if (measurePoints.length === 0) return null;

  const p1 = measurePoints[0];
  const p2 = measurePoints[1];

  let distance = 0;
  let mid: [number, number, number] = p1;
  if (p2) {
    const v1 = new THREE.Vector3(...p1);
    const v2 = new THREE.Vector3(...p2);
    distance = v1.distanceTo(v2);
    const m = v1.add(v2).multiplyScalar(0.5);
    mid = [m.x, m.y, m.z];
  }

  return (
    <group>
      <mesh position={p1}>
        <sphereGeometry args={[0.1, 20, 20]} />
        <meshBasicMaterial color="#f59e0b" />
      </mesh>
      {p2 && (
        <>
          <mesh position={p2}>
            <sphereGeometry args={[0.1, 20, 20]} />
            <meshBasicMaterial color="#f59e0b" />
          </mesh>
          <Line points={[p1, p2]} color="#f59e0b" lineWidth={2} />
          <Html position={mid} center>
            <div className="px-2 py-0.5 rounded bg-neutral-900/90 border border-amber-500/60 text-amber-300 text-xs font-mono whitespace-nowrap shadow">
              {distance.toFixed(2)} M ({(distance * 8).toFixed(1)} mm)
            </div>
          </Html>
        </>
      )}
    </group>
  );
};

function MotorSimulationTicker() {
  useFrame((_, delta) => {
    const state = useStudioStore.getState();
    if (state.editorMode === 'preview' && state.motorPlaying) {
      state.stepMotors(Math.min(delta, 0.05));
    }
  });
  return null;
}

export const Viewport3D: React.FC = () => {
  const parts = useStudioStore((s) => s.parts);
  const editorMode = useStudioStore((s) => s.editorMode);
  const isolatedAssemblyId = useStudioStore((s) => s.isolatedAssemblyId);
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const hoveredId = useStudioStore((s) => s.hoveredId);
  const hiddenPartIds = useStudioStore((s) => s.hiddenPartIds);
  const viewportTheme = useStudioStore((s) => s.viewportTheme);
  const renderStyle = useStudioStore((s) => s.renderStyle);
  const buildStepLimit = useStudioStore((s) => s.buildStepLimit);
  const modelLoadingProgress = useStudioStore((s) => s.modelLoadingProgress);
  const clearSelection = useStudioStore((s) => s.clearSelection);
  const orbitRef = useRef<OrbitControlsImpl | null>(null);
  const isGizmoDraggingRef = useRef(false);
  const isMarqueeDraggingRef = useRef(false);
  const [marqueeRect, setMarqueeRect] = useState<MarqueeRect | null>(null);
  const [activeMechanismLabel, setActiveMechanismLabel] = useState<string | null>(null);

  const isLight = viewportTheme === 'light';
  const bgColor = isLight ? '#eef2f6' : '#181b20';

  // The analysis belongs to the preview session, so it always describes the rest pose
  const mechanismAnalysis = useStudioStore((s) => s.previewSession?.analysis ?? null);
  const syncPreviewSession = useStudioStore((s) => s.syncPreviewSession);
  useEffect(() => {
    if (editorMode === 'preview') syncPreviewSession();
  }, [editorMode, parts.length, syncPreviewSession]);

  const { instancedParts, interactiveParts } = useMemo(() => {
    const stepParts = buildStepLimit !== null ? parts.slice(0, buildStepLimit) : parts;
    const hiddenSet = new Set(hiddenPartIds);
    const visibleParts = hiddenSet.size > 0 ? stepParts.filter((p) => !hiddenSet.has(p.id)) : stepParts;
    if (editorMode === 'preview') {
      if (isolatedAssemblyId && mechanismAnalysis) {
        const asm = mechanismAnalysis.assemblies.find((a) => a.id === isolatedAssemblyId);
        if (asm) {
          const isoSet = new Set(asm.partIds);
          return {
            instancedParts: visibleParts.filter((p) => isoSet.has(p.id)),
            interactiveParts: [] as typeof parts,
          };
        }
      }
      return { instancedParts: visibleParts, interactiveParts: [] as typeof parts };
    }
    const activeSet = new Set(selectedIds);
    if (hoveredId) activeSet.add(hoveredId);
    const instanced: typeof parts = [];
    const interactive: typeof parts = [];
    for (const p of visibleParts) {
      if (activeSet.has(p.id)) interactive.push(p);
      else instanced.push(p);
    }
    return { instancedParts: instanced, interactiveParts: interactive };
  }, [parts, buildStepLimit, hiddenPartIds, selectedIds, hoveredId, editorMode, isolatedAssemblyId, mechanismAnalysis]);

  const groundY = useMemo(() => {
    if (parts.length === 0) return 0;
    let minY = Infinity;
    for (const p of parts) {
      const bottom = getPartWorldBounds(p, getPartDefinition(p.partId)).min.y;
      if (bottom < minY) minY = bottom;
    }
    return Number.isFinite(minY) ? minY : 0;
  }, [parts]);

  return (
    <div
      className={`relative w-full h-full select-none ${isLight ? 'bg-[#eef2f6]' : 'bg-[#181b20]'}`}
      onPointerDownCapture={() => {
        const active = document.activeElement as HTMLElement | null;
        if (
          active &&
          (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT')
        ) {
          active.blur();
        }
      }}
    >
      <Canvas
        shadows={{ type: THREE.PCFShadowMap }}
        dpr={[1, 2]}
        camera={{ position: [8, 6, 9], fov: 42, near: 0.1, far: 500 }}
        onPointerMissed={() => {
          if (!isGizmoDraggingRef.current && !isMarqueeDraggingRef.current) {
            clearSelection();
          }
        }}
      >
        <color attach="background" args={[bgColor]} />

        {/* Studio CAD Lighting */}
        <ambientLight intensity={renderStyle === 'glossy' ? 0.45 : 0.72} />
        {renderStyle !== 'glossy' && (
          <hemisphereLight args={['#ffffff', '#8b95a5', 0.45]} />
        )}
        <directionalLight
          position={[12, 18, 10]}
          intensity={renderStyle === 'glossy' ? 1.5 : 1.05}
          castShadow
          shadow-mapSize={[2048, 2048]}
          shadow-camera-near={1}
          shadow-camera-far={60}
          shadow-camera-left={-18}
          shadow-camera-right={18}
          shadow-camera-top={18}
          shadow-camera-bottom={-18}
          shadow-bias={-0.0004}
        />
        <directionalLight
          position={[-10, 8, -10]}
          intensity={renderStyle === 'glossy' ? 0.45 : 0.55}
          color={renderStyle === 'glossy' ? '#b8d4ff' : '#e2e8f0'}
        />

        {/* Offline procedural studio reflections for crisp ABS plastic highlights */}
        <Environment resolution={256}>
          <group rotation={[-Math.PI / 3, 0, 1]}>
            <Lightformer
              form="rect"
              intensity={2.2}
              position={[0, 5, -9]}
              scale={[12, 4, 1]}
              color="#ffffff"
            />
            <Lightformer
              form="rect"
              intensity={1.4}
              position={[-8, 3, 2]}
              scale={[8, 4, 1]}
              color="#dbeafe"
            />
            <Lightformer
              form="rect"
              intensity={1.0}
              position={[8, -2, 4]}
              scale={[8, 4, 1]}
              color="#f3f4f6"
            />
          </group>
        </Environment>

        {/* Modular 1-Stud Pitch Grid */}
        <Grid
          position={[0, groundY - 0.01, 0]}
          args={[60, 60]}
          cellSize={1}
          cellThickness={0.6}
          cellColor={isLight ? '#cbd5e1' : '#2c323d'}
          sectionSize={5}
          sectionThickness={1.1}
          sectionColor={isLight ? '#94a3b8' : '#424b5c'}
          fadeDistance={42}
          fadeStrength={1.2}
          infiniteGrid
        />

        <ContactShadows
          position={[0, groundY - 0.005, 0]}
          opacity={0.35}
          scale={36}
          blur={1.8}
          far={12}
        />

        {/* Scene Parts (InstancedMesh for bulk parts + individual interactive meshes for selection/hover) */}
        <MotorSimulationTicker />
        <InstancedPartsGroup
          parts={instancedParts}
          onKinematicDragStart={(label) => {
            if (orbitRef.current) orbitRef.current.enabled = false;
            setActiveMechanismLabel(label);
          }}
          onKinematicDragEnd={() => {
            if (orbitRef.current) orbitRef.current.enabled = true;
            setActiveMechanismLabel(null);
          }}
        />
        <group>
          {interactiveParts.map((part) => (
            <PartMesh key={part.id} instance={part} />
          ))}
        </group>

        <SnapOverlay />
        <HoverSnapPointsOverlay />
        <ConnectToolOverlay />
        <ConnectorOverlay />
        <MeasureOverlay />
        <CollisionXRayOverlay />
        {editorMode === 'edit' && (
          <TransformGizmo orbitRef={orbitRef} isGizmoDraggingRef={isGizmoDraggingRef} />
        )}

        <OrbitControls ref={orbitRef} makeDefault enableDamping dampingFactor={0.08} />
        <CameraController orbitRef={orbitRef} />
        <MarqueeSelectionController
          orbitRef={orbitRef}
          isGizmoDraggingRef={isGizmoDraggingRef}
          isMarqueeDraggingRef={isMarqueeDraggingRef}
          onMarqueeChange={setMarqueeRect}
        />

        <GizmoHelper alignment="bottom-right" margin={[72, 72]}>
          <GizmoViewport axisColors={['#ef4444', '#22c55e', '#3b82f6']} labelColor="white" />
        </GizmoHelper>
      </Canvas>

      {marqueeRect && (
        <div
          className="pointer-events-none absolute z-20 border border-blue-400 bg-blue-500/15 rounded-xs"
          style={{
            left: Math.min(marqueeRect.x1, marqueeRect.x2),
            top: Math.min(marqueeRect.y1, marqueeRect.y2),
            width: Math.abs(marqueeRect.x2 - marqueeRect.x1),
            height: Math.abs(marqueeRect.y2 - marqueeRect.y1),
          }}
        />
      )}

      {editorMode === 'preview' && parts.length > 0 && (
        <div className="pointer-events-none absolute top-3 left-1/2 -translate-x-1/2 z-10">
          <div className="rounded-full bg-emerald-950/85 border border-emerald-500/40 px-3.5 py-1 text-xs text-emerald-200 shadow-lg backdrop-blur-sm flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            {activeMechanismLabel
              ? `Simulare activă: ${activeMechanismLabel}`
              : 'Mod Preview — trage de piesele mobile sau izolează un ansamblu'}
          </div>
        </div>
      )}

      {modelLoadingProgress && (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/55 backdrop-blur-xs">
          <div className="w-80 rounded-xl bg-[#15181d] border border-neutral-700/80 p-4 shadow-2xl space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-neutral-100 truncate">
                Se încarcă: {modelLoadingProgress.name}
              </span>
              <span className="text-emerald-400 font-mono shrink-0 ml-2">
                {modelLoadingProgress.total > 0
                  ? Math.round((modelLoadingProgress.loaded / modelLoadingProgress.total) * 100)
                  : 100}%
              </span>
            </div>
            <div className="w-full h-2 rounded-full bg-neutral-800 overflow-hidden">
              <div
                className="h-full bg-emerald-500 transition-all duration-150"
                style={{
                  width: `${
                    modelLoadingProgress.total > 0
                      ? (modelLoadingProgress.loaded / modelLoadingProgress.total) * 100
                      : 100
                  }%`,
                }}
              />
            </div>
            <div className="text-[11px] text-neutral-400 flex justify-between">
              <span>{modelLoadingProgress.stage ?? 'Geometrie LDraw'}</span>
              {!modelLoadingProgress.stage && (
                <span>
                  {modelLoadingProgress.loaded} / {modelLoadingProgress.total} fișiere
                </span>
              )}
            </div>
          </div>
        </div>
      )}

      {parts.length === 0 && !modelLoadingProgress && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="rounded-lg bg-neutral-900/75 border border-neutral-700/60 px-5 py-3 text-center backdrop-blur-sm">
            <p className="text-sm font-medium text-neutral-200">
              Selectează o piesă din biblioteca din stânga pentru a începe construcția
            </p>
            <p className="text-xs text-neutral-400 mt-1">
              1 celulă grid = 1 unitate modulară Technic (8 mm) • Snap inteligent activ
            </p>
          </div>
        </div>
      )}
      <BuildStepsBar />
    </div>
  );
};
