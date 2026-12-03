import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  History,
  Loader2,
  MousePointerClick,
  Link2,
  ListPlus,
  Plus,
  Search,
  RefreshCw,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import {
  partImageUrl,
  projectFileUrl,
  type PdfInventoryRow,
  type PdfProjectSummary,
} from '../../pdf/pdfServiceClient';
import {
  buildTray,
  countPlaced,
  remainingOf,
  suggestForCurrentStep,
  usedByKey,
  usePdfBuildStore,
} from '../../pdf/usePdfBuildStore';
import { usePlacementSuggestions } from '../../pdf/usePlacementSuggestions';

const btn =
  'inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-[11px] font-medium border transition disabled:opacity-40 disabled:cursor-not-allowed';
const btnGhost = `${btn} border-neutral-700 bg-[#1e2228] text-neutral-200 hover:bg-neutral-700/60`;
const btnPrimary = `${btn} border-blue-500/50 bg-blue-600/25 text-blue-200 hover:bg-blue-600/40`;
const btnGood = `${btn} border-emerald-500/50 bg-emerald-600/20 text-emerald-200 hover:bg-emerald-600/35`;

const STAGE_LABEL: Record<string, string> = {
  ingest: 'Citire PDF',
  inventory: 'Inventar set',
  analyze: 'Analiză AI',
  reconstruct: 'Liste piese',
};

/** "PDF" tab of the left sidebar (PartsSidebar). */
export const PdfBuildPanel: React.FC = () => {
  const health = usePdfBuildStore((s) => s.health);
  const healthError = usePdfBuildStore((s) => s.healthError);
  const project = usePdfBuildStore((s) => s.project);
  const error = usePdfBuildStore((s) => s.error);
  const checkHealth = usePdfBuildStore((s) => s.checkHealth);

  useEffect(() => {
    if (!usePdfBuildStore.getState().health) void checkHealth();
  }, [checkHealth]);

  return (
    <section
      className="flex-1 min-h-0 flex flex-col text-xs text-neutral-200 overflow-hidden"
      aria-label="Construire din PDF"
    >
      <header className="flex items-center justify-between gap-2 px-3 py-2 border-b border-neutral-800">
        <div className="flex items-center gap-2 min-w-0">
          <FileText className="w-4 h-4 text-blue-300 shrink-0" />
          <span className="font-semibold truncate">Construire din PDF</span>
          {health && (
            <span
              className={`text-[10px] px-1.5 py-0.5 rounded border ${
                health.ollama.ok
                  ? 'border-emerald-600/50 text-emerald-300'
                  : 'border-amber-600/50 text-amber-300'
              }`}
              title={health.ollama.ok ? `Ollama: ${health.ollama.model}` : 'Ollama nu rulează: analiza AI e indisponibilă'}
            >
              AI {health.ollama.ok ? 'pornit' : 'oprit'}
            </span>
          )}
        </div>
      </header>

      {error && (
        <div className="mx-3 mt-2 px-2 py-1.5 rounded border border-red-600/50 bg-red-900/20 text-red-200 text-[11px] break-words">
          {error}
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto">
        {healthError && !health ? <ServiceOffline /> : project ? <ProjectView /> : <ProjectPicker />}
      </div>
    </section>
  );
};

const ServiceOffline: React.FC = () => {
  const checkHealth = usePdfBuildStore((s) => s.checkHealth);
  return (
    <div className="p-3 space-y-2 text-[11px] leading-relaxed">
      <p className="text-amber-200">Serviciul local pentru PDF nu răspunde (port 4790).</p>
      <p>Pornește-l din folderul proiectului:</p>
      <pre className="bg-black/40 border border-neutral-800 rounded p-2 text-[10px] whitespace-pre-wrap">
        pdf_service\run_pdf_service.bat
      </pre>
      <p className="text-neutral-400">
        Pentru analiza AI a pașilor trebuie să ruleze și Ollama (model gemma4:12b). Detalii în
        docs/PDF_ASSISTED_BUILD.md.
      </p>
      <button type="button" className={btnGhost} onClick={() => void checkHealth()}>
        <RefreshCw className="w-3.5 h-3.5" /> Reîncearcă
      </button>
    </div>
  );
};

const ProjectPicker: React.FC = () => {
  const projects = usePdfBuildStore((s) => s.projects);
  const upload = usePdfBuildStore((s) => s.upload);
  const openProject = usePdfBuildStore((s) => s.openProject);
  const busy = usePdfBuildStore((s) => s.busy);
  const health = usePdfBuildStore((s) => s.health);
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [setNum, setSetNum] = useState('');
  const [query, setQuery] = useState('');
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter((p) =>
      [p.model_name, p.title, p.set_num, p.pdf_name].some((v) => v?.toLowerCase().includes(q))
    );
  }, [projects, query]);

  return (
    <div className="p-3 space-y-4">
      <section className="space-y-2">
        <h3 className="text-[11px] uppercase tracking-wide text-neutral-400">PDF nou</h3>
        <input
          ref={fileRef}
          type="file"
          accept="application/pdf,.pdf"
          className="hidden"
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
        />
        <button type="button" className={`${btnGhost} w-full justify-center`} onClick={() => fileRef.current?.click()}>
          <Upload className="w-3.5 h-3.5" />
          <span className="truncate">{file ? file.name : 'Alege manualul PDF…'}</span>
        </button>
        <label className="block space-y-1">
          <span className="text-neutral-400 text-[11px]">
            Număr set, pentru inventarul Rebrickable
            {health && !health.rebrickable_key ? ' (lipsește cheia API)' : ''}
          </span>
          <input
            value={setNum}
            onChange={(e) => setSetNum(e.target.value)}
            placeholder="ex. 42233 sau 42233-1"
            className="w-full bg-[#1e2228] border border-neutral-700 rounded px-2 py-1.5 text-xs outline-none focus:border-blue-500"
          />
        </label>
        <button
          type="button"
          className={`${btnPrimary} w-full justify-center`}
          disabled={!file || busy}
          onClick={() => file && void upload(file, setNum)}
        >
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileText className="w-3.5 h-3.5" />}
          Procesează PDF
        </button>
      </section>

      {projects.length > 0 && (
        <section className="space-y-1.5">
          <h3 className="text-[11px] uppercase tracking-wide text-neutral-400">
            Manuale procesate <span className="normal-case text-neutral-500">({projects.length})</span>
          </h3>
          {projects.length > 6 && (
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-neutral-500" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Caută set sau model…"
                className="w-full bg-[#1e2228] border border-neutral-700 rounded pl-7 pr-2 py-1.5 text-xs outline-none focus:border-blue-500"
              />
            </div>
          )}
          {shown.map((p) => (
            <ProjectCard key={p.id} p={p} onOpen={() => void openProject(p.id)} />
          ))}
          {shown.length === 0 && <p className="text-[11px] text-neutral-500">Niciun manual nu se potrivește.</p>}
        </section>
      )}
    </div>
  );
};

