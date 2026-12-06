import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Cog,
  Compass,
  Gamepad2,
  Mountain,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
} from 'lucide-react';
import { useViewportMode } from '../../hooks/useViewportMode';
import { getPreviewModeLimits } from '../../simulation/previewSession';
import { useStudioStore } from '../../store/useStudioStore';
import {
  ATMOSPHERE_PRESETS,
  TERRAIN_SURFACE_PRESETS,
  type PreviewAtmospherePreset,
  type PreviewScenePreset,
} from '../../simulation/previewEnvironment';
import {
  catchLeverGroups,
  discoverRemoteControls,
  type RemoteControlChannel,
  type RemoteControlLayout,
} from '../../simulation/remoteControl';

interface ActiveHold {
  modeId: string;
  rateRadPerSec: number;
  continuous: boolean;
}

function RoleIcon({ role }: { role: RemoteControlChannel['role'] }) {
  if (role === 'drive') return <Cog className="w-3.5 h-3.5 text-amber-400 shrink-0" />;
  if (role === 'turntable') return <RotateCw className="w-3.5 h-3.5 text-emerald-400 shrink-0" />;
  if (role === 'steering') return <Compass className="w-3.5 h-3.5 text-sky-400 shrink-0" />;
  return <SlidersHorizontal className="w-3.5 h-3.5 text-violet-300 shrink-0" />;
}

