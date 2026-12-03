import { create } from 'zustand';
import { ensureConnectorsExtracted } from '../ldraw/connectorRegistry';
import { findLDrawColorCodeByHex, getLDrawColorInfo, loadLDrawPartGeometry } from '../ldraw/ldrawLoader';
import { useStudioStore } from '../store/useStudioStore';
import { exportPartsToSteppedMPD } from './mpdExport';
import { buildStepRecord } from './stepRecord';
import { withDetectedConnections } from '../simulation/sceneMates';
import { rebuildFromRecords } from './rebuildFromRecords';
import { ensureLDrawPartRegistered, getPartDefinition } from '../parts/library';
import { usePlacementSuggestions } from './usePlacementSuggestions';
import type { StepLayoutHint } from './imageRanking';
import { getViewportCamera } from '../components/viewport/Viewport3D';
import {
  getHealth,
  getJob,
  getProject,
  getStepLayout,
  getStepRecords,
  listProjects,
  postStepRecord,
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
  /** stepKey → tray keys of vision-model suggestions the user removed as wrong */
  rejected: Record<string, string[]>;
}

const EMPTY_BUILD: PersistedBuild = { stepIndex: 0, placed: {}, done: {}, manual: {}, colors: {}, rejected: {} };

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

/** AI suggestions of a step as tray lines (one per part+colour). */
export function aiTrayEntries(step: PdfStep | undefined): TrayEntry[] {
  return buildTray(step, [], []);
}

/**
 * Merges AI step parts and manual additions into tray lines (same part+colour summed).
 * AI suggestions whose key is in `rejected` are left out.
 */
