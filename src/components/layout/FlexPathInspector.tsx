import React, { useMemo } from 'react';
import { Minus, Plus, RotateCcw, Spline } from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import { flexLength, insertFlexPoint, removeFlexPoint, syncFlexToMembers } from '../../flex/flexPath';
import { useSelectedFlexGroup } from '../viewport/FlexPathEditor';

const STUD_MM = 8;

/**
 * Inspector section for a selected flexible element (hose, cable, flex axle, chain):
 * length vs. imported length, control point list and add / remove / reset actions.
 */
export const FlexPathInspector: React.FC = () => {
  const group = useSelectedFlexGroup();
  const parts = useStudioStore((s) => s.parts);
  const editPoint = useStudioStore((s) => s.flexEditPoint);
  const activeTool = useStudioStore((s) => s.activeTool);
  const setFlexEditPoint = useStudioStore((s) => s.setFlexEditPoint);
  const applyFlexPoints = useStudioStore((s) => s.applyFlexPoints);
  const setActiveTool = useStudioStore((s) => s.setActiveTool);

  const flex = useMemo(() => {
    if (!group?.flex) return null;
    return syncFlexToMembers(
      group.flex,
      parts.filter((p) => p.groupId === group.id && p.flexParam)
    );
  }, [group, parts]);

  if (!group || !flex) return null;

  const active =
    editPoint?.groupId === group.id && editPoint.index < flex.points.length ? editPoint.index : null;
  const lengthMm = flexLength(flex) * STUD_MM;
  const restMm = flex.restLength * STUD_MM;
  const stretchPct = restMm > 0 ? Math.round((lengthMm / restMm - 1) * 100) : 0;
  const interior = active !== null && active > 0 && active < flex.points.length - 1;

  const addPoint = () => {
    const after = active ?? Math.floor((flex.points.length - 1) / 2);
    const next = insertFlexPoint(flex, after);
    applyFlexPoints(group.id, next.points, { recordHistory: true });
    setFlexEditPoint({ groupId: group.id, index: Math.min(after + 1, next.points.length - 1) });
  };
  const removePoint = () => {
    if (active === null) return;
    const next = removeFlexPoint(flex, active);
    if (next === flex) return;
    applyFlexPoints(group.id, next.points, { recordHistory: true });
    setFlexEditPoint(null);
  };
  const reset = () => {
    applyFlexPoints(group.id, flex.originalPoints, { recordHistory: true, up: flex.originalUp });
    setFlexEditPoint(null);
  };

  return (
    <div
      className="rounded border border-amber-500/30 bg-amber-950/15 p-2.5 space-y-2"
      data-testid="flex-inspector"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-amber-200">
          <Spline className="w-3.5 h-3.5" />
          Element flexibil
        </span>
        <span
          className={`font-mono text-[10px] ${Math.abs(stretchPct) > 8 ? 'text-rose-300' : 'text-neutral-400'}`}
          title="Lungimea curentă a traseului față de cea din model (piesa reală nu se întinde)"
        >
          {lengthMm.toFixed(0)} mm
          {stretchPct !== 0 ? ` (${stretchPct > 0 ? '+' : ''}${stretchPct}%)` : ''}
        </span>
      </div>

      <p className="text-[10px] leading-snug text-neutral-400">
        Apasă un punct portocaliu în scenă (sau mai jos), apoi trage-l cu gizmo-ul. Cu{' '}
        <button type="button" className="underline text-neutral-300" onClick={() => setActiveTool('rotate')}>
          Rotește
        </button>{' '}
        schimbi direcția traseului în acel punct{activeTool === 'rotate' ? ' (activ)' : ''}.
      </p>

      <div className="flex flex-wrap gap-1">
        {flex.points.map((_, i) => (
          <button
            key={i}
            type="button"
            onClick={() => setFlexEditPoint(active === i ? null : { groupId: group.id, index: i })}
            className={`min-w-7 h-7 px-1.5 rounded text-[10px] font-mono border transition ${
              active === i
                ? 'bg-amber-400 text-black border-amber-300'
                : 'bg-[#15181d] text-neutral-300 border-neutral-700 hover:border-amber-500/60'
            }`}
            aria-pressed={active === i}
            title={
              i === 0 ? 'Capăt început' : i === flex.points.length - 1 ? 'Capăt final' : `Punct ${i + 1}`
            }
          >
            {i === 0 ? 'A' : i === flex.points.length - 1 ? 'B' : i + 1}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-3 gap-1">
        <button
          type="button"
          onClick={addPoint}
          className="flex items-center justify-center gap-1 py-1 rounded bg-[#15181d] border border-neutral-700 text-[10px] text-neutral-200 hover:bg-neutral-800"
          title="Adaugă un punct de control după punctul activ"
        >
          <Plus className="w-3 h-3" /> Punct
        </button>
        <button
          type="button"
          onClick={removePoint}
          disabled={!interior}
          className="flex items-center justify-center gap-1 py-1 rounded bg-[#15181d] border border-neutral-700 text-[10px] text-neutral-200 hover:bg-neutral-800 disabled:opacity-40"
          title="Șterge punctul activ (capetele rămân)"
        >
          <Minus className="w-3 h-3" /> Punct
        </button>
        <button
          type="button"
          onClick={reset}
          className="flex items-center justify-center gap-1 py-1 rounded bg-[#15181d] border border-neutral-700 text-[10px] text-neutral-200 hover:bg-neutral-800"
          title="Readuce forma din model"
        >
          <RotateCcw className="w-3 h-3" /> Reset
        </button>
      </div>
    </div>
  );
};
