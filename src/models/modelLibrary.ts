import type { ProjectData } from '../core/types';
import { importMPDToProject } from '../ldraw/mpdImporter';
import { buildCollisionContext } from '../simulation/collision';
import { buildTwoSpeedGearboxProject } from '../simulation/gearboxDemo';
import { analyzeSceneMobility } from '../simulation/sceneMobility';

export type ModelCategory = 'Mecanisme' | 'Vehicule' | 'Personalizate';

export interface ModelLibraryEntry {
  id: string;
  name: string;
  category: ModelCategory;
  description: string;
  partCount: number;
  builtIn: boolean;
  /** Verificat la creare/salvare, nu la încărcare */
  validatedClean: boolean;
  overlapCount: number;
  thumbnail?: string;
  updatedAt: string;
  project?: ProjectData;
  mpdUrl?: string;
}

const STORAGE_KEY = 'technic_studio_model_library_v1';

const BUILT_IN_MODELS: ModelLibraryEntry[] = [
  {
    id: 'builtin-cutie-2v',
    name: 'Cutie 2 Viteze + Motor M',
    category: 'Mecanisme',
    description: 'Cutie de viteze cu ax culisant (1:1 / Neutru / 1:3) antrenată de Motor M la 60 RPM.',
    partCount: 15,
    builtIn: true,
    validatedClean: true,
    overlapCount: 0,
    updatedAt: '2026-11-14T00:00:00.000Z',
    project: buildTwoSpeedGearboxProject(),
  },
  {
    id: 'builtin-42122',
    name: 'Jeep Wrangler (42122)',
    category: 'Vehicule',
    description: 'Model complet LEGO Technic 42122 LDraw OMR cu direcție HOG, suspensie și troliu.',
    partCount: 844,
    builtIn: true,
    validatedClean: true,
    overlapCount: 0,
    updatedAt: '2026-11-14T00:00:00.000Z',
    mpdUrl: '/ldraw/models/42122-1.mpd',
  },
];

function readCustomModels(): ModelLibraryEntry[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeCustomModels(entries: ModelLibraryEntry[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

export function getModelLibraryEntries(): ModelLibraryEntry[] {
  return [...BUILT_IN_MODELS, ...readCustomModels()];
}

/**
 * Validează coliziunile OBB la momentul salvării și salvează modelul local în librărie.
 */
export function saveModelToLibrary(
  project: ProjectData,
  thumbnail?: string
): { entry: ModelLibraryEntry; overlapCount: number } {
  const report = analyzeSceneMobility(project.scene.parts);
  const ctx = buildCollisionContext(project.scene.parts, report.mates, {
    checkRestOverlaps: true,
  });
  const overlapCount = ctx.restOverlaps.size;

  const custom = readCustomModels().filter((m) => m.id !== project.id);
  const entry: ModelLibraryEntry = {
    id: project.id,
    name: project.name,
    category: 'Personalizate',
    description: `Model salvat local (${project.scene.parts.length} piese)`,
    partCount: project.scene.parts.length,
    builtIn: false,
    validatedClean: overlapCount === 0,
    overlapCount,
    thumbnail,
    updatedAt: new Date().toISOString(),
    project,
  };
  writeCustomModels([entry, ...custom]);
  return { entry, overlapCount };
}

export function deleteModelFromLibrary(id: string): void {
  const custom = readCustomModels().filter((m) => m.id !== id);
  writeCustomModels(custom);
}

export async function resolveModelProject(entry: ModelLibraryEntry): Promise<ProjectData> {
  if (entry.project) return entry.project;
  if (entry.mpdUrl) {
    const res = await fetch(entry.mpdUrl);
    if (!res.ok) throw new Error(`Nu am putut încărca modelul ${entry.name}`);
    const text = await res.text();
    return importMPDToProject(text, entry.name);
  }
  throw new Error('Model invalid în librărie.');
}