export const RemoteControlPanel: React.FC = () => {
  const { isMobile } = useViewportMode();
  const editorMode = useStudioStore((s) => s.editorMode);
  const buildStepsOpen = useStudioStore((s) => s.buildStepsOpen);
  const previewSession = useStudioStore((s) => s.previewSession);
  const previewModeValues = useStudioStore((s) => s.previewModeValues);
  const gearboxSelectorStates = useStudioStore((s) => s.gearboxSelectorStates);
  const gearboxSlideX = useStudioStore((s) => s.gearboxSlideX);
  const previewEnvironment = useStudioStore((s) => s.previewEnvironment);
  const setGearboxSelectorState = useStudioStore((s) => s.setGearboxSelectorState);
  const setGearboxSlideX = useStudioStore((s) => s.setGearboxSlideX);
  const setPreviewModeValue = useStudioStore((s) => s.setPreviewModeValue);
  const setPreviewModesBatch = useStudioStore((s) => s.setPreviewModesBatch);
  const setPreviewEnvironment = useStudioStore((s) => s.setPreviewEnvironment);
  const resetVehiclePose = useStudioStore((s) => s.resetVehiclePose);
  const resetPreviewPose = useStudioStore((s) => s.resetPreviewPose);

  const [collapsed, setCollapsed] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < 768
  );
  const activeHoldsRef = useRef<Map<string, ActiveHold>>(new Map());
  /** Channels spinning on their own (Play), until pressed again. */
  const [playingIds, setPlayingIds] = useState<ReadonlySet<string>>(() => new Set());
  const pressedArrowsRef = useRef<Set<string>>(new Set());
  const layoutRef = useRef<RemoteControlLayout | null>(null);
  const rafRef = useRef<number>(0);
  const shiftRafRef = useRef<number>(0);
  const lastTimeRef = useRef<number>(0);

  const layout = useMemo(() => {
    if (!previewSession) return null;
    if (previewSession.remoteLayout) return previewSession.remoteLayout;
    return discoverRemoteControls(
      previewSession.analysis,
      previewSession.restParts,
      previewSession.baseGearboxSelectors,
      gearboxSelectorStates,
      Object.keys(previewSession.gearboxBaseX).length > 0
    );
  }, [previewSession, gearboxSelectorStates]);

  useEffect(() => {
    layoutRef.current = layout;
  }, [layout]);

  // Channels with no stop in either direction (found by the motion-limit scan), offered a Play
  // button. The scans are cached per session and run one per tick so the panel stays responsive.
  const [unboundedModeIds, setUnboundedModeIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!previewSession || !layout) {
      setUnboundedModeIds(new Set());
      return undefined;
    }
    const pending = layout.channels.filter((c) => !c.continuous && c.speedRadPerSec > 0).map((c) => c.modeId);
    let timer = 0;
    const found = new Set<string>();
    const step = () => {
      const modeId = pending.shift();
      // Published once the scan ends, so a gear change (a new session) does not blink the buttons
      if (!modeId) {
        setUnboundedModeIds(found);
        return;
      }
      const lim = getPreviewModeLimits(previewSession, modeId);
      if (!lim.boundedNeg && !lim.boundedPos) found.add(modeId);
      timer = window.setTimeout(step, 30);
    };
    timer = window.setTimeout(step, 200);
    return () => window.clearTimeout(timer);
  }, [previewSession, layout]);

  const stopLoopIfIdle = () => {
    if (
      activeHoldsRef.current.size === 0 &&
      pressedArrowsRef.current.size === 0 &&
      rafRef.current
    ) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
  };

  const ensureLoop = () => {
    if (rafRef.current || (activeHoldsRef.current.size === 0 && pressedArrowsRef.current.size === 0)) {
      return;
    }
    lastTimeRef.current = performance.now();
    const tick = (now: number) => {
      rafRef.current = 0;
      const holds = activeHoldsRef.current;
      const arrows = pressedArrowsRef.current;
      if (holds.size === 0 && arrows.size === 0) return;
      const dt = Math.min(Math.max((now - lastTimeRef.current) / 1000, 0.001), 0.05);
      lastTimeRef.current = now;

      const storeState = useStudioStore.getState();
      const rateByMode = new Map<string, { rate: number; continuous: boolean }>();
      const addRate = (modeId: string, rate: number, continuous: boolean) => {
        if (Math.abs(rate) < 1e-6) return;
        const prev = rateByMode.get(modeId);
        if (prev) {
          prev.rate += rate;
          prev.continuous = prev.continuous && continuous;
        } else {
          rateByMode.set(modeId, { rate, continuous });
        }
      };

      for (const h of holds.values()) {
        addRate(h.modeId, h.rateRadPerSec, h.continuous);
      }

      const curLayout = layoutRef.current;
      if (arrows.size > 0 && curLayout) {
        const fwd = (arrows.has('ArrowUp') ? 1 : 0) - (arrows.has('ArrowDown') ? 1 : 0);
        const turn = (arrows.has('ArrowRight') ? 1 : 0) - (arrows.has('ArrowLeft') ? 1 : 0);
        if (curLayout.pairedTreads) {
          const tSpeed = curLayout.channels.find((c) => c.role === 'tread')?.speedRadPerSec ?? 3.2;
          const pt = curLayout.pairedTreads;
          const lEffort = Math.max(-1, Math.min(1, fwd + turn));
          const rEffort = Math.max(-1, Math.min(1, fwd - turn));
          addRate(pt.leftModeId, pt.leftSign * lEffort * tSpeed, true);
          addRate(pt.rightModeId, pt.rightSign * rEffort * tSpeed, true);
        } else {
          const wheelId = storeState.previewSession?.vehicleFootprint?.wheelChannelId;
          const driveCh =
            (wheelId ? curLayout.channels.find((c) => c.modeId === wheelId) : undefined) ??
            curLayout.channels.find((c) => c.role === 'drive') ??
            curLayout.channels.find((c) => c.role === 'mechanism');
          const steerCh = curLayout.channels.find((c) => c.role === 'steering');
          const turnCh =
            steerCh ?? curLayout.channels.find((c) => c.role === 'turntable') ?? curLayout.channels[0];
          if (fwd !== 0 && driveCh) {
            addRate(driveCh.modeId, fwd * driveCh.speedRadPerSec, driveCh.continuous);
          }
          if (turn !== 0 && turnCh) {
            addRate(turnCh.modeId, -turn * turnCh.speedRadPerSec, turnCh.continuous);
          }
        }
      }

      if (rateByMode.size > 0) {
        const patch: Record<string, number> = {};
        // A freely turning channel is never clamped, even while a bounded one moves with it
        const continuousIds = new Set<string>();
        for (const [modeId, entry] of rateByMode) {
          const cur = storeState.previewModeValues[modeId] ?? 0;
          patch[modeId] = cur + entry.rate * dt;
          if (entry.continuous) continuousIds.add(modeId);
        }

        const res = storeState.setPreviewModesBatch(patch, { skipLimits: continuousIds });
        if (!res.feasible && holds.size === 1 && arrows.size === 0) {
          const [holdKey, onlyHold] = Array.from(holds.entries())[0];
          if (!onlyHold.continuous) holds.delete(holdKey);
        }
      }

      if (holds.size > 0 || arrows.size > 0) {
        rafRef.current = window.requestAnimationFrame(tick);
      }
    };
    rafRef.current = window.requestAnimationFrame(tick);
  };

  const startHold = (holdKey: string, items: ActiveHold[]) => {
    for (let i = 0; i < items.length; i++) {
      activeHoldsRef.current.set(`${holdKey}:${i}`, items[i]);
    }
    ensureLoop();
  };

  const endHold = (holdKey: string) => {
    const prefix = `${holdKey}:`;
    for (const k of Array.from(activeHoldsRef.current.keys())) {
      if (k.startsWith(prefix)) activeHoldsRef.current.delete(k);
    }
    stopLoopIfIdle();
  };

  // Rebuilt only with the session (a new model or analysis): a gear change replaces the session
  // object, and must not stop the motions running while it happens.
  const sessionRest = previewSession?.rest;
  useEffect(() => {
    const holds = activeHoldsRef.current;
    const arrows = pressedArrowsRef.current;
    const isArrow = (k: string) =>
      k === 'ArrowUp' || k === 'ArrowDown' || k === 'ArrowLeft' || k === 'ArrowRight';

    const onKeyDown = (e: KeyboardEvent) => {
      if (editorMode !== 'preview' || !sessionRest || !isArrow(e.key)) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      e.preventDefault();
      if (!arrows.has(e.key)) {
        arrows.add(e.key);
        ensureLoop();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (!isArrow(e.key)) return;
      arrows.delete(e.key);
      stopLoopIfIdle();
    };
    const onBlur = () => {
      holds.clear();
      arrows.clear();
      setPlayingIds(new Set());
      stopLoopIfIdle();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      holds.clear();
      arrows.clear();
      setPlayingIds(new Set());
      if (rafRef.current) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, [sessionRest, editorMode]);

  // A gear change in progress outlives the session updates it causes (each ring it shifts)
  useEffect(() => () => window.cancelAnimationFrame(shiftRafRef.current), []);

  /** The rest position a sequential shifter stands in, or -1 between two. */
  const detentIndex = (ch: RemoteControlChannel, value: number): number => {
    const { period, values } = ch.detents!;
    const phase = ((value % period) + period) % period;
    // Within a quarter of the closest spacing a shifter still stands in that rest position
    const sorted = [...values].sort((a, b) => a - b);
    const spacing = Math.min(...sorted.map((v, i) => (i > 0 ? v - sorted[i - 1] : v + period - sorted[sorted.length - 1])));
    let best = -1;
    let bestGap = spacing / 4;
    values.forEach((v, i) => {
      const d = Math.abs(v - phase);
      const gap = Math.min(d, period - d);
      if (gap < bestGap) {
        bestGap = gap;
        best = i;
      }
    });
    return best;
  };

  /** Turns a sequential shifter on to its next rest position in `dir`: one gear up or down. */
  const shiftGear = (ch: RemoteControlChannel, dir: 1 | -1) => {
    const { period, values } = ch.detents!;
    const from = useStudioStore.getState().previewModeValues[ch.modeId] ?? 0;
    const base = Math.floor(from / period) * period;
    const stops = [-1, 0, 1, 2].flatMap((k) => values.map((v) => base + k * period + v));
    // From a rest position, the next one; from between two, the nearer one that way
    const at = detentIndex(ch, from);
    const here = at >= 0 ? stops.reduce((b, v) => (Math.abs(v - from) < Math.abs(b - from) ? v : b)) : from;
    const ahead = stops.filter((v) => (dir > 0 ? v > here + 1e-3 : v < here - 1e-3));
    if (ahead.length === 0) return;
    const to = dir > 0 ? Math.min(...ahead) : Math.max(...ahead);
    window.cancelAnimationFrame(shiftRafRef.current);
    const t0 = performance.now();
    const durationMs = 350;
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / durationMs);
      const eased = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
      setPreviewModesBatch({ [ch.modeId]: from + (to - from) * eased });
      if (k < 1) shiftRafRef.current = window.requestAnimationFrame(step);
    };
    shiftRafRef.current = window.requestAnimationFrame(step);
  };

  const togglePlay = (ch: RemoteControlChannel) => {
    const key = `play-${ch.id}`;
    const next = new Set(playingIds);
    if (next.has(ch.id)) {
      next.delete(ch.id);
      endHold(key);
    } else {
      next.add(ch.id);
      startHold(key, [{ modeId: ch.modeId, rateRadPerSec: ch.speedRadPerSec, continuous: true }]);
    }
    setPlayingIds(next);
  };

  if (editorMode !== 'preview' || !previewSession || !layout) return null;
  if (layout.selectors.length === 0 && !layout.hasGearboxSlide && layout.channels.length === 0) {
    return null;
  }

  // A drum-shifted ring follows its drum, whose channel shows the gear: only rings shifted by
  // hand need a row here
  const handSelectors = layout.selectors.filter((sel) => !sel.drum?.modeId);
  const leverGroups = catchLeverGroups(handSelectors);
  const leverSelectorIds = new Set(leverGroups.flatMap((g) => g.selectorIds));

  const anyMoved =
    Object.values(previewModeValues).some((v) => Math.abs(v) > 1e-4) ||
    layout.selectors.some((sel) => (gearboxSelectorStates[sel.id] ?? 0) !== (sel.restState ?? 0));

  if (collapsed) {
    return (
      <div
        className={`absolute z-20 ${
          isMobile && buildStepsOpen
            ? 'top-14 left-2.5'
            : 'bottom-2.5 left-2.5 sm:bottom-4 sm:left-4'
        }`}
      >
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-[#15181d]/92 border border-emerald-500/40 text-xs font-medium text-emerald-200 shadow-xl backdrop-blur-md hover:border-emerald-400 transition"
        >
          <Gamepad2 className="w-3.5 h-3.5 text-emerald-400" />
          <span>Telecomandă ({layout.channels.length})</span>
        </button>
      </div>
    );
  }

  const paired = layout.pairedTreads;
  const treadChannel = paired ? layout.channels.find((c) => c.role === 'tread') : undefined;
  const treadSpeed = treadChannel?.speedRadPerSec ?? 3.2;

  return (
    <div className="absolute left-2 right-2 bottom-2 sm:left-4 sm:right-auto sm:bottom-4 sm:w-76 max-h-[46dvh] sm:max-h-[64vh] z-20 flex flex-col rounded-xl bg-[#15181d]/92 border border-neutral-700/80 text-xs text-neutral-200 shadow-2xl backdrop-blur-md overflow-hidden">
      {/* Header */}
      <div className="px-3 py-2 border-b border-neutral-800 bg-[#1b1f26]/90 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5 font-semibold text-emerald-300">
          <Gamepad2 className="w-3.5 h-3.5" />
          <span>Telecomandă Model</span>
        </div>
        <div className="flex items-center gap-1">
          {anyMoved && (
            <button
              type="button"
              onClick={() => {
                for (const id of playingIds) endHold(`play-${id}`);
                setPlayingIds(new Set());
                resetPreviewPose();
              }}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 text-[10px] text-neutral-200 transition"
              title="Readuce mecanismele în poziția de repaus"
            >
              <RotateCcw className="w-2.5 h-2.5" /> Repaus
            </button>
          )}
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            className="p-1 rounded hover:bg-neutral-800 text-neutral-400 hover:text-neutral-200 transition"
            title="Minimizează telecomanda"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="overflow-y-auto p-2.5 space-y-2.5">
        {/* Scenă & Teren */}
        <div className="rounded-lg bg-[#1b1f26]/80 border border-neutral-800 p-2 space-y-1.5">
          <div className="flex items-center justify-between text-[10px] text-neutral-300">
            <span className="inline-flex items-center gap-1 font-medium">
              <Mountain className="w-3 h-3 text-emerald-400" /> Scenă / Teren
            </span>
            {previewEnvironment.preset !== 'studio' && (
              <button
                type="button"
                onClick={resetVehiclePose}
                className="px-1.5 py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 text-[10px] text-neutral-200 transition"
                title="Readuce vehiculul în centrul scenei"
              >
                Centru
              </button>
            )}
          </div>
          <div className="grid grid-cols-3 gap-1">
            {(
              [
                { id: 'studio', label: 'Studio' },
                { id: 'flat_arena', label: 'Teren Plat' },
                { id: 'sloped_site', label: 'Pante' },
              ] as Array<{ id: PreviewScenePreset; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setPreviewEnvironment({ preset: opt.id })}
                className={`py-1 rounded text-[10px] font-medium transition ${
                  previewEnvironment.preset === opt.id
                    ? 'bg-emerald-600 text-white'
                    : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {previewEnvironment.preset !== 'studio' && (
            <div className="space-y-1.5 pt-0.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1">
                  {TERRAIN_SURFACE_PRESETS.map((sw) => (
                    <button
                      key={sw.type}
                      type="button"
                      onClick={() =>
                        setPreviewEnvironment({ surfaceType: sw.type, groundColor: sw.hex })
                      }
                      className={`w-4 h-4 rounded-full border transition ${
                        previewEnvironment.surfaceType === sw.type
                          ? 'border-white scale-110'
                          : 'border-neutral-600 hover:border-neutral-400'
                      }`}
                      style={{ backgroundColor: sw.hex }}
                      title={`Textură teren: ${sw.label}`}
                    />
                  ))}
                  <input
                    type="color"
                    value={previewEnvironment.groundColor}
                    onChange={(e) => setPreviewEnvironment({ groundColor: e.target.value })}
                    className="w-4 h-4 rounded cursor-pointer bg-transparent border-0 p-0"
                    title="Nuanță personalizată pe textura activă"
                  />
                  <span className="text-[10px] text-neutral-400 ml-1">
                    {TERRAIN_SURFACE_PRESETS.find((s) => s.type === previewEnvironment.surfaceType)
                      ?.label ?? 'Nisip'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setPreviewEnvironment({ cameraFollow: !previewEnvironment.cameraFollow })
                  }
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] transition ${
                    previewEnvironment.cameraFollow
                      ? 'bg-emerald-600/30 border border-emerald-500/50 text-emerald-200'
                      : 'bg-neutral-800 text-neutral-400 hover:text-neutral-200'
                  }`}
                  title="Camera urmărește vehiculul automat"
                >
                  <Camera className="w-2.5 h-2.5" /> Urmărire
                </button>
              </div>
              <div className="grid grid-cols-3 gap-1">
                {(Object.keys(ATMOSPHERE_PRESETS) as PreviewAtmospherePreset[]).map((atmKey) => (
                  <button
                    key={atmKey}
                    type="button"
                    onClick={() => setPreviewEnvironment({ atmosphere: atmKey })}
                    className={`py-0.5 rounded text-[10px] font-medium transition ${
                      previewEnvironment.atmosphere === atmKey
                        ? 'bg-sky-600 text-white'
                        : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                    }`}
                  >
                    {ATMOSPHERE_PRESETS[atmKey].label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Selectoare cutie / cuplaje */}
        {(handSelectors.length > 0 || layout.hasGearboxSlide) && (
          <div className="space-y-1.5 rounded-lg bg-amber-950/20 border border-amber-500/30 p-2">
            {leverGroups.map((group) => {
              const current = previewModeValues[group.modeId] ?? 0;
              const active = group.positions.reduce((best, p) =>
                Math.abs(p.value - current) < Math.abs(best.value - current) ? p : best
              );
              return (
                <div key={group.modeId} className="space-y-1">
                  <div className="flex items-center justify-between text-[10px] text-amber-200/90">
                    <span className="font-medium">Manetă schimbător</span>
                    <span className="text-emerald-300 font-semibold truncate max-w-[140px]">{active.label}</span>
                  </div>
                  <div
                    className="grid gap-1"
                    style={{ gridTemplateColumns: `repeat(${group.positions.length}, minmax(0, 1fr))` }}
                  >
                    {group.positions.map((p) => (
                      <button
                        key={p.value}
                        type="button"
                        onClick={() => setPreviewModeValue(group.modeId, p.value)}
                        className={`py-1 px-1 rounded text-[10px] font-medium truncate transition ${
                          p === active
                            ? 'bg-emerald-600 text-white'
                            : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                        }`}
                        title={p.label}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
            {handSelectors.filter((sel) => !leverSelectorIds.has(sel.id)).map((sel) => {
              const st = gearboxSelectorStates[sel.id] ?? 0;
              const branchModes = layout.selectorBranchModes?.[sel.id];
              const negActivePose = Boolean(
                branchModes?.negModeId && Math.abs(previewModeValues[branchModes.negModeId] ?? 0) > 1e-3
              );
              const posActivePose = Boolean(
                branchModes?.posModeId && Math.abs(previewModeValues[branchModes.posModeId] ?? 0) > 1e-3
              );
              const cols = 1 + (sel.negGearPartId ? 1 : 0) + (sel.posGearPartId ? 1 : 0);
              return (
                <div key={sel.id} className="space-y-1">
                  <div className="flex items-center justify-between text-[10px] text-amber-200/90">
                    <span className="font-medium">{sel.label}</span>
                    <span className="text-emerald-300 font-semibold truncate max-w-[140px]">
                      {st === -1
                        ? (sel.negLabel ?? 'Cuplat (-)')
                        : st === 1
                          ? (sel.posLabel ?? 'Cuplat (+)')
                          : 'Neutru'}
                    </span>
                  </div>
                  <div className={`grid ${cols === 3 ? 'grid-cols-3' : 'grid-cols-2'} gap-1`}>
                    {sel.negGearPartId && (
                      <button
                        type="button"
                        onClick={() => setGearboxSelectorState(sel.id, -1)}
                        className={`py-1 px-1 rounded text-[10px] font-medium inline-flex items-center justify-center gap-1 min-w-0 transition ${
                          st === -1
                            ? 'bg-emerald-600 text-white'
                            : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                        }`}
                        title={sel.negLabel ?? 'Cuplat (-)'}
                      >
                        {negActivePose && (
                          <span
                            className="w-1.5 h-1.5 rounded-full bg-emerald-300 shrink-0"
                            title="Funcția păstrează o poziție activă"
                          />
                        )}
                        <span className="truncate">{sel.negLabel ?? 'Cuplat (-)'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setGearboxSelectorState(sel.id, 0)}
                      className={`py-1 px-1 rounded text-[10px] font-medium transition ${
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
                        className={`py-1 px-1 rounded text-[10px] font-medium inline-flex items-center justify-center gap-1 min-w-0 transition ${
                          st === 1
                            ? 'bg-emerald-600 text-white'
                            : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                        }`}
                        title={sel.posLabel ?? 'Cuplat (+)'}
                      >
                        {posActivePose && (
                          <span
                            className="w-1.5 h-1.5 rounded-full bg-emerald-300 shrink-0"
                            title="Funcția păstrează o poziție activă"
                          />
                        )}
                        <span className="truncate">{sel.posLabel ?? 'Cuplat (+)'}</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}

            {layout.hasGearboxSlide && (
              <div className="space-y-1">
                <div className="text-[10px] text-amber-200/90 font-medium">Schimbător treaptă</div>
                <div className="grid grid-cols-3 gap-1">
                  {[
                    { label: '1:1 (T1)', x: 0, active: gearboxSlideX < 0.5 },
                    { label: 'Neutru', x: 1, active: gearboxSlideX >= 0.5 && gearboxSlideX <= 1.5 },
                    { label: '1:3 (T2)', x: 2, active: gearboxSlideX > 1.5 },
                  ].map((b) => (
                    <button
                      key={b.label}
                      type="button"
                      onClick={() => setGearboxSlideX(b.x)}
                      className={`py-1 rounded text-[10px] font-medium transition ${
                        b.active
                          ? 'bg-emerald-600 text-white'
                          : 'bg-neutral-800 hover:bg-neutral-700 text-neutral-300'
                      }`}
                    >
                      {b.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Control combinat șenile */}
        {paired && (
          <div className="rounded-lg bg-[#1b1f26]/80 border border-neutral-800 p-2 space-y-1.5">
            <div className="text-[10px] font-medium text-neutral-300 flex items-center justify-between">
              <span>Deplasare șenile (combinat)</span>
              <span className="hidden sm:inline text-emerald-300/80 font-mono text-[9px]">
                taste ↑ ↓ ← →
              </span>
            </div>
            <div className="grid grid-cols-4 gap-1">
              {[
                {
                  key: 'fwd',
                  label: 'Înainte',
                  icon: <ChevronUp className="w-3.5 h-3.5" />,
                  lSign: paired.leftSign,
                  rSign: paired.rightSign,
                },
                {
                  key: 'rev',
                  label: 'Înapoi',
                  icon: <ChevronDown className="w-3.5 h-3.5" />,
                  lSign: -paired.leftSign,
                  rSign: -paired.rightSign,
                },
                {
                  key: 'rotL',
                  label: 'Stânga',
                  icon: <RotateCcw className="w-3 h-3" />,
                  lSign: -paired.leftSign,
                  rSign: paired.rightSign,
                },
                {
                  key: 'rotR',
                  label: 'Dreapta',
                  icon: <RotateCw className="w-3 h-3" />,
                  lSign: paired.leftSign,
                  rSign: -paired.rightSign,
                },
              ].map((btn) => (
                <button
                  key={btn.key}
                  type="button"
                  onPointerDown={() =>
                    startHold(`paired-${btn.key}`, [
                      { modeId: paired.leftModeId, rateRadPerSec: btn.lSign * treadSpeed, continuous: true },
                      { modeId: paired.rightModeId, rateRadPerSec: btn.rSign * treadSpeed, continuous: true },
                    ])
                  }
                  onPointerUp={() => endHold(`paired-${btn.key}`)}
                  onPointerLeave={() => endHold(`paired-${btn.key}`)}
                  onPointerCancel={() => endHold(`paired-${btn.key}`)}
                  className="flex flex-col items-center justify-center py-1 rounded bg-neutral-800 hover:bg-emerald-700/60 active:bg-emerald-600 text-neutral-200 text-[10px] transition select-none touch-none"
                >
                  {btn.icon}
                  <span>{btn.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Canale descoperite automat */}
        <div className="space-y-1.5">
          {layout.channels.map((ch) => {
            const rad = previewModeValues[ch.modeId] ?? 0;
            const cachedLim = previewSession.modeLimits.get(ch.modeId);
            // No stop in either direction: the mechanism can turn freely through 360°
            const freeSpin =
              ch.continuous ||
              unboundedModeIds.has(ch.modeId) ||
              Boolean(cachedLim && !cachedLim.boundedNeg && !cachedLim.boundedPos);
            const playing = playingIds.has(ch.id);
            // A motion's sign is arbitrary (mirrored doors come out opposite): one that moves from
            // its rest only one way is shown so that forward (▶, positive degrees) opens it
            const sign =
              !freeSpin && cachedLim && cachedLim.maxRad < 0.1 * -cachedLim.minRad ? -1 : 1;
            // A free turn is shown and set within the current turn (0–360°); the motion itself
            // keeps counting turns, since the parts it drives may not repeat after one of them
            const turnRad = 2 * Math.PI;
            const turnBase = freeSpin ? Math.floor(rad / turnRad) * turnRad : 0;
            const turnDeg = Math.round(((rad - turnBase) * 180) / Math.PI);
            const deg = freeSpin ? turnDeg % 360 : sign * turnDeg;
            const sliderMin = freeSpin
              ? 0
              : cachedLim
                ? Math.ceil((Math.min(sign * cachedLim.minRad, sign * cachedLim.maxRad) * 180) / Math.PI)
                : Math.min(-360, deg - 180);
            const sliderMax = freeSpin
              ? 360
              : cachedLim
                ? Math.floor((Math.max(sign * cachedLim.minRad, sign * cachedLim.maxRad) * 180) / Math.PI)
                : Math.max(360, deg + 180);
            return (
              <div
                key={ch.id}
                className="rounded-lg bg-[#1b1f26]/80 border border-neutral-800 p-2 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <RoleIcon role={ch.role} />
                    <div className="min-w-0">
                      <div className="text-[11px] font-medium text-neutral-100 truncate">
                        {ch.label}
                      </div>
                      <div className="text-[10px] text-neutral-400 truncate" title={ch.subtitle}>
                        {ch.subtitle}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {(freeSpin || playing) && (
                      <button
                        type="button"
                        onClick={() => togglePlay(ch)}
                        className={`p-0.5 rounded transition ${
                          playing
                            ? 'bg-emerald-600 text-white hover:bg-emerald-500'
                            : 'text-emerald-300 hover:bg-neutral-700 hover:text-emerald-100'
                        }`}
                        title={playing ? 'Oprește rotirea continuă' : 'Rotire continuă (fără opritor, 0–360°)'}
                        aria-pressed={playing}
                      >
                        {playing ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                      </button>
                    )}
                    <span className="font-mono text-[10px] text-emerald-300">{deg}°</span>
                    {Math.abs(rad) > 1e-4 && (
                      <button
                        type="button"
                        onClick={() => setPreviewModeValue(ch.modeId, 0)}
                        className="p-0.5 rounded hover:bg-neutral-700 text-neutral-400 hover:text-neutral-100"
                        title="Resetează acest canal la 0°"
                      >
                        <RotateCcw className="w-2.5 h-2.5" />
                      </button>
                    )}
                  </div>
                </div>

                {ch.detents ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => shiftGear(ch, -1)}
                      className="p-1 rounded bg-neutral-800 hover:bg-emerald-700/60 active:bg-emerald-600 text-neutral-200"
                      title="Treapta anterioară"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                    </button>
                    <div className="flex-1 text-center text-[11px] font-semibold text-emerald-300">
                      {detentIndex(ch, rad) >= 0
                        ? `Treapta ${detentIndex(ch, rad) + 1} / ${ch.detents.values.length}`
                        : 'Între trepte'}
                    </div>
                    <button
                      type="button"
                      onClick={() => shiftGear(ch, 1)}
                      className="p-1 rounded bg-neutral-800 hover:bg-emerald-700/60 active:bg-emerald-600 text-neutral-200"
                      title="Treapta următoare"
                    >
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ) : (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onPointerDown={() =>
                      startHold(`ch-neg-${ch.id}`, [
                        { modeId: ch.modeId, rateRadPerSec: -sign * ch.speedRadPerSec, continuous: ch.continuous },
                      ])
                    }
                    onPointerUp={() => endHold(`ch-neg-${ch.id}`)}
                    onPointerLeave={() => endHold(`ch-neg-${ch.id}`)}
                    onPointerCancel={() => endHold(`ch-neg-${ch.id}`)}
                    className="p-1 rounded bg-neutral-800 hover:bg-emerald-700/60 active:bg-emerald-600 text-neutral-200 select-none touch-none"
                    title="Acționează invers (ține apăsat)"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </button>
                  <input
                    type="range"
                    min={sliderMin}
                    max={sliderMax}
                    step={ch.continuous ? 5 : 2}
                    value={Math.max(sliderMin, Math.min(sliderMax, deg))}
                    onChange={(e) =>
                      setPreviewModesBatch(
                        { [ch.modeId]: turnBase + (sign * Number(e.target.value) * Math.PI) / 180 },
                        { skipLimits: ch.continuous }
                      )
                    }
                    className="flex-1 accent-emerald-400 cursor-pointer h-1.5"
                  />
                  <button
                    type="button"
                    onPointerDown={() =>
                      startHold(`ch-pos-${ch.id}`, [
                        { modeId: ch.modeId, rateRadPerSec: sign * ch.speedRadPerSec, continuous: ch.continuous },
                      ])
                    }
                    onPointerUp={() => endHold(`ch-pos-${ch.id}`)}
                    onPointerLeave={() => endHold(`ch-pos-${ch.id}`)}
                    onPointerCancel={() => endHold(`ch-pos-${ch.id}`)}
                    className="p-1 rounded bg-neutral-800 hover:bg-emerald-700/60 active:bg-emerald-600 text-neutral-200 select-none touch-none"
                    title="Acționează înainte (ține apăsat)"
                  >
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
