import { create } from 'zustand';
import { ensureConnectorsExtracted } from '../ldraw/connectorRegistry';
import { findLDrawColorCodeByHex, getLDrawColorInfo, loadLDrawPartGeometry } from '../ldraw/ldrawLoader';
import { useStudioStore } from '../store/useStudioStore';
import { exportPartsToSteppedMPD } from './mpdExport';
import {
  getHealth,
  getJob,
  getProject,
  listProjects,
  runStages,
  uploadPdf,
  type PdfInventoryRow,
  type PdfJob,
  type PdfProject,
  type PdfProjectSummary,
  type PdfServiceHealth,
  type PdfStep,
} from './pdfServiceClient';

/** One line of a step's parts tray: a part + colour with the quantity the step needs. */
export interface TrayEntry {
  key: string;
  ldrawPart: string;
  ldrawColor: number | null;
  required: number;
  name: string;
  ref: string | null;
  source: 'ai' | 'manual';
}

interface PersistedBuild {
  stepIndex: number;
  /** stepKey → scene part instance ids added while that step was active */
  placed: Record<string, string[]>;
  done: Record<string, boolean>;
  /** stepKey → parts the user added to the step's list by hand */
  manual: Record<string, TrayEntry[]>;
  /** part instance id → LDraw colour code (for exact MPD export) */
  colors: Record<string, number>;
}

const EMPTY_BUILD: PersistedBuild = { stepIndex: 0, placed: {}, done: {}, manual: {}, colors: {} };

function storageKey(projectId: string) {
  return `pdfbuild:${projectId}`;
}

function loadBuild(projectId: string): PersistedBuild {
  try {
    const raw = localStorage.getItem(storageKey(projectId));
    if (raw) return { ...EMPTY_BUILD, ...(JSON.parse(raw) as Partial<PersistedBuild>) };
  } catch {
    // ignore corrupt storage
  }
  return { ...EMPTY_BUILD };
}

function saveBuild(projectId: string | null, build: PersistedBuild) {
  if (!projectId) return;
  try {
    localStorage.setItem(storageKey(projectId), JSON.stringify(build));
  } catch {
    // storage full / unavailable: build state stays in memory
  }
}

export function trayKey(part: string, color: number | null) {
  return `${part.toLowerCase()}|${color ?? 'x'}`;
}

/** Merges AI step parts and manual additions into tray lines (same part+colour summed). */
export function buildTray(step: PdfStep | undefined, manual: TrayEntry[] = []): TrayEntry[] {
  const lines = new Map<string, TrayEntry>();
  const push = (e: TrayEntry) => {
    const prev = lines.get(e.key);
    if (prev) prev.required += e.required;
    else lines.set(e.key, { ...e });
  };
  for (const p of step?.parts ?? []) {
    if (!p.ldraw_part) continue;
    push({
      key: trayKey(p.ldraw_part, p.ldraw_color),
      ldrawPart: p.ldraw_part,
      ldrawColor: p.ldraw_color,
      required: Math.max(1, p.quantity),
      name: p.name,
      ref: p.ref,
      source: 'ai',
    });
  }
  for (const m of manual) push(m);
  return [...lines.values()];
}

interface PdfBuildState extends PersistedBuild {
  open: boolean;
  health: PdfServiceHealth | null;
  healthError: string | null;
  projects: PdfProjectSummary[];
  projectId: string | null;
  project: PdfProject | null;
  job: PdfJob | null;
  busy: boolean;
  /** tray line currently being added (geometry/connectors loading) */
  addingKey: string | null;
  error: string | null;

  setOpen: (open: boolean) => void;
  checkHealth: () => Promise<void>;
  refreshProjects: () => Promise<void>;
  upload: (file: File, setNum: string) => Promise<void>;
  openProject: (id: string) => Promise<void>;
  closeProject: () => void;
  reloadProject: () => Promise<void>;
  run: (stages: ('inventory' | 'analyze' | 'reconstruct')[], steps?: string[], setNum?: string) => Promise<void>;
  setStepIndex: (i: number) => void;
  addTrayPart: (entry: TrayEntry) => Promise<void>;
  addManualEntry: (row: PdfInventoryRow, quantity?: number) => void;
  removeManualEntry: (key: string) => void;
  setStepDone: (done: boolean) => void;
  selectStepParts: () => void;
  exportMpd: () => Promise<void>;
}

