import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  Loader2,
  MousePointerClick,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import { projectFileUrl } from '../../pdf/pdfServiceClient';
import { buildTray, countPlaced, usePdfBuildStore } from '../../pdf/usePdfBuildStore';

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

export const PdfBuildPanel: React.FC = () => {
  const open = usePdfBuildStore((s) => s.open);
  const setOpen = usePdfBuildStore((s) => s.setOpen);
  const health = usePdfBuildStore((s) => s.health);
  const healthError = usePdfBuildStore((s) => s.healthError);
  const project = usePdfBuildStore((s) => s.project);
  const error = usePdfBuildStore((s) => s.error);

  if (!open) return null;

  return (
    <aside
      className="absolute top-2 left-2 bottom-2 z-20 w-[min(calc(100%-1rem),380px)] flex flex-col rounded-xl bg-[#15181d]/96 border border-neutral-700/80 shadow-2xl backdrop-blur-md text-xs text-neutral-200 overflow-hidden"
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
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="p-1 rounded-md text-neutral-400 hover:text-white hover:bg-neutral-800"
          title="Închide panoul"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </header>

      {error && (
        <div className="mx-3 mt-2 px-2 py-1.5 rounded border border-red-600/50 bg-red-900/20 text-red-200 text-[11px] break-words">
          {error}
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto">
        {healthError && !health ? <ServiceOffline /> : project ? <ProjectView /> : <ProjectPicker />}
      </div>
    </aside>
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
          <h3 className="text-[11px] uppercase tracking-wide text-neutral-400">Manuale procesate</h3>
          {projects.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => void openProject(p.id)}
              className="w-full text-left px-2.5 py-2 rounded-md border border-neutral-800 bg-[#1a1d22] hover:border-blue-500/50"
            >
              <div className="font-medium truncate">{p.title}</div>
              <div className="text-[10px] text-neutral-400 truncate">
                {p.pdf_name ?? p.id} · {p.steps} pași{p.set_num ? ` · set ${p.set_num}` : ''}
              </div>
            </button>
          ))}
        </section>
      )}
    </div>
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
  const setStepDone = usePdfBuildStore((s) => s.setStepDone);
  const selectStepParts = usePdfBuildStore((s) => s.selectStepParts);
  const exportMpd = usePdfBuildStore((s) => s.exportMpd);
  const closeProject = usePdfBuildStore((s) => s.closeProject);
  const sceneParts = useStudioStore((s) => s.parts);
  const [zoom, setZoom] = useState<string | null>(null);
  const [invRef, setInvRef] = useState('');

  const steps = project.steps;
  const step = steps[stepIndex];
  const jobRunning = job?.status === 'running' || job?.status === 'queued';
  const rgbByColor = useMemo(() => {
    const m = new Map<number, string>();
    for (const r of project.inventory) if (r.ldraw_color !== null && r.rgb) m.set(r.ldraw_color, `#${r.rgb}`);
    return m;
  }, [project.inventory]);
  const tray = useMemo(() => buildTray(step, step ? manual[step.key] : []), [step, manual]);
  const doneCount = steps.filter((s) => done[s.key]).length;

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
        <div className="min-w-0 flex-1">
          <div className="font-medium truncate">{project.title}</div>
          <div className="text-[10px] text-neutral-400 truncate">
            {project.set_num ? `set ${project.set_num} · ` : ''}
            {steps.length} pași · {doneCount} terminați
          </div>
        </div>
        <button type="button" className={btnGhost} onClick={() => void exportMpd()} title="Export LDraw .mpd cu pași">
          <Download className="w-3.5 h-3.5" /> MPD
        </button>
      </div>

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
            onClick={() => setZoom(img)}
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
          return (
            <div
              key={entry.key}
              className={`flex items-center gap-2 px-2 py-1.5 rounded-md border ${
                complete ? 'border-emerald-700/50 bg-emerald-900/10' : 'border-neutral-800 bg-[#1a1d22]'
              }`}
            >
              <span
                className="w-3.5 h-3.5 rounded-sm border border-black/40 shrink-0"
                style={{ background: (entry.ldrawColor !== null && rgbByColor.get(entry.ldrawColor)) || '#a0a5a9' }}
              />
              <div className="min-w-0 flex-1">
                <div className="truncate" title={entry.name}>
                  {entry.name || entry.ldrawPart}
                </div>
                <div className="text-[10px] text-neutral-500">
                  {entry.ldrawPart}
                  {entry.ref ? ` · ${entry.ref}` : ''}
                  {entry.source === 'manual' ? ' · manual' : ''}
                </div>
              </div>
              <span className={`tabular-nums ${complete ? 'text-emerald-300' : 'text-neutral-300'}`}>
                {n}/{entry.required}
              </span>
              <button
                type="button"
                className={btnPrimary}
                onClick={() => void addTrayPart(entry)}
                disabled={addingKey !== null}
                title="Adaugă piesa în scenă, apoi plaseaz-o cu Snap / Conectare"
                aria-label={`Adaugă ${entry.name || entry.ldrawPart}`}
              >
                {addingKey === entry.key ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Plus className="w-3.5 h-3.5" />
                )}
              </button>
              {entry.source === 'manual' && (
                <button
                  type="button"
                  className="text-neutral-500 hover:text-red-300"
                  onClick={() => removeManualEntry(entry.key)}
                  title="Scoate din listă"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          );
        })}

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

        {project.inventory.length > 0 ? (
          <div className="flex items-center gap-1.5 pt-1">
            <select
              value={invRef}
              onChange={(e) => setInvRef(e.target.value)}
              className="flex-1 min-w-0 bg-[#1e2228] border border-neutral-700 rounded px-2 py-1.5 text-[11px]"
              aria-label="Piesă din inventarul setului"
            >
              <option value="">+ piesă din inventarul setului…</option>
              {project.inventory
                .filter((r) => r.ldraw_part)
                .map((r) => (
                  <option key={r.ref} value={r.ref}>
                    {r.ref} · {r.quantity}× {r.name}
                    {r.color_name ? ` (${r.color_name})` : ''}
                  </option>
                ))}
            </select>
            <button
              type="button"
              className={btnGhost}
              disabled={!invRef}
              aria-label="Adaugă în lista pasului"
              onClick={() => {
                const row = project.inventory.find((r) => r.ref === invRef);
                if (row) addManualEntry(row);
                setInvRef('');
              }}
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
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
          <button type="button" className={btnGhost} onClick={() => setStepDone(false)}>
            Redeschide pasul
          </button>
        ) : (
          <button type="button" className={btnGood} onClick={() => setStepDone(true)}>
            <Check className="w-3.5 h-3.5" /> Pas terminat
          </button>
        )}
      </div>

      {zoom && (
        <div
          role="dialog"
          aria-label="Imagine pas"
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
          onClick={() => setZoom(null)}
        >
          <img
            src={projectFileUrl(project.id, zoom)}
            alt={stepLabel}
            className="max-w-full max-h-full object-contain bg-white rounded-lg"
          />
        </div>
      )}
    </div>
  );
};