export function buildTray(step: PdfStep | undefined, manual: TrayEntry[] = [], rejected: string[] = []): TrayEntry[] {
  const rejectedSet = new Set(rejected);
  const lines = new Map<string, TrayEntry>();
  const push = (e: TrayEntry) => {
    const prev = lines.get(e.key);
    if (prev) prev.required += e.required;
    else lines.set(e.key, { ...e });
  };
  for (const p of step?.parts ?? []) {
    if (!p.ldraw_part || rejectedSet.has(trayKey(p.ldraw_part, p.ldraw_color))) continue;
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
  /** result of the last training record upload, shown in the panel */
  recordStatus: { ok: boolean; message: string; retryStepKey?: string } | null;
  /** Re-sends the training record of a step whose upload failed */
  retryRecord: () => void;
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
  /** Removes a wrong vision-model suggestion from the current step's list */
  rejectAiEntry: (key: string) => void;
  /**
   * Attaches the parts selected in the scene (e.g. added from the full library because the
   * set inventory lacks them) to the current step: listed as manual parts and counted as placed.
   */
  attachSelectedToStep: () => Promise<number>;
  /** Brings back every removed suggestion of the current step */
  restoreAiEntries: () => void;
  setStepDone: (done: boolean) => void;
  selectStepParts: () => void;
  exportMpd: () => Promise<void>;
  /**
   * Rebuilds the model from the steps confirmed with "Pas terminat" (their training records
   * on the service): the scene as at the last confirmed step, each part linked to its step.
   * Replaces the current scene; returns a short report, or throws.
   */
  rebuildFromRecords: () => Promise<string>;
}

let pollTimer: ReturnType<typeof setInterval> | null = null;

const layoutHints = new Map<string, Promise<StepLayoutHint | null>>();

/** Step-picture hint for placement ranking (M3), fetched once per step; null when unavailable. */
export function stepLayoutHint(projectId: string, stepKey: string): Promise<StepLayoutHint | null> {
  const key = `${projectId}/${stepKey}`;
  let p = layoutHints.get(key);
  if (!p) {
    p = getStepLayout(projectId, stepKey).catch(() => null);
    layoutHints.set(key, p);
  }
  return p;
}

/** Suggests placements for a scene part in the context of the current PDF step. */
export async function suggestForCurrentStep(partId: string): Promise<void> {
  const s = usePdfBuildStore.getState();
  const step = s.project?.steps[s.stepIndex];
  const hint = s.project && step ? await stepLayoutHint(s.project.id, step.key) : null;
  const ids = (i: number) => {
    const st = s.project?.steps[i];
    return st ? (s.placed[st.key] ?? []) : [];
  };
  await usePlacementSuggestions
    .getState()
    .suggestFor(partId, { current: ids(s.stepIndex), previous: ids(s.stepIndex - 1) }, hint);
}

/** stepKey -> when the first part of the step was added in this session (time-per-step metric) */
const stepStartedAt = new Map<string, number>();

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

function persisted(s: PdfBuildState): PersistedBuild {
  return {
    stepIndex: s.stepIndex,
    placed: s.placed,
    done: s.done,
    manual: s.manual,
    colors: s.colors,
    rejected: s.rejected,
  };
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

  /** Sends the confirmed step to the service as a training record (M4). */
  const recordStep = async (step: PdfStep) => {
    const s = get();
    if (!s.project) return;
    const studio = useStudioStore.getState();
    const cam = getViewportCamera();
    const record = buildStepRecord({
      project: s.project,
      step,
      expected: buildTray(step, s.manual[step.key], s.rejected[step.key]),
      rejected: aiTrayEntries(step).filter((e) => (s.rejected[step.key] ?? []).includes(e.key)),
      placedIds: s.placed[step.key] ?? [],
      timing: stepStartedAt.has(step.key)
        ? {
            started_at: new Date(stepStartedAt.get(step.key)!).toISOString(),
            duration_ms: Date.now() - stepStartedAt.get(step.key)!,
          }
        : null,
      suggestionLog: (s.placed[step.key] ?? [])
        .map((id) => usePlacementSuggestions.getState().log[id])
        .filter((e) => e !== undefined),
      parts: studio.parts,
      connections: withDetectedConnections(studio.parts, studio.connections),
      colorCodes: s.colors,
      camera: cam
        ? {
            position: [cam.position.x, cam.position.y, cam.position.z],
            quaternion: [cam.quaternion.x, cam.quaternion.y, cam.quaternion.z, cam.quaternion.w],
            fov: (cam as { fov?: number }).fov ?? null,
          }
        : null,
    });
    if (!record) {
      set({ recordStatus: { ok: false, message: 'Pasul nu are piese adăugate: nimic de înregistrat' } });
      return;
    }
    try {
      const res = await postStepRecord(s.project.id, record);
      const proj = get().project;
      set({
        recordStatus: { ok: true, message: `Pas înregistrat pentru învățare (${res.records} în total)` },
        ...(proj && proj.id === s.project.id ? { project: { ...proj, records: res.records } } : {}),
      });
    } catch (err) {
      set({
        recordStatus: {
          ok: false,
          message: `Înregistrarea a eșuat: ${String((err as Error).message ?? err)}`,
          retryStepKey: step.key,
        },
      });
    }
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
    recordStatus: null,

    retryRecord: () => {
      const { recordStatus, project } = get();
      const step = project?.steps.find((st) => st.key === recordStatus?.retryStepKey);
      if (step) void recordStep(step);
    },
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
      const { placed, colors } = get();
      const left = remainingOf(
        project?.inventory ?? [],
        usedByKey(placed, colors, useStudioStore.getState().parts),
        entry.ldrawPart,
        entry.ldrawColor
      );
      if (left !== null && left <= 0) {
        set({ error: `Nu mai sunt bucăți libere din ${entry.name || entry.ldrawPart} în inventarul setului.` });
        return;
      }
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
        if (!stepStartedAt.has(step.key)) stepStartedAt.set(step.key, Date.now());
        update({
          placed: { ...s.placed, [step.key]: [...(s.placed[step.key] ?? []), id] },
          colors: entry.ldrawColor !== null ? { ...s.colors, [id]: entry.ldrawColor } : s.colors,
        });
        // M2: propose where the new part goes, favouring this step's and the previous step's parts
        void suggestForCurrentStep(id);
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

    attachSelectedToStep: async () => {
      const { project, stepIndex } = get();
      const step = project?.steps[stepIndex];
      if (!step) return 0;
      const studio = useStudioStore.getState();
      const already = new Set(Object.values(get().placed).flat());
      const picked = studio.parts.filter(
        (p) => studio.selectedIds.includes(p.id) && p.partId.startsWith('ldraw-') && !already.has(p.id)
      );
      if (picked.length === 0) {
        set({ error: 'Selectează în scenă piesele de atribuit (care nu sunt deja în alt pas).' });
        return 0;
      }
      const colors = { ...get().colors };
      const manual = [...(get().manual[step.key] ?? [])];
      for (const p of picked) {
        const part = p.partId.slice('ldraw-'.length);
        // only plain LDConfig codes; direct colours ("0x2RRGGBB") stay null and export from the hex
        const looked = colors[p.id] !== undefined ? String(colors[p.id]) : await findLDrawColorCodeByHex(p.color);
        const color = /^\d+$/.test(looked) ? Number(looked) : null;
        if (color !== null) colors[p.id] = color;
        manual.push({
          key: trayKey(part, color),
          ldrawPart: part,
          ldrawColor: color,
          required: 1,
          name: p.name,
          ref: null,
          source: 'manual',
        });
      }
      const s2 = get();
      update({
        placed: { ...s2.placed, [step.key]: [...(s2.placed[step.key] ?? []), ...picked.map((p) => p.id)] },
        manual: { ...s2.manual, [step.key]: manual },
        colors,
      });
      set({ error: null });
      return picked.length;
    },

    rejectAiEntry: (key) => {
      const { project, stepIndex, rejected } = get();
      const step = project?.steps[stepIndex];
      if (!step) return;
      const list = rejected[step.key] ?? [];
      if (list.includes(key)) return;
      update({ rejected: { ...rejected, [step.key]: [...list, key] } });
    },

    restoreAiEntries: () => {
      const { project, stepIndex, rejected } = get();
      const step = project?.steps[stepIndex];
      if (!step) return;
      const next = { ...rejected };
      delete next[step.key];
      update({ rejected: next });
    },

    setStepDone: (doneFlag) => {
      const { project, stepIndex, done } = get();
      const step = project?.steps[stepIndex];
      if (!step) return;
      update({ done: { ...done, [step.key]: doneFlag } });
      if (doneFlag && project) void recordStep(step);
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

    rebuildFromRecords: async () => {
      const { project } = get();
      if (!project) throw new Error('Niciun proiect PDF deschis');
      const { records } = await getStepRecords(project.id);
      const keys = project.steps.map((st) => st.key);
      const built = rebuildFromRecords(records, keys, (partId) => {
        const def = getPartDefinition(partId) ?? ensureLDrawPartRegistered(partId.slice('ldraw-'.length));
        return def.name;
      });
      if (!built) throw new Error('Proiectul nu are niciun pas terminat salvat');
      const studio = useStudioStore.getState();
      const now = new Date().toISOString();
      await studio.loadModelWithProgress({
        version: '1',
        id: crypto.randomUUID(),
        name: `${project.title || project.id} (reconstruit din pași)`,
        createdAt: now,
        updatedAt: now,
        scene: { parts: built.parts, groups: [], connections: built.connections },
      });
      useStudioStore.getState().setEditorMode('edit');
      await ensureConnectorsExtracted(built.parts.map((p) => p.partId.slice('ldraw-'.length)));
      // The saved poses predate any later fix-up: close the hairline gaps again, else a joint
      // they hide (an axle not counted in its hole) cuts a mechanism in two
      const closed = useStudioStore.getState().alignAllSmallMisalignments();
      update({
        placed: built.placed,
        colors: built.colors,
        done: { ...get().done, ...built.done },
        stepIndex: built.stepIndex,
      });
      const steps = Object.keys(built.done).length;
      return (
        `Reconstruit: ${built.parts.length} piese din ${steps} pași terminați` +
        (built.unassigned ? ` (${built.unassigned} piese din pași neconfirmați, legate de pasul anterior)` : '') +
        (closed ? `; ${closed} ${closed === 1 ? 'îmbinare aproape aliniată închisă' : 'îmbinări aproape aliniate închise'}` : '')
      );
    },
  };
});

/** Number of scene parts still present for a tray line in a step. */
/**
 * Pieces of each part+colour (tray key) already built into the model, over all steps: the
 * scene parts recorded as placed in any step that are still in the scene.
 */
export function usedByKey(
  placed: Record<string, string[]>,
  colors: Record<string, number>,
  sceneParts: { id: string; partId: string }[]
): Map<string, number> {
  const inScene = new Map(sceneParts.map((p) => [p.id, p]));
  const seen = new Set<string>();
  const used = new Map<string, number>();
  for (const ids of Object.values(placed)) {
    for (const id of ids) {
      const p = inScene.get(id);
      if (!p || seen.has(id)) continue;
      seen.add(id);
      const part = p.partId.replace(/^ldraw-/i, '').replace(/__mirror_x$/i, '');
      const key = trayKey(part, colors[id] ?? null);
      used.set(key, (used.get(key) ?? 0) + 1);
    }
  }
  return used;
}

/** Pieces of an inventory line still free: set quantity minus pieces already built in. */
export function remainingOf(
  inventory: Array<{ ldraw_part: string | null; ldraw_color: number | null; quantity: number }>,
  used: Map<string, number>,
  part: string,
  color: number | null
): number | null {
  const key = trayKey(part, color);
  const total = inventory
    .filter((r) => r.ldraw_part && trayKey(r.ldraw_part, r.ldraw_color) === key)
    .reduce((n, r) => n + r.quantity, 0);
  if (total === 0) return null; // not in the set's inventory: no limit known
  return total - (used.get(key) ?? 0);
}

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
