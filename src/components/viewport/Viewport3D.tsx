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
import {
  Boxes,
  ChevronLeft,
  ChevronRight,
  Focus,
  Layers,
  Minimize2,
  Play,
  Wrench,
} from 'lucide-react';
import { useViewportMode } from '../../hooks/useViewportMode';
import { useStudioStore } from '../../store/useStudioStore';
import { getPartDefinition } from '../../parts/library';
import { getPartWorldBounds } from '../../parts/partBounds';
import { computeFittedCameraDistance } from './cameraMath';
import { PartMesh } from './PartMesh';
import { InstancedPartsGroup } from './InstancedPartsGroup';
import { TransformGizmo } from './TransformGizmo';
import { FlexPathEditor, useFlexPointGizmoActive } from './FlexPathEditor';
import { PlacementGhosts } from './PlacementGhosts';
import { ConnectorOverlay } from './ConnectorOverlay';
import { SnapOverlay } from './SnapOverlay';
import { HoverSnapPointsOverlay } from './HoverSnapPointsOverlay';
import { ConnectToolOverlay } from './ConnectToolOverlay';
import { CollisionXRayOverlay } from './CollisionXRayOverlay';
import { MechanicalDirectionOverlay } from './MechanicalDirectionOverlay';
import { MarqueeSelectionController, type MarqueeRect } from './MarqueeSelectionController';
import { BuildStepsBar } from './BuildStepsBar';
import { MobileEditHud, useMobileSelectionBarVisible } from './MobileEditHud';
import { RemoteControlPanel } from './RemoteControlPanel';
import { PreviewEnvironmentScene } from './PreviewEnvironmentScene';
import {
  registerVehicleGroup,
  resetLiveVehicleTransform,
} from '../../simulation/livePreviewBridge';
import { ATMOSPHERE_PRESETS, computeModelFloorY } from '../../simulation/previewEnvironment';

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
    const aspect = camera instanceof THREE.PerspectiveCamera ? camera.aspect : 1;
    let target = new THREE.Vector3(0, 0.5, 0);
    let dist = 11;

    if (preset === 'fit_selection' && state.selectedIds.length > 0) {
      const selParts = state.parts.filter((p) => state.selectedIds.includes(p.id));
      const b = computeBounds(selParts);
      target = b.center;
      dist = computeFittedCameraDistance(b.radius, aspect, 1.8);
      const dir = camera.position.clone().sub(controls.target).normalize();
      if (dir.lengthSq() < 0.01) dir.set(1, 0.7, 1).normalize();
      camera.position.copy(target).addScaledVector(dir, dist);
    } else if (preset === 'fit_model') {
      const b = computeBounds(state.parts);
      target = b.center;
      dist = computeFittedCameraDistance(b.radius, aspect, 1.8);
      const dir = camera.position.clone().sub(controls.target).normalize();
      if (dir.lengthSq() < 0.01) dir.set(1, 0.7, 1).normalize();
      camera.position.copy(target).addScaledVector(dir, dist);
    } else {
      const b = computeBounds(state.parts);
      target = b.center;
      dist = Math.max(computeFittedCameraDistance(b.radius, aspect, 1.9), 10);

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
    if (state.editorMode === 'preview') state.relaxRubberBands(Math.min(delta, 0.05));
  });
  return null;
}

