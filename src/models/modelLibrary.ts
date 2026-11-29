import type { ProjectData } from '../core/types';
import { importMPDToProject } from '../ldraw/mpdImporter';
import { buildCollisionContext } from '../simulation/collision';
import { buildTwoSpeedGearboxProject } from '../simulation/gearboxDemo';
import { CLASSIC_507_MECHANISMS } from '../simulation/movements507Demo';
import { detectSceneMatesCached } from '../simulation/sceneMates';
import { buildAnsambluRoataProject, buildAnsambluRoataReferenceProject } from './ansambluRoata';
import { EXTRACTED_TECHNICAL_SOLUTIONS } from './extractedSolutions';
import omrCatalog from './omrCatalog.generated.json';

export type ModelCategory = 'Mecanisme' | 'Vehicule' | 'Personalizate';

export interface ModelLibraryEntry {
  id: string;
  name: string;
  category: ModelCategory;
  folder: string;
  subfolder?: string;
  description: string;
  partCount: number;
  builtIn: boolean;
  modifiedBuiltIn?: boolean;
  /** Verificat la creare/salvare, nu la încărcare */
  validatedClean: boolean;
  overlapCount: number;
  thumbnail?: string;
  updatedAt: string;
  project?: ProjectData;
  projectFactory?: () => ProjectData;
  mpdUrl?: string;
  /** Metadate extrase automat din fișierele OMR (scripts/modelIndex.ts) */
  omr?: {
    setNumber: string | null;
    theme: string;
    modelType: string;
    year: number | null;
    author: string | null;
    alternate: string | null;
  };
}

export interface SaveModelOptions {
  folder?: string;
  subfolder?: string;
  saveAsNew?: boolean;
}

const LEGACY_STORAGE_KEY = 'technic_studio_model_library_v1';
const STORAGE_KEY = 'technic_studio_model_library_v2';
const CURRENT_PROJECT_VERSION = '2.0.0';
const DEFAULT_CUSTOM_FOLDER = 'Proiectele Mele';
const DEFAULT_SUBFOLDER = 'Generale';
const BUILTIN_DATE = '2026-11-14T00:00:00.000Z';

const ANSAMBLU_ROATA_PROJECT = buildAnsambluRoataProject();
const ANSAMBLU_ROATA_REFERENCE_PROJECT = buildAnsambluRoataReferenceProject();

