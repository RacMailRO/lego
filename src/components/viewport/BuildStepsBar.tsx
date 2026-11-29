import React, { useEffect, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Crosshair,
  History,
  ListOrdered,
  Pause,
  Play,
  Scissors,
  SkipBack,
  SkipForward,
  X,
} from 'lucide-react';
import { getPartDefinition } from '../../parts/library';
import { useStudioStore } from '../../store/useStudioStore';

export const BuildStepsBar: React.FC = () => {
  const buildStepsOpen = useStudioStore((s) => s.buildStepsOpen);
  const setBuildStepsOpen = useStudioStore((s) => s.setBuildStepsOpen);
  const buildStepLimit = useStudioStore((s) => s.buildStepLimit);
  const setBuildStepLimit = useStudioStore((s) => s.setBuildStepLimit);
  const parts = useStudioStore((s) => s.parts);
  const past = useStudioStore((s) => s.past);
  const future = useStudioStore((s) => s.future);
  const selectPart = useStudioStore((s) => s.selectPart);
  const jumpToHistoryIndex = useStudioStore((s) => s.jumpToHistoryIndex);
  const truncatePartsToStep = useStudioStore((s) => s.truncatePartsToStep);

  const [mode, setMode] = useState<'steps' | 'history'>('steps');
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<1 | 2 | 4>(1);

  const totalParts = parts.length;
  const currentStep =
    buildStepLimit === null ? totalParts : Math.max(0, Math.min(buildStepLimit, totalParts));

  useEffect(() => {
    if (!buildStepsOpen || mode !== 'steps' || !playing) return;
    const intervalMs = speed === 4 ? 120 : speed === 2 ? 250 : 500;
    const id = window.setInterval(() => {
      const s = useStudioStore.getState();
      const max = s.parts.length;
      const cur = s.buildStepLimit ?? max;
      if (cur >= max) {
        setPlaying(false);
        return;
      }
      s.setBuildStepLimit(cur + 1);
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [buildStepsOpen, mode, playing, speed]);

  if (!buildStepsOpen) return null;

  const currentPart = currentStep > 0 ? parts[currentStep - 1] : null;
  const currentPartDef = currentPart ? getPartDefinition(currentPart.partId) : null;

  const historyTotal = past.length + 1 + future.length;
  const historyIdx = past.length;

  return (
    <div className="absolute bottom-2 sm:bottom-3 left-1/2 -translate-x-1/2 z-20 w-[min(calc(100%-1rem),720px)] rounded-xl bg-[#15181d]/95 border border-neutral-700/80 shadow-2xl backdrop-blur-md px-2.5 sm:px-3.5 py-2 sm:py-2.5 text-xs text-neutral-200">
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-1 bg-[#1e2228] p-0.5 rounded-lg border border-neutral-700/60">
          <button
            type="button"
            onClick={() => {
              setMode('steps');
              setBuildStepLimit(currentStep);
            }}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium transition ${
              mode === 'steps'
                ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
                : 'text-neutral-400 hover:text-neutral-200'
            }`}
          >
            <ListOrdered className="w-3.5 h-3.5" />
            Pași construcție
          </button>
          <button
            type="button"
            onClick={() => {
              setPlaying(false);
              setMode('history');
              setBuildStepLimit(null);
            }}
            className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-medium transition ${
              mode === 'history'
                ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                : 'text-neutral-400 hover:text-neutral-200'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            Istoric modificări
          </button>
        </div>

        <button
          type="button"
          onClick={() => {
            setPlaying(false);
            setBuildStepsOpen(false);
          }}
          className="p-1 rounded-md text-neutral-400 hover:text-white hover:bg-neutral-800 transition"
          title="Închide (afișează toate piesele)"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {mode === 'steps' ? (
        <div className="space-y-2">
          <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setPlaying(false);
                setBuildStepLimit(0);
              }}
              className="p-2 sm:p-1.5 rounded bg-[#1e2228] hover:bg-neutral-700 text-neutral-300 transition"
              title="Început (0)"
            >
              <SkipBack className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setPlaying(false);
                setBuildStepLimit(Math.max(0, currentStep - 1));
              }}
              className="p-2 sm:p-1.5 rounded bg-[#1e2228] hover:bg-neutral-700 text-neutral-300 transition"
              title="Pasul anterior"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                if (!playing && currentStep >= totalParts) {
                  setBuildStepLimit(0);
                }
                setPlaying((p) => !p);
              }}
              className="px-2.5 py-2 sm:py-1.5 rounded bg-blue-600 hover:bg-blue-500 text-white font-medium flex items-center gap-1 transition"
              title={playing ? 'Pauză' : 'Redă animația pașilor'}
            >
              {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              onClick={() => {
                setPlaying(false);
                setBuildStepLimit(Math.min(totalParts, currentStep + 1));
              }}
              className="p-2 sm:p-1.5 rounded bg-[#1e2228] hover:bg-neutral-700 text-neutral-300 transition"
              title="Pasul următor"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setPlaying(false);
                setBuildStepLimit(totalParts);
              }}
              className="p-2 sm:p-1.5 rounded bg-[#1e2228] hover:bg-neutral-700 text-neutral-300 transition"
              title="Final (toate piesele)"
            >
              <SkipForward className="w-3.5 h-3.5" />
            </button>

            <input
              type="range"
              min={0}
              max={totalParts}
              value={currentStep}
              onChange={(e) => {
                setPlaying(false);
                setBuildStepLimit(Number(e.target.value));
              }}
              className="order-first w-full sm:order-none sm:w-auto sm:flex-1 accent-blue-500 sm:mx-1.5 cursor-pointer"
            />

            <button
              type="button"
              onClick={() => setSpeed((sp) => (sp === 1 ? 2 : sp === 2 ? 4 : 1))}
              className="px-2 py-1.5 sm:px-1.5 sm:py-1 rounded bg-[#1e2228] hover:bg-neutral-700 text-[11px] font-mono text-neutral-300"
              title="Viteză animație"
            >
              {speed}×
            </button>

            <span className="ml-auto sm:ml-0 font-mono text-[11px] text-neutral-300 min-w-[60px] text-right">
              {currentStep} / {totalParts}
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1 border-t border-neutral-800/80 text-[11px]">
            <div className="flex items-center gap-2 min-w-0">
              {currentPart ? (
                <>
                  <span
                    className="w-3 h-3 rounded-sm border border-white/20 shrink-0"
                    style={{ backgroundColor: currentPart.color }}
                  />
                  <span className="text-neutral-400 shrink-0">Pas {currentStep}:</span>
                  <span className="text-neutral-100 font-medium truncate">
                    {currentPartDef?.name ?? currentPart.partId}
                  </span>
                </>
              ) : (
                <span className="text-neutral-500">Scenă goală (începutul construcției)</span>
              )}
            </div>

            {currentPart && (
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => selectPart(currentPart.id, false, true)}
                  className="px-2 py-1 rounded bg-[#1e2228] hover:bg-neutral-700 text-neutral-200 flex items-center gap-1 transition"
                  title="Selectează piesa din acest pas"
                >
                  <Crosshair className="w-3 h-3 text-blue-400" />
                  Selectează
                </button>
                {currentStep < totalParts && (
                  <button
                    type="button"
                    onClick={() => {
                      if (
                        window.confirm(
                          `Păstrezi doar primele ${currentStep} piese și elimini ultimele ${totalParts - currentStep}? (Poți anula cu Ctrl+Z)`
                        )
                      ) {
                        truncatePartsToStep(currentStep);
                      }
                    }}
                    className="px-2 py-1 rounded bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/30 flex items-center gap-1 transition"
                    title="Revino la acest pas eliminând piesele adăugate ulterior (Ctrl+Z anulează)"
                  >
                    <Scissors className="w-3 h-3" />
                    Revino aici
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => jumpToHistoryIndex(Math.max(0, historyIdx - 1))}
              disabled={historyIdx === 0}
              className="p-1.5 rounded bg-[#1e2228] hover:bg-neutral-700 disabled:opacity-40 text-neutral-300 transition"
              title="Modificarea anterioară"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <input
              type="range"
              min={0}
              max={Math.max(0, historyTotal - 1)}
              value={historyIdx}
              onChange={(e) => jumpToHistoryIndex(Number(e.target.value))}
              className="flex-1 accent-amber-500 cursor-pointer"
            />
            <button
              type="button"
              onClick={() => jumpToHistoryIndex(Math.min(historyTotal - 1, historyIdx + 1))}
              disabled={historyIdx >= historyTotal - 1}
              className="p-1.5 rounded bg-[#1e2228] hover:bg-neutral-700 disabled:opacity-40 text-neutral-300 transition"
              title="Modificarea următoare"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
            <span className="font-mono text-[11px] text-neutral-300 min-w-[68px] text-right">
              {historyIdx + 1} / {historyTotal}
            </span>
          </div>
          <div className="text-[11px] text-neutral-400">
            Derulează între ultimele {historyTotal} stări salvate în istoric ({parts.length} piese în starea curentă).
          </div>
        </div>
      )}
    </div>
  );
};