const VehicleBridgeController: React.FC<{
  vehicleGroupRef: React.RefObject<THREE.Group | null>;
  orbitRef: React.RefObject<OrbitControlsImpl | null>;
  dirLightRef: React.RefObject<THREE.DirectionalLight | null>;
  baseLightPos: [number, number, number];
}> = ({ vehicleGroupRef, orbitRef, dirLightRef, baseLightPos }) => {
  const { camera } = useThree();
  const editorMode = useStudioStore((s) => s.editorMode);
  const vehOffsetRef = useRef<[number, number, number]>([0, 0, 0]);
  const basePosRef = useRef<[number, number, number]>(baseLightPos);

  useEffect(() => {
    basePosRef.current = baseLightPos;
    const [bx, by, bz] = baseLightPos;
    const [ox, oy, oz] = editorMode === 'preview' ? vehOffsetRef.current : [0, 0, 0];
    if (dirLightRef.current) {
      dirLightRef.current.position.set(bx + ox, by + oy, bz + oz);
      dirLightRef.current.target.position.set(ox, oy, oz);
      dirLightRef.current.target.updateMatrixWorld();
    }
  }, [editorMode, baseLightPos, dirLightRef]);

  useEffect(() => {
    if (editorMode !== 'preview') {
      vehOffsetRef.current = [0, 0, 0];
      resetLiveVehicleTransform();
      return undefined;
    }
    return registerVehicleGroup(vehicleGroupRef.current, (dx, dy, dz) => {
      const vp = useStudioStore.getState().previewSession?.vehiclePose;
      const ox = vp ? vp.x : vehOffsetRef.current[0] + dx;
      const oy = vp ? vp.y : vehOffsetRef.current[1] + dy;
      const oz = vp ? vp.z : vehOffsetRef.current[2] + dz;
      vehOffsetRef.current = [ox, oy, oz];
      if (dirLightRef.current) {
        const [bx, by, bz] = basePosRef.current;
        dirLightRef.current.position.set(bx + ox, by + oy, bz + oz);
        dirLightRef.current.target.position.set(ox, oy, oz);
        dirLightRef.current.target.updateMatrixWorld();
      }
      if (useStudioStore.getState().previewEnvironment.cameraFollow) {
        camera.position.x += dx;
        camera.position.y += dy;
        camera.position.z += dz;
        if (orbitRef.current) {
          orbitRef.current.target.x += dx;
          orbitRef.current.target.y += dy;
          orbitRef.current.target.z += dz;
          orbitRef.current.update();
        }
      }
    });
  }, [editorMode, vehicleGroupRef, orbitRef, dirLightRef, camera]);

  return null;
};

