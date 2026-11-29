import React, { useEffect, useState } from 'react';
import { X, FolderOpen, Trash2, History, Save } from 'lucide-react';
import type { ProjectData, ProjectVersionEntry } from '../../core/types';
import {
  deleteProjectFromDB,
  listProjectsFromDB,
  listProjectVersions,
  saveProjectToDB,
} from '../../storage/projectStorage';
import { useStudioStore } from '../../store/useStudioStore';

interface ProjectModalProps {
  open: boolean;
  initialTab: 'open' | 'saveas' | 'versions';
  onClose: () => void;
}

export const ProjectModal: React.FC<ProjectModalProps> = ({ open, initialTab, onClose }) => {
  const [tab, setTab] = useState<'open' | 'saveas' | 'versions'>(initialTab);
  const [projects, setProjects] = useState<ProjectData[]>([]);
  const [versions, setVersions] = useState<ProjectVersionEntry[]>([]);
  const [saveAsName, setSaveAsName] = useState('');

  const projectId = useStudioStore((s) => s.projectId);
  const projectName = useStudioStore((s) => s.projectName);
  const loadProject = useStudioStore((s) => s.loadProject);
  const loadModelWithProgress = useStudioStore((s) => s.loadModelWithProgress);
  const toProjectData = useStudioStore((s) => s.toProjectData);
  const setProjectName = useStudioStore((s) => s.setProjectName);
  const markSaved = useStudioStore((s) => s.markSaved);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const refresh = async () => {
    const list = await listProjectsFromDB();
    setProjects(list);
    const vers = await listProjectVersions(projectId);
    setVersions(vers);
  };

  useEffect(() => {
    if (!open) return;
    setSaveAsName(`${projectName} (Copie)`);
    refresh();
  }, [open, projectId, projectName]);

  if (!open) return null;

  const handleSaveAs = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = saveAsName.trim() || 'Proiect Technic';
    const data = toProjectData();
    const cloned: ProjectData = {
      ...data,
      id: crypto.randomUUID(),
      name,
      createdAt: new Date().toISOString(),
    };
    await saveProjectToDB(cloned, 'Save As');
    loadProject(cloned);
    setProjectName(name);
    markSaved();
    onClose();
  };

  const handleDelete = async (id: string) => {
    await deleteProjectFromDB(id);
    await refresh();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs p-3">
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-lg max-h-[90dvh] flex flex-col bg-[#1e2228] border border-neutral-700 rounded-lg shadow-2xl overflow-hidden"
      >
        <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-neutral-800 shrink-0">
          <div className="flex items-center flex-wrap gap-1.5">
            <button
              onClick={() => setTab('open')}
              className={`px-2.5 py-1 rounded text-xs font-medium transition ${
                tab === 'open'
                  ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <FolderOpen className="w-3.5 h-3.5 inline mr-1" /> Deschide
            </button>
            <button
              onClick={() => setTab('saveas')}
              className={`px-2.5 py-1 rounded text-xs font-medium transition ${
                tab === 'saveas'
                  ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <Save className="w-3.5 h-3.5 inline mr-1" /> Save As
            </button>
            <button
              onClick={() => setTab('versions')}
              className={`px-2.5 py-1 rounded text-xs font-medium transition ${
                tab === 'versions'
                  ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
                  : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <History className="w-3.5 h-3.5 inline mr-1" /> Versiuni ({versions.length})
            </button>
          </div>

          <button onClick={onClose} className="text-neutral-400 hover:text-neutral-200 p-1">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 flex-1 min-h-0 max-h-96 overflow-y-auto">
          {tab === 'open' && (
            <div className="space-y-2">
              {projects.length === 0 ? (
                <p className="text-xs text-neutral-500 text-center py-6">
                  Nu există proiecte salvate local în IndexedDB.
                </p>
              ) : (
                projects.map((p) => (
                  <div
                    key={p.id}
                    className="flex items-center justify-between bg-[#15181d] border border-neutral-800 rounded px-3 py-2"
                  >
                    <div>
                      <div className="text-xs font-medium text-neutral-200">{p.name}</div>
                      <div className="text-[11px] text-neutral-500">
                        {p.scene.parts.length} piese • {new Date(p.updatedAt).toLocaleString()}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => {
                          onClose();
                          void loadModelWithProgress(p);
                        }}
                        className="px-2.5 py-1 bg-blue-600 hover:bg-blue-500 text-white rounded text-xs font-medium"
                      >
                        Deschide
                      </button>
                      <button
                        onClick={() => handleDelete(p.id)}
                        className="p-1.5 text-neutral-500 hover:text-red-400"
                        title="Șterge proiect"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {tab === 'saveas' && (
            <form onSubmit={handleSaveAs} className="space-y-3">
              <div>
                <label className="block text-xs text-neutral-400 mb-1">Nume proiect nou</label>
                <input
                  type="text"
                  value={saveAsName}
                  onChange={(e) => setSaveAsName(e.target.value)}
                  className="w-full bg-[#15181d] border border-neutral-700 rounded px-3 py-2 text-xs text-neutral-100 focus:outline-none focus:border-blue-500"
                  autoFocus
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3 py-1.5 rounded text-xs text-neutral-400 hover:text-neutral-200"
                >
                  Anulează
                </button>
                <button
                  type="submit"
                  className="px-3 py-1.5 rounded text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white"
                >
                  Salvează copie
                </button>
              </div>
            </form>
          )}

          {tab === 'versions' && (
            <div className="space-y-2">
              {versions.length === 0 ? (
                <p className="text-xs text-neutral-500 text-center py-6">
                  Nu există versiuni anterioare pentru acest proiect. Salvează proiectul pentru a
                  crea un punct de restaurare.
                </p>
              ) : (
                versions.map((v) => (
                  <div
                    key={v.versionId}
                    className="flex items-center justify-between bg-[#15181d] border border-neutral-800 rounded px-3 py-2"
                  >
                    <div>
                      <div className="text-xs font-medium text-neutral-200">{v.label}</div>
                      <div className="text-[11px] text-neutral-500">
                        {v.data.scene.parts.length} piese • {new Date(v.savedAt).toLocaleString()}
                      </div>
                    </div>
                    <button
                      onClick={() => {
                        onClose();
                        void loadModelWithProgress(v.data);
                      }}
                      className="px-2.5 py-1 bg-neutral-700 hover:bg-neutral-600 text-neutral-100 rounded text-xs"
                    >
                      Restaurează
                    </button>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