/** One processed manual: box photo + model name per set (batch_technic.py), plain row for uploads. */
const ProjectCard: React.FC<{ p: PdfProjectSummary; onOpen: () => void }> = ({ p, onOpen }) => {
  const name = p.model_name ?? p.title;
  const analyzed = p.analyzed_steps ?? 0;
  const status =
    p.batch_status === 'running'
      ? `în lucru: ${STAGE_LABEL[p.batch_stage ?? ''] ?? '…'}`
      : p.batch_status === 'error'
        ? 'eroare la procesare'
        : p.steps > 0
          ? `${analyzed}/${p.steps} pași analizați AI`
          : 'neprocesat';
  return (
    <button
      type="button"
      onClick={onOpen}
      className="w-full flex items-center gap-2.5 text-left p-1.5 rounded-md border border-neutral-800 bg-[#1a1d22] hover:border-blue-500/50"
    >
      <div className="w-14 h-14 shrink-0 rounded bg-white/95 overflow-hidden flex items-center justify-center">
        {p.box_image ? (
          <img
            src={projectFileUrl(p.id, p.box_image)}
            alt={`Cutia setului ${p.set_num ?? ''}`}
            loading="lazy"
            className="max-w-full max-h-full object-contain"
          />
        ) : (
          <FileText className="w-5 h-5 text-neutral-500" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="font-medium truncate" title={name}>
          {name}
        </div>
        <div className="text-[10px] text-neutral-400 truncate">
          {p.set_num ? `set ${p.set_num}` : (p.pdf_name ?? p.id)}
          {p.num_parts ? ` · ${p.num_parts} piese` : ''}
          {p.year ? ` · ${p.year}` : ''}
        </div>
        <div
          className={`text-[10px] truncate ${
            p.batch_status === 'error'
              ? 'text-red-300'
              : p.batch_status === 'running'
                ? 'text-blue-300'
                : p.steps > 0 && analyzed >= p.steps
                  ? 'text-emerald-300'
                  : 'text-neutral-500'
          }`}
        >
          {status}
        </div>
      </div>
    </button>
  );
};

const JobStatus: React.FC = () => {
  const job = usePdfBuildStore((s) => s.job);
  if (!job || job.status === 'done') return null;
  const running = job.status === 'running' || job.status === 'queued';
  const last = job.log_tail.filter((l) => l.trim()).slice(-1)[0] ?? '';
  return (
    <div
      className={`mx-3 mt-2 px-2 py-1.5 rounded border text-[11px] ${
        running ? 'border-blue-600/40 bg-blue-900/15' : 'border-red-600/50 bg-red-900/20'
      }`}
    >
      <div className="flex items-center gap-1.5">
        {running && <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-300" />}
        <span className="font-medium">
          {running ? `${STAGE_LABEL[job.current ?? ''] ?? 'Pornire'}…` : 'Eroare'}
        </span>
        <span className="ml-auto text-neutral-400">{job.elapsed_s}s</span>
      </div>
      <div className="text-[10px] text-neutral-400 truncate mt-0.5" title={last}>
        {job.error ?? last.split('\n')[0]}
      </div>
    </div>
  );
};

const ProjectView: React.FC = () => {
  const project = usePdfBuildStore((s) => s.project)!;
  const stepIndex = usePdfBuildStore((s) => s.stepIndex);
  const setStepIndex = usePdfBuildStore((s) => s.setStepIndex);
  const done = usePdfBuildStore((s) => s.done);
  const placed = usePdfBuildStore((s) => s.placed);
  const manual = usePdfBuildStore((s) => s.manual);
  const colors = usePdfBuildStore((s) => s.colors);
  const job = usePdfBuildStore((s) => s.job);
  const health = usePdfBuildStore((s) => s.health);
  const run = usePdfBuildStore((s) => s.run);
  const addTrayPart = usePdfBuildStore((s) => s.addTrayPart);
  const addingKey = usePdfBuildStore((s) => s.addingKey);
  const addManualEntry = usePdfBuildStore((s) => s.addManualEntry);
  const removeManualEntry = usePdfBuildStore((s) => s.removeManualEntry);
  const rejectAiEntry = usePdfBuildStore((s) => s.rejectAiEntry);
  const attachSelectedToStep = usePdfBuildStore((s) => s.attachSelectedToStep);
  const selectedCount = useStudioStore((s) => s.selectedIds.length);
  const restoreAiEntries = usePdfBuildStore((s) => s.restoreAiEntries);
  const rejected = usePdfBuildStore((s) => s.rejected);
  const setStepDone = usePdfBuildStore((s) => s.setStepDone);
  const selectStepParts = usePdfBuildStore((s) => s.selectStepParts);
  const exportMpd = usePdfBuildStore((s) => s.exportMpd);
  const rebuild = usePdfBuildStore((s) => s.rebuildFromRecords);
  const [rebuildMsg, setRebuildMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [rebuilding, setRebuilding] = useState(false);
  const onRebuild = async () => {
    const n = useStudioStore.getState().parts.length;
    if (
      n > 0 &&
      !window.confirm(
        `Reconstruiesc modelul din pașii terminați salvați. Scena actuală (${n} piese) va fi înlocuită; salveaz-o înainte dacă vrei s-o păstrezi. Continui?`
      )
    )
      return;
    setRebuilding(true);
    try {
      setRebuildMsg({ ok: true, text: await rebuild() });
    } catch (err) {
      setRebuildMsg({ ok: false, text: String((err as Error).message ?? err) });
    } finally {
      setRebuilding(false);
    }
  };
  const recordStatus = usePdfBuildStore((s) => s.recordStatus);
  const retryRecord = usePdfBuildStore((s) => s.retryRecord);
  const closeProject = usePdfBuildStore((s) => s.closeProject);
  const sceneParts = useStudioStore((s) => s.parts);
  const [zoom, setZoom] = useState<string | null>(null);
  const [invOpen, setInvOpen] = useState(false);
  const [invQuery, setInvQuery] = useState('');

  const steps = project.steps;
  const step = steps[stepIndex];
  const jobRunning = job?.status === 'running' || job?.status === 'queued';
  const rgbByColor = useMemo(() => {
    const m = new Map<number, string>();
    for (const r of project.inventory) if (r.ldraw_color !== null && r.rgb) m.set(r.ldraw_color, `#${r.rgb}`);
    return m;
  }, [project.inventory]);
  const tray = useMemo(
    () => buildTray(step, step ? manual[step.key] : [], step ? rejected[step.key] : []),
    [step, manual, rejected]
  );
  // Pieces of each part+colour already built in (all steps), for the "left in the set" counts
  const used = useMemo(() => usedByKey(placed, colors, sceneParts), [placed, colors, sceneParts]);
  const leftOf = (part: string, color: number | null) => remainingOf(project.inventory, used, part, color);
  const rejectedCount = step ? (rejected[step.key] ?? []).length : 0;
  const doneCount = steps.filter((s) => done[s.key]).length;
  const missing = step
    ? tray
        .map((entry) => ({ entry, count: entry.required - countPlaced(entry, placed[step.key], colors, sceneParts) }))
        .filter((m) => m.count > 0)
    : [];
  const addMissing = async () => {
    for (const m of missing) {
      for (let i = 0; i < m.count; i++) await addTrayPart(m.entry);
    }
  };

  useEffect(() => {
    if (!zoom) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setZoom(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [zoom]);

  if (!step) {
    return (
      <div className="p-3 space-y-2">
        <JobStatus />
        <p className="text-neutral-400">{jobRunning ? 'Se procesează PDF-ul…' : 'Niciun pas detectat.'}</p>
        <button type="button" className={btnGhost} onClick={closeProject}>
          <ChevronLeft className="w-3.5 h-3.5" /> Alt manual
        </button>
      </div>
    );
  }

  const images = [step.image, ...step.continuation_images].filter(Boolean) as string[];
  const stepLabel = `${step.submodel ? `${step.submodel} · ` : ''}pasul ${step.step}`;

  return (
    <div className="pb-3">
      <div className="px-3 pt-2 flex items-center gap-2">
        <button type="button" className="text-neutral-400 hover:text-white" onClick={closeProject} title="Alt manual">
          <ChevronLeft className="w-4 h-4" />
        </button>
        {project.box_image && (
          <img
            src={projectFileUrl(project.id, project.box_image)}
            alt={`Cutia setului ${project.set_num ?? ''}`}
            className="w-10 h-10 shrink-0 rounded bg-white/95 object-contain"
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="font-medium truncate" title={project.model_name ?? project.title}>
            {project.model_name ?? project.title}
          </div>
          <div className="text-[10px] text-neutral-400 truncate">
            {project.set_num ? `set ${project.set_num} · ` : ''}
            {steps.length} pași · {doneCount} terminați · {project.records ?? 0} înregistrați
          </div>
        </div>
        {(project.records ?? 0) > 0 && (
          <button
            type="button"
            className={btnGhost}
            disabled={rebuilding}
            onClick={() => void onRebuild()}
            title="Reconstruiește modelul din pașii terminați salvați: pune piesele la loc și le leagă de pașii din manual"
          >
            {rebuilding ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <History className="w-3.5 h-3.5" />}
            Reconstruiește
          </button>
        )}
        <button type="button" className={btnGhost} onClick={() => void exportMpd()} title="Export LDraw .mpd cu pași">
          <Download className="w-3.5 h-3.5" /> MPD
        </button>
      </div>
      {rebuildMsg && (
        <div
          className={`mx-3 mt-1.5 px-2 py-1 rounded text-[10px] ${
            rebuildMsg.ok ? 'bg-emerald-900/30 text-emerald-300' : 'bg-red-900/30 text-red-300'
          }`}
        >
          {rebuildMsg.text}
        </div>
      )}

      <JobStatus />

      <div className="px-3 mt-2 flex items-center gap-1.5">
        <button
          type="button"
          className={btnGhost}
          disabled={stepIndex === 0}
          onClick={() => setStepIndex(stepIndex - 1)}
          title="Pasul anterior"
        >
          <ChevronLeft className="w-3.5 h-3.5" />
        </button>
        <select
          value={stepIndex}
          onChange={(e) => setStepIndex(Number(e.target.value))}
          className="flex-1 min-w-0 bg-[#1e2228] border border-neutral-700 rounded px-2 py-1.5 text-xs"
          aria-label="Alege pasul"
        >
          {steps.map((s, i) => (
            <option key={s.key} value={i}>
              {done[s.key] ? '✓ ' : ''}
              {s.submodel ? `${s.submodel} · ` : ''}Pasul {s.step}
              {s.page ? ` (p. ${s.page})` : ''}
            </option>
          ))}
        </select>
        <button
          type="button"
          className={btnGhost}
          disabled={stepIndex >= steps.length - 1}
          onClick={() => setStepIndex(stepIndex + 1)}
          title="Pasul următor"
        >
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="px-3 mt-2 space-y-1.5">
        {images.map((img) => (
          <button
            key={img}
            type="button"
            className="block w-full rounded-md overflow-hidden border border-neutral-800 bg-white"
            onClick={() => setZoom(projectFileUrl(project.id, img))}
            title="Mărește"
          >
            <img src={projectFileUrl(project.id, img)} alt={stepLabel} className="w-full max-h-64 object-contain" />
          </button>
        ))}
      </div>

      <section className="px-3 mt-3 space-y-1.5">
        <div className="flex items-center justify-between">
          <h3 className="text-[11px] uppercase tracking-wide text-neutral-400">Piese pentru {stepLabel}</h3>
          {step.needs_review && <span className="text-[10px] text-amber-300">de verificat</span>}
        </div>

        {tray.length === 0 && (
          <p className="text-[11px] text-neutral-400">
            {step.analyzed
              ? 'AI-ul nu a găsit piese noi. Adaugă-le din inventar mai jos.'
              : 'Pasul nu a fost analizat încă. Rulează analiza AI sau adaugă piesele din inventar.'}
          </p>
        )}

        {tray.map((entry) => {
          const n = countPlaced(entry, placed[step.key], colors, sceneParts);
          const complete = n >= entry.required;
          const left = leftOf(entry.ldrawPart, entry.ldrawColor);
          const exhausted = left !== null && left <= 0;
          return (
            <div
              key={entry.key}
              className={`flex items-center gap-2 px-2 py-1.5 rounded-md border ${
                complete ? 'border-emerald-700/50 bg-emerald-900/10' : 'border-neutral-800 bg-[#1a1d22]'
              }`}
            >
              <PartThumb
                src={entry.ref ? partImageUrl(project.id, entry.ref) : null}
                color={(entry.ldrawColor !== null && rgbByColor.get(entry.ldrawColor)) || '#a0a5a9'}
                alt={entry.name || entry.ldrawPart}
                onZoom={(url) => setZoom(url)}
              />
              <div className="min-w-0 flex-1">
                <div className="truncate" title={entry.name}>
                  {entry.name || entry.ldrawPart}
                </div>
                <div className="text-[10px] text-neutral-500">
                  {entry.ldrawPart}
                  {entry.ref ? ` · ${entry.ref}` : ''}
                  {entry.source === 'manual' ? ' · manual' : ''}
                  {left !== null && (
                    <span className={exhausted ? 'text-amber-400' : ''}>
                      {' · '}
                      {exhausted ? 'nu mai sunt în set' : `${left} rămase în set`}
                    </span>
                  )}
                </div>
              </div>
              <span className={`tabular-nums ${complete ? 'text-emerald-300' : 'text-neutral-300'}`}>
                {n}/{entry.required}
              </span>
              <button
                type="button"
                className={btnPrimary}
                onClick={() => void addTrayPart(entry)}
                disabled={addingKey !== null || exhausted}
                title={
                  exhausted
                    ? 'Toate bucățile din set sunt deja folosite în model'
                    : 'Adaugă piesa în scenă, apoi plaseaz-o cu Snap / Conectare'
                }
                aria-label={`Adaugă ${entry.name || entry.ldrawPart}`}
              >
                {addingKey === entry.key ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Plus className="w-3.5 h-3.5" />
                )}
              </button>
              <button
                type="button"
                className="text-neutral-500 hover:text-red-300"
                onClick={() => (entry.source === 'manual' ? removeManualEntry(entry.key) : rejectAiEntry(entry.key))}
                title={
                  entry.source === 'manual'
                    ? 'Scoate din listă'
                    : 'Piesă greșită: scoate sugestia AI din listă (se reține pentru învățare)'
                }
                aria-label={`Scoate ${entry.name || entry.ldrawPart} din listă`}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          );
        })}

        {rejectedCount > 0 && (
          <p className="text-[10px] text-neutral-500">
            {rejectedCount} {rejectedCount === 1 ? 'sugestie AI scoasă' : 'sugestii AI scoase'} ·{' '}
            <button type="button" className="underline hover:text-neutral-300" onClick={restoreAiEntries}>
              restabilește
            </button>
          </p>
        )}

        {missing.length > 0 && (
          <button
            type="button"
            className={`${btnPrimary} w-full justify-center`}
            disabled={addingKey !== null}
            onClick={() => void addMissing()}
            title="Adaugă în scenă toate piesele care lipsesc pentru acest pas"
          >
            <ListPlus className="w-3.5 h-3.5" /> Adaugă toate piesele pasului (
            {missing.reduce((n, m) => n + m.count, 0)})
          </button>
        )}

        <div className="flex flex-wrap gap-1.5 pt-1">
          <button
            type="button"
            className={btnGhost}
            disabled={jobRunning || !health?.ollama.ok}
            onClick={() => void run(['analyze'], [step.key])}
            title={health?.ollama.ok ? 'Analizează acest pas cu modelul local' : 'Ollama nu rulează'}
          >
            <Sparkles className="w-3.5 h-3.5" /> {step.analyzed ? 'Re-analizează' : 'Analizează'} pasul
          </button>
          <button
            type="button"
            className={btnGhost}
            disabled={jobRunning || !health?.ollama.ok}
            onClick={() => void run(['analyze'])}
            title="Analizează toți pașii (în fundal; pașii deja analizați rămân în cache)"
          >
            <Sparkles className="w-3.5 h-3.5" /> Toți pașii
          </button>
        </div>

        <SuggestionsBox />

        <button
          type="button"
          className={`${btnGhost} w-full justify-center`}
          disabled={selectedCount !== 1}
          onClick={() => {
            const id = useStudioStore.getState().selectedIds[0];
            if (id) void suggestForCurrentStep(id);
          }}
          title="Calculează pozițiile posibile pentru piesa selectată (fără coliziuni, cu conexiuni reale)"
        >
          <Sparkles className="w-3.5 h-3.5" /> Sugerează plasarea piesei selectate
        </button>

        <button
          type="button"
          className={`${btnGhost} w-full justify-center`}
          disabled={selectedCount === 0}
          onClick={() => void attachSelectedToStep()}
          title="Pentru piese care lipsesc din inventar: adaug-o din tabul Piese (sau Ctrl+K), selecteaz-o și atribuie-o pasului"
        >
          <Link2 className="w-3.5 h-3.5" /> Atribuie piesele selectate pasului
          {selectedCount > 0 ? ` (${selectedCount})` : ''}
        </button>

        {project.inventory.length > 0 ? (
          <div className="pt-1">
            <button
              type="button"
              className={`${btnGhost} w-full justify-between`}
              onClick={() => setInvOpen(!invOpen)}
              aria-expanded={invOpen}
            >
              <span className="inline-flex items-center gap-1.5">
                <Plus className="w-3.5 h-3.5" /> Inventarul setului ({project.inventory.length} tipuri de piese)
              </span>
              <ChevronRight className={`w-3.5 h-3.5 transition ${invOpen ? 'rotate-90' : ''}`} />
            </button>
            {invOpen && (
              <InventoryGrid
                projectId={project.id}
                rows={project.inventory}
                leftOf={leftOf}
                query={invQuery}
                onQuery={setInvQuery}
                onPick={(row) => addManualEntry(row)}
              />
            )}
          </div>
        ) : (
          <p className="text-[10px] text-neutral-500">
            Fără inventar de set (lipsește numărul setului sau cheia Rebrickable).
          </p>
        )}
      </section>

      <div className="px-3 mt-3 flex items-center gap-1.5">
        <button type="button" className={btnGhost} onClick={selectStepParts} title="Selectează piesele adăugate la acest pas">
          <MousePointerClick className="w-3.5 h-3.5" /> Selectează
        </button>
        <div className="flex-1" />
        {done[step.key] ? (
          <>
            <span className="inline-flex items-center gap-1 px-2 py-1.5 rounded-md border border-emerald-600/50 bg-emerald-900/25 text-emerald-200 text-[11px] font-medium">
              <Check className="w-3.5 h-3.5" /> Pas terminat
            </span>
            <button
              type="button"
              className={btnGhost}
              onClick={() => setStepDone(false)}
              title="Marchează pasul ca neterminat"
            >
              Redeschide
            </button>
          </>
        ) : (
          <button type="button" className={btnGood} onClick={() => setStepDone(true)}>
            <Check className="w-3.5 h-3.5" /> Pas terminat
          </button>
        )}
      </div>

      {recordStatus && (
        <p
          className={`px-3 mt-2 text-[10px] ${recordStatus.ok ? 'text-emerald-300' : 'text-amber-300'}`}
          role="status"
        >
          {recordStatus.message}
          {recordStatus.retryStepKey && (
            <>
              {' '}
              <button type="button" className="underline hover:text-amber-100" onClick={retryRecord}>
                Reîncearcă
              </button>
            </>
          )}
        </p>
      )}

      {zoom && (
        <div
          role="dialog"
          aria-label="Imagine pas"
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
          onClick={() => setZoom(null)}
        >
          <img
            src={zoom}
            alt={stepLabel}
            className="max-w-full max-h-full object-contain bg-white rounded-lg"
          />
        </div>
      )}
    </div>
  );
};

const PartThumb: React.FC<{
  src: string | null;
  color: string;
  alt: string;
  size?: 'sm' | 'lg';
  onZoom?: (url: string) => void;
}> = ({ src, color, alt, size = 'sm', onZoom }) => {
  const [failed, setFailed] = useState(false);
  const box = size === 'lg' ? 'w-full aspect-square' : 'w-10 h-10';
  if (!src || failed) {
    return (
      <span className={`${box} rounded-md border border-neutral-700 shrink-0 flex items-center justify-center bg-[#0f1114]`}>
        <span className="w-4 h-4 rounded-sm border border-black/40" style={{ background: color }} />
      </span>
    );
  }
  const img = (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      onError={() => setFailed(true)}
      className={`${box} block rounded-md bg-white object-contain p-0.5 border border-neutral-700`}
    />
  );
  if (!onZoom) return img;
  return (
    <button type="button" className="shrink-0" onClick={() => onZoom(src)} title="Mărește imaginea piesei">
      {img}
    </button>
  );
};

const InventoryGrid: React.FC<{
  projectId: string;
  rows: PdfInventoryRow[];
  /** Pieces of a part+colour still free in the set (null: not in the inventory) */
  leftOf: (part: string, color: number | null) => number | null;
  query: string;
  onQuery: (q: string) => void;
  onPick: (row: PdfInventoryRow) => void;
}> = ({ projectId, rows, leftOf, query, onQuery, onPick }) => {
  const q = query.trim().toLowerCase();
  const visible = rows.filter(
    (r) =>
      r.ldraw_part &&
      (!q ||
        r.name.toLowerCase().includes(q) ||
        (r.color_name ?? '').toLowerCase().includes(q) ||
        r.ref.toLowerCase() === q ||
        (r.ldraw_part ?? '').toLowerCase().includes(q))
  );
  return (
    <div className="mt-1.5 space-y-1.5">
      <label className="flex items-center gap-1.5 bg-[#1e2228] border border-neutral-700 rounded px-2 py-1">
        <Search className="w-3.5 h-3.5 text-neutral-500" />
        <input
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          placeholder="Caută: axle, gear, red, 3713…"
          className="flex-1 min-w-0 bg-transparent text-[11px] outline-none"
          aria-label="Caută în inventarul setului"
        />
      </label>
      <p className="text-[10px] text-neutral-500">
        Click pe o piesă o adaugă în lista pasului curent; click din nou pentru încă o bucată. Numărul arată
        câte bucăți mai sunt libere în set (gri: toate sunt deja în model).
      </p>
      <div className="grid grid-cols-3 gap-1.5">
        {visible.map((r) => {
          const left = leftOf(r.ldraw_part!, r.ldraw_color) ?? r.quantity;
          const exhausted = left <= 0;
          return (
            <button
              key={r.ref}
              type="button"
              onClick={() => onPick(r)}
              disabled={exhausted}
              className={`text-left rounded-md border border-neutral-800 bg-[#1a1d22] p-1 ${
                exhausted ? 'opacity-45 grayscale cursor-not-allowed' : 'hover:border-blue-500/60'
              }`}
              title={`${r.name}${r.color_name ? ` (${r.color_name})` : ''} · ${r.ldraw_part} · ${
                exhausted ? 'toate cele' : `${left} rămase din`
              } ${r.quantity} din set${exhausted ? ' sunt folosite' : ''}`}
            >
              <PartThumb
                src={partImageUrl(projectId, r.ref)}
                color={r.rgb ? `#${r.rgb}` : '#a0a5a9'}
                alt={r.name}
                size="lg"
              />
              <div className="mt-1 flex items-center gap-1">
                <span
                  className="w-2.5 h-2.5 rounded-sm border border-black/40 shrink-0"
                  style={{ background: r.rgb ? `#${r.rgb}` : '#a0a5a9' }}
                />
                <span className={`text-[10px] truncate tabular-nums ${exhausted ? 'text-neutral-500' : 'text-neutral-300'}`}>
                  {Math.max(0, left)}/{r.quantity} · {r.ldraw_part}
                </span>
              </div>
              <div className="text-[9px] text-neutral-500 truncate">{r.name}</div>
            </button>
          );
        })}
      </div>
      {visible.length === 0 && <p className="text-[10px] text-neutral-500">Nicio piesă găsită.</p>}
    </div>
  );
};

/** M2: ranked placement suggestions for the part just added (ghosts in the 3D view). */
const SuggestionsBox: React.FC = () => {
  const partId = usePlacementSuggestions((s) => s.partId);
  const suggestions = usePlacementSuggestions((s) => s.suggestions);
  const activeIndex = usePlacementSuggestions((s) => s.activeIndex);
  const computing = usePlacementSuggestions((s) => s.computing);
  const setHover = usePlacementSuggestions((s) => s.setHover);
  const hoverIndex = usePlacementSuggestions((s) => s.hoverIndex);
  const accept = usePlacementSuggestions((s) => s.accept);
  const dismiss = usePlacementSuggestions((s) => s.dismiss);
  const rerank = usePlacementSuggestions((s) => s.rerank);
  const hasHint = usePlacementSuggestions((s) => Boolean(s.hint && s.hint.regions.length > 0));
  const partName = useStudioStore((s) => (partId ? s.parts.find((p) => p.id === partId)?.name : undefined));

  if (!partId) return null;
  return (
    <div className="rounded-md border border-emerald-700/50 bg-emerald-950/20 p-2 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-emerald-200 truncate" title={partName}>
          Unde merge: {partName ?? 'piesa'}
        </span>
        <button type="button" className="text-neutral-400 hover:text-white text-[10px]" onClick={dismiss}>
          Ascunde (Esc)
        </button>
      </div>
      {computing && (
        <p className="text-[10px] text-neutral-400 inline-flex items-center gap-1">
          <Loader2 className="w-3 h-3 animate-spin" /> Caut poziții…
        </p>
      )}
      {!computing && suggestions.length === 0 && (
        <p className="text-[10px] text-neutral-400">
          Nicio poziție liberă găsită. Plaseaz-o manual (Snap / Conectare).
        </p>
      )}
      {suggestions.length > 0 && (
        <>
          <div className="flex flex-wrap gap-1">
            {suggestions.map((s, i) => (
              <button
                key={i}
                type="button"
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover(null)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
                onClick={() => accept(i)}
                className={`px-2 py-1 rounded border text-[10px] tabular-nums ${
                  i === (hoverIndex ?? activeIndex)
                    ? 'border-emerald-400 bg-emerald-600/30 text-white'
                    : 'border-neutral-700 bg-[#1e2228] text-neutral-300 hover:border-emerald-500/60'
                }`}
                title={`${s.mates} ${s.mates === 1 ? 'conexiune' : 'conexiuni'}${
                  s.imageScore >= 4 ? ', se potrivește cu locul din imaginea pasului' : ''
                } — click pentru a plasa`}
              >
                {i + 1} · {s.mates}⚭{s.imageScore >= 4 ? ' 🖼' : ''}
              </button>
            ))}
          </div>
          {hasHint && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className="px-2 py-1 rounded border border-neutral-700 bg-[#1e2228] text-[10px] text-neutral-200 hover:border-emerald-500/60"
                onClick={rerank}
                title="Rotește vederea 3D ca în imaginea pasului, apoi reordonează"
              >
                ↻ Reordonează după vederea curentă
              </button>
            </div>
          )}
          <p className="text-[10px] text-neutral-500">
            Treci cu mouse-ul peste un număr (aici sau în 3D) ca să vezi piesa acolo; click o plasează.
            Tastele 1–{suggestions.length} plasează, Tab schimbă, Enter acceptă.
            {hasHint
              ? ' 🖼 = în același loc ca piesa conturată în imaginea pasului (unghiul manualului e ghicit automat; dacă greșește, rotește modelul ca în manual și apasă ↻).'
              : ''}{' '}
            Dacă niciuna nu e corectă, plaseaz-o manual.
          </p>
        </>
      )}
    </div>
  );
};