export const Viewport3D: React.FC = () => {
  const { isMobile, isOverlayLayout } = useViewportMode();
  const parts = useStudioStore((s) => s.parts);
  const editorMode = useStudioStore((s) => s.editorMode);
  const isolatedAssemblyId = useStudioStore((s) => s.isolatedAssemblyId);
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const hoveredId = useStudioStore((s) => s.hoveredId);
  const hiddenPartIds = useStudioStore((s) => s.hiddenPartIds);
  const viewportTheme = useStudioStore((s) => s.viewportTheme);
  const renderStyle = useStudioStore((s) => s.renderStyle);
  const buildStepsOpen = useStudioStore((s) => s.buildStepsOpen);
  const buildStepLimit = useStudioStore((s) => s.buildStepLimit);
  const modelLoadingProgress = useStudioStore((s) => s.modelLoadingProgress);
  const previewEnvironment = useStudioStore((s) => s.previewEnvironment);
  const viewportToast = useStudioStore((s) => s.viewportToast);
  const leftSidebarOpen = useStudioStore((s) => s.leftSidebarOpen);
  const rightSidebarOpen = useStudioStore((s) => s.rightSidebarOpen);
  const viewportMaximized = useStudioStore((s) => s.viewportMaximized);
  const setLeftSidebarOpen = useStudioStore((s) => s.setLeftSidebarOpen);
  const setRightSidebarOpen = useStudioStore((s) => s.setRightSidebarOpen);
  const setViewportMaximized = useStudioStore((s) => s.setViewportMaximized);
  const openLeftSidebarWithTab = useStudioStore((s) => s.openLeftSidebarWithTab);
  const setEditorMode = useStudioStore((s) => s.setEditorMode);
  const triggerCamera = useStudioStore((s) => s.triggerCamera);
  const clearSelection = useStudioStore((s) => s.clearSelection);
  const mobileSelectionBarVisible = useMobileSelectionBarVisible(isMobile);
  const flexPointGizmoActive = useFlexPointGizmoActive();
  const orbitRef = useRef<OrbitControlsImpl | null>(null);
  const vehicleGroupRef = useRef<THREE.Group | null>(null);
  const dirLightRef = useRef<THREE.DirectionalLight | null>(null);
  const isGizmoDraggingRef = useRef(false);
  const isMarqueeDraggingRef = useRef(false);
  const [marqueeRect, setMarqueeRect] = useState<MarqueeRect | null>(null);
  const [activeMechanismLabel, setActiveMechanismLabel] = useState<string | null>(null);

  useEffect(() => {
    if (!viewportToast) return undefined;
    const seq = viewportToast.seq;
    const timer = window.setTimeout(() => {
      useStudioStore.setState((s) =>
        s.viewportToast?.seq === seq ? { viewportToast: null } : s
      );
    }, 1100);
    return () => window.clearTimeout(timer);
  }, [viewportToast]);

  const isLight = viewportTheme === 'light';
  const bgColor = isLight ? '#eef2f6' : '#181b20';
  const isOutdoorPreview = editorMode === 'preview' && previewEnvironment.preset !== 'studio';
  const atm = ATMOSPHERE_PRESETS[previewEnvironment.atmosphere];
  const baseLightPos = useMemo<[number, number, number]>(
    () => (isOutdoorPreview ? atm.sunPosition : [12, 18, 10]),
    [isOutdoorPreview, atm.sunPosition]
  );
  const sunEnvPos = useMemo<[number, number, number]>(() => {
    const v = new THREE.Vector3(...atm.sunPosition).normalize().multiplyScalar(18);
    return [v.x, v.y, v.z];
  }, [atm.sunPosition]);

  // The analysis belongs to the preview session, so it always describes the rest pose
  const mechanismAnalysis = useStudioStore((s) => s.previewSession?.analysis ?? null);
  const previewRestParts = useStudioStore((s) => s.previewSession?.unshiftedRestParts ?? null);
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
    const source = editorMode === 'preview' && previewRestParts ? previewRestParts : parts;
    return computeModelFloorY(source);
  }, [parts, editorMode, previewRestParts]);

  return (
    <div
      className={`relative w-full h-full select-none touch-none ${isLight ? 'bg-[#eef2f6]' : 'bg-[#181b20]'}`}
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
        dpr={isMobile ? [1, 1.5] : [1, 2]}
        camera={{ position: [8, 6, 9], fov: 42, near: 0.1, far: 1800 }}
        onCreated={() => {
          window.__bootProgress?.(95, 'Prima randare 3D…');
          // Two frames: the first one compiles shaders, the second is on screen
          requestAnimationFrame(() => requestAnimationFrame(() => window.__bootDone?.()));
        }}
        onPointerMissed={() => {
          if (!isGizmoDraggingRef.current && !isMarqueeDraggingRef.current) {
            clearSelection();
          }
        }}
      >
        <color attach="background" args={[isOutdoorPreview ? atm.fogColor : bgColor]} />
        {isOutdoorPreview && <fog attach="fog" args={[atm.fogColor, atm.fogNear, atm.fogFar]} />}

        {/* Studio CAD or Outdoor Atmospheric Lighting */}
        <ambientLight
          intensity={isOutdoorPreview ? atm.ambientIntensity : renderStyle === 'glossy' ? 0.45 : 0.72}
        />
        {isOutdoorPreview ? (
          <hemisphereLight
            args={[atm.skyHorizonColor, previewEnvironment.groundColor, atm.hemiIntensity]}
          />
        ) : (
          renderStyle !== 'glossy' && <hemisphereLight args={['#ffffff', '#8b95a5', 0.45]} />
        )}
        <directionalLight
          ref={dirLightRef}
          position={baseLightPos}
          color={isOutdoorPreview ? atm.sunColor : '#ffffff'}
          intensity={isOutdoorPreview ? atm.sunIntensity : renderStyle === 'glossy' ? 1.5 : 1.05}
          castShadow
          shadow-mapSize={isMobile ? [1024, 1024] : [2048, 2048]}
          shadow-camera-near={1}
          shadow-camera-far={isOutdoorPreview ? 150 : 90}
          shadow-camera-left={-28}
          shadow-camera-right={28}
          shadow-camera-top={28}
          shadow-camera-bottom={-28}
          shadow-bias={-0.0004}
        />
        <directionalLight
          position={[-10, 8, -10]}
          intensity={isOutdoorPreview ? 0.35 : renderStyle === 'glossy' ? 0.45 : 0.55}
          color={
            isOutdoorPreview
              ? atm.skyTopColor
              : renderStyle === 'glossy'
                ? '#b8d4ff'
                : '#e2e8f0'
          }
        />

        {/* Offline procedural studio or outdoor atmospheric IBL reflections */}
        {isOutdoorPreview ? (
          <Environment
            key={`outdoor-${previewEnvironment.atmosphere}-${previewEnvironment.groundColor}`}
            resolution={isMobile ? 128 : 256}
          >
            <Lightformer
              form="circle"
              intensity={atm.sunIntensity * 2.2}
              position={sunEnvPos}
              scale={[7, 7, 1]}
              target={[0, 0, 0]}
              color={atm.sunColor}
            />
            <Lightformer
              form="rect"
              intensity={1.15}
              position={[0, 14, 0]}
              rotation={[Math.PI / 2, 0, 0]}
              scale={[32, 32, 1]}
              color={atm.skyTopColor}
            />
            <Lightformer
              form="ring"
              intensity={1.0}
              position={[0, 2, 0]}
              rotation={[Math.PI / 2, 0, 0]}
              scale={[28, 28, 1]}
              color={atm.skyHorizonColor}
            />
            <Lightformer
              form="rect"
              intensity={0.75}
              position={[0, -10, 0]}
              rotation={[-Math.PI / 2, 0, 0]}
              scale={[32, 32, 1]}
              color={previewEnvironment.groundColor}
            />
          </Environment>
        ) : (
          <Environment key="studio-ibl" resolution={isMobile ? 128 : 256}>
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
        )}

        {/* Preview Scene Terrain or Default Modular 1-Stud Pitch Grid */}
        {isOutdoorPreview ? (
          <PreviewEnvironmentScene
            preset={previewEnvironment.preset}
            surfaceType={previewEnvironment.surfaceType}
            groundColor={previewEnvironment.groundColor}
            atmosphere={previewEnvironment.atmosphere}
            groundY={groundY}
          />
        ) : (
          <>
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
              key={`${editorMode === 'preview' ? 'prev' : parts.length}:${groundY.toFixed(2)}`}
              frames={1}
              resolution={isMobile ? 256 : 512}
              position={[0, groundY - 0.005, 0]}
              opacity={0.35}
              scale={36}
              blur={1.8}
              far={12}
            />
          </>
        )}

        {/* Scene Parts (InstancedMesh for bulk parts + individual interactive meshes for selection/hover) */}
        <MotorSimulationTicker />
        <VehicleBridgeController
          vehicleGroupRef={vehicleGroupRef}
          orbitRef={orbitRef}
          dirLightRef={dirLightRef}
          baseLightPos={baseLightPos}
        />
        <group ref={vehicleGroupRef}>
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
          <CollisionXRayOverlay />
          <MechanicalDirectionOverlay
            onKinematicDragStart={(label) => {
              if (orbitRef.current) orbitRef.current.enabled = false;
              setActiveMechanismLabel(label);
            }}
            onKinematicDragEnd={() => {
              if (orbitRef.current) orbitRef.current.enabled = true;
              setActiveMechanismLabel(null);
            }}
          />
        </group>
        <group>
          {interactiveParts.map((part) => (
            <PartMesh
              key={part.id}
              instance={part}
              onKinematicDragStart={(label) => {
                if (orbitRef.current) orbitRef.current.enabled = false;
                setActiveMechanismLabel(label);
              }}
              onKinematicDragEnd={() => {
                if (orbitRef.current) orbitRef.current.enabled = true;
                setActiveMechanismLabel(null);
              }}
            />
          ))}
        </group>

        <SnapOverlay />
        <HoverSnapPointsOverlay />
        <PlacementGhosts />
        <ConnectToolOverlay />
        <ConnectorOverlay />
        <MeasureOverlay />
        {editorMode === 'edit' && (
          <>
            {!flexPointGizmoActive && (
              <TransformGizmo orbitRef={orbitRef} isGizmoDraggingRef={isGizmoDraggingRef} />
            )}
            <FlexPathEditor orbitRef={orbitRef} isGizmoDraggingRef={isGizmoDraggingRef} />
          </>
        )}

        <OrbitControls
          ref={orbitRef}
          makeDefault
          enableDamping
          dampingFactor={0.08}
          rotateSpeed={isMobile ? 0.85 : 1}
          touches={{ ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN }}
        />
        <CameraController orbitRef={orbitRef} />
        <MarqueeSelectionController
          orbitRef={orbitRef}
          isGizmoDraggingRef={isGizmoDraggingRef}
          isMarqueeDraggingRef={isMarqueeDraggingRef}
          onMarqueeChange={setMarqueeRect}
        />

        {!(isMobile && (buildStepsOpen || mobileSelectionBarVisible)) && (
          <GizmoHelper alignment="bottom-right" margin={isMobile ? [44, 44] : [72, 72]}>
            <GizmoViewport
              axisColors={['#ef4444', '#22c55e', '#3b82f6']}
              labelColor="white"
              scale={isMobile ? 0.75 : 1}
            />
          </GizmoHelper>
        )}
      </Canvas>

      {/* Desktop collapsed-sidebar edge handles */}
      {!viewportMaximized && !isOverlayLayout && !leftSidebarOpen && (
        <button
          type="button"
          onClick={() => setLeftSidebarOpen(true, false)}
          className="absolute left-0 top-1/2 -translate-y-1/2 z-20 py-3 px-1 rounded-r-lg bg-[#1e2228]/90 hover:bg-[#2a303a] border border-l-0 border-neutral-700/80 text-neutral-300 shadow-lg transition"
          title="Arată biblioteca piese/modele"
          data-testid="expand-left-edge-btn"
        >
          <ChevronRight className="w-4 h-4" />
        </button>
      )}
      {!viewportMaximized && !isOverlayLayout && !rightSidebarOpen && (
        <button
          type="button"
          onClick={() => setRightSidebarOpen(true, false)}
          className="absolute right-0 top-1/2 -translate-y-1/2 z-20 py-3 px-1 rounded-l-lg bg-[#1e2228]/90 hover:bg-[#2a303a] border border-r-0 border-neutral-700/80 text-neutral-300 shadow-lg transition"
          title="Arată inspectorul"
          data-testid="expand-right-edge-btn"
        >
          <ChevronLeft className="w-4 h-4" />
        </button>
      )}

      {/* Floating Maximized Viewport HUD */}
      {viewportMaximized && (
        <div className="absolute safe-top-offset safe-right-offset z-20 flex items-center gap-1 rounded-full bg-[#15181d]/85 border border-neutral-700/80 px-1.5 py-1 shadow-xl backdrop-blur-md">
          <button
            type="button"
            onClick={() => openLeftSidebarWithTab('models', isOverlayLayout)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] text-neutral-200 hover:bg-neutral-800 transition"
            title="Deschide Modele LEGO"
          >
            <Boxes className="w-3.5 h-3.5 text-purple-300" />
            <span className="hidden sm:inline">Modele</span>
          </button>
          <button
            type="button"
            onClick={() => setEditorMode(editorMode === 'preview' ? 'edit' : 'preview')}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-medium transition ${
              editorMode === 'preview'
                ? 'bg-emerald-600/25 text-emerald-300 border border-emerald-500/40'
                : 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
            }`}
            title={editorMode === 'preview' ? 'Comută în Editare' : 'Comută în Preview'}
          >
            {editorMode === 'preview' ? (
              <>
                <Play className="w-3 h-3" />
                <span className="hidden sm:inline">Preview</span>
              </>
            ) : (
              <>
                <Wrench className="w-3 h-3" />
                <span className="hidden sm:inline">Edit</span>
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => triggerCamera('fit_model')}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] text-neutral-200 hover:bg-neutral-800 transition"
            title="Încadrează modelul"
          >
            <Focus className="w-3.5 h-3.5 text-sky-400" />
          </button>
          <button
            type="button"
            onClick={() => setViewportMaximized(false, isOverlayLayout)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] text-neutral-100 bg-neutral-800 hover:bg-neutral-700 transition"
            title="Arată panourile (Esc)"
            data-testid="exit-maximize-viewport-btn"
          >
            <Minimize2 className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Panouri</span>
          </button>
        </div>
      )}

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

      {viewportToast && (
        <div
          className={`pointer-events-none absolute left-1/2 -translate-x-1/2 z-20 transition-opacity ${
            viewportMaximized && isMobile
              ? editorMode === 'preview'
                ? 'top-24'
                : 'top-14'
              : editorMode === 'preview'
                ? 'top-12'
                : 'top-3'
          }`}
        >
          <div className="rounded-full bg-[#15181d]/90 border border-sky-500/50 px-3.5 py-1 text-xs font-medium text-sky-200 shadow-lg backdrop-blur-sm max-w-[calc(100vw-2rem)] truncate">
            {viewportToast.text}
          </div>
        </div>
      )}

      {editorMode === 'preview' && parts.length > 0 && (
        <div
          className={`pointer-events-none absolute ${
            viewportMaximized && isMobile ? 'top-14' : 'top-3'
          } left-1/2 -translate-x-1/2 z-10 max-w-[calc(100%-1.5rem)]`}
        >
          <div className="rounded-full bg-emerald-950/85 border border-emerald-500/40 px-3 sm:px-3.5 py-1 text-[11px] sm:text-xs text-emerald-200 shadow-lg backdrop-blur-sm flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0" />
            {activeMechanismLabel ? (
              <span className="truncate">{`Simulare activă: ${activeMechanismLabel}`}</span>
            ) : (
              <>
                <span className="sm:hidden truncate">Preview — trage piesele mobile</span>
                <span className="hidden sm:inline">
                  Mod Preview — trage de piesele mobile sau izolează un ansamblu
                </span>
              </>
            )}
          </div>
        </div>
      )}

      {modelLoadingProgress && (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/55 backdrop-blur-xs">
          <div className="w-[min(90vw,20rem)] rounded-xl bg-[#15181d] border border-neutral-700/80 p-4 shadow-2xl space-y-2.5">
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
          <div className="pointer-events-auto max-w-[min(92vw,26rem)] mx-3 rounded-xl bg-neutral-900/85 border border-neutral-700/70 px-5 py-4 text-center backdrop-blur-md shadow-xl space-y-3">
            <div>
              <p className="text-sm font-medium text-neutral-100">
                Alege un model LEGO sau adaugă piese pentru a începe
              </p>
              <p className="text-xs text-neutral-400 mt-1">
                1 celulă grid = 1 unitate modulară Technic (8 mm) • Snap inteligent activ
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => openLeftSidebarWithTab('models', isOverlayLayout)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 text-xs font-semibold text-white transition"
                data-testid="empty-open-models-btn"
              >
                <Boxes className="w-3.5 h-3.5" />
                Modele LEGO
              </button>
              <button
                type="button"
                onClick={() => openLeftSidebarWithTab('all', isOverlayLayout)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600/25 hover:bg-blue-600/40 border border-blue-500/40 text-xs font-medium text-blue-200 transition"
                data-testid="empty-open-parts-btn"
              >
                <Layers className="w-3.5 h-3.5" />
                Bibliotecă Piese
              </button>
            </div>
          </div>
        </div>
      )}
      <BuildStepsBar />
      <RemoteControlPanel />
      {isMobile && <MobileEditHud />}
    </div>
  );
};
