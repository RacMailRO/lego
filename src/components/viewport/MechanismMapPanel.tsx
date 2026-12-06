import React, { useEffect, useMemo, useState } from 'react';
import { Eye, EyeOff, Cog, Lock, Move, AlertTriangle, CheckCircle2, RotateCcw, Play, Pause, Zap, ChevronDown, ChevronRight, Search } from 'lucide-react';
import { AssemblyPartsTree } from '../layout/AssemblyPartsTree';
import { getPreviewModeLimits } from '../../simulation/previewSession';
import { useStudioStore } from '../../store/useStudioStore';
import { type MechanismAnalysis } from '../../simulation/mechanismGraph';
import { getAssemblyModes } from '../../simulation/kinematicSolver';
import { getPartDefinition } from '../../parts/library';
import { getPartLocalConnectors } from '../../simulation/sceneMates';
import { isRotaryMotorPart } from '../../simulation/sceneMobility';

interface MechanismMapPanelProps {
  analysis: MechanismAnalysis;
  expanded?: boolean;
  /** Fills its parent (a sidebar tab) instead of docking under it with a height cap */
  embedded?: boolean;
}

export const MechanismMapPanel: React.FC<MechanismMapPanelProps> = ({
  analysis,
  expanded = false,
  embedded = false,
}) => {
  const parts = useStudioStore((s) => s.parts);
  const previewSession = useStudioStore((s) => s.previewSession);
  const isolatedAssemblyId = useStudioStore((s) => s.isolatedAssemblyId);
  const setIsolatedAssemblyId = useStudioStore((s) => s.setIsolatedAssemblyId);
  const modeValues = useStudioStore((s) => s.previewModeValues);
  const setPreviewModeValue = useStudioStore((s) => s.setPreviewModeValue);
  const resetPreviewPose = useStudioStore((s) => s.resetPreviewPose);
  const motorPlaying = useStudioStore((s) => s.motorPlaying);
  const motorRpm = useStudioStore((s) => s.motorRpm);
  const gearboxSlideX = useStudioStore((s) => s.gearboxSlideX);
  const gearboxSelectorStates = useStudioStore((s) => s.gearboxSelectorStates);
  const setMotorPlaying = useStudioStore((s) => s.setMotorPlaying);
  const setMotorRpm = useStudioStore((s) => s.setMotorRpm);
  const setGearboxSlideX = useStudioStore((s) => s.setGearboxSlideX);
  const setGearboxSelectorState = useStudioStore((s) => s.setGearboxSelectorState);
  const commitGearboxSelectorFromMode = useStudioStore((s) => s.commitGearboxSelectorFromMode);
  const autoResolveOverlaps = useStudioStore((s) => s.autoResolveOverlaps);
  const previewCollisionDebug = useStudioStore((s) => s.previewCollisionDebug);
  const showCollisionXRay = useStudioStore((s) => s.showCollisionXRay);
  const setShowCollisionXRay = useStudioStore((s) => s.setShowCollisionXRay);
  const collisionCount = useStudioStore((s) => s.previewCollisionCount);
  const restOverlapCount = previewSession?.collisionContext.restOverlaps.size ?? 0;

  const restParts = previewSession?.restParts ?? parts;
  const collisionDebugNames = useMemo(() => {
    if (!previewCollisionDebug) return null;
    const partMap = new Map(restParts.map((p) => [p.id, p]));
    const labelFor = (id: string) => {
      const p = partMap.get(id);
      if (!p) return id;
      return getPartDefinition(p.partId)?.name ?? p.partId;
    };
    const moving = Array.from(new Set(previewCollisionDebug.movingIds.map(labelFor)));
    const obstacle = Array.from(new Set(previewCollisionDebug.obstacleIds.map(labelFor)));
    return { moving, obstacle };
  }, [previewCollisionDebug, restParts]);

  const hasMotor = useMemo(
    () => restParts.some((p) => isRotaryMotorPart(p, getPartLocalConnectors(p))),
    [restParts]
  );
  const hasGearboxSlide = Boolean(
    previewSession && Object.keys(previewSession.gearboxBaseX).length > 0
  );
  const gearboxSelectors = previewSession?.baseGearboxSelectors ?? analysis.gearboxSelectors ?? [];
  const gearboxStageLabel = useMemo(() => {
    const mode = analysis.assemblies
      .flatMap(getAssemblyModes)
      .find((m) => m.members.some((r) => r.partId === 'gb-knob-top' && r.mode === 'rotate'));
    const botRatio = mode?.members.find((r) => r.partId === 'gb-axle-bot')?.ratio ?? 0;
    const topRatio = mode?.members.find((r) => r.partId === 'gb-knob-top')?.ratio ?? 0;
    if (!mode || Math.abs(botRatio) < 1e-6 || Math.abs(topRatio) < 1e-6) {
      return 'Neutru (0.00x)';
    }
    const rel = Math.abs(topRatio / botRatio);
    return rel > 0.7 ? `Treapta 1 (${rel.toFixed(2)}x)` : `Treapta 2 (${rel.toFixed(2)}x)`;
  }, [analysis.assemblies]);

  const [modeIndex, setModeIndex] = useState(0);
  const [controlsOpen, setControlsOpen] = useState(true);
  const [openAssemblies, setOpenAssemblies] = useState<Record<string, boolean>>({});
  const [assemblySearch, setAssemblySearch] = useState('');
  const visibleAssemblies = useMemo(() => {
    const q = assemblySearch.trim().toLowerCase();
    if (!q) return analysis.assemblies;
    const partName = new Map(restParts.map((p) => [p.id, (getPartDefinition(p.partId)?.name ?? p.name).toLowerCase()]));
    return analysis.assemblies.filter(
      (a) => a.name.toLowerCase().includes(q) || a.partIds.some((id) => partName.get(id)?.includes(q))
    );
  }, [analysis.assemblies, assemblySearch, restParts]);

  const isolatedAssembly = useMemo(
    () => analysis.assemblies.find((a) => a.id === isolatedAssemblyId) ?? null,
    [analysis.assemblies, isolatedAssemblyId]
  );
  const modes = useMemo(() => (isolatedAssembly ? getAssemblyModes(isolatedAssembly) : []), [isolatedAssembly]);
  const activeMode = modes[Math.min(modeIndex, modes.length - 1)] ?? null;

  const modeLimits = useMemo(() => {
    if (!previewSession || !activeMode) return null;
    return getPreviewModeLimits(previewSession, activeMode.id);
  }, [previewSession, activeMode]);

  const minDeg = modeLimits
    ? modeLimits.boundedNeg
      ? Math.ceil((modeLimits.minRad * 180) / Math.PI)
      : Math.round((modeLimits.minRad * 180) / Math.PI)
    : -180;
  const maxDeg = modeLimits
    ? modeLimits.boundedPos
      ? Math.floor((modeLimits.maxRad * 180) / Math.PI)
      : Math.round((modeLimits.maxRad * 180) / Math.PI)
    : 180;

  const valueDeg = activeMode ? Math.round(((modeValues[activeMode.id] ?? 0) * 180) / Math.PI) : 0;
  const anyDisplaced = Object.values(modeValues).some((v) => v !== 0);
  const [autoOscillating, setAutoOscillating] = useState(false);

  useEffect(() => {
    setAutoOscillating(false);
  }, [activeMode?.id, isolatedAssembly]);

  useEffect(() => {
    if (!autoOscillating || !activeMode) return;
    const lowDeg = modeLimits?.boundedNeg ? minDeg : Math.max(minDeg, -90);
    const highDeg = modeLimits?.boundedPos ? maxDeg : Math.min(maxDeg, 90);
    const span = highDeg - lowDeg;
    if (span <= 1) return;
    const startTime = performance.now();
    const mid = (lowDeg + highDeg) * 0.5;
    const amp = span * 0.5;
    let rafId = 0;
    const tick = () => {
      const elapsedSec = (performance.now() - startTime) / 1000;
      const deg = mid + amp * Math.sin(elapsedSec * 1.6);
      setPreviewModeValue(activeMode.id, (deg * Math.PI) / 180);
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [
    autoOscillating,
    activeMode,
    minDeg,
    maxDeg,
    modeLimits?.boundedNeg,
    modeLimits?.boundedPos,
    setPreviewModeValue,
  ]);

  return (
    <div
      className={`flex flex-col bg-[#15181d] text-xs text-neutral-200 ${
        embedded
          ? 'flex-1 min-h-0 overflow-y-auto'
          : `border-t border-neutral-800 overflow-hidden shrink-0 ${expanded ? 'max-h-[58dvh]' : 'max-h-[45vh]'}`
      }`}
    >
      {(!embedded || anyDisplaced || isolatedAssembly) && (
      <div className="px-3 py-2 border-b border-neutral-800 flex items-center justify-between bg-[#1b1f26]">
        <div className="flex items-center gap-1.5 font-semibold text-emerald-300">
          {!embedded && (
            <>
              <Cog className="w-3.5 h-3.5" />
              <span>Harta Mecanisme (DOF)</span>
            </>
          )}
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
      )}

      {/* DOF Summary */}
      <div className="px-3 py-1.5 border-b border-neutral-800/80 flex items-center justify-between text-[11px] bg-[#13161b]/70">
        <span className="inline-flex items-center gap-1 text-neutral-400">
          <Lock className="w-3 h-3 text-neutral-500" />
          Ancorate: <strong className="text-neutral-200">{analysis.anchoredIds.size}</strong>
        </span>
        {(analysis.passiveDof ?? 0) > 0 && (
          <span
            className="text-[10px] text-neutral-500"
            title="Grade de libertate pasive (pini/bucșe/bielete care se rotesc în gol) filtrate automat"
          >
            +{analysis.passiveDof} pasive
          </span>
        )}
        <span className="inline-flex items-center gap-1 text-emerald-400">
          <Move className="w-3 h-3" />
          Mobile: <strong>{analysis.movableIds.size}</strong>
        </span>
      </div>

      {/* Overlap warning + Auto-Resolve */}
      {restOverlapCount > 0 && (
        <div className="px-3 py-1.5 border-b border-amber-500/40 bg-amber-950/40 flex items-center justify-between gap-2 text-[11px]">
          <span className="inline-flex items-center gap-1 text-amber-300">
            <AlertTriangle className="w-3 h-3 shrink-0" />
            {restOverlapCount} suprapuneri
          </span>
          <button
            type="button"
            onClick={autoResolveOverlaps}
            className="px-2 py-0.5 rounded bg-amber-600 hover:bg-amber-500 text-white font-medium transition"
          >
            Autorezolvă
          </button>
        </div>
      )}

      {/* Motor & Gearbox Controls */}
      {(hasMotor || hasGearboxSlide || gearboxSelectors.length > 0) && (
        <div className="border-b border-amber-500/30 bg-amber-950/20">
          <button
            type="button"
            onClick={() => setControlsOpen((v) => !v)}
            className="w-full px-3 py-1.5 flex items-center gap-1 text-[11px] font-semibold text-amber-300 hover:bg-amber-950/40"
          >
            {controlsOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
            Comenzi
            <span className="ml-auto text-[10px] font-normal text-neutral-400">
              {[hasMotor ? 'motor' : '', gearboxSelectors.length ? `${gearboxSelectors.length} selectoare` : '']
                .filter(Boolean)
                .join(' • ')}
            </span>
          </button>
          {controlsOpen && (
          <div className="px-3 pb-2 space-y-2">
          {hasMotor && (
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-300">
                  <Zap className="w-3 h-3" /> Motor ({motorRpm} RPM)
                </span>
                <button
                  type="button"
                  onClick={() => setMotorPlaying(!motorPlaying)}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium transition ${
                    motorPlaying
                      ? 'bg-amber-600/80 hover:bg-amber-500 text-white'
                      : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                  }`}
                >
                  {motorPlaying ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                  {motorPlaying ? 'Pauză' : 'Pornește'}
                </button>
              </div>
              <input
                type="range"
                min={-180}
                max={180}
                step={15}
                value={motorRpm}
                onChange={(e) => setMotorRpm(Number(e.target.value))}
                className="w-full accent-amber-400 cursor-pointer h-1.5"
                title="Viteza motorului (RPM)"
              />
            </div>
          )}

          {hasGearboxSlide && (
            <div className="space-y-1.5 pt-1 border-t border-amber-500/20">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="text-neutral-300 font-medium">Glisare ax mijloc</span>
                <span className="text-emerald-300 font-semibold">{gearboxStageLabel}</span>
              </div>
              <input
                type="range"
                min={0}
                max={2.0}
                step={0.05}
                value={gearboxSlideX}
                onChange={(e) => setGearboxSlideX(Number(e.target.value))}
                className="w-full accent-emerald-400 cursor-pointer h-1.5"
                title="Glisează axul din mijloc pentru a schimba treapta"
              />
              <div className="grid grid-cols-3 gap-1">
                <button
                  type="button"
                  onClick={() => setGearboxSlideX(0)}
                  className={`py-0.5 rounded text-[10px] font-medium transition ${
                    gearboxSlideX < 0.5
                      ? 'bg-emerald-600 text-white'
                      : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                  }`}
                >
                  1:1 (T1)
                </button>
                <button
                  type="button"
                  onClick={() => setGearboxSlideX(1.0)}
                  className={`py-0.5 rounded text-[10px] font-medium transition ${
                    gearboxSlideX >= 0.5 && gearboxSlideX <= 1.5
                      ? 'bg-emerald-600 text-white'
                      : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                  }`}
                >
                  Neutru
                </button>
                <button
                  type="button"
                  onClick={() => setGearboxSlideX(2.0)}
                  className={`py-0.5 rounded text-[10px] font-medium transition ${
                    gearboxSlideX > 1.5
                      ? 'bg-emerald-600 text-white'
                      : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                  }`}
                >
                  1:3 (T2)
                </button>
              </div>
            </div>
          )}

          {gearboxSelectors.map((sel) => {
            const st = gearboxSelectorStates[sel.id] ?? 0;
            const statusLabel =
              st === -1 ? (sel.negLabel ?? 'Cuplat (-)') : st === 1 ? (sel.posLabel ?? 'Cuplat (+)') : 'Neutru';
            const cols = 1 + (sel.negGearPartId ? 1 : 0) + (sel.posGearPartId ? 1 : 0);
            const gridColsClass = cols === 3 ? 'grid-cols-3' : 'grid-cols-2';
            return (
              <div key={sel.id} className="space-y-1 pt-1 border-t border-amber-500/20 first:border-t-0 first:pt-0">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="text-neutral-300 font-medium">{sel.label}</span>
                  <span className="text-emerald-300 font-semibold truncate">{statusLabel}</span>
                </div>
                <div className={`grid ${gridColsClass} gap-1`}>
                  {sel.negGearPartId && (
                    <button
                      type="button"
                      onClick={() => setGearboxSelectorState(sel.id, -1)}
                      className={`py-0.5 px-1 rounded text-[10px] font-medium truncate transition ${
                        st === -1
                          ? 'bg-emerald-600 text-white'
                          : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                      }`}
                      title={sel.negLabel ?? 'Cuplat (-)'}
                    >
                      {sel.negLabel ?? 'Cuplat (-)'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setGearboxSelectorState(sel.id, 0)}
                    className={`py-0.5 px-1 rounded text-[10px] font-medium transition ${
                      st === 0
                        ? 'bg-emerald-600 text-white'
                        : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                    }`}
                  >
                    Neutru
                  </button>
                  {sel.posGearPartId && (
                    <button
                      type="button"
                      onClick={() => setGearboxSelectorState(sel.id, 1)}
                      className={`py-0.5 px-1 rounded text-[10px] font-medium truncate transition ${
                        st === 1
                          ? 'bg-emerald-600 text-white'
                          : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                      }`}
                      title={sel.posLabel ?? 'Cuplat (+)'}
                    >
                      {sel.posLabel ?? 'Cuplat (+)'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          </div>
          )}
        </div>
      )}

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
                  onClick={() => setAutoOscillating((v) => !v)}
                  className={`p-0.5 rounded transition ${
                    autoOscillating
                      ? 'bg-emerald-600 text-white'
                      : 'hover:bg-emerald-900/50 text-emerald-300'
                  }`}
                  title={autoOscillating ? 'Oprește animația' : 'Animează automat între limite'}
                >
                  {autoOscillating ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAutoOscillating(false);
                    setPreviewModeValue(activeMode.id, 0);
                  }}
                  className="p-0.5 rounded hover:bg-emerald-900/50 text-emerald-300"
                  title="Resetează această mișcare"
                >
                  <RotateCcw className="w-3 h-3" />
                </button>
              </span>
            </div>
            <input
              type="range"
              min={minDeg}
              max={maxDeg}
              step={1}
              value={Math.max(minDeg, Math.min(maxDeg, valueDeg))}
              onChange={(e) => setPreviewModeValue(activeMode.id, (Number(e.target.value) * Math.PI) / 180)}
              onPointerUp={() => commitGearboxSelectorFromMode(activeMode.id)}
              onTouchEnd={() => commitGearboxSelectorFromMode(activeMode.id)}
              className="w-full accent-emerald-400 cursor-pointer"
            />
            <div className="text-[10px] text-neutral-400">
              {modeLimits && (modeLimits.boundedNeg || modeLimits.boundedPos)
                ? `Limită fizică (OBB): ${minDeg}° … ${maxDeg}°`
                : 'Cursă liberă: ±180° (fără blocaj)'}
            </div>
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
          {collisionDebugNames && (
            <div
              className="rounded border border-orange-500/40 bg-orange-950/30 px-2 py-1 text-[10px] space-y-0.5"
              data-testid="collision-xray-legend"
            >
              <label className="flex items-center justify-between gap-2 font-semibold text-orange-300 cursor-pointer">
                <span>Oprit de coliziune</span>
                <span className="inline-flex items-center gap-1 font-normal text-neutral-300">
                  <input
                    type="checkbox"
                    checked={showCollisionXRay}
                    onChange={(e) => setShowCollisionXRay(e.target.checked)}
                    className="accent-orange-400"
                  />
                  X-Ray în scenă
                </span>
              </label>
              <div className="text-amber-200 truncate" title={collisionDebugNames.moving.join(', ')}>
                Mobil (portocaliu): {collisionDebugNames.moving.join(', ')}
              </div>
              <div className="text-red-300 truncate" title={collisionDebugNames.obstacle.join(', ')}>
                Obstacol (roșu): {collisionDebugNames.obstacle.join(', ')}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Assembly List */}
      <div className={`${embedded ? '' : 'flex-1 overflow-y-auto'} p-1.5 space-y-1`}>
        {analysis.assemblies.length > 6 && (
          <div className="relative">
            <Search className="w-3 h-3 absolute left-2 top-1/2 -translate-y-1/2 text-neutral-500" />
            <input
              type="text"
              value={assemblySearch}
              onChange={(e) => setAssemblySearch(e.target.value)}
              placeholder={`Caută în ${analysis.assemblies.length} ansambluri sau piese...`}
              className="w-full pl-6 pr-2 py-1 rounded bg-[#1b1f26] border border-neutral-800 text-[11px] text-neutral-200 placeholder-neutral-500 focus:outline-none focus:border-blue-500/60"
            />
          </div>
        )}
        {analysis.assemblies.length === 0 ? (
          <div className="px-2 py-3 text-center text-[11px] text-neutral-500">
            Nu au fost detectate ansambluri mobile.
          </div>
        ) : visibleAssemblies.length === 0 ? (
          <div className="px-2 py-3 text-center text-[11px] text-neutral-500">Niciun rezultat.</div>
        ) : (
          visibleAssemblies.map((asm) => {
            const isIso = isolatedAssemblyId === asm.id;
            const isOpen = Boolean(openAssemblies[asm.id]);
            return (
              <div
                key={asm.id}
                className={`rounded border transition ${
                  isIso
                    ? 'bg-emerald-600/20 border-emerald-500/50 text-emerald-100'
                    : 'bg-[#1b1f26]/70 border-neutral-800/80 hover:border-neutral-700 text-neutral-300'
                }`}
              >
                <div className="flex items-center justify-between gap-1.5 px-1.5 py-1.5">
                  <button
                    type="button"
                    onClick={() => setOpenAssemblies((prev) => ({ ...prev, [asm.id]: !prev[asm.id] }))}
                    className="flex items-center gap-1 min-w-0 flex-1 text-left"
                    title={isOpen ? 'Restrânge piesele' : 'Arată piesele mecanismului'}
                  >
                    {isOpen ? (
                      <ChevronDown className="w-3 h-3 shrink-0 text-neutral-400" />
                    ) : (
                      <ChevronRight className="w-3 h-3 shrink-0 text-neutral-400" />
                    )}
                    <span className="min-w-0">
                      <span className="block text-[11px] font-medium truncate" title={asm.name}>
                        {asm.name}
                      </span>
                      <span className="block text-[10px] text-neutral-400 truncate">
                        {asm.partIds.length} piese • {asm.gearRatioSummary}
                      </span>
                    </span>
                  </button>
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
                {isOpen && (
                  <div className="pb-1.5 pr-1 border-t border-neutral-800/60 pt-1">
                    <AssemblyPartsTree partIds={asm.partIds} indent={10} />
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
