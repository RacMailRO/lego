import { describe, it, expect, beforeEach } from 'vitest';
import { useStudioStore } from './useStudioStore';
import { getPartDefinition } from '../parts/library';
import { getPartWorldBounds } from '../parts/partBounds';

describe('useStudioStore.addPart non-overlapping placement', () => {
  beforeEach(() => {
    useStudioStore.getState().newProject();
  });

  it('places newly added parts above existing parts without intersection', () => {
    const store = useStudioStore.getState();
    const id1 = store.addPart('beam-5m');
    const id2 = store.addPart('pin-2m');
    const id3 = store.addPart('beam-3m');

    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();
    expect(id3).toBeTruthy();

    const parts = useStudioStore.getState().parts;
    expect(parts).toHaveLength(3);

    const b1 = getPartWorldBounds(parts[0], getPartDefinition(parts[0].partId));
    const b2 = getPartWorldBounds(parts[1], getPartDefinition(parts[1].partId));
    const b3 = getPartWorldBounds(parts[2], getPartDefinition(parts[2].partId));

    // Each subsequent part must sit strictly above the previous one
    expect(b2.min.y).toBeGreaterThan(b1.max.y);
    expect(b3.min.y).toBeGreaterThan(b2.max.y);
  });
});
