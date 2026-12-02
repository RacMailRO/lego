import type { Connection, ConnectionType, PartInstance } from '../core/types';
import type { StepRecord, StepRecordPart } from './stepRecord';

const MIRROR_SUFFIX = '__mirror_x';

/** The parts of a stored step record that a rebuild needs. */
export type StoredStepRecord = Pick<StepRecord, 'step' | 'added_parts' | 'model_before' | 'connections'> & {
  recorded_at?: string;
  server_received_at?: string;
};

export interface RebuiltBuild {
  /** Scene parts, with the record's instance ids as part ids */
  parts: PartInstance[];
  connections: Connection[];
  /** stepKey -> part ids built in that step (the PDF build's `placed`) */
  placed: Record<string, string[]>;
  /** part id -> LDraw colour code */
  colors: Record<string, number>;
  /** Steps that had a confirmed record */
  done: Record<string, boolean>;
  /** Index of the step to continue with: the one after the last recorded step */
  stepIndex: number;
  /** Parts that sat in the model before any recorded step added them (steps never confirmed) */
  unassigned: number;
}

/**
 * Rebuilds a PDF build from its training records ("Pas terminat" sends one per step):
 * the scene is the model as it stood at the last recorded step (its model_before plus
 * what it added), and every part is linked back to the step that added it. A step that
 * was confirmed twice keeps its latest record. Parts that only show up in a later
 * model_before (built in a step that was never confirmed) go to the step just before
 * the first record that saw them.
 */
export function rebuildFromRecords(
  records: StoredStepRecord[],
  stepKeys: string[],
  nameOf: (partId: string) => string = (id) => id
): RebuiltBuild | null {
  const latest = new Map<string, StoredStepRecord>();
  for (const r of records) if (r?.step?.key) latest.set(r.step.key, r);
  const order = (key: string, r: StoredStepRecord) => {
    const i = stepKeys.indexOf(key);
    return i >= 0 ? i : stepKeys.length + (r.step.number ?? 0);
  };
  const ordered = [...latest.entries()].sort((a, b) => order(a[0], a[1]) - order(b[0], b[1]));
  if (ordered.length === 0) return null;

  const [lastKey, last] = ordered[ordered.length - 1];
  const finalParts = new Map<string, StepRecordPart>();
  for (const p of last.model_before ?? []) finalParts.set(p.instance_id, p);
  for (const p of last.added_parts ?? []) finalParts.set(p.instance_id, p);

  const stepOf = new Map<string, string>();
  for (const [key, r] of ordered) {
    for (const p of r.added_parts ?? []) if (!stepOf.has(p.instance_id)) stepOf.set(p.instance_id, key);
  }
  let unassigned = 0;
  for (const [key, r] of ordered) {
    for (const p of r.model_before ?? []) {
      if (stepOf.has(p.instance_id) || !finalParts.has(p.instance_id)) continue;
      const i = stepKeys.indexOf(key);
      stepOf.set(p.instance_id, i > 0 ? stepKeys[i - 1] : key);
      unassigned++;
    }
  }

  const parts: PartInstance[] = [];
  const colors: Record<string, number> = {};
  const placed: Record<string, string[]> = {};
  // Keep build order: step by step, each step's parts in placement order (stable sort)
  const stepRank = (id: string) => {
    const i = stepKeys.indexOf(stepOf.get(id) ?? lastKey);
    return i < 0 ? stepKeys.length : i;
  };
  const seq = [...finalParts.values()].sort((a, b) => stepRank(a.instance_id) - stepRank(b.instance_id));
  for (const p of seq) {
    const partId = `ldraw-${p.ldraw_part}${p.mirrored ? MIRROR_SUFFIX : ''}`;
    parts.push({
      id: p.instance_id,
      partId,
      name: nameOf(partId),
      position: [p.position[0], p.position[1], p.position[2]],
      quaternion: [p.quaternion[0], p.quaternion[1], p.quaternion[2], p.quaternion[3]],
      color: p.color_hex,
      groupId: null,
      lockedAxes: { x: false, y: false, z: false },
    });
    if (typeof p.ldraw_color === 'number') colors[p.instance_id] = p.ldraw_color;
    const key = stepOf.get(p.instance_id) ?? lastKey;
    (placed[key] ??= []).push(p.instance_id);
  }

  const connections: Connection[] = [];
  const seen = new Set<string>();
  for (const [, r] of ordered) {
    for (const c of r.connections ?? []) {
      if (!finalParts.has(c.part_a) || !finalParts.has(c.part_b)) continue;
      const id = `${c.part_a}:${c.point_a}|${c.part_b}:${c.point_b}`;
      if (seen.has(id)) continue;
      seen.add(id);
      connections.push({
        id: `rebuilt-${connections.length + 1}`,
        type: c.type as ConnectionType,
        partAId: c.part_a,
        pointAId: c.point_a,
        partBId: c.part_b,
        pointBId: c.point_b,
      });
    }
  }

  const done: Record<string, boolean> = {};
  for (const [key] of ordered) done[key] = true;
  const lastIndex = stepKeys.indexOf(lastKey);
  const stepIndex = lastIndex < 0 ? 0 : Math.min(lastIndex + 1, Math.max(0, stepKeys.length - 1));
  return { parts, connections, placed, colors, done, stepIndex, unassigned };
}