let pollTimer: ReturnType<typeof setInterval> | null = null;

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

function persisted(s: PdfBuildState): PersistedBuild {
  return { stepIndex: s.stepIndex, placed: s.placed, done: s.done, manual: s.manual, colors: s.colors };
}

export const usePdfBuildStore = create<PdfBuildState>((set, get) => {
  const startPolling = () => {
    stopPolling();
    pollTimer = setInterval(async () => {
      const id = get().projectId;
      if (!id) return stopPolling();
      try {
        const job = await getJob(id);
        if (job.status === 'idle') return stopPolling();
        set({ job: job as PdfJob });
        if (job.status === 'done' || job.status === 'error') {
          stopPolling();
          if (job.status === 'error') set({ error: (job as PdfJob).error });
          await get().reloadProject();
        }
      } catch (err) {
        set({ error: String((err as Error).message ?? err) });
        stopPolling();
      }
    }, 1500);
  };

  const update = (patch: Partial<PersistedBuild>) => {
    set(patch);
    saveBuild(get().projectId, persisted(get()));
  };

  return {
    ...EMPTY_BUILD,
    open: false,
    health: null,
    healthError: null,
    projects: [],
    projectId: null,
    project: null,
    job: null,
    busy: false,
    addingKey: null,
    error: null,

    setOpen: (open) => {
      set({ open });
      if (open) {
        void get().checkHealth();
      }
    },

    checkHealth: async () => {
      try {
        const health = await getHealth(AbortSignal.timeout(8000));
        set({ health, healthError: null });
        await get().refreshProjects();
        const id = get().projectId;
        if (id && !get().project) await get().openProject(id);
      } catch (err) {
        set({ health: null, healthError: String((err as Error).message ?? err) });
      }
    },

    refreshProjects: async () => {
      try {
        set({ projects: await listProjects() });
      } catch {
        // health check reports connectivity
      }
    },

    upload: async (file, setNum) => {
      set({ busy: true, error: null });
      try {
        const res = await uploadPdf(file, setNum);
        await get().openProject(res.id);
        set({ job: res.job });
        startPolling();
      } catch (err) {
        set({ error: String((err as Error).message ?? err) });
      } finally {
        set({ busy: false });
      }
    },

    openProject: async (id) => {
      set({ busy: true, error: null });
      try {
        const project = await getProject(id);
        set({ projectId: id, project, job: project.job, ...loadBuild(id) });
        if (project.job && (project.job.status === 'running' || project.job.status === 'queued')) startPolling();
      } catch (err) {
        set({ error: String((err as Error).message ?? err) });
      } finally {
        set({ busy: false });
      }
    },

    closeProject: () => {
      stopPolling();
      set({ projectId: null, project: null, job: null, ...EMPTY_BUILD });
      void get().refreshProjects();
    },

    reloadProject: async () => {
      const id = get().projectId;
      if (!id) return;
      try {
        const project = await getProject(id);
        set({ project, job: project.job ?? get().job });
      } catch (err) {
        set({ error: String((err as Error).message ?? err) });
      }
    },

    run: async (stages, steps, setNum) => {
      const id = get().projectId;
      if (!id) return;
      set({ error: null });
      try {
        const job = await runStages(id, stages, { steps, setNum });
        set({ job });
        startPolling();
      } catch (err) {
        set({ error: String((err as Error).message ?? err) });
      }
    },

    setStepIndex: (i) => {
      const n = get().project?.steps.length ?? 0;
      update({ stepIndex: Math.max(0, Math.min(Math.max(0, n - 1), i)) });
    },

    addTrayPart: async (entry) => {
      const { project, stepIndex } = get();
      const step = project?.steps[stepIndex];
      if (!step || get().addingKey) return;
      set({ error: null, addingKey: entry.key });
      try {
        await Promise.all([
          loadLDrawPartGeometry(entry.ldrawPart).catch(() => undefined),
          ensureConnectorsExtracted([entry.ldrawPart]).catch(() => undefined),
        ]);
        const studio = useStudioStore.getState();
        const id = studio.addPart(`ldraw-${entry.ldrawPart}`);
        if (!id) throw new Error(`Piesa ${entry.ldrawPart} nu a putut fi adăugată`);
        if (entry.ldrawColor !== null) {
          const info = await getLDrawColorInfo(String(entry.ldrawColor));
          useStudioStore.setState((s) => ({
            parts: s.parts.map((p) =>
              p.id === id ? { ...p, color: info.hex, ...(info.opacity < 1 ? { opacity: info.opacity } : {}) } : p
            ),
          }));
        }
        const s = get();
        update({
          placed: { ...s.placed, [step.key]: [...(s.placed[step.key] ?? []), id] },
          colors: entry.ldrawColor !== null ? { ...s.colors, [id]: entry.ldrawColor } : s.colors,
        });
      } catch (err) {
        set({ error: String((err as Error).message ?? err) });
      } finally {
        set({ addingKey: null });
      }
    },

    addManualEntry: (row, quantity = 1) => {
      const { project, stepIndex, manual } = get();
      const step = project?.steps[stepIndex];
      if (!step || !row.ldraw_part) return;
      const entry: TrayEntry = {
        key: trayKey(row.ldraw_part, row.ldraw_color),
        ldrawPart: row.ldraw_part,
        ldrawColor: row.ldraw_color,
        required: quantity,
        name: `${row.name}${row.color_name ? ` (${row.color_name})` : ''}`,
        ref: row.ref,
        source: 'manual',
      };
      update({ manual: { ...manual, [step.key]: [...(manual[step.key] ?? []), entry] } });
    },

    removeManualEntry: (key) => {
      const { project, stepIndex, manual } = get();
      const step = project?.steps[stepIndex];
      if (!step) return;
      const list = [...(manual[step.key] ?? [])];
      const idx = list.findIndex((e) => e.key === key);
      if (idx < 0) return;
      list.splice(idx, 1);
      update({ manual: { ...manual, [step.key]: list } });
    },

    setStepDone: (doneFlag) => {
      const { project, stepIndex, done } = get();
      const step = project?.steps[stepIndex];
      if (!step) return;
      update({ done: { ...done, [step.key]: doneFlag } });
      if (doneFlag && project && stepIndex < project.steps.length - 1) get().setStepIndex(stepIndex + 1);
    },

    selectStepParts: () => {
      const { project, stepIndex, placed } = get();
      const step = project?.steps[stepIndex];
      if (!step) return;
      const existing = new Set(useStudioStore.getState().parts.map((p) => p.id));
      const ids = (placed[step.key] ?? []).filter((id) => existing.has(id));
      useStudioStore.getState().setSelectedIds(ids);
    },

    exportMpd: async () => {
      const { project, placed, colors } = get();
      if (!project) return;
      const parts = useStudioStore.getState().parts;
      const codes = new Map<string, number | string>();
      for (const p of parts) {
        codes.set(p.id, colors[p.id] ?? (await findLDrawColorCodeByHex(p.color)));
      }
      const text = exportPartsToSteppedMPD(parts, {
        title: project.title || project.id,
        steps: project.steps.map((st) => ({
          label: `PDF ${st.submodel ? `${st.submodel} ` : ''}step ${st.step}`,
          partIds: placed[st.key] ?? [],
        })),
        colorCodeFor: (p) => codes.get(p.id) ?? 16,
      });
      const blob = new Blob([text], { type: 'text/plain' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${(project.title || project.id).replace(/[^\w.-]+/g, '_')}.mpd`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    },
  };
});

/** Number of scene parts still present for a tray line in a step. */
export function countPlaced(
  entry: TrayEntry,
  placedIds: string[] | undefined,
  colors: Record<string, number>,
  sceneParts: { id: string; partId: string }[]
): number {
  if (!placedIds?.length) return 0;
  const want = `ldraw-${entry.ldrawPart}`.toLowerCase();
  const byId = new Map(sceneParts.map((p) => [p.id, p]));
  let n = 0;
  for (const id of placedIds) {
    const p = byId.get(id);
    if (!p || p.partId.toLowerCase() !== want) continue;
    if (entry.ldrawColor !== null && colors[id] !== entry.ldrawColor) continue;
    n++;
  }
  return n;
}
