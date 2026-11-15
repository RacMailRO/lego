import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  deleteModelFromLibrary,
  getModelLibraryEntries,
  resolveModelProject,
  saveModelToLibrary,
} from './modelLibrary';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe('modelLibrary overwrite & folder hierarchy', () => {
  const originalLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    });
  });

  it('overwrites an opened built-in model in place without creating duplicate keys', async () => {
    const initial = getModelLibraryEntries();
    const target = initial.find((m) => m.id === 'builtin-507-slidercrank')!;
    expect(target).toBeDefined();
    expect(target.folder).toBe('507 Mecanisme Clasice');
    expect(target.subfolder).toBe('Mecanisme cu Bielă-Manivelă');

    const project = await resolveModelProject(target);
    expect(project.id).toBe(target.id);

    const modified = {
      ...project,
      scene: {
        ...project.scene,
        parts: project.scene.parts.slice(0, project.scene.parts.length - 1),
      },
    };
    saveModelToLibrary(modified);

    const afterSave = getModelLibraryEntries();
    const matches = afterSave.filter((m) => m.id === 'builtin-507-slidercrank');
    expect(matches).toHaveLength(1);
    expect(matches[0].modifiedBuiltIn).toBe(true);
    expect(matches[0].partCount).toBe(modified.scene.parts.length);
    expect(afterSave.length).toBe(initial.length);

    // Resetting restores the built-in entry
    deleteModelFromLibrary('builtin-507-slidercrank');
    const afterReset = getModelLibraryEntries();
    const restored = afterReset.filter((m) => m.id === 'builtin-507-slidercrank');
    expect(restored).toHaveLength(1);
    expect(restored[0].modifiedBuiltIn).toBeUndefined();
    expect(restored[0].partCount).toBe(target.partCount);
  });

  it('saves into custom folders/subfolders and supports saveAsNew alongside existing entries', async () => {
    const initial = getModelLibraryEntries();
    const base = initial.find((m) => m.id === 'builtin-507-geartrain')!;
    const project = await resolveModelProject(base);

    const copy = saveModelToLibrary(
      { ...project, name: 'Varianta Custom 1:9' },
      undefined,
      {
        folder: 'Teste Utilizator',
        subfolder: 'Rapoarte Mari',
        saveAsNew: true,
      }
    );

    expect(copy.entry.id).not.toBe(base.id);
    expect(copy.entry.folder).toBe('Teste Utilizator');
    expect(copy.entry.subfolder).toBe('Rapoarte Mari');

    // Re-saving the copy with the same id updates it rather than duplicating it
    saveModelToLibrary({ ...copy.project, name: 'Varianta Custom 1:9' }, undefined, {
      folder: 'Teste Utilizator',
      subfolder: 'Rapoarte Mari',
    });

    const entries = getModelLibraryEntries();
    expect(entries.filter((e) => e.id === copy.entry.id)).toHaveLength(1);
    expect(entries.length).toBe(initial.length + 1);
  });

  it('registers all 507 classic mechanisms, Porsche 911 ladder, extracted solutions, and OMR Technic vehicles', async () => {
    const entries = getModelLibraryEntries();

    const m507 = entries.filter((e) => e.folder === '507 Mecanisme Clasice');
    expect(m507).toHaveLength(12);

    const porsche = entries.filter((e) => e.folder === 'Seria Porsche 911 (LLM Builder API)');
    expect(porsche.map((e) => e.id)).toEqual([
      'builtin-porsche-911-micro',
      'builtin-porsche-911-compact',
      'builtin-porsche-911-carrera',
      'builtin-porsche-911-gt3rs',
    ]);
    const gt3rsEntry = porsche.find((e) => e.id === 'builtin-porsche-911-gt3rs')!;
    const gt3rsProject = await resolveModelProject(gt3rsEntry);
    expect(gt3rsProject.scene.parts).toHaveLength(1988);

    const solutions = entries.filter((e) => e.folder === 'Soluții Tehnice Extrase');
    expect(solutions).toHaveLength(6);

    const vehicles = entries.filter((e) => e.folder === 'Vehicule Technic');
    expect(vehicles.map((e) => e.id)).toEqual([
      'builtin-9392',
      'builtin-42122',
      'builtin-8419',
      'builtin-42031',
      'builtin-42006',
      'builtin-42049',
    ]);
  });
});
