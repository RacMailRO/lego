import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { TopToolbar } from './components/layout/TopToolbar';
import { PartsSidebar } from './components/layout/PartsSidebar';
import { PartSearchModal } from './components/layout/PartSearchModal';
import { TutorialModal } from './components/layout/TutorialModal';
import { InspectorPanel } from './components/layout/InspectorPanel';
import { StatusBar } from './components/layout/StatusBar';
import { MobileBottomBar } from './components/layout/MobileBottomBar';
import { Viewport3D, getViewportCamera } from './components/viewport/Viewport3D';
import { useViewportMode } from './hooks/useViewportMode';
import { useSwipeToClose } from './hooks/useSwipeToClose';
import { useStudioStore } from './store/useStudioStore';
import { saveProjectToDB } from './storage/projectStorage';
import { runThumbnailProbe } from './geometry/thumbnailExporter';
import { findBestSnapCandidate } from './snap/snapEngine';
import { getRotationPivotForSelection } from './snap/pivotSolver';

if (import.meta.env.DEV) {
  (window as any).__runThumbnailProbe = runThumbnailProbe;
}

export function App() {
  const { isMobile, isOverlayLayout } = useViewportMode();
  const leftSidebarOpen = useStudioStore((s) => s.leftSidebarOpen);
  const rightSidebarOpen = useStudioStore((s) => s.rightSidebarOpen);
  const viewportMaximized = useStudioStore((s) => s.viewportMaximized);
  const setLeftSidebarOpen = useStudioStore((s) => s.setLeftSidebarOpen);
  const setRightSidebarOpen = useStudioStore((s) => s.setRightSidebarOpen);
  const leftDrawerSwipe = useSwipeToClose('left', () => setLeftSidebarOpen(false));
  const rightDrawerSwipe = useSwipeToClose('right', () => setRightSidebarOpen(false));

  const prevOverlayRef = useRef(isOverlayLayout);
  useEffect(() => {
    if (prevOverlayRef.current === isOverlayLayout) return;
    prevOverlayRef.current = isOverlayLayout;
    if (isOverlayLayout) {
      useStudioStore.setState({ leftSidebarOpen: false, rightSidebarOpen: false });
    } else if (!useStudioStore.getState().viewportMaximized) {
      useStudioStore.setState({ leftSidebarOpen: true, rightSidebarOpen: true });
    }
  }, [isOverlayLayout]);

  // Boot screen (index.html): the UI is mounted; the viewport ends it on its first 3D frame.
  // Fallback for browsers where WebGL never starts.
  useEffect(() => {
    window.__bootProgress?.(86, 'Pregătire scenă 3D…');
    const fallback = window.setTimeout(() => window.__bootDone?.(), 12000);
    return () => window.clearTimeout(fallback);
  }, []);

  useEffect(() => {
    if (import.meta.env.DEV && window.location.search.includes('probe=1')) {
      runThumbnailProbe().then((res) => {
        console.log('THUMBNAIL_PROBE_RESULT:', JSON.stringify(res));
      });
    }
  }, []);

  useEffect(() => {
    const handleKeyDown = async (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        const state = useStudioStore.getState();
        state.setPartSearchOpen(!state.partSearchOpen);
        return;
      }
      if (ctrl && e.key.toLowerCase() === 'u') {
        e.preventDefault();
        useStudioStore.getState().ungroupSelection();
        return;
      }

      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
      ) {
        return;
      }

      const state = useStudioStore.getState();
      const isModalOpen = Boolean(document.querySelector('[role="dialog"]'));

      if (e.key === 'Escape') {
        if (state.tutorialOpen) {
          e.preventDefault();
          state.setTutorialOpen(false);
          return;
        }
        if (state.partSearchOpen) {
          e.preventDefault();
          state.setPartSearchOpen(false);
          return;
        }
        if (isModalOpen) return;
        if (state.viewportMaximized) {
          e.preventDefault();
          state.setViewportMaximized(false);
          return;
        }
        if (window.innerWidth < 1024 && (state.leftSidebarOpen || state.rightSidebarOpen)) {
          e.preventDefault();
          state.setLeftSidebarOpen(false);
          state.setRightSidebarOpen(false);
          return;
        }
        state.clearSelection();
        state.clearMeasurePoints();
        return;
      }

      if (isModalOpen) return;

      if (!ctrl && !e.altKey && e.key === '\\') {
        e.preventDefault();
        state.toggleViewportMaximized();
        return;
      }

      if (!ctrl && !e.altKey && (e.key === 'F1' || e.key === '?')) {
        e.preventDefault();
        state.setTutorialOpen(true);
        return;
      }

      if (ctrl && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        state.undo();
        return;
      }
      if ((ctrl && e.key.toLowerCase() === 'y') || (ctrl && e.shiftKey && e.key.toLowerCase() === 'z')) {
        e.preventDefault();
        state.redo();
        return;
      }
      if (ctrl && e.key.toLowerCase() === 's') {
        e.preventDefault();
        await saveProjectToDB(state.toProjectData(), 'Salvare manuală');
        state.markSaved();
        return;
      }
      if (ctrl && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        if (state.editorMode === 'edit') state.selectAllParts();
        return;
      }
      if (ctrl && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        state.copySelection();
        return;
      }
      if (ctrl && e.key.toLowerCase() === 'v') {
        e.preventDefault();
        state.pasteClipboard();
        return;
      }
      if (ctrl && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        state.duplicateSelection();
        return;
      }
      if (ctrl && e.key.toLowerCase() === 'g' && !e.shiftKey) {
        e.preventDefault();
        state.groupSelection();
        return;
      }
      if (ctrl && e.shiftKey && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        state.ungroupSelection();
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        state.deleteSelection();
        return;
      }
      if (
        !ctrl &&
        !e.altKey &&
        !e.shiftKey &&
        (e.code === 'Space' || e.key === ' ') &&
        state.editorMode === 'edit'
      ) {
        e.preventDefault();
        if (target && target.tagName === 'BUTTON') {
          (target as HTMLButtonElement).blur();
        }
        if (state.activeTool === 'connect' && state.connectGizmoMode !== 'off') {
          const nextMode = state.connectGizmoMode === 'rotate' ? 'move' : 'rotate';
          state.setConnectGizmoMode(nextMode);
          state.showViewportToast(
            nextMode === 'rotate' ? 'Mod IK: Rotire (Space)' : 'Mod IK: Mutare (Space)'
          );
        } else {
          const nextTool = state.activeTool === 'rotate' ? 'move' : 'rotate';
          state.setActiveTool(nextTool);
          state.showViewportToast(
            nextTool === 'rotate' ? 'Mod: Rotire (Space)' : 'Mod: Mutare (Space)'
          );
        }
        return;
      }
      if (!ctrl && e.key.toLowerCase() === 'h') {
        e.preventDefault();
        if (e.altKey) state.showAllParts();
        else state.hideSelectedParts();
        return;
      }

      const key = e.key.toLowerCase();
      const code = e.code;

      // Fit camera to selection or model
      if (!ctrl && (key === 'f' || code === 'KeyF')) {
        e.preventDefault();
        state.triggerCamera(state.selectedIds.length > 0 ? 'fit_selection' : 'fit_model');
        return;
      }
      if (!ctrl && (key === 'l' || code === 'KeyL') && state.editorMode === 'edit' && state.selectedIds.length > 0) {
        e.preventDefault();
        if (e.shiftKey) state.selectSamePartType();
        else state.selectConnectedAssembly();
        return;
      }

      // Construction shortcuts (Edit mode with selection)
      if (state.editorMode === 'edit' && state.selectedIds.length > 0 && !ctrl) {
        const isArrow =
          e.key === 'ArrowLeft' ||
          e.key === 'ArrowRight' ||
          e.key === 'ArrowUp' ||
          e.key === 'ArrowDown' ||
          e.key === 'PageUp' ||
          e.key === 'PageDown';

        if (isArrow) {
          e.preventDefault();
          const cam = getViewportCamera();
          const snapToCardinal = (v: THREE.Vector3) => {
            const ax = Math.abs(v.x);
            const ay = Math.abs(v.y);
            const az = Math.abs(v.z);
            if (ax >= ay && ax >= az) return new THREE.Vector3(Math.sign(v.x) || 1, 0, 0);
            if (ay >= ax && ay >= az) return new THREE.Vector3(0, Math.sign(v.y) || 1, 0);
            return new THREE.Vector3(0, 0, Math.sign(v.z) || 1);
          };

          const camRightRaw = cam
            ? new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0).setY(0)
            : new THREE.Vector3(1, 0, 0);
          const horizRight = camRightRaw.lengthSq() > 1e-6
            ? snapToCardinal(camRightRaw)
            : new THREE.Vector3(1, 0, 0);
          const horizFwd = new THREE.Vector3(0, 1, 0).cross(horizRight).normalize();

          if (state.activeTool === 'rotate') {
            const stepDeg = e.shiftKey ? state.rotationStepDeg : 90;
            let axis: THREE.Vector3 | null = null;
            let deg = 0;
            if (e.key === 'ArrowLeft') { axis = horizFwd; deg = -stepDeg; }
            else if (e.key === 'ArrowRight') { axis = horizFwd; deg = stepDeg; }
            else if (e.key === 'ArrowUp') { axis = horizRight; deg = -stepDeg; }
            else if (e.key === 'ArrowDown') { axis = horizRight; deg = stepDeg; }
            else if (e.key === 'PageUp') { axis = new THREE.Vector3(0, 1, 0); deg = stepDeg; }
            else if (e.key === 'PageDown') { axis = new THREE.Vector3(0, 1, 0); deg = -stepDeg; }

            if (axis) {
              const pivotInfo = getRotationPivotForSelection(
                state.selectedIds,
                state.parts,
                state.connections,
                state.rotationPivotMode,
                state.activePivotConnectionId
              );
              const pivotPos = pivotInfo?.position ?? [0, 0, 0];
              const dq = new THREE.Quaternion().setFromAxisAngle(
                axis,
                THREE.MathUtils.degToRad(deg)
              );
              state.rotateSelectionDelta([dq.x, dq.y, dq.z, dq.w], pivotPos, true);
              state.pruneConnections();
            }
            return;
          }

          // Move mode / Select mode: arrow keys move relative to camera view
          const moveStep = e.shiftKey || state.fineTransform ? 0.25 : 1;

          const moveVec = new THREE.Vector3();
          if (e.key === 'ArrowLeft') moveVec.copy(horizRight).multiplyScalar(-moveStep);
          else if (e.key === 'ArrowRight') moveVec.copy(horizRight).multiplyScalar(moveStep);
          else if (e.key === 'ArrowUp') {
            if (e.altKey) moveVec.set(0, moveStep, 0);
            else moveVec.copy(horizFwd).multiplyScalar(moveStep);
          } else if (e.key === 'ArrowDown') {
            if (e.altKey) moveVec.set(0, -moveStep, 0);
            else moveVec.copy(horizFwd).multiplyScalar(-moveStep);
          } else if (e.key === 'PageUp') moveVec.set(0, moveStep, 0);
          else if (e.key === 'PageDown') moveVec.set(0, -moveStep, 0);

          state.moveSelectionDelta([moveVec.x, moveVec.y, moveVec.z], true);
          state.pruneConnections();
          const latest = useStudioStore.getState();
          if (latest.snapEnabled) {
            const primary = latest.parts.find((p) => p.id === latest.selectedIds[0]);
            latest.setActiveSnapCandidate(
              primary
                ? findBestSnapCandidate(primary, latest.parts, new Set(latest.selectedIds), latest.snapDistance)
                : null
            );
          }
          return;
        }

        if (e.key === 'Enter' && state.activeSnapCandidate) {
          e.preventDefault();
          state.pushHistory();
          state.applySnapCandidate(state.activeSnapCandidate);
          return;
        }

        const rotStep = e.shiftKey ? state.rotationStepDeg : 90;
        let rotAxis: THREE.Vector3 | null = null;
        let rotDeg = 0;
        if (key === 'q' || code === 'KeyQ') { rotAxis = new THREE.Vector3(0, 1, 0); rotDeg = -rotStep; }
        else if (key === 'e' || code === 'KeyE') { rotAxis = new THREE.Vector3(0, 1, 0); rotDeg = rotStep; }
        else if (key === 'w' || code === 'KeyW') { rotAxis = new THREE.Vector3(1, 0, 0); rotDeg = -rotStep; }
        else if (key === 's' || code === 'KeyS') { rotAxis = new THREE.Vector3(1, 0, 0); rotDeg = rotStep; }
        else if (key === 'a' || code === 'KeyA') { rotAxis = new THREE.Vector3(0, 0, 1); rotDeg = -rotStep; }
        else if (key === 'd' || code === 'KeyD') { rotAxis = new THREE.Vector3(0, 0, 1); rotDeg = rotStep; }
        else if (key === 'x' || code === 'KeyX') { rotAxis = new THREE.Vector3(1, 0, 0); rotDeg = e.shiftKey ? -90 : 90; }
        else if (key === 'y' || code === 'KeyY') { rotAxis = new THREE.Vector3(0, 1, 0); rotDeg = e.shiftKey ? -90 : 90; }
        else if (key === 'z' || code === 'KeyZ') { rotAxis = new THREE.Vector3(0, 0, 1); rotDeg = e.shiftKey ? -90 : 90; }

        if (rotAxis) {
          e.preventDefault();
          const pivotInfo = getRotationPivotForSelection(
            state.selectedIds,
            state.parts,
            state.connections,
            state.rotationPivotMode,
            state.activePivotConnectionId
          );
          const pivotPos = pivotInfo?.position ?? [0, 0, 0];
          const dq = new THREE.Quaternion().setFromAxisAngle(
            rotAxis,
            THREE.MathUtils.degToRad(rotDeg)
          );
          state.rotateSelectionDelta([dq.x, dq.y, dq.z, dq.w], pivotPos, true);
          state.pruneConnections();
          return;
        }
      }

      // Single-key tool shortcuts (work even when no part is selected)
      if (!ctrl) {
        if (key === 'v' || code === 'KeyV') state.setActiveTool('select');
        else if (key === 'g' || code === 'KeyG') state.setActiveTool('move');
        else if (key === 'r' || code === 'KeyR') state.setActiveTool('rotate');
        else if (key === 'c' || code === 'KeyC') state.setActiveTool('connect');
        else if (key === 'm' || code === 'KeyM') state.setActiveTool('measure');
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Autosave every 30s if project has unsaved changes
  useEffect(() => {
    const interval = setInterval(async () => {
      const state = useStudioStore.getState();
      if (state.isDirty && state.parts.length > 0) {
        await saveProjectToDB(state.toProjectData(), 'Autosave');
        state.markSaved();
      }
    }, 30000);
    return () => clearInterval(interval);
  }, []);

  return (
    <div className="w-full h-screen supports-[height:100dvh]:h-dvh flex flex-col bg-[#15181d] text-neutral-200 overflow-hidden">
      {!viewportMaximized && <TopToolbar />}
      <main className="relative flex-1 flex min-h-0 overflow-hidden">
        {!viewportMaximized && isOverlayLayout && (leftSidebarOpen || rightSidebarOpen) && (
          <div
            className="absolute inset-0 z-30 bg-black/55 backdrop-blur-[1px]"
            onClick={() => {
              setLeftSidebarOpen(false);
              setRightSidebarOpen(false);
            }}
            aria-hidden="true"
          />
        )}
        {!viewportMaximized && !isOverlayLayout && leftSidebarOpen && <PartsSidebar />}
        {!viewportMaximized && isOverlayLayout && leftSidebarOpen && (
          <div
            className="absolute inset-y-0 left-0 z-40 w-[min(88vw,22rem)] max-w-full shadow-2xl"
            {...leftDrawerSwipe}
          >
            <PartsSidebar isDrawer />
          </div>
        )}
        <div className="relative flex-1 min-w-0 h-full">
          <Viewport3D />
        </div>
        {!viewportMaximized && !isOverlayLayout && rightSidebarOpen && <InspectorPanel />}
        {!viewportMaximized && isOverlayLayout && rightSidebarOpen && (
          <div
            className="absolute inset-y-0 right-0 z-40 w-[min(88vw,21rem)] max-w-full shadow-2xl"
            {...rightDrawerSwipe}
          >
            <InspectorPanel isDrawer />
          </div>
        )}
      </main>
      {!viewportMaximized && (isMobile ? <MobileBottomBar /> : <StatusBar />)}
      <PartSearchModal />
      <TutorialModal />
    </div>
  );
}

export default App;