const BUILT_IN_MODELS: ModelLibraryEntry[] = [
  {
    id: ANSAMBLU_ROATA_PROJECT.id,
    name: 'Ansamblu roată',
    category: 'Mecanisme',
    folder: 'Teste Cuplare / Aliniere',
    subfolder: 'Suspensie & Transmisie',
    description:
      'Pașii 26–36: cadru rigid, brațe articulate, butuc cu disc și fuzetă CV, arbore cu cardan. Livrat înaintea pasului 35 — cuplați axul de 3M în fuzeta CV cu unealta Cuplare/Aliniere (C).',
    partCount: ANSAMBLU_ROATA_PROJECT.scene.parts.length,
    builtIn: true,
    validatedClean: true,
    overlapCount: 0,
    updatedAt: BUILTIN_DATE,
    project: ANSAMBLU_ROATA_PROJECT,
  },
  {
    id: ANSAMBLU_ROATA_REFERENCE_PROJECT.id,
    name: 'Ansamblu roată — referință după pasul 36',
    category: 'Mecanisme',
    folder: 'Teste Cuplare / Aliniere',
    subfolder: 'Suspensie & Transmisie',
    description:
      'Etalon pentru rezultatul cuplării: butuc vertical, axul în fuzeta CV, ambele brațe prinse de butuc.',
    partCount: ANSAMBLU_ROATA_REFERENCE_PROJECT.scene.parts.length,
    builtIn: true,
    validatedClean: true,
    overlapCount: 0,
    updatedAt: BUILTIN_DATE,
    project: ANSAMBLU_ROATA_REFERENCE_PROJECT,
  },
  {
    id: 'builtin-cutie-2v',
    name: 'Cutie 2 Viteze + Motor M',
    category: 'Mecanisme',
    folder: 'Cutii de Viteze & Transmisii',
    subfolder: 'Cutii Multi-Treaptă',
    description: 'Cutie de viteze cu ax culisant (1:1 / Neutru / 1:3) antrenată de Motor M la 60 RPM.',
    partCount: 15,
    builtIn: true,
    validatedClean: true,
    overlapCount: 0,
    updatedAt: BUILTIN_DATE,
    project: buildTwoSpeedGearboxProject(),
  },
  ...CLASSIC_507_MECHANISMS.map((m): ModelLibraryEntry => {
    const project = m.build();
    return {
      id: m.id,
      name: m.name,
      category: 'Mecanisme',
      folder: '507 Mecanisme Clasice',
      subfolder: m.subfolder,
      description: m.description,
      partCount: project.scene.parts.length,
      builtIn: true,
      validatedClean: true,
      overlapCount: 0,
      updatedAt: BUILTIN_DATE,
      project,
    };
  }),
  ...EXTRACTED_TECHNICAL_SOLUTIONS.map((s): ModelLibraryEntry => {
    const project = s.build();
    return {
      id: s.id,
      name: s.name,
      category: 'Mecanisme',
      folder: 'Soluții Tehnice Extrase',
      subfolder: s.subfolder,
      description: s.description,
      partCount: project.scene.parts.length,
      builtIn: true,
      validatedClean: true,
      overlapCount: 0,
      updatedAt: BUILTIN_DATE,
      project,
    };
  }),
  {
    id: 'builtin-9392',
    name: 'Quad Bike (9392)',
    category: 'Vehicule',
    folder: 'Vehicule Technic',
    subfolder: 'Modele OMR Oficiale',
    description: 'Model LEGO Technic 9392 LDraw OMR cu direcție pe bielete, lanț spate și motor cu piston.',
    partCount: 198,
    builtIn: true,
    validatedClean: true,
    overlapCount: 0,
    updatedAt: BUILTIN_DATE,
    mpdUrl: '/ldraw/models/9392-1.mpd',
  },
  {
    id: 'builtin-42122',
    name: 'Jeep Wrangler (42122)',
    category: 'Vehicule',
    folder: 'Vehicule Technic',
    subfolder: 'Modele OMR Oficiale',
    description: 'Model complet LEGO Technic 42122 LDraw OMR cu direcție HOG, suspensie și troliu.',
    partCount: 844,
    builtIn: true,
    validatedClean: true,
    overlapCount: 0,
    updatedAt: BUILTIN_DATE,
    mpdUrl: '/ldraw/models/42122-1.mpd',
  },
  {
    id: 'builtin-8419',
    name: 'Mini Excavator (8419)',
    category: 'Vehicule',
    folder: 'Vehicule Technic',
    subfolder: 'Modele OMR Oficiale',
    description: 'Model LEGO Technic 8419 LDraw OMR cu angrenaj conic 90° (32198), cardan și cupă pe melc.',
    partCount: 289,
    builtIn: true,
    validatedClean: true,
    overlapCount: 0,
    updatedAt: BUILTIN_DATE,
    mpdUrl: '/ldraw/models/8419-1.mpd',
  },
  {
    id: 'builtin-42031',
    name: 'Cherry Picker (42031)',
    category: 'Vehicule',
    folder: 'Vehicule Technic',
    subfolder: 'Modele OMR Oficiale',
    description: 'Platformă articulată LEGO Technic 42031 LDraw OMR cu braț elevabil.',
    partCount: 155,
    builtIn: true,
    validatedClean: true,
    overlapCount: 0,
    updatedAt: BUILTIN_DATE,
    mpdUrl: '/ldraw/models/42031-1.mpd',
  },
  {
    id: 'builtin-42006',
    name: 'Excavator cu Gheară (42006)',
    category: 'Vehicule',
    folder: 'Vehicule Technic',
    subfolder: 'Modele OMR Oficiale',
    description: 'Excavator cu gheară sincronizată pe 4 brațe și actuatori liniari LEGO Technic 42006.',
    partCount: 768,
    builtIn: true,
    validatedClean: true,
    overlapCount: 0,
    updatedAt: BUILTIN_DATE,
    mpdUrl: '/ldraw/models/42006-1.mpd',
  },
  {
    id: 'builtin-42049',
    name: 'Mine Loader (42049)',
    category: 'Vehicule',
    folder: 'Vehicule Technic',
    subfolder: 'Modele OMR Oficiale',
    description: 'Încărcător minier articulat LEGO Technic 42049 cu transmisie pe motor V2 și cupă frontală.',
    partCount: 479,
    builtIn: true,
    validatedClean: true,
    overlapCount: 0,
    updatedAt: BUILTIN_DATE,
    mpdUrl: '/ldraw/models/42049-1.mpd',
  },
];

