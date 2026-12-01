import React from 'react';
import * as THREE from 'three';
import {
  Copy,
  Eye,
  EyeOff,
  Focus,
  Link2,
  MousePointer,
  Move,
  Network,
  Redo2,
  RotateCw,
  Ruler,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import { getRotationPivotForSelection } from '../../snap/pivotSolver';
import type { ToolMode } from '../../core/types';

const TOOLS: ReadonlyArray<readonly [ToolMode, typeof MousePointer, string]> = [
  ['select', MousePointer, 'Selectează'],
  ['move', Move, 'Mută'],
  ['rotate', RotateCw, 'Rotește'],
  ['connect', Link2, 'Conectează'],
  ['measure', Ruler, 'Măsoară'],
];

const AXES = {
  x: new THREE.Vector3(1, 0, 0),
  y: new THREE.Vector3(0, 1, 0),
  z: new THREE.Vector3(0, 0, 1),
} as const;

/** Rotate the current selection 90° around a world axis (same as the Q/E/W/S/A/D keys). */
function rotateSelection90(axis: keyof typeof AXES) {
  const state = useStudioStore.getState();
  if (state.selectedIds.length === 0) return;
  const pivotInfo = getRotationPivotForSelection(
    state.selectedIds,
    state.parts,
    state.connections,
    state.rotationPivotMode,
    state.activePivotConnectionId
  );
  const pivot = pivotInfo?.position ?? [0, 0, 0];
  const dq = new THREE.Quaternion().setFromAxisAngle(AXES[axis], Math.PI / 2);
  state.rotateSelectionDelta([dq.x, dq.y, dq.z, dq.w], pivot, true);
  state.pruneConnections();
  state.showViewportToast(`Rotire 90° pe ${axis.toUpperCase()}`);
}

/** True when the touch selection bar is on screen (used to keep other overlays out of its way). */
export function useMobileSelectionBarVisible(isMobile: boolean): boolean {
  const editorMode = useStudioStore((s) => s.editorMode);
  const hasSelection = useStudioStore((s) => s.selectedIds.length > 0);
  const buildStepsOpen = useStudioStore((s) => s.buildStepsOpen);
  return isMobile && editorMode === 'edit' && hasSelection && !buildStepsOpen;
}

const railBtn = (active: boolean, disabled = false) =>
  `w-10 h-10 flex items-center justify-center rounded-lg transition ${
    disabled
      ? 'text-neutral-600'
      : active
        ? 'bg-blue-600/30 text-blue-200 border border-blue-500/50'
        : 'text-neutral-300 active:bg-neutral-700 border border-transparent'
  }`;

const actionBtn =
  'shrink-0 min-w-14 h-12 px-1.5 flex flex-col items-center justify-center gap-0.5 rounded-lg bg-[#1e2228] border border-neutral-700/70 text-[10px] text-neutral-200 active:bg-neutral-700 transition';

/**
 * Touch-first editing controls for phones: a vertical tool rail (tools + undo/redo)
 * and, when something is selected, a bottom action bar replacing the keyboard shortcuts.
 */
export const MobileEditHud: React.FC = () => {
  const editorMode = useStudioStore((s) => s.editorMode);
  const partsCount = useStudioStore((s) => s.parts.length);
  const activeTool = useStudioStore((s) => s.activeTool);
  const canUndo = useStudioStore((s) => s.past.length > 0);
  const canRedo = useStudioStore((s) => s.future.length > 0);
  const selectedCount = useStudioStore((s) => s.selectedIds.length);
  const firstSelectedName = useStudioStore((s) =>
    s.selectedIds.length === 1 ? s.parts.find((p) => p.id === s.selectedIds[0])?.name ?? null : null
  );
  const setActiveTool = useStudioStore((s) => s.setActiveTool);
  const undo = useStudioStore((s) => s.undo);
  const redo = useStudioStore((s) => s.redo);
  const clearSelection = useStudioStore((s) => s.clearSelection);
  const duplicateSelection = useStudioStore((s) => s.duplicateSelection);
  const deleteSelection = useStudioStore((s) => s.deleteSelection);
  const hideSelectedParts = useStudioStore((s) => s.hideSelectedParts);
  const selectConnectedAssembly = useStudioStore((s) => s.selectConnectedAssembly);
  const triggerCamera = useStudioStore((s) => s.triggerCamera);
  const hiddenCount = useStudioStore((s) => s.hiddenPartIds.length);
  const showAllParts = useStudioStore((s) => s.showAllParts);
  const selectionBarVisible = useMobileSelectionBarVisible(true);

  if (editorMode !== 'edit' || partsCount === 0) return null;

  return (
    <>
      <div
        className="absolute left-2 top-2 z-20 flex flex-col gap-0.5 p-1 rounded-xl bg-[#15181d]/90 border border-neutral-700/80 shadow-xl backdrop-blur-md"
        data-testid="mobile-tool-rail"
      >
        {TOOLS.map(([toolId, Icon, label]) => (
          <button
            key={toolId}
            type="button"
            onClick={() => setActiveTool(toolId)}
            className={railBtn(activeTool === toolId)}
            aria-label={label}
            aria-pressed={activeTool === toolId}
            title={label}
          >
            <Icon className="w-4.5 h-4.5" />
          </button>
        ))}
        <div className="h-px my-0.5 bg-neutral-700/80" />
        <button
          type="button"
          onClick={undo}
          disabled={!canUndo}
          className={railBtn(false, !canUndo)}
          aria-label="Undo"
          title="Undo"
        >
          <Undo2 className="w-4.5 h-4.5" />
        </button>
        <button
          type="button"
          onClick={redo}
          disabled={!canRedo}
          className={railBtn(false, !canRedo)}
          aria-label="Redo"
          title="Redo"
        >
          <Redo2 className="w-4.5 h-4.5" />
        </button>
        {hiddenCount > 0 && (
          <button
            type="button"
            onClick={showAllParts}
            className={`${railBtn(false)} relative text-amber-300`}
            aria-label={`Arată ${hiddenCount} piese ascunse`}
            title="Arată piesele ascunse"
          >
            <Eye className="w-4.5 h-4.5" />
            <span className="absolute -top-0.5 -right-0.5 min-w-4 h-4 px-0.5 rounded-full bg-amber-500 text-[9px] font-bold text-black leading-4 text-center">
              {hiddenCount > 99 ? '99+' : hiddenCount}
            </span>
          </button>
        )}
      </div>

      {selectionBarVisible && (
        <div
          className="absolute left-2 right-2 bottom-2 z-20 rounded-xl bg-[#15181d]/95 border border-neutral-700/80 shadow-2xl backdrop-blur-md p-1.5 space-y-1.5"
          data-testid="mobile-selection-bar"
        >
          <div className="flex items-center gap-2 px-1">
            <span className="w-2 h-2 rounded-full bg-sky-400 shrink-0" />
            <span className="flex-1 min-w-0 truncate text-xs font-medium text-neutral-100">
              {selectedCount === 1 && firstSelectedName
                ? firstSelectedName
                : `${selectedCount} piese selectate`}
            </span>
            <button
              type="button"
              onClick={clearSelection}
              className="shrink-0 w-8 h-8 -my-1 flex items-center justify-center rounded-lg text-neutral-400 active:bg-neutral-700"
              aria-label="Deselectează"
              title="Deselectează"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="flex gap-1.5 overflow-x-auto overscroll-x-contain pb-0.5 [scrollbar-width:none]">
            {(['y', 'x', 'z'] as const).map((axis) => (
              <button
                key={axis}
                type="button"
                onClick={() => rotateSelection90(axis)}
                className={actionBtn}
                aria-label={`Rotește 90° pe ${axis.toUpperCase()}`}
              >
                <RotateCw
                  className={`w-4 h-4 ${
                    axis === 'x' ? 'text-red-400' : axis === 'y' ? 'text-green-400' : 'text-blue-400'
                  }`}
                />
                <span>90° {axis.toUpperCase()}</span>
              </button>
            ))}
            <button type="button" onClick={selectConnectedAssembly} className={actionBtn}>
              <Network className="w-4 h-4 text-purple-300" />
              <span>Ansamblu</span>
            </button>
            <button type="button" onClick={() => triggerCamera('fit_selection')} className={actionBtn}>
              <Focus className="w-4 h-4 text-sky-400" />
              <span>Încadrează</span>
            </button>
            <button type="button" onClick={duplicateSelection} className={actionBtn}>
              <Copy className="w-4 h-4" />
              <span>Duplică</span>
            </button>
            <button type="button" onClick={hideSelectedParts} className={actionBtn}>
              <EyeOff className="w-4 h-4" />
              <span>Ascunde</span>
            </button>
            <button
              type="button"
              onClick={deleteSelection}
              className={`${actionBtn} !bg-rose-950/50 !border-rose-500/40 !text-rose-200`}
            >
              <Trash2 className="w-4 h-4" />
              <span>Șterge</span>
            </button>
          </div>
        </div>
      )}
    </>
  );
};
