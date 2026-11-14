import type { ProjectData, ProjectVersionEntry } from '../core/types';

const DB_NAME = 'technic-studio-3d';
const DB_VERSION = 1;
const STORE_PROJECTS = 'projects';
const STORE_VERSIONS = 'versions';
const MAX_VERSIONS_PER_PROJECT = 15;

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_VERSIONS)) {
        const verStore = db.createObjectStore(STORE_VERSIONS, { keyPath: 'versionId' });
        verStore.createIndex('projectId', 'projectId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveProjectToDB(
  project: ProjectData,
  versionLabel = 'Salvare manuală'
): Promise<void> {
  const db = await openDB();
  const updated: ProjectData = {
    ...project,
    updatedAt: new Date().toISOString(),
  };

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_PROJECTS, STORE_VERSIONS], 'readwrite');
    tx.objectStore(STORE_PROJECTS).put(updated);

    const versionEntry: ProjectVersionEntry = {
      versionId: `${updated.id}:${Date.now()}`,
      projectId: updated.id,
      savedAt: updated.updatedAt,
      label: versionLabel,
      data: JSON.parse(JSON.stringify(updated)),
    };
    tx.objectStore(STORE_VERSIONS).put(versionEntry);

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  await pruneProjectVersions(updated.id);
}

async function pruneProjectVersions(projectId: string): Promise<void> {
  const versions = await listProjectVersions(projectId);
  if (versions.length <= MAX_VERSIONS_PER_PROJECT) return;

  const db = await openDB();
  const toDelete = versions.slice(MAX_VERSIONS_PER_PROJECT);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_VERSIONS, 'readwrite');
    const store = tx.objectStore(STORE_VERSIONS);
    for (const v of toDelete) {
      store.delete(v.versionId);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function listProjectsFromDB(): Promise<ProjectData[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PROJECTS, 'readonly');
    const req = tx.objectStore(STORE_PROJECTS).getAll();
    req.onsuccess = () => {
      const list = (req.result as ProjectData[]).sort(
        (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
      );
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function loadProjectFromDB(projectId: string): Promise<ProjectData | null> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PROJECTS, 'readonly');
    const req = tx.objectStore(STORE_PROJECTS).get(projectId);
    req.onsuccess = () => resolve((req.result as ProjectData) ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteProjectFromDB(projectId: string): Promise<void> {
  const db = await openDB();
  const versions = await listProjectVersions(projectId);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_PROJECTS, STORE_VERSIONS], 'readwrite');
    tx.objectStore(STORE_PROJECTS).delete(projectId);
    const verStore = tx.objectStore(STORE_VERSIONS);
    for (const v of versions) {
      verStore.delete(v.versionId);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function listProjectVersions(projectId: string): Promise<ProjectVersionEntry[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_VERSIONS, 'readonly');
    const idx = tx.objectStore(STORE_VERSIONS).index('projectId');
    const req = idx.getAll(projectId);
    req.onsuccess = () => {
      const list = (req.result as ProjectVersionEntry[]).sort(
        (a, b) => new Date(b.savedAt).getTime() - new Date(a.savedAt).getTime()
      );
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

export function exportProjectToJSON(project: ProjectData): void {
  const json = JSON.stringify(project, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const safeName = project.name.toLowerCase().replace(/[^a-z0-9-_]+/g, '-');
  a.download = `${safeName || 'technic-project'}.technic.json`;
  a.click();
  URL.revokeObjectURL(url);
}

export async function importProjectFromJSON(file: File): Promise<ProjectData> {
  const text = await file.text();
  const parsed = JSON.parse(text) as ProjectData;
  if (!parsed || !parsed.scene || !Array.isArray(parsed.scene.parts)) {
    throw new Error('Fișierul JSON nu este un proiect Technic Studio 3D valid.');
  }
  return {
    ...parsed,
    id: parsed.id || crypto.randomUUID(),
    name: parsed.name || file.name.replace(/\.json$/i, ''),
    updatedAt: new Date().toISOString(),
  };
}