// ---------------------------------------------------------------------------
// Modele OMR indexate automat din public/ldraw/models/** (vezi scripts/modelIndex.ts)
// ---------------------------------------------------------------------------

interface OmrCatalogModel {
  file: string;
  setNumber: string | null;
  name: string;
  alternate: string | null;
  theme: string;
  modelType: string;
  year: number | null;
  author: string | null;
  keywords: string[];
  partCount: number;
}

export const OMR_FOLDER_PREFIX = 'OMR · ';

function omrEra(year: number | null): string {
  if (!year) return 'An necunoscut';
  const decade = Math.floor(year / 10) * 10;
  return `${decade}–${decade + 9}`;
}

function buildOmrEntries(curated: ModelLibraryEntry[]): ModelLibraryEntry[] {
  const fileName = (url: string) => url.split('/').pop()!.toLowerCase();
  const curatedFiles = new Set(curated.filter((m) => m.mpdUrl).map((m) => fileName(m.mpdUrl!)));
  const seen = new Set<string>();
  const out: ModelLibraryEntry[] = [];
  for (const m of (omrCatalog as { models: OmrCatalogModel[] }).models) {
    const base = fileName(m.file);
    // Modelele curate manual (Vehicule Technic) au prioritate; dublurile din subfoldere sunt ignorate
    if (curatedFiles.has(base) || seen.has(base)) continue;
    seen.add(base);
    const setLabel = m.setNumber ? m.setNumber.replace(/-1$/, '') : null;
    const name = m.alternate
      ? `${m.alternate} (${setLabel ?? m.name} · alternativ)`
      : setLabel
        ? `${m.name} (${setLabel})`
        : m.name;
    const themeTop = m.theme.split(' / ')[0] || 'Necunoscută';
    const description = [
      m.alternate ? `Model alternativ al setului ${m.name}.` : null,
      `LEGO ${m.theme}${m.setNumber ? ` ${m.setNumber}` : ''}${m.year ? ` (${m.year})` : ''}`,
      m.modelType,
      m.author ? `autor OMR: ${m.author}` : null,
      m.keywords.length ? m.keywords.join(', ') : null,
    ]
      .filter(Boolean)
      .join(' · ');
    out.push({
      id: `omr-${base.replace(/\.(mpd|ldr)$/, '')}`,
      name,
      category: 'Vehicule',
      folder: `${OMR_FOLDER_PREFIX}${m.modelType}`,
      subfolder: `${themeTop} · ${omrEra(m.year)}`,
      description,
      partCount: m.partCount,
      builtIn: true,
      validatedClean: false,
      overlapCount: 0,
      updatedAt: BUILTIN_DATE,
      mpdUrl: `/ldraw/models/${m.file.split('/').map(encodeURIComponent).join('/')}`,
      omr: {
        setNumber: m.setNumber,
        theme: m.theme,
        modelType: m.modelType,
        year: m.year,
        author: m.author,
        alternate: m.alternate,
      },
    });
  }
  // Ordine stabilă: tip → an → nume
  return out.sort(
    (a, b) =>
      a.folder.localeCompare(b.folder, 'ro') ||
      (a.omr?.year ?? 0) - (b.omr?.year ?? 0) ||
      a.name.localeCompare(b.name, 'ro', { numeric: true })
  );
}

BUILT_IN_MODELS.push(...buildOmrEntries(BUILT_IN_MODELS));

function readCustomModels(): ModelLibraryEntry[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY);
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const deduped: ModelLibraryEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item.id !== 'string' || seen.has(item.id)) continue;
      if (item.project && item.project.version !== CURRENT_PROJECT_VERSION) continue;
      seen.add(item.id);
      deduped.push({
        ...item,
        folder: typeof item.folder === 'string' && item.folder.trim() ? item.folder : DEFAULT_CUSTOM_FOLDER,
        subfolder:
          typeof item.subfolder === 'string' && item.subfolder.trim()
            ? item.subfolder
            : DEFAULT_SUBFOLDER,
      });
    }
    return deduped;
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
  const custom = readCustomModels();
  const customById = new Map<string, ModelLibraryEntry>(custom.map((m) => [m.id, m]));
  const builtInIds = new Set(BUILT_IN_MODELS.map((m) => m.id));

  const mergedBuiltIns = BUILT_IN_MODELS.map((builtIn) => {
    const override = customById.get(builtIn.id);
    if (!override) return builtIn;
    return {
      ...builtIn,
      ...override,
      id: builtIn.id,
      builtIn: true,
      modifiedBuiltIn: true,
      folder: override.folder || builtIn.folder,
      subfolder: override.subfolder ?? builtIn.subfolder,
    };
  });

  const userOnly = custom.filter((m) => !builtInIds.has(m.id));
  return [...mergedBuiltIns, ...userOnly];
}

