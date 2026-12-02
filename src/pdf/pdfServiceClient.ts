/**
 * Typed client for the local PDF service (pdf_service/server.py), reached through the
 * Vite dev proxy `/__pdf` → http://127.0.0.1:4790. See docs/PDF_ASSISTED_BUILD.md §5.
 */

import type { StepLayoutHint } from './imageRanking';
import type { StoredStepRecord } from './rebuildFromRecords';

export const PDF_SERVICE_BASE = '/__pdf';

export interface PdfServiceHealth {
  ok: boolean;
  version: string;
  ollama: { ok: boolean; model: string; available: string[] };
  rebrickable_key: boolean;
}

export interface PdfInventoryRow {
  ref: string;
  ldraw_part: string | null;
  ldraw_color: number | null;
  rgb: string | null;
  name: string;
  color_name: string | null;
  quantity: number;
  img_url: string | null;
}

export interface PdfStepPart {
  ldraw_part: string | null;
  ldraw_color: number | null;
  quantity: number;
  ref: string | null;
  name: string;
  confidence?: number | null;
  source: 'ai' | 'manual';
}

export interface PdfStep {
  key: string;
  step: number;
  level: string;
  submodel: string | null;
  used_in_main_step: number | null;
  page: number | null;
  image: string | null;
  continuation_images: string[];
  parts_inventory_image: string | null;
  parts: PdfStepPart[];
  analyzed: boolean;
  needs_review: boolean;
}

export type PdfStage = 'ingest' | 'inventory' | 'analyze' | 'reconstruct';

export interface PdfJob {
  id: string;
  project_id: string;
  stages: PdfStage[];
  current: PdfStage | null;
  done: PdfStage[];
  status: 'queued' | 'running' | 'done' | 'error';
  error: string | null;
  log_tail: string[];
  elapsed_s: number;
}

export interface PdfProject extends Partial<PdfSetInfo> {
  id: string;
  title: string;
  set_num: string | null;
  pdf_name: string | null;
  stages: Record<PdfStage, boolean>;
  inventory: PdfInventoryRow[];
  steps: PdfStep[];
  /** training records (confirmed steps) stored by the service */
  records: number;
  job: PdfJob | null;
}

/** Set details written by pdf_service/batch_technic.py; null for manuals uploaded from the app. */
export interface PdfSetInfo {
  model_name: string | null;
  /** project-relative path of the box photo (serve with projectFileUrl) */
  box_image: string | null;
  num_parts: number | null;
  year: number | null;
}

export interface PdfProjectSummary extends Partial<PdfSetInfo> {
  id: string;
  title: string;
  pdf_name: string | null;
  steps: number;
  set_num: string | null;
  analyzed_steps?: number;
  batch_status?: 'running' | 'ok' | 'error' | null;
  batch_stage?: string | null;
}

async function json<T>(resp: Response): Promise<T> {
  if (!resp.ok) {
    let detail = `${resp.status} ${resp.statusText}`;
    try {
      const body = await resp.json();
      if (body?.detail) detail = String(body.detail);
    } catch {
      // keep status text
    }
    throw new Error(detail);
  }
  return (await resp.json()) as T;
}

export async function getHealth(signal?: AbortSignal): Promise<PdfServiceHealth> {
  return json(await fetch(`${PDF_SERVICE_BASE}/health`, { signal }));
}

export async function listProjects(): Promise<PdfProjectSummary[]> {
  return json(await fetch(`${PDF_SERVICE_BASE}/projects`));
}

export async function uploadPdf(file: File, setNum: string): Promise<{ id: string; job: PdfJob }> {
  const form = new FormData();
  form.append('file', file);
  form.append('set_num', setNum);
  return json(await fetch(`${PDF_SERVICE_BASE}/projects`, { method: 'POST', body: form }));
}

export async function getProject(id: string): Promise<PdfProject> {
  return json(await fetch(`${PDF_SERVICE_BASE}/projects/${encodeURIComponent(id)}`));
}

export async function getJob(id: string): Promise<PdfJob | { status: 'idle' }> {
  return json(await fetch(`${PDF_SERVICE_BASE}/projects/${encodeURIComponent(id)}/job`));
}

export async function runStages(
  id: string,
  stages: Exclude<PdfStage, 'ingest'>[],
  opts: { steps?: string[]; setNum?: string } = {}
): Promise<PdfJob> {
  return json(
    await fetch(`${PDF_SERVICE_BASE}/projects/${encodeURIComponent(id)}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stages, steps: opts.steps ?? null, set_num: opts.setNum ?? null }),
    })
  );
}

export function projectFileUrl(id: string, relPath: string): string {
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return `${PDF_SERVICE_BASE}/projects/${encodeURIComponent(id)}/files/${clean
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;
}

/** Reference photo of a set-inventory row (served from the service's local cache). */
export function partImageUrl(id: string, ref: string): string {
  return `${PDF_SERVICE_BASE}/projects/${encodeURIComponent(id)}/part-image/${encodeURIComponent(ref)}`;
}

/** Stores one confirmed step as a training record (see src/pdf/stepRecord.ts). */
export async function postStepRecord(id: string, record: unknown): Promise<{ ok: boolean; records: number }> {
  return json(
    await fetch(`${PDF_SERVICE_BASE}/projects/${encodeURIComponent(id)}/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(record),
    })
  );
}

/** The confirmed steps of a project, oldest first (for rebuilding the model from them). */
export async function getStepRecords(id: string): Promise<{ records: StoredStepRecord[] }> {
  return json(await fetch(`${PDF_SERVICE_BASE}/projects/${encodeURIComponent(id)}/records`));
}

/** Where the step picture draws the new parts relative to the model (M3 ranking hint). */
export async function getStepLayout(id: string, stepKey: string): Promise<StepLayoutHint> {
  return json(
    await fetch(
      `${PDF_SERVICE_BASE}/projects/${encodeURIComponent(id)}/steps/${encodeURIComponent(stepKey)}/layout`
    )
  );
}
