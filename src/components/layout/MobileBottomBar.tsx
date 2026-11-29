import React, { useState } from 'react';
import {
  Boxes,
  Camera,
  Cog,
  Focus,
  Layers,
  ListOrdered,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import type { CameraPreset } from '../../core/types';
import { useStudioStore } from '../../store/useStudioStore';

export const MobileBottomBar: React.FC = () => {
  const [cameraMenuOpen, setCameraMenuOpen] = useState(false);

  const leftSidebarOpen = useStudioStore((s) => s.leftSidebarOpen);
  const rightSidebarOpen = useStudioStore((s) => s.rightSidebarOpen);
  const leftSidebarTab = useStudioStore((s) => s.leftSidebarTab);
  const buildStepsOpen = useStudioStore((s) => s.buildStepsOpen);
  const editorMode = useStudioStore((s) => s.editorMode);
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const previewSession = useStudioStore((s) => s.previewSession);

  const setLeftSidebarOpen = useStudioStore((s) => s.setLeftSidebarOpen);
  const setRightSidebarOpen = useStudioStore((s) => s.setRightSidebarOpen);
  const openLeftSidebarWithTab = useStudioStore((s) => s.openLeftSidebarWithTab);
  const toggleRightSidebar = useStudioStore((s) => s.toggleRightSidebar);
  const setBuildStepsOpen = useStudioStore((s) => s.setBuildStepsOpen);
  const triggerCamera = useStudioStore((s) => s.triggerCamera);

  const modelsActive = leftSidebarOpen && leftSidebarTab === 'models';
  const partsActive = leftSidebarOpen && leftSidebarTab !== 'models';
  const inspectorActive = rightSidebarOpen;
  const hasInspectorBadge =
    editorMode === 'preview'
      ? (previewSession?.analysis.assemblies.length ?? 0) > 0
      : selectedIds.length > 0;

  const handleCameraPreset = (preset: CameraPreset) => {
    triggerCamera(preset);
    setCameraMenuOpen(false);
  };

  const tabClass = (active: boolean) =>
    `relative flex flex-col items-center justify-center gap-0.5 py-1.5 px-1 transition ${
      active ? 'text-blue-400 font-semibold' : 'text-neutral-400 active:text-neutral-100'
    }`;

  return (
    <>
      {cameraMenuOpen && (
        <>
          <div
            className="fixed inset-0 z-40"
            onClick={() => setCameraMenuOpen(false)}
            aria-hidden="true"
          />
          <div className="fixed bottom-[calc(3.75rem+env(safe-area-inset-bottom,0px))] left-1/2 -translate-x-1/2 z-50 w-[min(92vw,18rem)] rounded-xl bg-[#1a1e25]/95 border border-neutral-700/90 shadow-2xl backdrop-blur-md p-2">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-neutral-400 px-1 pb-1.5">
              Vedere Cameră
            </div>
            <div className="grid grid-cols-3 gap-1.5 text-[11px]">
              <button
                type="button"
                onClick={() => handleCameraPreset('fit_model')}
                className="flex flex-col items-center justify-center gap-1 py-2 px-1.5 rounded-lg bg-[#15181d] hover:bg-neutral-800 border border-neutral-800 text-neutral-100 transition"
              >
                <Focus className="w-3.5 h-3.5 text-sky-400" />
                <span>Încadrează</span>
              </button>
              <button
                type="button"
                onClick={() => handleCameraPreset('reset')}
                className="flex flex-col items-center justify-center gap-1 py-2 px-1.5 rounded-lg bg-[#15181d] hover:bg-neutral-800 border border-neutral-800 text-neutral-100 transition"
              >
                <RotateCcw className="w-3.5 h-3.5 text-emerald-400" />
                <span>Reset</span>
              </button>
              <button
                type="button"
                onClick={() => handleCameraPreset('iso')}
                className="flex items-center justify-center py-2 px-1.5 rounded-lg bg-[#15181d] hover:bg-neutral-800 border border-neutral-800 text-neutral-200 transition"
              >
                Izometric
              </button>
              <button
                type="button"
                onClick={() => handleCameraPreset('front')}
                className="flex items-center justify-center py-2 px-1.5 rounded-lg bg-[#15181d] hover:bg-neutral-800 border border-neutral-800 text-neutral-200 transition"
              >
                Față
              </button>
              <button
                type="button"
                onClick={() => handleCameraPreset('side')}
                className="flex items-center justify-center py-2 px-1.5 rounded-lg bg-[#15181d] hover:bg-neutral-800 border border-neutral-800 text-neutral-200 transition"
              >
                Lateral
              </button>
              <button
                type="button"
                onClick={() => handleCameraPreset('top')}
                className="flex items-center justify-center py-2 px-1.5 rounded-lg bg-[#15181d] hover:bg-neutral-800 border border-neutral-800 text-neutral-200 transition"
              >
                Sus
              </button>
            </div>
          </div>
        </>
      )}

      <nav
        aria-label="Navigare mobilă"
        className="grid grid-cols-5 min-h-13 safe-pb bg-[#1a1e24]/95 border-t border-neutral-800 backdrop-blur-md shrink-0 text-[10px] z-30"
      >
        <button
          type="button"
          data-testid="mobile-tab-models"
          onClick={() => {
            setCameraMenuOpen(false);
            if (modelsActive) setLeftSidebarOpen(false);
            else openLeftSidebarWithTab('models', true);
          }}
          className={tabClass(modelsActive)}
        >
          <Boxes className="w-4 h-4" />
          <span>Modele</span>
        </button>

        <button
          type="button"
          data-testid="mobile-tab-parts"
          onClick={() => {
            setCameraMenuOpen(false);
            if (partsActive) setLeftSidebarOpen(false);
            else openLeftSidebarWithTab('all', true);
          }}
          className={tabClass(partsActive)}
        >
          <Layers className="w-4 h-4" />
          <span>Piese</span>
        </button>

        <button
          type="button"
          data-testid="mobile-tab-camera"
          onClick={() => setCameraMenuOpen((v) => !v)}
          className={tabClass(cameraMenuOpen)}
        >
          <Camera className="w-4 h-4" />
          <span>Cameră</span>
        </button>

        <button
          type="button"
          data-testid="mobile-tab-steps"
          onClick={() => {
            setCameraMenuOpen(false);
            setLeftSidebarOpen(false);
            setRightSidebarOpen(false);
            setBuildStepsOpen(!buildStepsOpen);
          }}
          className={tabClass(buildStepsOpen)}
        >
          <ListOrdered className="w-4 h-4" />
          <span>Pași</span>
        </button>

        <button
          type="button"
          data-testid="mobile-tab-inspector"
          onClick={() => {
            setCameraMenuOpen(false);
            toggleRightSidebar(true);
          }}
          className={tabClass(inspectorActive)}
        >
          <span className="relative">
            {editorMode === 'preview' ? (
              <Cog className="w-4 h-4" />
            ) : (
              <SlidersHorizontal className="w-4 h-4" />
            )}
            {hasInspectorBadge && (
              <span className="absolute -top-0.5 -right-1 w-1.5 h-1.5 rounded-full bg-emerald-400" />
            )}
          </span>
          <span>{editorMode === 'preview' ? 'Mecanisme' : 'Inspector'}</span>
        </button>
      </nav>
    </>
  );
};