/**
 * Validează coliziunile OBB la momentul salvării și salvează modelul local în librărie.
 * Dacă proiectul provine dintr-un model existent (după ID sau nume), îl suprascrie pe loc
 * dacă nu este cerut explicit `options.saveAsNew`.
 */
export function saveModelToLibrary(
  project: ProjectData,
  thumbnail?: string,
  options?: SaveModelOptions
): { entry: ModelLibraryEntry; overlapCount: number; project: ProjectData } {
  const { mates } = detectSceneMatesCached(project.scene.parts);
  const ctx = buildCollisionContext(project.scene.parts, mates, {
    checkRestOverlaps: true,
  });
  const overlapCount = ctx.restOverlaps.size;

  const custom = readCustomModels();
  const normalizedName = project.name.trim().toLowerCase();
  const existing = options?.saveAsNew
    ? undefined
    : BUILT_IN_MODELS.find((m) => m.id === project.id) ??
      custom.find((m) => m.id === project.id) ??
      [...custom, ...BUILT_IN_MODELS].find((m) => m.name.trim().toLowerCase() === normalizedName);

  const targetId = options?.saveAsNew
    ? crypto.randomUUID()
    : existing?.id ?? project.id;

  const savedProject: ProjectData = {
    ...project,
    version: CURRENT_PROJECT_VERSION,
    id: targetId,
  };

  const builtInMatch = BUILT_IN_MODELS.find((m) => m.id === targetId);
  const resolvedFolder =
    options?.folder?.trim() || existing?.folder || DEFAULT_CUSTOM_FOLDER;
  const resolvedSubfolder =
    options?.subfolder?.trim() || existing?.subfolder || DEFAULT_SUBFOLDER;

  const updatedAt = new Date().toISOString();
  const entry: ModelLibraryEntry = {
    id: targetId,
    name: savedProject.name,
    category: builtInMatch?.category ?? 'Personalizate',
    folder: resolvedFolder,
    subfolder: resolvedSubfolder,
    description: builtInMatch
      ? `${builtInMatch.description} (Modificat: ${savedProject.scene.parts.length} piese)`
      : `Model salvat local (${savedProject.scene.parts.length} piese)`,
    partCount: savedProject.scene.parts.length,
    builtIn: Boolean(builtInMatch),
    modifiedBuiltIn: Boolean(builtInMatch),
    validatedClean: overlapCount === 0,
    overlapCount,
    thumbnail,
    updatedAt,
    project: savedProject,
  };

  const remaining = custom.filter((m) => m.id !== targetId);
  writeCustomModels([entry, ...remaining]);
  return { entry, overlapCount, project: savedProject };
}

export function deleteModelFromLibrary(id: string): void {
  const custom = readCustomModels().filter((m) => m.id !== id);
  writeCustomModels(custom);
}

export async function resolveModelProject(entry: ModelLibraryEntry): Promise<ProjectData> {
  if (
    entry.builtIn &&
    entry.mpdUrl &&
    (!entry.modifiedBuiltIn || entry.project?.version !== CURRENT_PROJECT_VERSION)
  ) {
    const res = await fetch(entry.mpdUrl);
    if (!res.ok) throw new Error(`Nu am putut încărca modelul ${entry.name}`);
    const text = await res.text();
    const imported = await importMPDToProject(text, entry.name);
    return {
      ...imported,
      id: entry.id,
      name: entry.name,
    };
  }
  if (entry.project) {
    return {
      ...entry.project,
      id: entry.id,
      name: entry.name,
    };
  }
  if (entry.projectFactory) {
    const built = entry.projectFactory();
    entry.project = built;
    return {
      ...built,
      id: entry.id,
      name: entry.name,
    };
  }
  if (entry.mpdUrl) {
    const res = await fetch(entry.mpdUrl);
    if (!res.ok) throw new Error(`Nu am putut încărca modelul ${entry.name}`);
    const text = await res.text();
    const imported = await importMPDToProject(text, entry.name);
    return {
      ...imported,
      id: entry.id,
      name: entry.name,
    };
  }
  throw new Error('Model invalid în librărie.');
}
