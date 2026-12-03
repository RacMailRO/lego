import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  RefreshCw,
  Sparkles,
  X,
  Unlink,
  Layers,
  Wrench,
} from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import { structuralValidator } from '../../simulation/simulationInterface';
import {
  detectSceneMatesCached,
  findMisalignedConnectors,
  type MisalignedConnector,
} from '../../simulation/sceneMates';
import { buildCollisionContext } from '../../simulation/collision';
import { getPartDefinition } from '../../parts/library';
import { SMALL_MISALIGNMENT } from '../../snap/dofConnectSolver';

export const ProblemsPanel: React.FC<{ embedded?: boolean }> = ({ embedded = false }) => {
  const parts = useStudioStore((s) => s.parts);
  const connections = useStudioStore((s) => s.connections);
  const inspectedIssue = useStudioStore((s) => s.inspectedIssue);
  const setInspectedIssue = useStudioStore((s) => s.setInspectedIssue);
  const selectPart = useStudioStore((s) => s.selectPart);
  const autoResolveOverlaps = useStudioStore((s) => s.autoResolveOverlaps);
  const alignMisalignedConnector = useStudioStore((s) => s.alignMisalignedConnector);
  const alignAllSmallMisalignments = useStudioStore((s) => s.alignAllSmallMisalignments);
  const connectFeedback = useStudioStore((s) => s.connectFeedback);
  const setConnectFeedback = useStudioStore((s) => s.setConnectFeedback);
  const setProblemsPanelOpen = useStudioStore((s) => s.setProblemsPanelOpen);

  const [tab, setTab] = useState<'overlaps' | 'unconnected'>('overlaps');
  const [scanTick, setScanTick] = useState(0);

  const partMap = useMemo(() => new Map(parts.map((p) => [p.id, p])), [parts]);

  const unconnectedIds = useMemo(() => {
    const issues = structuralValidator.validateAssembly(parts, connections);
    return issues.flatMap((i) => i.partIds);
  }, [parts, connections]);

  const { overlapPairs, misalignedConnectors } = useMemo(() => {
    // Re-scan when scanTick changes or parts length changes
    void scanTick;
    if (parts.length < 2) {
      return {
        overlapPairs: [] as Array<{ idA: string; idB: string }>,
        misalignedConnectors: [] as MisalignedConnector[],
      };
    }
    const { mates } = detectSceneMatesCached(parts);
    const ctx = buildCollisionContext(parts, mates, { checkRestOverlaps: true });
    const pairs: Array<{ idA: string; idB: string }> = [];
    for (const key of ctx.restOverlaps) {
      const [idA, idB] = key.split('|');
      if (idA && idB) pairs.push({ idA, idB });
    }
    return {
      overlapPairs: pairs,
      misalignedConnectors: findMisalignedConnectors(parts, mates),
    };
  }, [parts, scanTick]);

  const labelFor = (id: string) => {
    const p = partMap.get(id);
    if (!p) return id;
    return getPartDefinition(p.partId)?.name ?? p.name ?? p.partId;
  };

  const handleAutoResolve = () => {
    autoResolveOverlaps();
    setInspectedIssue(null);
    setScanTick((t) => t + 1);
  };

  return (
    <div
      className={`flex flex-col bg-[#15181d] text-xs text-neutral-200 overflow-hidden ${
        embedded ? 'flex-1 min-h-0' : 'border-t border-neutral-800 max-h-[38vh] shrink-0'
      }`}
    >
      <div className="px-3 py-1.5 border-b border-neutral-800 flex items-center justify-between bg-[#1b1f26]">
        <div className="flex items-center gap-1.5 font-semibold text-amber-300">
          <AlertTriangle className="w-3.5 h-3.5" />
          <span>Probleme Model</span>
        </div>
        <div className="flex items-center gap-1">
          {inspectedIssue && (
            <button
              type="button"
              onClick={() => setInspectedIssue(null)}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-orange-950/60 hover:bg-orange-900/60 text-[10px] text-orange-200 border border-orange-500/40"
              title="Ascunde evidențierea X-Ray"
            >
              <EyeOff className="w-3 h-3" /> X-Ray
            </button>
          )}
          <button
            type="button"
            onClick={() => setScanTick((t) => t + 1)}
            className="p-1 rounded hover:bg-neutral-800 text-neutral-400 hover:text-neutral-200"
            title="Rescanează suprapunerile"
          >
            <RefreshCw className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={() => {
              setInspectedIssue(null);
              setProblemsPanelOpen(false);
            }}
            className="p-1 rounded hover:bg-neutral-800 text-neutral-400 hover:text-neutral-200"
            title="Închide panelul"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="grid grid-cols-2 border-b border-neutral-800 bg-[#171a20] text-[11px]">
        <button
          type="button"
          onClick={() => setTab('overlaps')}
          className={`py-1.5 px-2 flex items-center justify-center gap-1 border-b-2 transition ${
            tab === 'overlaps'
              ? 'border-amber-400 text-amber-300 font-semibold'
              : 'border-transparent text-neutral-400 hover:text-neutral-200'
          }`}
        >
          <Layers className="w-3 h-3" /> Suprapuse ({overlapPairs.length + misalignedConnectors.length})
        </button>
        <button
          type="button"
          onClick={() => setTab('unconnected')}
          className={`py-1.5 px-2 flex items-center justify-center gap-1 border-b-2 transition ${
            tab === 'unconnected'
              ? 'border-amber-400 text-amber-300 font-semibold'
              : 'border-transparent text-neutral-400 hover:text-neutral-200'
          }`}
        >
          <Unlink className="w-3 h-3" /> Neconectate ({unconnectedIds.length})
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
        {tab === 'overlaps' ? (
          <>
            {connectFeedback && (
              <div
                className={`p-1.5 rounded border text-[10px] flex items-start justify-between gap-1 ${
                  connectFeedback.ok
                    ? 'bg-emerald-950/50 border-emerald-700/50 text-emerald-200'
                    : 'bg-amber-950/50 border-amber-700/50 text-amber-200'
                }`}
              >
                <div className="flex items-start gap-1 min-w-0">
                  {connectFeedback.ok ? (
                    <CheckCircle2 className="w-3 h-3 shrink-0 text-emerald-400 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-3 h-3 shrink-0 text-amber-400 mt-0.5" />
                  )}
                  <span className="leading-snug">{connectFeedback.message}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setConnectFeedback(null)}
                  className="text-neutral-400 hover:text-white shrink-0"
                  title="Ascunde"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            )}
            {overlapPairs.length > 0 && (
              <div className="flex items-center justify-between gap-2 pb-1 border-b border-neutral-800/70">
                <span className="text-[10px] text-neutral-400">
                  Click pe o pereche pentru X-Ray (portocaliu + roșu).
                </span>
                <button
                  type="button"
                  onClick={handleAutoResolve}
                  className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-600/85 hover:bg-amber-500 text-white text-[10px] font-medium transition"
                  title="Încearcă separarea automată a pieselor suprapuse ușor"
                >
                  <Sparkles className="w-3 h-3" /> Separă automat
                </button>
              </div>
            )}
            {overlapPairs.length === 0 && misalignedConnectors.length === 0 ? (
              <div className="text-[11px] text-emerald-400 py-3 text-center">
                Nicio suprapunere OBB sau conector nealiniat detectat în repaus.
              </div>
            ) : (
              <>
                {overlapPairs.map(({ idA, idB }, idx) => {
                  const isActive =
                    inspectedIssue?.movingIds[0] === idA && inspectedIssue?.obstacleIds[0] === idB;
                  return (
                    <button
                      key={`${idA}-${idB}`}
                      type="button"
                      onClick={() => {
                        selectPart(idA, false);
                        setInspectedIssue({ movingIds: [idA], obstacleIds: [idB] });
                      }}
                      className={`w-full text-left px-2 py-1.5 rounded border transition flex items-start justify-between gap-1.5 ${
                        isActive
                          ? 'bg-orange-950/50 border-orange-500/60 text-orange-100'
                          : 'bg-[#1a1e24] border-neutral-800 hover:border-neutral-700 text-neutral-300'
                      }`}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="text-[10px] text-orange-300 truncate">
                          #{idx + 1} • {labelFor(idA)}
                        </div>
                        <div className="text-[10px] text-red-300 truncate">↔ {labelFor(idB)}</div>
                      </div>
                      <Eye className="w-3.5 h-3.5 shrink-0 mt-0.5 text-neutral-400" />
                    </button>
                  );
                })}
                {misalignedConnectors.length > 0 && (
                  <div className="pt-1.5 mt-1 border-t border-neutral-800/70 space-y-1">
                    <div className="flex items-center justify-between gap-2 px-0.5">
                      <span className="text-[10px] font-semibold text-amber-300/90">
                        Conectori nealiniați ({misalignedConnectors.length})
                      </span>
                      {misalignedConnectors.some((m) => m.distance <= SMALL_MISALIGNMENT) && (
                        <button
                          type="button"
                          onClick={() => {
                            alignAllSmallMisalignments();
                            setInspectedIssue(null);
                            setScanTick((t) => t + 1);
                          }}
                          className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded bg-sky-700/80 hover:bg-sky-600 text-white text-[10px] font-medium transition"
                          title={`Închide toate îmbinările cu decalaj sub ${SMALL_MISALIGNMENT} stud, fiecare cu subansamblul ei`}
                        >
                          <Wrench className="w-2.5 h-2.5" /> Aliniază toți
                        </button>
                      )}
                    </div>
                    {misalignedConnectors.map((item) => {
                      const isActive =
                        inspectedIssue?.movingIds[0] === item.partAId &&
                        inspectedIssue?.obstacleIds[0] === item.partBId;
                      return (
                        <div
                          key={`${item.partAId}-${item.connectorAId}-${item.partBId}-${item.connectorBId}`}
                          className={`w-full px-2 py-1.5 rounded border transition space-y-1 ${
                            isActive
                              ? 'bg-orange-950/50 border-orange-500/60 text-orange-100'
                              : 'bg-[#1a1e24] border-neutral-800 hover:border-neutral-700 text-neutral-300'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              selectPart(item.partAId, false);
                              setInspectedIssue({ movingIds: [item.partAId], obstacleIds: [item.partBId] });
                            }}
                            className="w-full text-left flex items-start justify-between gap-1.5"
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="text-[10px] text-orange-300 truncate">
                                {labelFor(item.partAId)} ({item.connectorAId})
                              </div>
                              <div className="text-[10px] text-neutral-300 truncate">
                                ↔ {labelFor(item.partBId)} ({item.connectorBId})
                              </div>
                              <div className="text-[9px] text-amber-400/90">
                                {item.jointKind} • decalaj {item.distance.toFixed(2)} stud
                                {item.angleDeg && item.angleDeg > 0.5
                                  ? ` • ${item.angleDeg.toFixed(1)}°`
                                  : ''}
                              </div>
                            </div>
                            <Eye className="w-3.5 h-3.5 shrink-0 mt-0.5 text-neutral-400" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              alignMisalignedConnector(item.partAId, item.deltaA, item);
                              setInspectedIssue(null);
                              setScanTick((t) => t + 1);
                            }}
                            className="w-full inline-flex items-center justify-center gap-1 px-2 py-0.5 rounded bg-sky-700/80 hover:bg-sky-600 text-white text-[10px] font-medium transition"
                            title="Aliniază conectorul împreună cu subansamblul său (păstrând îmbinările)"
                          >
                            <Wrench className="w-2.5 h-2.5" /> Aliniază conector
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </>
        ) : unconnectedIds.length === 0 ? (
          <div className="text-[11px] text-emerald-400 py-3 text-center">
            Toate piesele sunt conectate la ansamblu.
          </div>
        ) : (
          unconnectedIds.map((id) => {
            const isActive =
              inspectedIssue?.movingIds[0] === id && inspectedIssue?.obstacleIds.length === 0;
            return (
              <button
                key={id}
                type="button"
                onClick={() => {
                  selectPart(id, false);
                  setInspectedIssue({ movingIds: [id], obstacleIds: [] });
                }}
                className={`w-full text-left px-2 py-1 rounded border transition flex items-center justify-between gap-1.5 ${
                  isActive
                    ? 'bg-orange-950/50 border-orange-500/60 text-orange-100'
                    : 'bg-[#1a1e24] border-neutral-800 hover:border-neutral-700 text-neutral-300'
                }`}
              >
                <span className="truncate text-[11px]">{labelFor(id)}</span>
                <Eye className="w-3.5 h-3.5 shrink-0 text-neutral-400" />
              </button>
            );
          })
        )}
      </div>
    </div>
  );
};
