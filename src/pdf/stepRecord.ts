import type { Connection, PartInstance, Quat, Vec3 } from '../core/types';
import { ldrawFileForPart, partToLDrawLine } from './mpdExport';
import type { PdfProject, PdfStep } from './pdfServiceClient';

/**
 * Training record for one confirmed PDF step (PDF Assisted Build, M4).
 * One JSON line per "Pas terminat" in pdf_service/workspace/project_<id>/training/step_records.jsonl.
 * Format documented in docs/PDF_ASSISTED_BUILD.md ("Training records").
 */
export interface StepRecordPart {
  instance_id: string;
  ldraw_part: string;
  mirrored: boolean;
  ldraw_color: number | string | null;
  color_hex: string;
  /** Scene pose: studs, Y-up (the app's frame) */
  position: Vec3;
  quaternion: Quat;
}

export interface StepRecord {
  schema: 'technic-studio/step-record';
  version: 1;
  recorded_at: string;
  project_id: string;
  set_num: string | null;
  pdf_name: string | null;
  step: {
    key: string;
    number: number;
    level: string;
    submodel: string | null;
    page: number | null;
    image: string | null;
    continuation_images: string[];
  };
  /** What the step's part list said (vision model + manual additions) */
  expected_parts: {
    ldraw_part: string;
    ldraw_color: number | null;
    quantity: number;
    ref: string | null;
    source: string;
  }[];
  /** Vision-model suggestions the user removed as wrong (same fields as expected_parts) */
  rejected_parts: {
    ldraw_part: string;
    ldraw_color: number | null;
    quantity: number;
    ref: string | null;
    source: string;
  }[];
  /** Viewport camera when the step was confirmed (studs, Y-up) */
  camera: { position: Vec3; quaternion: Quat; fov: number | null } | null;
  /** Parts the user added in this step, in placement order */
  added_parts: (StepRecordPart & { ldraw_line: string | null })[];
  /** Every other part in the scene at confirmation time */
  model_before: StepRecordPart[];
  /** M2 metric: suggestions offered per added part and the rank the user accepted (null = placed by hand) */
  suggestion_log: {
    instance_id: string;
    ldraw_part: string;
    offered: number;
    accepted_rank: number | null;
    image_ranked?: boolean;
    /** poses offered (best first); with the part's final pose these are the rejected candidates */
    offered_poses?: { position: Vec3; quaternion: Quat; score: number; image_score: number; features: number[] }[];
    cycles?: number;
    dismissed?: boolean;
    ms_to_accept?: number | null;
  }[];
  /** Time-per-step metric: from the first part added in this step (this session) to confirmation */
  timing: { started_at: string; duration_ms: number } | null;
  /** Connections that involve at least one added part */
  connections: {
    type: string;
    joint: string | null;
    part_a: string;
    point_a: string;
    part_b: string;
    point_b: string;
    added_side: 'a' | 'b' | 'both';
  }[];
}

export interface BuildStepRecordInput {
  project: Pick<PdfProject, 'id' | 'set_num' | 'pdf_name'>;
  step: PdfStep;
  expected: { ldrawPart: string; ldrawColor: number | null; required: number; ref: string | null; source: string }[];
  /** AI suggestions the user removed as wrong */
  rejected?: { ldrawPart: string; ldrawColor: number | null; required: number; ref: string | null; source: string }[];
  placedIds: string[];
  suggestionLog?: {
    instance_id: string;
    ldraw_part: string;
    offered: number;
    accepted_rank: number | null;
    image_ranked?: boolean;
    /** poses offered (best first); with the part's final pose these are the rejected candidates */
    offered_poses?: { position: Vec3; quaternion: Quat; score: number; image_score: number; features: number[] }[];
    cycles?: number;
    dismissed?: boolean;
    ms_to_accept?: number | null;
  }[];
  parts: PartInstance[];
  connections: Connection[];
  colorCodes: Record<string, number>;
  camera: { position: Vec3; quaternion: Quat; fov: number | null } | null;
  timing?: { started_at: string; duration_ms: number } | null;
  now?: Date;
}

function toRecordPart(p: PartInstance, colorCodes: Record<string, number>): StepRecordPart | null {
  const ref = ldrawFileForPart(p);
  if (!ref) return null;
  return {
    instance_id: p.id,
    ldraw_part: ref.file.replace(/\.dat$/i, ''),
    mirrored: ref.mirrored,
    ldraw_color: colorCodes[p.id] ?? null,
    color_hex: p.color,
    position: [...p.position] as Vec3,
    quaternion: [...p.quaternion] as Quat,
  };
}

/** Builds the record, or null when the step has no added parts left in the scene. */
export function buildStepRecord(input: BuildStepRecordInput): StepRecord | null {
  const byId = new Map(input.parts.map((p) => [p.id, p]));
  const addedIds = input.placedIds.filter((id) => byId.has(id));
  if (addedIds.length === 0) return null;
  const added = new Set(addedIds);

  const addedParts: (StepRecordPart & { ldraw_line: string | null })[] = [];
  for (const id of addedIds) {
    const p = byId.get(id)!;
    const rp = toRecordPart(p, input.colorCodes);
    if (rp) addedParts.push({ ...rp, ldraw_line: partToLDrawLine(p, input.colorCodes[id] ?? 16) });
  }

  const modelBefore: StepRecordPart[] = [];
  for (const p of input.parts) {
    if (added.has(p.id)) continue;
    const rp = toRecordPart(p, input.colorCodes);
    if (rp) modelBefore.push(rp);
  }

  const connections: StepRecord['connections'] = input.connections
    .filter((c) => added.has(c.partAId) || added.has(c.partBId))
    .map((c) => ({
      type: c.type,
      joint: c.joint ?? null,
      part_a: c.partAId,
      point_a: c.pointAId,
      part_b: c.partBId,
      point_b: c.pointBId,
      added_side: added.has(c.partAId) && added.has(c.partBId) ? 'both' : added.has(c.partAId) ? 'a' : 'b',
    }));

  const st = input.step;
  return {
    schema: 'technic-studio/step-record',
    version: 1,
    recorded_at: (input.now ?? new Date()).toISOString(),
    project_id: input.project.id,
    set_num: input.project.set_num,
    pdf_name: input.project.pdf_name,
    step: {
      key: st.key,
      number: st.step,
      level: st.level,
      submodel: st.submodel,
      page: st.page,
      image: st.image,
      continuation_images: st.continuation_images,
    },
    expected_parts: input.expected.map((e) => ({
      ldraw_part: e.ldrawPart,
      ldraw_color: e.ldrawColor,
      quantity: e.required,
      ref: e.ref,
      source: e.source,
    })),
    rejected_parts: (input.rejected ?? []).map((e) => ({
      ldraw_part: e.ldrawPart,
      ldraw_color: e.ldrawColor,
      quantity: e.required,
      ref: e.ref,
      source: e.source,
    })),
    camera: input.camera,
    added_parts: addedParts,
    model_before: modelBefore,
    suggestion_log: (input.suggestionLog ?? []).filter((e) => added.has(e.instance_id)),
    timing: input.timing ?? null,
    connections,
  };
}
