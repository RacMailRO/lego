import { describe, expect, it } from 'vitest';
import type { Connection, PartInstance } from '../core/types';
import type { PdfStep } from './pdfServiceClient';
import { buildStepRecord } from './stepRecord';

const part = (id: string, partId: string, position: [number, number, number]): PartInstance => ({
  id,
  partId,
  name: id,
  position,
  quaternion: [0, 0, 0, 1],
  color: '#5b2e1d',
  groupId: null,
  lockedAxes: { x: false, y: false, z: false },
});

const step: PdfStep = {
  key: 'step_002',
  step: 2,
  level: 'main',
  submodel: null,
  used_in_main_step: null,
  page: 1,
  image: 'steps/step_002/diagram.png',
  continuation_images: [],
  parts_inventory_image: null,
  parts: [],
  analyzed: true,
  needs_review: false,
};

const base = {
  project: { id: '6658271', set_num: '42233-1', pdf_name: '6658271.pdf' },
  step,
  expected: [{ ldrawPart: '3713', ldrawColor: 4, required: 1, ref: 'P12', source: 'ai' }],
  colorCodes: { axle: 70, bush: 4 },
  camera: {
    position: [8, 6, 9] as [number, number, number],
    quaternion: [0, 0, 0, 1] as [number, number, number, number],
    fov: 42,
  },
  now: new Date('2026-11-29T18:00:00Z'),
};

describe('buildStepRecord', () => {
  const parts = [part('axle', 'ldraw-24316', [0, 0, 0]), part('bush', 'ldraw-3713', [0, 0, 1.5])];
  const connections: Connection[] = [
    { id: 'c1', type: 'axial', partAId: 'axle', pointAId: 'a1', partBId: 'bush', pointBId: 'b1' },
  ];

  it('separates the parts added in the step from the model before it', () => {
    const r = buildStepRecord({ ...base, placedIds: ['bush'], parts, connections })!;
    expect(r.schema).toBe('technic-studio/step-record');
    expect(r.recorded_at).toBe('2026-11-29T18:00:00.000Z');
    expect(r.step).toMatchObject({ key: 'step_002', number: 2, image: 'steps/step_002/diagram.png' });
    expect(r.added_parts.map((p) => [p.ldraw_part, p.ldraw_color])).toEqual([['3713', 4]]);
    expect(r.added_parts[0].ldraw_line).toMatch(/^1 4 .* 3713\.dat$/);
    expect(r.model_before.map((p) => p.ldraw_part)).toEqual(['24316']);
    expect(r.connections).toEqual([
      { type: 'axial', joint: null, part_a: 'axle', point_a: 'a1', part_b: 'bush', point_b: 'b1', added_side: 'b' },
    ]);
    expect(r.expected_parts[0]).toEqual({ ldraw_part: '3713', ldraw_color: 4, quantity: 1, ref: 'P12', source: 'ai' });
  });

  it('keeps the offered poses, key presses and step time for the ranker and the metrics', () => {
    const offered = {
      position: [0, 0, 1.5] as [number, number, number],
      quaternion: [0, 0, 0, 1] as [number, number, number, number],
      score: 31.5,
      image_score: 0,
      features: [1, 1],
    };
    const r = buildStepRecord({
      ...base,
      placedIds: ['bush'],
      parts,
      connections,
      timing: { started_at: '2026-11-29T17:59:40.000Z', duration_ms: 20000 },
      suggestionLog: [
        {
          instance_id: 'bush',
          ldraw_part: '3713',
          offered: 1,
          accepted_rank: 1,
          offered_poses: [offered],
          cycles: 0,
          dismissed: false,
          ms_to_accept: 900,
        },
        { instance_id: 'other', ldraw_part: '3713', offered: 0, accepted_rank: null },
      ],
    })!;
    expect(r.timing).toEqual({ started_at: '2026-11-29T17:59:40.000Z', duration_ms: 20000 });
    expect(r.suggestion_log).toHaveLength(1);
    expect(r.suggestion_log[0]).toMatchObject({ accepted_rank: 1, cycles: 0, ms_to_accept: 900 });
    expect(r.suggestion_log[0].offered_poses?.[0].score).toBe(31.5);
    expect(buildStepRecord({ ...base, placedIds: ['bush'], parts, connections })!.timing).toBeNull();
  });

  it('returns null when none of the step parts are still in the scene', () => {
    expect(buildStepRecord({ ...base, placedIds: ['deleted'], parts, connections })).toBeNull();
  });
});
