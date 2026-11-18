import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import {
  Anchor,
  ArrowLeftRight,
  CheckCircle2,
  Compass,
  Lock,
  Move,
  RotateCcw,
  Ruler,
  Sliders,
  Unlock,
  X,
  AlertTriangle,
} from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import { getPartDefinition } from '../../parts/library';
import { analyzeMechanisms, type MechanismAnalysis } from '../../simulation/mechanismGraph';
import {
  composePreviewPoses,
  getAssemblyModes,
  pickModeForPart,
  type RestPose,
} from '../../simulation/kinematicSolver';
import {
  getPartLocalAxis,
  measureRelativeAngleDeg,
  measureRelativeDistance,
  solveRelativeConstraint,
  type AxisChoice,
} from '../../simulation/relativeConstraintSolver';
import type { PartInstance } from '../../core/types';

type PanelTab = 'dof' | 'constraint';
type ConstraintKind = 'angle' | 'distance' | 'coaxial';

function partLabel(part: PartInstance | undefined): string {
  if (!part) return '—';
  return part.name || getPartDefinition(part.partId)?.name || part.partId;
}

export const ConnectAlignPanel: React.FC = () => {
  const parts = useStudioStore((s) => s.parts);
  const connections = useStudioStore((s) => s.connections);
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const alignPinnedIds = useStudioStore((s) => s.alignPinnedIds);
  const connectGizmoMode = useStudioStore((s) => s.connectGizmoMode);
  const setConnectGizmoMode = useStudioStore((s) => s.setConnectGizmoMode);
  const toggleAlignPin = useStudioStore((s) => s.toggleAlignPin);
  const removeAlignPin = useStudioStore((s) => s.removeAlignPin);
  const clearAlignPins = useStudioStore((s) => s.clearAlignPins);
  const pushHistory = useStudioStore((s) => s.pushHistory);
  const applyKinematicTransforms = useStudioStore((s) => s.applyKinematicTransforms);
  const applySolvedConnectTransforms = useStudioStore((s) => s.applySolvedConnectTransforms);
  const markDirty = useStudioStore((s) => s.markDirty);

  const [tab, setTab] = useState<PanelTab>('dof');

  // ── Fixed / Pinned parts ──────────────────────────────────────────────────────────────
  const extraAnchoredSet = useMemo(() => new Set(alignPinnedIds), [alignPinnedIds]);
  const partMap = useMemo(() => new Map(parts.map((p) => [p.id, p])), [parts]);

  const permanentFixedParts = useMemo(
    () => parts.filter((p) => p.mechanical?.fixed),
    [parts]
  );
  const stepPinnedParts = useMemo(
    () => alignPinnedIds.map((id) => partMap.get(id)).filter((p): p is PartInstance => Boolean(p)),
    [alignPinnedIds, partMap]
  );

  const selectedAllPinned =
    selectedIds.length > 0 && selectedIds.every((id) => extraAnchoredSet.has(id));

  // ── DOF Motion State (persistent rest snapshot) ───────────────────────────────────────
  const [dofSnapshot, setDofSnapshot] = useState<{
    rest: Map<string, RestPose>;
    analysis: MechanismAnalysis;
  } | null>(null);
  const [modeValues, setModeValues] = useState<Record<string, number>>({});
  const [manualModeId, setManualModeId] = useState<string | null>(null);
  const historyPushedRef = useRef(false);

  const anyDisplaced = useMemo(
    () => Object.values(modeValues).some((v) => Math.abs(v) > 1e-6),
    [modeValues]
  );

  const rebuildDofSnapshot = useCallback(() => {
    const state = useStudioStore.getState();
    const pinnedSet = new Set(state.alignPinnedIds);
    const partsWithPins = state.parts.map((p) =>
      pinnedSet.has(p.id)
        ? { ...p, mechanical: { ...p.mechanical, fixed: true } }
        : p
    );
    const analysis = analyzeMechanisms(partsWithPins, state.connections, {
      ignoreAxialSliding: false,
    });
    const rest = new Map<string, RestPose>(
      state.parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }])
    );
    setDofSnapshot({ rest, analysis });
    setModeValues({});
    historyPushedRef.current = false;
  }, []);

  // Rebuild snapshot when part count, connections, or step-pins change (when not mid-drag)
  useEffect(() => {
    if (!anyDisplaced) {
      rebuildDofSnapshot();
    }
  }, [parts.length, connections.length, alignPinnedIds, anyDisplaced, rebuildDofSnapshot]);

  const allModes = useMemo(() => {
    if (!dofSnapshot) return [];
    return dofSnapshot.analysis.assemblies.flatMap((asm) =>
      getAssemblyModes(asm).map((mode) => ({ asm, mode }))
    );
  }, [dofSnapshot]);

  // Auto-select mode for the currently selected part, or fall back to manual / first mode
  const activeModeEntry = useMemo(() => {
    if (allModes.length === 0) return null;
    if (manualModeId) {
      const found = allModes.find((e) => e.mode.id === manualModeId);
      if (found) return found;
    }
    if (selectedIds.length > 0 && dofSnapshot) {
      const selId = selectedIds[0];
      for (const asm of dofSnapshot.analysis.assemblies) {
        const picked = pickModeForPart(asm, selId);
        if (picked) return { asm, mode: picked.mode };
      }
    }
    return allModes[0];
  }, [allModes, manualModeId, selectedIds, dofSnapshot]);

  const activeMode = activeModeEntry?.mode ?? null;
  const isTranslateMode = activeMode?.members[0]?.mode === 'translate';
  const currentModeValue = activeMode ? modeValues[activeMode.id] ?? 0 : 0;

  const setDofValue = useCallback(
    (modeId: string, nextValue: number) => {
      if (!dofSnapshot) return;
      if (!historyPushedRef.current) {
        pushHistory();
        historyPushedRef.current = true;
      }
      const nextValues = { ...modeValues, [modeId]: nextValue };
      setModeValues(nextValues);
      const updates = composePreviewPoses(dofSnapshot.analysis, dofSnapshot.rest, nextValues);
      applyKinematicTransforms(updates);
      markDirty();
    },
    [dofSnapshot, modeValues, pushHistory, applyKinematicTransforms, markDirty]
  );

  const resetCurrentDof = useCallback(() => {
    if (!dofSnapshot) return;
    const updates: Array<{ id: string; position: [number, number, number]; quaternion: [number, number, number, number] }> = [];
    for (const [id, pose] of dofSnapshot.rest) {
      updates.push({ id, position: pose.position, quaternion: pose.quaternion });
    }
    applyKinematicTransforms(updates);
    setModeValues({});
    historyPushedRef.current = false;
  }, [dofSnapshot, applyKinematicTransforms]);

  const bakeAndReanalyze = useCallback(() => {
    rebuildDofSnapshot();
  }, [rebuildDofSnapshot]);

  // ── Relative 2-Part Constraints State ─────────────────────────────────────────────────
  const [partAId, setPartAId] = useState<string | null>(null);
  const [partBId, setPartBId] = useState<string | null>(null);
  const [constraintKind, setConstraintKind] = useState<ConstraintKind>('angle');
  const [axisA, setAxisA] = useState<AxisChoice>('auto');
  const [axisB, setAxisB] = useState<AxisChoice>('auto');
  const [targetAngleDeg, setTargetAngleDeg] = useState<number>(90);
  const [targetDistance, setTargetDistance] = useState<number>(2);
  const [constraintFeedback, setConstraintFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  // Auto-populate A & B when 2 parts are selected in 3D
  useEffect(() => {
    if (selectedIds.length === 2) {
      setPartAId(selectedIds[0]);
      setPartBId(selectedIds[1]);
      setConstraintFeedback(null);
    }
  }, [selectedIds]);

  const partA = partAId ? partMap.get(partAId) : undefined;
  const partB = partBId ? partMap.get(partBId) : undefined;

  const currentMeasurement = useMemo(() => {
    if (!partA || !partB) return null;
    if (constraintKind === 'distance') {
      return {
        label: 'Distanță curentă',
        value: `${measureRelativeDistance(partA, partB).toFixed(2)} studs`,
      };
    }
    return {
      label: 'Unghi curent',
      value: `${measureRelativeAngleDeg(partA, axisA, partB, axisB).toFixed(1)}°`,
    };
  }, [partA, partB, constraintKind, axisA, axisB]);

  const handleApplyConstraint = useCallback(() => {
    if (!partA || !partB) return;
    if (anyDisplaced) {
      rebuildDofSnapshot();
    }
    const localAxisA = getPartLocalAxis(partA, axisA);
    const localAxisB = getPartLocalAxis(partB, axisB);

    const goal =
      constraintKind === 'angle'
        ? {
            kind: 'angle' as const,
            partAId: partA.id,
            localAxisA,
            partBId: partB.id,
            localAxisB,
            targetAngleRad: (Math.max(0, Math.min(180, targetAngleDeg)) * Math.PI) / 180,
          }
        : constraintKind === 'distance'
          ? {
              kind: 'distance' as const,
              partAId: partA.id,
              localA: new THREE.Vector3(),
              partBId: partB.id,
              localB: new THREE.Vector3(),
              targetDistance: Math.max(0, targetDistance),
            }
          : {
              kind: 'coaxial' as const,
              partAId: partA.id,
              localA: new THREE.Vector3(),
              localAxisA,
              partBId: partB.id,
              localB: new THREE.Vector3(),
              localAxisB,
            };

    const res = solveRelativeConstraint({
      parts,
      connections,
      goal,
      extraAnchoredIds: extraAnchoredSet,
    });

    if (!res.ok) {
      setConstraintFeedback({ ok: false, message: res.reason });
      return;
    }

    applySolvedConnectTransforms(res.transforms);
    setConstraintFeedback({
      ok: true,
      message:
        constraintKind === 'angle'
          ? `Aliniat la ${targetAngleDeg}° (${res.transforms.size} piese ajustate, eroare ${res.residual.toFixed(3)}).`
          : constraintKind === 'distance'
            ? `Distanță setată la ${targetDistance} studs (${res.transforms.size} piese ajustate).`
            : `Axe aliniate coaxial (${res.transforms.size} piese ajustate).`,
    });
    // Re-sync DOF snapshot from the newly aligned pose
    setTimeout(rebuildDofSnapshot, 0);
  }, [
    partA,
    partB,
    anyDisplaced,
    rebuildDofSnapshot,
    axisA,
    axisB,
    constraintKind,
    targetAngleDeg,
    targetDistance,
    parts,
    connections,
    extraAnchoredSet,
    applySolvedConnectTransforms,
  ]);

  const degValue = isTranslateMode
    ? Number(currentModeValue.toFixed(2))
    : Math.round((currentModeValue * 180) / Math.PI);

  return (
    <div className="border-t border-neutral-800 flex flex-col max-h-[52vh] bg-[#15181d] text-xs text-neutral-200 overflow-hidden shrink-0">
      {/* Header */}
      <div className="px-3 py-2 border-b border-neutral-800 flex items-center justify-between bg-[#1b1f26]">
        <div className="flex items-center gap-1.5 font-semibold text-sky-300">
          <Sliders className="w-3.5 h-3.5" />
          <span>Aliniere & Restricții (DOF)</span>
        </div>
        {dofSnapshot && (
          <div className="flex items-center gap-2 text-[10px] text-neutral-400">
            <span className="inline-flex items-center gap-0.5">
              <Lock className="w-2.5 h-2.5" /> {dofSnapshot.analysis.anchoredIds.size}
            </span>
            <span className="inline-flex items-center gap-0.5 text-sky-400">
              <Move className="w-2.5 h-2.5" /> {dofSnapshot.analysis.movableIds.size}
            </span>
          </div>
        )}
      </div>

      {/* Step Anchors / Fixed Parts Bar */}
      <div className="px-3 py-1.5 border-b border-neutral-800/80 bg-[#13161b]/80 space-y-1">
        <div className="flex items-center justify-between gap-1.5">
          <span className="inline-flex items-center gap-1 text-[10px] text-neutral-400 font-medium">
            <Anchor className="w-3 h-3 text-amber-400" />
            Piese fixe în pas
          </span>
          <div className="flex items-center gap-1">
            {selectedIds.length > 0 && (
              <button
                type="button"
                onClick={() => toggleAlignPin(selectedIds)}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium transition ${
                  selectedAllPinned
                    ? 'bg-amber-600/80 hover:bg-amber-500 text-white'
                    : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-200'
                }`}
                title="Fixează sau deblochează piesele selectate pentru acest pas de aliniere"
              >
                {selectedAllPinned ? (
                  <>
                    <Unlock className="w-2.5 h-2.5" /> Deblochează
                  </>
                ) : (
                  <>
                    <Lock className="w-2.5 h-2.5" /> Fixează selecția
                  </>
                )}
              </button>
            )}
            {stepPinnedParts.length > 0 && (
              <button
                type="button"
                onClick={clearAlignPins}
                className="px-1.5 py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 text-[10px] text-neutral-400 hover:text-neutral-200 transition"
                title="Elimină toate ancorele temporare de pas"
              >
                Curăță
              </button>
            )}
          </div>
        </div>

        {(stepPinnedParts.length > 0 || permanentFixedParts.length > 0) && (
          <div className="flex flex-wrap gap-1 max-h-14 overflow-y-auto">
            {stepPinnedParts.map((p) => (
              <span
                key={p.id}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-950/60 border border-amber-700/50 text-[10px] text-amber-200"
              >
                <Lock className="w-2.5 h-2.5 text-amber-400" />
                <span className="truncate max-w-[110px]">{partLabel(p)}</span>
                <button
                  type="button"
                  onClick={() => removeAlignPin(p.id)}
                  className="hover:text-white"
                  title="Elimină fixarea"
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              </span>
            ))}
            {permanentFixedParts.slice(0, 4).map((p) => (
              <span
                key={p.id}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-neutral-800/80 border border-neutral-700 text-[10px] text-neutral-300"
                title="Piesă fixă permanent (proprietate model)"
              >
                <Lock className="w-2.5 h-2.5 text-neutral-400" />
                <span className="truncate max-w-[100px]">{partLabel(p)}</span>
              </span>
            ))}
            {permanentFixedParts.length > 4 && (
              <span className="text-[10px] text-neutral-500 px-1">
                +{permanentFixedParts.length - 4} fixe
              </span>
            )}
          </div>
        )}
      </div>

      {/* Constrained 3D Gizmo Switcher */}
      <div className="px-3 py-1.5 border-b border-neutral-800/80 bg-[#14171d] space-y-1">
        <div className="grid grid-cols-3 gap-1">
          {(
            [
              { id: 'off', label: 'Conectare' },
              { id: 'move', label: 'Mută (IK)' },
              { id: 'rotate', label: 'Rotește (IK)' },
            ] as const
          ).map(({ id, label }) => (
            <button
              key={id}
              type="button"
              onClick={() => setConnectGizmoMode(id)}
              className={`py-1 rounded text-[10px] font-medium transition ${
                connectGizmoMode === id
                  ? 'bg-sky-600 text-white'
                  : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
              }`}
              title={
                id === 'off'
                  ? 'Click pe puncte de conectare pentru a alinia/cupla'
                  : 'Trage sau rotește piesa selectată în 3D păstrând îmbinările și ancorele'
              }
            >
              {label}
            </button>
          ))}
        </div>
        {connectGizmoMode !== 'off' && (
          <div className="text-[10px] text-sky-300/90">
            {selectedIds.length === 0
              ? 'Selectează o piesă în 3D pentru a o trage cu restricții.'
              : extraAnchoredSet.has(selectedIds[0])
                ? 'Piesa selectată este fixată (ancorată) — deblocheaz-o sau alege altă piesă.'
                : 'Trage de gizmo în 3D — piesele conectate urmăresc automat îmbinările.'}
          </div>
        )}
      </div>

      {/* Mode Tabs */}
      <div className="grid grid-cols-2 border-b border-neutral-800 bg-[#171a21]">
        <button
          type="button"
          onClick={() => setTab('dof')}
          className={`py-1.5 text-[11px] font-medium flex items-center justify-center gap-1.5 border-b-2 transition ${
            tab === 'dof'
              ? 'border-sky-400 text-sky-300 bg-sky-950/20'
              : 'border-transparent text-neutral-400 hover:text-neutral-200'
          }`}
        >
          <Move className="w-3 h-3" />
          Mișcare DOF
        </button>
        <button
          type="button"
          onClick={() => {
            if (anyDisplaced) bakeAndReanalyze();
            setTab('constraint');
          }}
          className={`py-1.5 text-[11px] font-medium flex items-center justify-center gap-1.5 border-b-2 transition ${
            tab === 'constraint'
              ? 'border-sky-400 text-sky-300 bg-sky-950/20'
              : 'border-transparent text-neutral-400 hover:text-neutral-200'
          }`}
        >
          <Compass className="w-3 h-3" />
          Restricții 2 Piese
        </button>
      </div>

      {/* Tab Body */}
      <div className="overflow-y-auto p-3 space-y-2.5">
        {tab === 'dof' ? (
          <>
            {allModes.length === 0 ? (
              <div className="text-[11px] text-neutral-400 bg-neutral-900/60 border border-neutral-800 rounded p-2.5 space-y-1">
                <p className="font-medium text-neutral-300">
                  Nicio mișcare DOF detectată față de ancore.
                </p>
                <p className="text-[10px] text-neutral-500">
                  Asigură-te că piesele sunt îmbinate și ai o piesă fixă (ancoră), sau folosește tab-ul{' '}
                  <strong className="text-sky-300">Restricții 2 Piese</strong>.
                </p>
              </div>
            ) : (
              <>
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[10px] text-neutral-400">
                    <span>Grad de libertate activ</span>
                    {selectedIds.length > 0 && (
                      <span className="text-sky-300 truncate max-w-[140px]">
                        Selecție: {partLabel(partMap.get(selectedIds[0]))}
                      </span>
                    )}
                  </div>
                  <select
                    value={activeMode?.id ?? ''}
                    onChange={(e) => {
                      if (anyDisplaced) bakeAndReanalyze();
                      setManualModeId(e.target.value);
                    }}
                    className="w-full bg-[#111318] border border-neutral-700 rounded px-2 py-1 text-[11px] text-neutral-100 focus:outline-none focus:border-sky-500"
                  >
                    {allModes.map(({ asm, mode }) => (
                      <option key={mode.id} value={mode.id}>
                        {asm.name} — {mode.name}
                      </option>
                    ))}
                  </select>
                  {activeMode && (
                    <div className="text-[10px] text-neutral-400 truncate" title={activeMode.summary}>
                      Antrenează: <span className="text-neutral-200">{activeMode.summary}</span>
                    </div>
                  )}
                </div>

                {activeMode && (
                  <div className="space-y-2 bg-sky-950/20 border border-sky-800/40 rounded p-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-sky-200">
                        {isTranslateMode ? 'Deplasare (studs)' : 'Rotație (°)'}
                      </span>
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          step={isTranslateMode ? 0.25 : 1}
                          value={degValue}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            if (Number.isNaN(v)) return;
                            setDofValue(
                              activeMode.id,
                              isTranslateMode ? v : (v * Math.PI) / 180
                            );
                          }}
                          className="w-16 bg-[#111318] border border-neutral-700 rounded px-1.5 py-0.5 text-right font-mono text-[11px] text-sky-300 focus:outline-none focus:border-sky-500"
                        />
                        <span className="text-[10px] text-neutral-400">
                          {isTranslateMode ? 'st' : '°'}
                        </span>
                      </div>
                    </div>

                    <input
                      type="range"
                      min={isTranslateMode ? -10 : -180}
                      max={isTranslateMode ? 10 : 180}
                      step={isTranslateMode ? 0.25 : 1}
                      value={degValue}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        setDofValue(
                          activeMode.id,
                          isTranslateMode ? v : (v * Math.PI) / 180
                        );
                      }}
                      className="w-full accent-sky-400 cursor-pointer h-1.5"
                    />

                    {/* Granular step buttons */}
                    <div className="grid grid-cols-6 gap-1">
                      {(isTranslateMode ? [-2, -0.5, -0.1, 0.1, 0.5, 2] : [-90, -15, -1, 1, 15, 90]).map(
                        (delta) => (
                          <button
                            key={delta}
                            type="button"
                            onClick={() => {
                              const next = degValue + delta;
                              setDofValue(
                                activeMode.id,
                                isTranslateMode ? next : (next * Math.PI) / 180
                              );
                            }}
                            className="py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 text-[10px] font-mono text-neutral-200 transition"
                          >
                            {delta > 0 ? `+${delta}` : delta}
                            {isTranslateMode ? '' : '°'}
                          </button>
                        )
                      )}
                    </div>

                    {anyDisplaced && (
                      <div className="flex items-center gap-1.5 pt-1 border-t border-sky-800/30">
                        <button
                          type="button"
                          onClick={bakeAndReanalyze}
                          className="flex-1 inline-flex items-center justify-center gap-1 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-medium transition"
                          title="Păstrează poziția aliniată ca nou repaus și re-analizează legăturile"
                        >
                          <CheckCircle2 className="w-3 h-3" />
                          Păstrează poziția
                        </button>
                        <button
                          type="button"
                          onClick={resetCurrentDof}
                          className="inline-flex items-center justify-center gap-1 px-2 py-1 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-200 text-[11px] transition"
                          title="Readuce la poziția de dinainte de ajustare"
                        >
                          <RotateCcw className="w-3 h-3" />
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </>
        ) : (
          /* Tab 2: Relative 2-Part Constraints */
          <div className="space-y-2.5">
            {/* Part A & Part B Picker */}
            <div className="space-y-1.5 bg-neutral-900/60 border border-neutral-800 rounded p-2">
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-[10px] text-neutral-400 w-14 shrink-0">Piesa A:</span>
                <span className="flex-1 truncate text-[11px] font-medium text-neutral-200">
                  {partLabel(partA)}
                </span>
                {partA && (
                  <button
                    type="button"
                    onClick={() => toggleAlignPin([partA.id])}
                    className={`p-1 rounded transition ${
                      extraAnchoredSet.has(partA.id) || partA.mechanical?.fixed
                        ? 'bg-amber-600/80 text-white'
                        : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-400'
                    }`}
                    title="Fixează Piesa A ca referință imobilă"
                  >
                    <Lock className="w-3 h-3" />
                  </button>
                )}
                <button
                  type="button"
                  disabled={selectedIds.length === 0}
                  onClick={() => {
                    if (selectedIds[0]) setPartAId(selectedIds[0]);
                    setConstraintFeedback(null);
                  }}
                  className="px-1.5 py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 disabled:opacity-40 text-[10px] text-sky-300"
                >
                  Setează
                </button>
              </div>

              <div className="flex items-center justify-between gap-1.5">
                <span className="text-[10px] text-neutral-400 w-14 shrink-0">Piesa B:</span>
                <span className="flex-1 truncate text-[11px] font-medium text-neutral-200">
                  {partLabel(partB)}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setPartAId(partBId);
                    setPartBId(partAId);
                    setConstraintFeedback(null);
                  }}
                  className="p-1 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-300"
                  title="Inversează A ↔ B"
                >
                  <ArrowLeftRight className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  disabled={selectedIds.length === 0}
                  onClick={() => {
                    if (selectedIds[0]) setPartBId(selectedIds[0]);
                    setConstraintFeedback(null);
                  }}
                  className="px-1.5 py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 disabled:opacity-40 text-[10px] text-sky-300"
                >
                  Setează
                </button>
              </div>
              <div className="text-[10px] text-neutral-500">
                Tip: Shift+Click pe 2 piese în 3D le completează automat ca A și B.
              </div>
            </div>

            {/* Constraint Type */}
            <div className="grid grid-cols-3 gap-1">
              {(
                [
                  { id: 'angle', label: 'Unghi (°)', icon: Compass },
                  { id: 'distance', label: 'Distanță', icon: Ruler },
                  { id: 'coaxial', label: 'Coaxial', icon: Sliders },
                ] as const
              ).map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setConstraintKind(id);
                    setConstraintFeedback(null);
                  }}
                  className={`py-1 px-1.5 rounded text-[10px] font-medium inline-flex items-center justify-center gap-1 transition ${
                    constraintKind === id
                      ? 'bg-sky-600 text-white'
                      : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                  }`}
                >
                  <Icon className="w-3 h-3" />
                  {label}
                </button>
              ))}
            </div>

            {/* Axis selectors for Angle / Coaxial */}
            {constraintKind !== 'distance' && (
              <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                <label className="flex items-center justify-between gap-1 bg-neutral-900/60 border border-neutral-800 rounded px-2 py-1">
                  <span className="text-neutral-400">Axă A:</span>
                  <select
                    value={axisA}
                    onChange={(e) => setAxisA(e.target.value as AxisChoice)}
                    className="bg-transparent text-neutral-200 focus:outline-none"
                  >
                    <option value="auto">Auto</option>
                    <option value="x">Local X</option>
                    <option value="y">Local Y</option>
                    <option value="z">Local Z</option>
                  </select>
                </label>
                <label className="flex items-center justify-between gap-1 bg-neutral-900/60 border border-neutral-800 rounded px-2 py-1">
                  <span className="text-neutral-400">Axă B:</span>
                  <select
                    value={axisB}
                    onChange={(e) => setAxisB(e.target.value as AxisChoice)}
                    className="bg-transparent text-neutral-200 focus:outline-none"
                  >
                    <option value="auto">Auto</option>
                    <option value="x">Local X</option>
                    <option value="y">Local Y</option>
                    <option value="z">Local Z</option>
                  </select>
                </label>
              </div>
            )}

            {/* Current Measurement */}
            {currentMeasurement && (
              <div className="flex items-center justify-between text-[11px] px-1">
                <span className="text-neutral-400">{currentMeasurement.label}:</span>
                <span className="font-mono text-sky-300 font-semibold">
                  {currentMeasurement.value}
                </span>
              </div>
            )}

            {/* Target Value Controls */}
            {constraintKind === 'angle' && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <span className="text-[10px] text-neutral-400 shrink-0">Țintă (°):</span>
                  <input
                    type="number"
                    min={0}
                    max={180}
                    step={1}
                    value={targetAngleDeg}
                    onChange={(e) => setTargetAngleDeg(Number(e.target.value))}
                    className="flex-1 bg-[#111318] border border-neutral-700 rounded px-2 py-1 font-mono text-[11px] text-sky-300 focus:outline-none focus:border-sky-500"
                  />
                </div>
                <div className="grid grid-cols-5 gap-1">
                  {[0, 45, 90, 135, 180].map((deg) => (
                    <button
                      key={deg}
                      type="button"
                      onClick={() => setTargetAngleDeg(deg)}
                      className={`py-0.5 rounded text-[10px] font-mono transition ${
                        targetAngleDeg === deg
                          ? 'bg-sky-600 text-white'
                          : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                      }`}
                    >
                      {deg}°
                    </button>
                  ))}
                </div>
              </div>
            )}

            {constraintKind === 'distance' && (
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] text-neutral-400 shrink-0">Țintă (studs):</span>
                <input
                  type="number"
                  min={0}
                  step={0.25}
                  value={targetDistance}
                  onChange={(e) => setTargetDistance(Number(e.target.value))}
                  className="flex-1 bg-[#111318] border border-neutral-700 rounded px-2 py-1 font-mono text-[11px] text-sky-300 focus:outline-none focus:border-sky-500"
                />
              </div>
            )}

            {/* Apply Button */}
            <button
              type="button"
              disabled={!partA || !partB || partA.id === partB.id}
              onClick={handleApplyConstraint}
              className="w-full py-1.5 rounded bg-sky-600 hover:bg-sky-500 disabled:opacity-40 text-white text-[11px] font-semibold transition"
            >
              Aplică restricția
            </button>

            {constraintFeedback && (
              <div
                className={`p-2 rounded border text-[10px] flex items-start gap-1.5 ${
                  constraintFeedback.ok
                    ? 'bg-emerald-950/40 border-emerald-700/50 text-emerald-200'
                    : 'bg-amber-950/40 border-amber-700/50 text-amber-200'
                }`}
              >
                {constraintFeedback.ok ? (
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-400 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-400 mt-0.5" />
                )}
                <span>{constraintFeedback.message}</span>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
