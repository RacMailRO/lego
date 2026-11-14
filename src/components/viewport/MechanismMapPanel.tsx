import React, { useMemo, useState } from 'react';
import { Eye, EyeOff, Cog, Lock, Move, AlertTriangle, CheckCircle2, RotateCcw } from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import { countAssemblyCollisions, type MechanismAnalysis } from '../../simulation/mechanismGraph';
import { getAssemblyModes } from '../../simulation/kinematicSolver';

interface MechanismMapPanelProps {
  analysis: MechanismAnalysis;
}

export const MechanismMapPanel: React.FC<MechanismMapPanelProps> = ({ analysis }) => {
  const parts = useStudioStore((s) => s.parts);
  const isolatedAssemblyId = useStudioStore((s) => s.isolatedAssemblyId);
  const setIsolatedAssemblyId = useStudioStore((s) => s.setIsolatedAssemblyId);
  const modeValues = useStudioStore((s) => s.previewModeValues);
  const setPreviewModeValue = useStudioStore((s) => s.setPreviewModeValue);
  const resetPreviewPose = useStudioStore((s) => s.resetPreviewPose);

  const [modeIndex, setModeIndex] = useState(0);

  const isolatedAssembly = useMemo(
    () => analysis.assemblies.find((a) => a.id === isolatedAssemblyId) ?? null,
    [analysis.assemblies, isolatedAssemblyId]
  );
  const modes = useMemo(() => (isolatedAssembly ? getAssemblyModes(isolatedAssembly) : []), [isolatedAssembly]);
  const activeMode = modes[Math.min(modeIndex, modes.length - 1)] ?? null;

  const valueDeg = activeMode ? Math.round(((modeValues[activeMode.id] ?? 0) * 180) / Math.PI) : 0;
  const anyDisplaced = Object.values(modeValues).some((v) => v !== 0);

  // Collisions of the parts currently displaced by the active motion against the fixed base
  const collisionCount = useMemo(() => {
    if (!activeMode || (modeValues[activeMode.id] ?? 0) === 0) return 0;
    const moved = new Set(activeMode.members.map((m) => m.partId));
    const updates = parts
      .filter((p) => moved.has(p.id))
      .map((p) => ({ id: p.id, position: p.position, quaternion: p.quaternion }));
    return countAssemblyCollisions(updates, parts, analysis.anchoredIds);
  }, [activeMode, modeValues, parts, analysis.anchoredIds]);

  return (
    <div className="absolute top-14 left-3 z-10 w-72 max-h-[70vh] flex flex-col rounded-lg bg-[#15181d]/92 border border-neutral-700/70 shadow-xl backdrop-blur-md text-xs text-neutral-200 overflow-hidden">
      <div className="px-3 py-2 border-b border-neutral-800 flex items-center justify-between bg-[#1b1f26]/90">
        <div className="flex items-center gap-1.5 font-semibold text-emerald-300">
          <Cog className="w-3.5 h-3.5" />
          <span>Harta Mecanisme (DOF)</span>
        </div>
        <div className="flex items-center gap-1">
          {anyDisplaced && (
            <button
              type="button"
              onClick={resetPreviewPose}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 text-[11px] text-neutral-200 transition"
              title="Readuce toate piesele în poziția de repaus"
            >
              <RotateCcw className="w-3 h-3" /> Repaus
            </button>
          )}
          {isolatedAssembly && (
            <button
              type="button"
              onClick={() => setIsolatedAssemblyId(null)}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 text-[11px] text-neutral-200 transition"
            >
              <Eye className="w-3 h-3" /> Arată tot
            </button>
          )}
        </div>
      </div>

      {/* DOF Summary */}
      <div className="px-3 py-1.5 border-b border-neutral-800/80 flex items-center justify-between text-[11px] bg-[#13161b]/70">
        <span className="inline-flex items-center gap-1 text-neutral-400">
          <Lock className="w-3 h-3 text-neutral-500" />
          Ancorate: <strong className="text-neutral-200">{analysis.anchoredIds.size}</strong>
        </span>
        <span className="inline-flex items-center gap-1 text-emerald-400">
          <Move className="w-3 h-3" />
          Mobile: <strong>{analysis.movableIds.size}</strong>
        </span>
      </div>

      {/* Isolated Assembly Controls */}
      {isolatedAssembly && activeMode && (
        <div className="px-3 py-2 border-b border-emerald-500/30 bg-emerald-950/30 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-emerald-200 truncate" title={isolatedAssembly.name}>
              {isolatedAssembly.name}
            </span>
            <span className="shrink-0 text-[11px] text-emerald-300/80">
              {isolatedAssembly.partIds.length} piese
            </span>
          </div>

          {/* One entry per independent motion of this assembly */}
          {modes.length > 1 ? (
            <select
              value={Math.min(modeIndex, modes.length - 1)}
              onChange={(e) => setModeIndex(Number(e.target.value))}
              title="Mișcările independente ale acestui subansamblu"
              className="w-full bg-[#15181d] border border-emerald-800/60 rounded px-1.5 py-1 text-[11px] text-emerald-100 focus:outline-none"
            >
              {modes.map((mode, i) => (
                <option key={mode.id} value={i}>
                  {i + 1}/{modes.length} · {mode.name}
                </option>
              ))}
            </select>
          ) : (
            <div className="text-[11px] text-emerald-100 truncate" title={activeMode.name}>
              {activeMode.name}
            </div>
          )}
          <div className="text-[11px] text-emerald-300/80 truncate" title={activeMode.summary}>
            Mișcă: {activeMode.summary}
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between text-[10px] text-neutral-400">
              <span>Testare unghi</span>
              <span className="flex items-center gap-1.5">
                <span className="font-mono text-emerald-300">{valueDeg}°</span>
                <button
                  type="button"
                  onClick={() => setPreviewModeValue(activeMode.id, 0)}
                  className="p-0.5 rounded hover:bg-emerald-900/50 text-emerald-300"
                  title="Resetează această mișcare"
                >
                  <RotateCcw className="w-3 h-3" />
                </button>
              </span>
            </div>
            <input
              type="range"
              min={-180}
              max={180}
              step={2}
              value={valueDeg}
              onChange={(e) => setPreviewModeValue(activeMode.id, (Number(e.target.value) * Math.PI) / 180)}
              className="w-full accent-emerald-400 cursor-pointer"
            />
          </div>
          <div className="flex items-center gap-1.5 text-[11px]">
            {collisionCount === 0 ? (
              <span className="inline-flex items-center gap-1 text-emerald-400">
                <CheckCircle2 className="w-3 h-3" /> 0 coliziuni cu șasiul
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-amber-400">
                <AlertTriangle className="w-3 h-3" /> {collisionCount} coliziuni detectate
              </span>
            )}
          </div>
        </div>
      )}

      {/* Assembly List */}
      <div className="flex-1 overflow-y-auto p-1.5 space-y-1">
        {analysis.assemblies.length === 0 ? (
          <div className="px-2 py-3 text-center text-[11px] text-neutral-500">
            Nu au fost detectate ansambluri mobile.
          </div>
        ) : (
          analysis.assemblies.map((asm) => {
            const isIso = isolatedAssemblyId === asm.id;
            return (
              <div
                key={asm.id}
                className={`flex items-center justify-between gap-2 px-2 py-1.5 rounded border transition ${
                  isIso
                    ? 'bg-emerald-600/20 border-emerald-500/50 text-emerald-100'
                    : 'bg-[#1b1f26]/70 border-neutral-800/80 hover:border-neutral-700 text-neutral-300'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[11px] font-medium truncate" title={asm.name}>
                    {asm.name}
                  </div>
                  <div className="text-[10px] text-neutral-400 truncate">
                    {asm.partIds.length} piese • {asm.gearRatioSummary}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setModeIndex(0);
                    setIsolatedAssemblyId(isIso ? null : asm.id);
                  }}
                  className={`shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded text-[10px] font-medium transition ${
                    isIso
                      ? 'bg-emerald-500/30 text-emerald-200 hover:bg-emerald-500/40'
                      : 'bg-neutral-800 text-neutral-300 hover:bg-neutral-700'
                  }`}
                  title={isIso ? 'Arată tot modelul' : 'Izolează acest ansamblu'}
                >
                  {isIso ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                  {isIso ? 'Ieși' : 'Izolează'}
                </button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
