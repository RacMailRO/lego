import React, { useMemo, useState } from 'react';
import { CheckCircle2, AlertTriangle, Wrench, Play, GitBranch } from 'lucide-react';
import { APP_VERSION, GIT_BRANCH } from '../../core/changelog';
import { useStudioStore } from '../../store/useStudioStore';
import { structuralValidator } from '../../simulation/simulationInterface';
import { ChangelogModal } from './ChangelogModal';

export const StatusBar: React.FC = () => {
  const [changelogOpen, setChangelogOpen] = useState(false);
  const projectName = useStudioStore((s) => s.projectName);
  const isDirty = useStudioStore((s) => s.isDirty);
  const lastSavedAt = useStudioStore((s) => s.lastSavedAt);
  const parts = useStudioStore((s) => s.parts);
  const groups = useStudioStore((s) => s.groups);
  const connections = useStudioStore((s) => s.connections);
  const editorMode = useStudioStore((s) => s.editorMode);
  const activeTool = useStudioStore((s) => s.activeTool);
  const snapEnabled = useStudioStore((s) => s.snapEnabled);
  const snapDistance = useStudioStore((s) => s.snapDistance);
  const activeSnapCandidate = useStudioStore((s) => s.activeSnapCandidate);
  const problemsPanelOpen = useStudioStore((s) => s.problemsPanelOpen);
  const setProblemsPanelOpen = useStudioStore((s) => s.setProblemsPanelOpen);

  const issues = useMemo(
    () => structuralValidator.validateAssembly(parts, connections),
    [parts, connections]
  );

  const toolLabel: Record<string, string> = {
    select: 'Select',
    move: 'Move (G)',
    rotate: 'Rotate (R)',
    connect: 'Connect (C)',
    measure: 'Measure (M)',
  };

  return (
    <>
      <footer className="h-7 shrink-0 bg-[#15181d] border-t border-neutral-800 px-3 flex items-center justify-between gap-4 overflow-x-auto whitespace-nowrap text-[11px] text-neutral-400">
        <div className="flex items-center gap-3 shrink-0">
          {editorMode === 'preview' ? (
            <span className="inline-flex items-center gap-1.5 text-emerald-400 font-medium">
              <Play className="w-3 h-3" /> Preview & Simulare
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-blue-400 font-medium">
              <Wrench className="w-3 h-3" /> Construction Mode
            </span>
          )}
          <span className="text-neutral-600">|</span>
          <span>
            {projectName}
            {isDirty ? ' *' : ''}
          </span>
          {lastSavedAt && (
            <span className="hidden lg:inline text-neutral-500">
              Salvat: {new Date(lastSavedAt).toLocaleTimeString()}
            </span>
          )}
          <span className="text-neutral-600">|</span>
          <button
            type="button"
            onClick={() => setChangelogOpen(true)}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-neutral-800/80 hover:bg-neutral-700/80 text-neutral-300 border border-neutral-700/70 transition cursor-pointer"
            title="Vezi istoricul versiunilor și modificărilor (Changelog)"
            data-testid="version-branch-btn"
          >
            <GitBranch className="w-3 h-3 text-emerald-400" />
            <span className="font-mono text-[10px]">
              v{APP_VERSION} · {GIT_BRANCH}
            </span>
          </button>
        </div>

      <div className="flex items-center gap-3 shrink-0">
        {activeSnapCandidate && (
          <span className="text-cyan-400 font-medium animate-pulse">
            Snap: {activeSnapCandidate.connectionType.toUpperCase()} pregătit (Enter)
          </span>
        )}
        {editorMode === 'edit' && !activeSnapCandidate && (
          <span
            className="hidden xl:inline text-neutral-500"
            title="Space: comută Mutare/Rotește • Tab: schimbă gaura la plasare • Q/E: rotește 90° • F: întoarce 180° sau încadrează camera • C: Conectare DOF • L: selectează subansamblul • Ctrl+D: duplică"
          >
            Space: Mută/Rotește • Tab: altă gaură • Q/E: rotește • F: întoarce/cameră • C: Conectare • L: subansamblu • Ctrl+D: duplică
          </span>
        )}
        <span>
          Instrument: <strong className="text-neutral-200">{toolLabel[activeTool]}</strong>
        </span>
        <span className="text-neutral-600">|</span>
        <span>
          Snap:{' '}
          <strong className={snapEnabled ? 'text-cyan-400' : 'text-neutral-500'}>
            {snapEnabled ? `ON (${snapDistance}M)` : 'OFF'}
          </strong>
        </span>
        <span className="text-neutral-600">|</span>
        <span>
          Piese: <strong className="text-amber-300 font-semibold">{parts.length}</strong> • Grupuri:{' '}
          <strong className="text-neutral-200">{groups.length}</strong> • Conexiuni:{' '}
          <strong className="text-neutral-200">{connections.length}</strong>
        </span>
        <span className="text-neutral-600">|</span>
        {issues.length === 0 ? (
          <button
            type="button"
            onClick={() => setProblemsPanelOpen(!problemsPanelOpen)}
            className="inline-flex items-center gap-1 text-emerald-400 hover:underline"
            title="Deschide/închide panelul de probleme (suprapuneri & piese neconectate)"
          >
            <CheckCircle2 className="w-3 h-3" /> Validare OK
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setProblemsPanelOpen(!problemsPanelOpen)}
            className="inline-flex items-center gap-1 text-amber-400 hover:underline"
            title={`${issues.map((i) => i.message).join('\n')}\nClick pentru a deschide panelul de probleme`}
          >
            <AlertTriangle className="w-3 h-3" /> {issues[0].message}
          </button>
        )}
      </div>
    </footer>
    <ChangelogModal open={changelogOpen} onClose={() => setChangelogOpen(false)} />
    </>
  );
};
