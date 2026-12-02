import { describe, expect, it } from 'vitest';
import { rebuildFromRecords, type StoredStepRecord } from './rebuildFromRecords';

const part = (id: string, ldraw = '3022', x = 0) => ({
  instance_id: id,
  ldraw_part: ldraw,
  mirrored: false,
  ldraw_color: 0,
  color_hex: '#1b2a34',
  position: [x, 0, 0] as [number, number, number],
  quaternion: [0, 0, 0, 1] as [number, number, number, number],
});
const rec = (key: string, added: ReturnType<typeof part>[], before: ReturnType<typeof part>[]): StoredStepRecord => ({
  step: { key, number: Number(key.slice(5)), level: 'main', submodel: null, page: null, image: null, continuation_images: [] },
  added_parts: added.map((p) => ({ ...p, ldraw_line: null })),
  model_before: before,
  connections: [],
});

describe('rebuild a PDF build from its step records', () => {
  const keys = ['step_001', 'step_002', 'step_003', 'step_004'];

  it('restores the last model and links every part to the step that added it', () => {
    const a = part('a');
    const b = part('b', '3001', 1);
    const c = part('c', '6141', 2);
    const built = rebuildFromRecords([rec('step_001', [a], []), rec('step_002', [b], [a]), rec('step_004', [c], [a, b])], keys)!;
    expect(built.parts.map((p) => p.id)).toEqual(['a', 'b', 'c']);
    expect(built.parts[1].partId).toBe('ldraw-3001');
    expect(built.parts[1].position).toEqual([1, 0, 0]);
    expect(built.placed).toEqual({ step_001: ['a'], step_002: ['b'], step_004: ['c'] });
    expect(built.done).toEqual({ step_001: true, step_002: true, step_004: true });
    expect(built.colors.c).toBe(0);
    // The last step was confirmed: carry on with it (no later step)
    expect(built.stepIndex).toBe(3);
  });

  it('a part from a never-confirmed step goes to the step before the record that first saw it', () => {
    const a = part('a');
    const x = part('x', '3713', 3); // built in step 3, which has no record
    const c = part('c');
    const built = rebuildFromRecords([rec('step_001', [a], []), rec('step_004', [c], [a, x])], keys)!;
    expect(built.placed.step_003).toEqual(['x']);
    expect(built.unassigned).toBe(1);
  });

  it('uses the latest record of a step confirmed twice, and drops parts removed later', () => {
    const a = part('a');
    const a2 = { ...part('a'), position: [5, 0, 0] as [number, number, number] };
    const gone = part('gone');
    const built = rebuildFromRecords(
      [rec('step_001', [a, gone], []), rec('step_002', [part('b')], [a, gone]), rec('step_002', [part('b')], [a2])],
      keys
    )!;
    expect(built.parts.map((p) => p.id).sort()).toEqual(['a', 'b']);
    expect(built.parts.find((p) => p.id === 'a')!.position).toEqual([5, 0, 0]);
    expect(built.stepIndex).toBe(2);
  });

  it('has nothing to rebuild without records', () => {
    expect(rebuildFromRecords([], keys)).toBeNull();
  });
});
