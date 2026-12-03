import React, { useEffect, useMemo, useState } from 'react';
import {
  Search,
  Star,
  Layers,
  Plus,
  ChevronDown,
  ChevronRight,
  Box,
  Boxes,
  Save,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  Car,
  Folder,
  FolderOpen,
  RotateCcw,
  PanelLeftClose,
  X,
  FileText,
} from 'lucide-react';
import { PART_CATEGORIES, type PartCategory } from '../../core/constants';
import type { PartDefinition } from '../../core/types';
import { PARTS_LIBRARY } from '../../parts/library';
import { matchesPartSearch } from '../../parts/ldrawCatalog';
import {
  isAllLDrawPartsLoaded,
  loadAllLDrawPartsIndex,
  searchExtendedLDrawParts,
  subscribeAllLDrawPartsUpdated,
} from '../../parts/allPartsCatalog';
import {
  getPartThumbnail,
  getPartThumbnailAsync,
  renderModelThumbnailAsync,
} from '../../geometry/thumbnailGenerator';
import {
  getCachedModelThumb,
  peekModelThumb,
  storeModelThumb,
} from '../../geometry/modelThumbnailCache';
import {
  deleteModelFromLibrary,
  getModelLibraryEntries,
  resolveModelProject,
  saveModelToLibrary,
  type ModelLibraryEntry,
} from '../../models/modelLibrary';
import { useViewportMode } from '../../hooks/useViewportMode';
import { useStudioStore } from '../../store/useStudioStore';
import { PdfBuildPanel } from '../pdf/PdfBuildPanel';

interface PartVariantGroup {
  base: PartDefinition;
  variants: PartDefinition[];
}

function getBaseLdrawId(part: PartDefinition): string {
  if (part.geometrySpec.kind !== 'ldraw') return part.id;
  const raw = part.geometrySpec.ldrawId;
  const m = raw.match(/^(.+?)(?:d\d+[a-z]*|p[s]?\d+[a-z]*)$/i);
  return (m ? m[1] : raw).toLowerCase();
}

export const PartThumbnailImg: React.FC<{ part: PartDefinition; className?: string }> = React.memo(
  ({ part, className = 'w-20 h-20' }) => {
    const [src, setSrc] = useState<string | null>(() => getPartThumbnail(part));

    useEffect(() => {
      const sync = getPartThumbnail(part);
      if (sync) {
        setSrc(sync);
        return;
      }
      let cancelled = false;
      getPartThumbnailAsync(part).then((url) => {
        if (!cancelled && url) setSrc(url);
      });
      return () => {
        cancelled = true;
      };
    }, [part]);

    if (!src) {
      return (
        <div className={`${className} flex items-center justify-center text-neutral-600`}>
          <Box className="w-5 h-5 animate-pulse" />
        </div>
      );
    }

    return (
      <img
        src={src}
        alt={part.name}
        className={`${className} object-contain group-hover:scale-105 transition-transform`}
      />
    );
  }
);

let modelThumbnailTail: Promise<void> = Promise.resolve();

async function waitWhileModelLoading(): Promise<void> {
  while (useStudioStore.getState().modelLoadingProgress !== null) {
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
  }
}

function enqueueModelThumbnailTask(task: () => Promise<void>): void {
  modelThumbnailTail = modelThumbnailTail
    .then(async () => {
      await waitWhileModelLoading();
      await task();
    })
    .catch(() => {});
}

const ModelThumbnailImg: React.FC<{ entry: ModelLibraryEntry }> = React.memo(({ entry }) => {
  const placeholderRef = React.useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  // Saved user models carry their own thumbnail; library models use the persistent cache
  const [cachedSrc, setSrc] = useState<string | null>(() => peekModelThumb(entry));
  const src = entry.thumbnail ?? cachedSrc;
  const [cacheChecked, setCacheChecked] = useState(false);

  useEffect(() => {
    if (entry.thumbnail) return;
    let cancelled = false;
    getCachedModelThumb(entry).then((cached) => {
      if (cancelled) return;
      if (cached) setSrc(cached);
      setCacheChecked(true);
    });
    return () => {
      cancelled = true;
    };
  }, [entry]);

  useEffect(() => {
    // Randare leneșă: miniatura (fetch MPD + import + render) se generează doar când cardul e
    // vizibil și nu există în cache-ul persistent (IndexedDB)
    if (entry.thumbnail || src || !cacheChecked || !visible) return;
    let cancelled = false;
    enqueueModelThumbnailTask(async () => {
      if (cancelled) return;
      try {
        const project =
          entry.project ??
          (entry.mpdUrl || entry.projectFactory ? await resolveModelProject(entry) : null);
        if (!project || cancelled) return;
        await waitWhileModelLoading();
        if (cancelled) return;
        const url = await renderModelThumbnailAsync(
          `model:${entry.id}:${entry.updatedAt}`,
          project.scene.parts
        );
        if (url) {
          await storeModelThumb(entry, url);
          if (!cancelled) setSrc(url);
        }
      } catch {
        // Keep fallback icon on error
      }
    });
    return () => {
      cancelled = true;
    };
  }, [entry, src, cacheChecked, visible]);

  useEffect(() => {
    if (src || visible) return;
    const el = placeholderRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (records) => {
        if (records.some((r) => r.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: '200px' }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [src, visible]);

  if (!src) {
    return (
      <div
        ref={placeholderRef}
        className="w-20 h-20 rounded bg-[#181b20] border border-neutral-800 flex items-center justify-center text-amber-400/80 shrink-0"
      >
        {entry.category === 'Vehicule' ? <Car className="w-8 h-8" /> : <Boxes className="w-8 h-8" />}
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={entry.name}
      className="w-20 h-20 rounded bg-[#181b20] border border-neutral-800 object-contain shrink-0"
    />
  );
});

const PAGE_SIZE = 30;

interface EditableDropdownProps {
  value: string;
  onChange: (val: string) => void;
  onSelectOption?: (val: string) => void;
  options: string[];
  placeholder: string;
  ariaLabel: string;
  menuAlign?: 'left' | 'right';
}

const EditableDropdown: React.FC<EditableDropdownProps> = ({
  value,
  onChange,
  onSelectOption,
  options,
  placeholder,
  ariaLabel,
  menuAlign = 'left',
}) => {
  const [open, setOpen] = useState(false);
  const [isTyping, setIsTyping] = useState(false);
  const containerRef = React.useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    const handleOutsideMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        setIsTyping(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideMouseDown);
    return () => document.removeEventListener('mousedown', handleOutsideMouseDown);
  }, [open]);

  const trimmed = value.trim();
  const exactMatch = options.some((o) => o.toLowerCase() === trimmed.toLowerCase());
  const displayedOptions =
    !isTyping || !trimmed || exactMatch
      ? options
      : options.filter((o) => o.toLowerCase().includes(trimmed.toLowerCase()));

  return (
    <div
      ref={containerRef}
      className="relative"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setOpen(false);
          setIsTyping(false);
        }
      }}
    >
      <input
        type="text"
        aria-label={ariaLabel}
        value={value}
        onFocus={() => {
          setOpen(true);
          setIsTyping(false);
        }}
        onClick={() => {
          setOpen(true);
          setIsTyping(false);
        }}
        onChange={(e) => {
          setIsTyping(true);
          setOpen(true);
          onChange(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' || e.key === 'Enter') {
            setOpen(false);
            setIsTyping(false);
          }
        }}
        placeholder={placeholder}
        className="w-full bg-[#1e2228] border border-neutral-700/70 rounded pl-1.5 pr-6 py-1 text-[11px] text-neutral-200 focus:outline-none focus:border-purple-500"
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label={`Deschide lista ${ariaLabel}`}
        onMouseDown={(e) => {
          e.preventDefault();
          setIsTyping(false);
          setOpen((v) => !v);
        }}
        className="absolute right-0.5 top-1/2 -translate-y-1/2 p-1 text-neutral-400 hover:text-neutral-200"
      >
        <ChevronDown className={`w-3 h-3 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div
          className={`absolute ${
            menuAlign === 'right' ? 'right-0' : 'left-0'
          } min-w-full w-max max-w-[230px] top-full mt-0.5 z-50 max-h-48 overflow-y-auto rounded border border-neutral-700 bg-[#181b20] shadow-xl py-0.5`}
        >
          {displayedOptions.map((opt) => {
            const isSelected = opt.toLowerCase() === trimmed.toLowerCase();
            return (
              <button
                key={opt}
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  onChange(opt);
                  onSelectOption?.(opt);
                  setOpen(false);
                  setIsTyping(false);
                }}
                className={`w-full text-left px-2 py-1 text-[11px] truncate transition ${
                  isSelected
                    ? 'bg-purple-600/25 text-purple-200 font-medium'
                    : 'text-neutral-200 hover:bg-[#242933]'
                }`}
              >
                {opt}
              </button>
            );
          })}
          {trimmed && !exactMatch && (
            <button
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                onChange(trimmed);
                onSelectOption?.(trimmed);
                setOpen(false);
                setIsTyping(false);
              }}
              className="w-full text-left px-2 py-1 text-[11px] text-purple-300 hover:bg-[#242933] border-t border-neutral-800 truncate"
            >
              + Creează „{trimmed}”
            </button>
          )}
          {displayedOptions.length === 0 && !trimmed && (
            <div className="px-2 py-1 text-[10px] text-neutral-500">Nicio opțiune</div>
          )}
        </div>
      )}
    </div>
  );
};

export const PartsSidebar: React.FC<{ isDrawer?: boolean }> = ({ isDrawer = false }) => {
  const { isMobile, isCoarsePointer } = useViewportMode();
  const [search, setSearch] = useState('');
  const [lengthFilter, setLengthFilter] = useState<string>('ALL');
  const [holesFilter, setHolesFilter] = useState<string>('ALL');
  const [allPartsVersion, setAllPartsVersion] = useState(0);
  const tab = useStudioStore((s) => s.leftSidebarTab);
  const setTab = useStudioStore((s) => s.setLeftSidebarTab);
  const setLeftSidebarOpen = useStudioStore((s) => s.setLeftSidebarOpen);
  const [models, setModels] = useState<ModelLibraryEntry[]>(() => getModelLibraryEntries());
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [loadingModelId, setLoadingModelId] = useState<string | null>(null);
  const [expandedCats, setExpandedCats] = useState<Set<PartCategory>>(() => new Set<PartCategory>());
  const [expandedLimits, setExpandedLimits] = useState<Record<string, number>>({});
  const [expandedVariantId, setExpandedVariantId] = useState<string | null>(null);
  const [targetFolder, setTargetFolder] = useState('Proiectele Mele');
  const [targetSubfolder, setTargetSubfolder] = useState('Generale');
  const [expandedModelFolders, setExpandedModelFolders] = useState<Set<string>>(
    () => new Set(['Proiectele Mele'])
  );
  const [collapsedModelSubfolders, setCollapsedModelSubfolders] = useState<Set<string>>(() => new Set());
  const [hoverPreview, setHoverPreview] = useState<{
    part: PartDefinition;
    variants: PartDefinition[];
    top: number;
  } | null>(null);
  const hoverTimerRef = React.useRef<number | null>(null);

  const scheduleHidePreview = () => {
    if (hoverTimerRef.current) window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = window.setTimeout(() => setHoverPreview(null), 120);
  };
  const cancelHidePreview = () => {
    if (hoverTimerRef.current) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  const addPart = useStudioStore((s) => s.addPart);
  const setPartSearchOpen = useStudioStore((s) => s.setPartSearchOpen);
  const favoritePartIds = useStudioStore((s) => s.favoritePartIds);
  const toggleFavoritePart = useStudioStore((s) => s.toggleFavoritePart);
  const sceneParts = useStudioStore((s) => s.parts);

  const scenePartCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of sceneParts) {
      counts.set(p.partId, (counts.get(p.partId) ?? 0) + 1);
    }
    return counts;
  }, [sceneParts]);
  const projectId = useStudioStore((s) => s.projectId);
  const projectName = useStudioStore((s) => s.projectName);
  const toProjectData = useStudioStore((s) => s.toProjectData);
  const markSaved = useStudioStore((s) => s.markSaved);
  const loadModelWithProgress = useStudioStore((s) => s.loadModelWithProgress);
  const setModelLoadingProgress = useStudioStore((s) => s.setModelLoadingProgress);

  const activeModelEntry = useMemo(
    () =>
      models.find((m) => m.id === projectId) ??
      models.find((m) => m.name.trim().toLowerCase() === projectName.trim().toLowerCase()) ??
      null,
    [models, projectId, projectName]
  );

  useEffect(() => {
    if (activeModelEntry) {
      setTargetFolder(activeModelEntry.folder || 'Proiectele Mele');
      setTargetSubfolder(activeModelEntry.subfolder || 'Generale');
    } else {
      setTargetFolder('Proiectele Mele');
      setTargetSubfolder('Generale');
    }
  }, [activeModelEntry?.id, projectId]);

  const handleSaveCurrentModel = async (saveAsNew = false) => {
    if (sceneParts.length === 0) return;
    const project = toProjectData();
    const thumb = await renderModelThumbnailAsync(
      `custom:${project.id}:${Date.now()}`,
      project.scene.parts
    ).catch(() => undefined);
    const { entry, overlapCount, project: savedProject } = saveModelToLibrary(project, thumb, {
      folder: targetFolder,
      subfolder: targetSubfolder,
      saveAsNew,
    });
    if (savedProject.id !== projectId) {
      useStudioStore.setState({ projectId: savedProject.id });
    }
    markSaved();
    setExpandedModelFolders((prev) => {
      const next = new Set(prev);
      next.add(entry.folder);
      return next;
    });
    if (entry.subfolder) {
      const subKey = `${entry.folder}::${entry.subfolder}`;
      setCollapsedModelSubfolders((prev) => {
        const next = new Set(prev);
        next.delete(subKey);
        return next;
      });
    }
    setModels(getModelLibraryEntries());
    const actionLabel = saveAsNew
      ? `Salvat ca nou "${entry.name}"`
      : activeModelEntry
        ? `Suprascris "${entry.name}"`
        : `Salvat "${entry.name}"`;
    setSaveNotice(
      overlapCount === 0
        ? `${actionLabel} (0 coliziuni)`
        : `${actionLabel} (${overlapCount} suprapuneri detectate)`
    );
    setTimeout(() => setSaveNotice(null), 4000);
  };

  const handleLoadModel = async (entry: ModelLibraryEntry) => {
    if (loadingModelId) return;
    setLoadingModelId(entry.id);
    setModelLoadingProgress({ name: entry.name, loaded: 0, total: 1 });
    if (isDrawer) {
      setLeftSidebarOpen(false);
    }
    await new Promise((r) => setTimeout(r, 16));
    try {
      const project = await resolveModelProject(entry);
      await loadModelWithProgress(project);
    } catch (err) {
      setModelLoadingProgress(null);
      alert(err instanceof Error ? err.message : 'Eroare la încărcarea modelului.');
    } finally {
      setLoadingModelId(null);
    }
  };

  const handleDeleteModel = (id: string) => {
    deleteModelFromLibrary(id);
    setModels(getModelLibraryEntries());
  };

  const filteredModels = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return models;
    return models.filter((m) =>
      `${m.name} ${m.category} ${m.folder} ${m.subfolder ?? ''} ${m.description}`
        .toLowerCase()
        .includes(q)
    );
  }, [models, search]);

  const modelFoldersTree = useMemo(() => {
    const folders = new Map<string, Map<string, ModelLibraryEntry[]>>();
    if (!search.trim()) {
      folders.set('Proiectele Mele', new Map<string, ModelLibraryEntry[]>());
    }
    for (const m of filteredModels) {
      const folderName = m.folder || 'Proiectele Mele';
      const subName = m.subfolder || 'Generale';
      let subMap = folders.get(folderName);
      if (!subMap) {
        subMap = new Map<string, ModelLibraryEntry[]>();
        folders.set(folderName, subMap);
      }
      const list = subMap.get(subName);
      if (list) list.push(m);
      else subMap.set(subName, [m]);
    }
    const entries = Array.from(folders.entries());
    entries.sort(([a], [b]) => {
      if (a === 'Proiectele Mele' && b !== 'Proiectele Mele') return -1;
      if (b === 'Proiectele Mele' && a !== 'Proiectele Mele') return 1;
      return 0;
    });
    return entries.map(([folder, subMap]) => ({
      folder,
      subfolders: Array.from(subMap.entries()).map(([subfolder, list]) => ({
        subfolder,
        entries: list,
      })),
      totalCount: Array.from(subMap.values()).reduce((sum, list) => sum + list.length, 0),
    }));
  }, [filteredModels, search]);

  const availableModelFolders = useMemo(
    () => Array.from(new Set(['Proiectele Mele', ...models.map((m) => m.folder).filter(Boolean)])),
    [models]
  );
  const availableModelSubfolders = useMemo(() => {
    const folderSubs = models
      .filter((m) => m.folder === targetFolder)
      .map((m) => m.subfolder || 'Generale');
    if (targetFolder === 'Proiectele Mele') {
      return Array.from(new Set(['Generale', ...folderSubs]));
    }
    const base = Array.from(new Set(folderSubs));
    return base.includes('Generale') ? base : [...base, 'Generale'];
  }, [models, targetFolder]);

  const isFiltering =
    search.trim().length > 0 || lengthFilter !== 'ALL' || holesFilter !== 'ALL' || tab !== 'all';

  useEffect(() => {
    return subscribeAllLDrawPartsUpdated(() => {
      setAllPartsVersion((v) => v + 1);
      if (tab === 'all' && search.trim().length >= 2) {
        void loadAllLDrawPartsIndex().then(() => setAllPartsVersion((v) => v + 1));
      }
    });
  }, [tab, search]);

  useEffect(() => {
    if (tab !== 'all' || search.trim().length < 2 || isAllLDrawPartsLoaded()) return;
    let cancelled = false;
    void loadAllLDrawPartsIndex().then(() => {
      if (!cancelled) setAllPartsVersion((v) => v + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [tab, search]);

  const indexedLowerIds = useMemo(() => {
    const set = new Set<string>();
    for (const p of PARTS_LIBRARY) {
      if (p.geometrySpec.kind === 'ldraw') set.add(p.geometrySpec.ldrawId.toLowerCase());
    }
    return set;
  }, []);

  const filteredParts = useMemo(() => {
    void allPartsVersion;
    const base = PARTS_LIBRARY.filter((p) => {
      if (p.geometrySpec.kind !== 'ldraw') return false;
      if (tab === 'favorites' && !favoritePartIds.includes(p.id)) return false;
      if (tab === 'scene' && !scenePartCounts.has(p.id)) return false;
      if (lengthFilter !== 'ALL' && p.lengthStuds !== Number(lengthFilter)) return false;
      if (holesFilter !== 'ALL' && p.holeCount !== Number(holesFilter)) return false;
      if (search.trim() && !matchesPartSearch(p, search)) return false;
      return true;
    });
    if (
      tab === 'all' &&
      search.trim().length >= 2 &&
      lengthFilter === 'ALL' &&
      holesFilter === 'ALL'
    ) {
      return [...base, ...searchExtendedLDrawParts(search, indexedLowerIds, 100)];
    }
    return base;
  }, [search, lengthFilter, holesFilter, tab, favoritePartIds, scenePartCounts, allPartsVersion, indexedLowerIds]);

  const groupedByCategory = useMemo(() => {
    const map = new Map<PartCategory, PartDefinition[]>();
    for (const cat of PART_CATEGORIES) {
      map.set(cat, []);
    }
    for (const part of filteredParts) {
      map.get(part.category)?.push(part);
    }
    return PART_CATEGORIES.map((cat) => {
      const rawParts = map.get(cat) ?? [];
      const byBase = new Map<string, PartDefinition[]>();
      for (const p of rawParts) {
        const key = getBaseLdrawId(p);
        const list = byBase.get(key);
        if (list) list.push(p);
        else byBase.set(key, [p]);
      }
      const groups: PartVariantGroup[] = [];
      for (const [baseKey, variants] of byBase) {
        const baseIdx = variants.findIndex(
          (v) => v.geometrySpec.kind === 'ldraw' && v.geometrySpec.ldrawId.toLowerCase() === baseKey
        );
        const ordered =
          baseIdx > 0
            ? [variants[baseIdx], ...variants.slice(0, baseIdx), ...variants.slice(baseIdx + 1)]
            : variants;
        groups.push({ base: ordered[0], variants: ordered });
      }
      groups.sort((a, b) => {
        if (a.base.lengthStuds !== b.base.lengthStuds) {
          return a.base.lengthStuds - b.base.lengthStuds;
        }
        if (a.base.holeCount !== b.base.holeCount) {
          return a.base.holeCount - b.base.holeCount;
        }
        return a.base.name.localeCompare(b.base.name, undefined, { numeric: true });
      });
      return {
        category: cat,
        parts: groups,
      };
    }).filter((g) => g.parts.length > 0);
  }, [filteredParts]);

  const representativeByCategory = useMemo(() => {
    const map = new Map<PartCategory, PartDefinition>();
    for (const cat of PART_CATEGORIES) {
      const first = PARTS_LIBRARY.find((p) => p.category === cat && p.geometrySpec.kind === 'ldraw');
      if (first) map.set(cat, first);
    }
    return map;
  }, []);

  const availableLengths = useMemo(
    () =>
      Array.from(new Set(PARTS_LIBRARY.map((p) => p.lengthStuds)))
        .filter((l) => l > 0 && l <= 24)
        .sort((a, b) => a - b),
    []
  );
  const availableHoles = useMemo(
    () =>
      Array.from(new Set(PARTS_LIBRARY.map((p) => p.holeCount)))
        .filter((h) => h <= 20)
        .sort((a, b) => a - b),
    []
  );

  const toggleCategory = (cat: PartCategory) => {
    setExpandedCats((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
  };

  return (
    <aside
      className={`${
        isDrawer ? 'w-full' : 'w-76 shrink-0'
      } bg-[#1e2228] border-r border-neutral-800 flex flex-col h-full`}
    >
      <div className="px-3 py-2.5 border-b border-neutral-800">
        <div className="flex items-center justify-between gap-2 mb-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-neutral-300 truncate">
            {tab === 'pdf' ? 'Construire din PDF' : 'Bibliotecă Piese'}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            {tab !== 'models' && tab !== 'pdf' && !isFiltering && (
              <button
                type="button"
                onClick={() =>
                  setExpandedCats((prev) =>
                    prev.size > 0 ? new Set() : new Set(groupedByCategory.map((g) => g.category))
                  )
                }
                className="text-[10px] text-neutral-400 hover:text-neutral-200 transition"
                title={expandedCats.size > 0 ? 'Restrânge toate categoriile' : 'Extinde toate categoriile'}
              >
                {expandedCats.size > 0 ? 'Restrânge' : 'Extinde'}
              </button>
            )}
            {tab !== 'pdf' && <span className="text-[11px] text-neutral-500">{filteredParts.length} piese</span>}
            <button
              type="button"
              onClick={() => setLeftSidebarOpen(false)}
              className="p-1 -mr-1 rounded text-neutral-400 hover:text-white hover:bg-neutral-800 transition"
              title="Ascunde panoul"
              data-testid="close-parts-sidebar-btn"
            >
              {isDrawer ? <X className="w-4 h-4" /> : <PanelLeftClose className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>

        {/* Search + Ctrl+K Quick Modal Trigger */}
        <div className={`flex items-center gap-1.5 ${tab === 'pdf' ? 'hidden' : ''}`}>
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Caută piesă, cod..."
              className="w-full bg-[#15181d] border border-neutral-700/70 rounded pl-8 pr-2 py-1.5 text-xs text-neutral-200 placeholder-neutral-500 focus:outline-none focus:border-blue-500"
            />
          </div>
          <button
            type="button"
            onClick={() => setPartSearchOpen(true)}
            className="shrink-0 px-2 py-1.5 rounded bg-[#15181d] hover:bg-neutral-800 border border-neutral-700/70 text-[10px] font-mono text-neutral-300 hover:text-white transition"
            title="Căutare vizuală mare (Ctrl+K)"
          >
            {isMobile ? <Search className="w-3.5 h-3.5" /> : 'Ctrl+K'}
          </button>
        </div>

        {/* Tabs */}
        <div className="grid grid-cols-5 gap-1 mt-2">
          <button
            onClick={() => setTab('all')}
            className={`flex items-center justify-center gap-1 py-1 rounded text-[11px] font-medium transition ${
              tab === 'all'
                ? 'bg-blue-600/20 text-blue-400 border border-blue-500/40'
                : 'bg-[#15181d] text-neutral-400 hover:text-neutral-200'
            }`}
          >
            <Layers className="w-3 h-3" /> Piese
          </button>
          <button
            onClick={() => setTab('favorites')}
            className={`flex items-center justify-center gap-1 py-1 rounded text-[11px] font-medium transition ${
              tab === 'favorites'
                ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                : 'bg-[#15181d] text-neutral-400 hover:text-neutral-200'
            }`}
          >
            <Star className="w-3 h-3" /> Fav
          </button>
          <button
            onClick={() => setTab('scene')}
            className={`flex items-center justify-center gap-1 py-1 rounded text-[11px] font-medium transition ${
              tab === 'scene'
                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                : 'bg-[#15181d] text-neutral-400 hover:text-neutral-200'
            }`}
            title="Piesele folosite în documentul curent"
          >
            <Boxes className="w-3 h-3" /> Doc
          </button>
          <button
            onClick={() => {
              setModels(getModelLibraryEntries());
              setTab('models');
            }}
            className={`flex items-center justify-center gap-1 py-1 rounded text-[11px] font-medium transition ${
              tab === 'models'
                ? 'bg-purple-500/20 text-purple-300 border border-purple-500/40'
                : 'bg-[#15181d] text-neutral-400 hover:text-neutral-200'
            }`}
          >
            <Boxes className="w-3 h-3" /> Modele
          </button>
          <button
            onClick={() => setTab('pdf')}
            className={`flex items-center justify-center gap-1 py-1 rounded text-[11px] font-medium transition ${
              tab === 'pdf'
                ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                : 'bg-[#15181d] text-neutral-400 hover:text-neutral-200'
            }`}
            title="Construire din manual PDF (asistat)"
          >
            <FileText className="w-3 h-3" /> PDF
          </button>
        </div>

        {/* Numeric Filters (parts tabs only) */}
        {tab !== 'models' && tab !== 'pdf' && (
          <div className="grid grid-cols-2 gap-1.5 mt-2">
          <select
            value={lengthFilter}
            onChange={(e) => setLengthFilter(e.target.value)}
            className="bg-[#15181d] border border-neutral-700/70 rounded px-2 py-1 text-[11px] text-neutral-300 focus:outline-none focus:border-blue-500"
          >
            <option value="ALL">Lungime: Toate</option>
            {availableLengths.map((l) => (
              <option key={l} value={l}>
                {l}M
              </option>
            ))}
          </select>

          <select
            value={holesFilter}
            onChange={(e) => setHolesFilter(e.target.value)}
            className="bg-[#15181d] border border-neutral-700/70 rounded px-2 py-1 text-[11px] text-neutral-300 focus:outline-none focus:border-blue-500"
          >
            <option value="ALL">Găuri: Toate</option>
            {availableHoles.map((h) => (
              <option key={h} value={h}>
                {h} găuri
              </option>
            ))}
          </select>
        </div>
        )}
      </div>

      {tab === 'pdf' ? (
        <PdfBuildPanel />
      ) : tab === 'models' ? (
        <div className="flex-1 overflow-y-auto p-2.5 space-y-2.5">
          {/* Save & folder placement controls */}
          <div className="rounded-lg bg-[#15181d] border border-neutral-800 p-2 space-y-1.5">
            <div className="grid grid-cols-2 gap-1.5">
              <div>
                <label className="block text-[9px] uppercase tracking-wider text-neutral-500 mb-0.5">
                  Folder
                </label>
                <EditableDropdown
                  ariaLabel="Folder"
                  value={targetFolder}
                  onChange={setTargetFolder}
                  onSelectOption={(folder) => {
                    const subs = Array.from(
                      new Set(
                        models
                          .filter((m) => m.folder === folder)
                          .map((m) => m.subfolder || 'Generale')
                      )
                    );
                    if (subs.length > 0 && !subs.includes(targetSubfolder)) {
                      setTargetSubfolder(subs[0]);
                    } else if (subs.length === 0) {
                      setTargetSubfolder('Generale');
                    }
                  }}
                  options={availableModelFolders}
                  placeholder="Proiectele Mele"
                />
              </div>
              <div>
                <label className="block text-[9px] uppercase tracking-wider text-neutral-500 mb-0.5">
                  Subfolder
                </label>
                <EditableDropdown
                  ariaLabel="Subfolder"
                  value={targetSubfolder}
                  onChange={setTargetSubfolder}
                  options={availableModelSubfolders}
                  placeholder="Generale"
                  menuAlign="right"
                />
              </div>
            </div>

            <div className="flex gap-1.5">
              <button
                type="button"
                disabled={sceneParts.length === 0}
                onClick={() => handleSaveCurrentModel(false)}
                className="flex-1 min-w-0 py-1.5 px-2.5 rounded bg-purple-600 hover:bg-purple-500 disabled:opacity-40 disabled:cursor-not-allowed text-xs font-medium text-white flex items-center justify-center gap-1.5 transition"
                title={
                  activeModelEntry
                    ? `Suprascrie modelul deschis (${activeModelEntry.name})`
                    : 'Verifică coliziunile la salvare și salvează modelul curent în librăria locală'
                }
              >
                <Save className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">
                  {activeModelEntry ? `Suprascrie „${activeModelEntry.name}”` : 'Salvează modelul curent'}
                </span>
              </button>
              {activeModelEntry && (
                <button
                  type="button"
                  disabled={sceneParts.length === 0}
                  onClick={() => handleSaveCurrentModel(true)}
                  className="shrink-0 py-1.5 px-2 rounded bg-neutral-700 hover:bg-neutral-600 disabled:opacity-40 disabled:cursor-not-allowed text-[11px] font-medium text-neutral-100 flex items-center gap-1 transition"
                  title="Salvează o copie nouă separată în folderul ales"
                >
                  <Plus className="w-3 h-3" /> Nou
                </button>
              )}
            </div>
          </div>

          {saveNotice && (
            <div className="rounded px-2.5 py-1.5 text-[11px] bg-emerald-950/60 border border-emerald-500/40 text-emerald-200">
              {saveNotice}
            </div>
          )}

          {modelFoldersTree.length === 0 ? (
            <div className="text-center text-[11px] text-neutral-500 py-6">
              Niciun model găsit pentru filtrul curent.
            </div>
          ) : (
            <div className="space-y-2">
              {modelFoldersTree.map(({ folder, subfolders, totalCount }) => {
                const isSearching = search.trim().length > 0;
                const folderOpen = isSearching || expandedModelFolders.has(folder);
                return (
                  <div
                    key={folder}
                    className="rounded-lg border border-neutral-800 bg-[#171a20] overflow-hidden"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedModelFolders((prev) => {
                          const next = new Set(prev);
                          if (next.has(folder)) next.delete(folder);
                          else next.add(folder);
                          return next;
                        })
                      }
                      className="w-full px-2.5 py-1.5 flex items-center justify-between bg-[#1b1f26] hover:bg-[#222730] transition text-left"
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        {folderOpen ? (
                          <ChevronDown className="w-3 h-3 text-neutral-500 shrink-0" />
                        ) : (
                          <ChevronRight className="w-3 h-3 text-neutral-500 shrink-0" />
                        )}
                        {folderOpen ? (
                          <FolderOpen className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                        ) : (
                          <Folder className="w-3.5 h-3.5 text-amber-400/80 shrink-0" />
                        )}
                        <span className="text-[11px] font-semibold text-neutral-200 truncate">
                          {folder}
                        </span>
                      </span>
                      <span className="text-[10px] text-neutral-400 tabular-nums shrink-0 ml-1">
                        {totalCount}
                      </span>
                    </button>

                    {folderOpen && (
                      <div className="p-1.5 space-y-1.5">
                        {subfolders.length === 0 ? (
                          <div className="text-[10px] text-neutral-500 px-2 py-1.5">
                            Niciun model salvat încă.
                          </div>
                        ) : (
                          subfolders.map(({ subfolder, entries }) => {
                          const subKey = `${folder}::${subfolder}`;
                          const subOpen = isSearching || !collapsedModelSubfolders.has(subKey);
                          return (
                            <div key={subKey} className="space-y-1">
                              <button
                                type="button"
                                onClick={() =>
                                  setCollapsedModelSubfolders((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(subKey)) next.delete(subKey);
                                    else next.add(subKey);
                                    return next;
                                  })
                                }
                                className="w-full px-1.5 py-1 flex items-center justify-between rounded hover:bg-[#21262e] transition text-left"
                              >
                                <span className="flex items-center gap-1 min-w-0">
                                  {subOpen ? (
                                    <ChevronDown className="w-3 h-3 text-neutral-500 shrink-0" />
                                  ) : (
                                    <ChevronRight className="w-3 h-3 text-neutral-500 shrink-0" />
                                  )}
                                  <span className="text-[10px] font-medium text-neutral-400 truncate">
                                    {subfolder}
                                  </span>
                                </span>
                                <span className="text-[10px] text-neutral-500 tabular-nums">
                                  {entries.length}
                                </span>
                              </button>

                              {subOpen && (
                                <div className="space-y-1.5 pl-1.5">
                                  {entries.map((entry) => {
                                    const isActive = entry.id === projectId;
                                    return (
                                      <div
                                        key={entry.id}
                                        onClick={() => handleLoadModel(entry)}
                                        className={`group rounded-lg p-2 flex gap-2.5 cursor-pointer transition border ${
                                          isActive
                                            ? 'bg-[#1a1f29] border-purple-500/80 ring-1 ring-purple-500/30'
                                            : 'bg-[#15181d] hover:bg-[#1a1f27] border-neutral-800 hover:border-purple-500/50'
                                        }`}
                                      >
                                        <ModelThumbnailImg entry={entry} />
                                        <div className="min-w-0 flex-1 flex flex-col justify-between">
                                          <div>
                                            <div className="flex items-start justify-between gap-1">
                                              <span className="text-xs font-semibold text-neutral-100 truncate">
                                                {entry.name}
                                              </span>
                                              <div className="flex items-center gap-1 shrink-0">
                                                {isActive && (
                                                  <span className="text-[9px] px-1 py-0.5 rounded bg-purple-600/30 text-purple-200 border border-purple-500/40">
                                                    Deschis
                                                  </span>
                                                )}
                                                {entry.modifiedBuiltIn ? (
                                                  <button
                                                    type="button"
                                                    onClick={(e) => {
                                                      e.stopPropagation();
                                                      handleDeleteModel(entry.id);
                                                    }}
                                                    className="text-amber-400 hover:text-amber-300 p-0.5"
                                                    title="Resetează la varianta originală"
                                                  >
                                                    <RotateCcw className="w-3 h-3" />
                                                  </button>
                                                ) : (
                                                  !entry.builtIn && (
                                                    <button
                                                      type="button"
                                                      onClick={(e) => {
                                                        e.stopPropagation();
                                                        handleDeleteModel(entry.id);
                                                      }}
                                                      className="text-neutral-500 hover:text-red-400 p-0.5"
                                                      title="Șterge model"
                                                    >
                                                      <Trash2 className="w-3 h-3" />
                                                    </button>
                                                  )
                                                )}
                                              </div>
                                            </div>
                                            <p className="text-[10px] text-neutral-400 line-clamp-2 mt-0.5">
                                              {entry.description}
                                            </p>
                                          </div>
                                          <div className="flex items-center justify-between text-[10px] mt-1">
                                            <span className="text-amber-300 font-medium">
                                              {entry.partCount} piese
                                            </span>
                                            {entry.validatedClean ? (
                                              <span className="inline-flex items-center gap-0.5 text-emerald-400">
                                                <CheckCircle2 className="w-3 h-3" /> Validat
                                              </span>
                                            ) : entry.omr && entry.overlapCount === 0 ? (
                                              <span
                                                className="inline-flex items-center gap-0.5 text-sky-300/80"
                                                title={`${entry.omr.theme} · ${entry.omr.modelType}`}
                                              >
                                                OMR{entry.omr.year ? ` · ${entry.omr.year}` : ''}
                                              </span>
                                            ) : (
                                              <span className="inline-flex items-center gap-0.5 text-amber-400">
                                                <AlertTriangle className="w-3 h-3" /> {entry.overlapCount} suprap.
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
      /* Category Accordion List */
      <div className="flex-1 overflow-y-auto divide-y divide-neutral-800/80">
        {groupedByCategory.map(({ category, parts }) => {
          const isOpen = isFiltering || expandedCats.has(category);
          const repPart = representativeByCategory.get(category);
          const limit = expandedLimits[category] ?? PAGE_SIZE;
          const visibleParts = parts.slice(0, limit);

          return (
            <div key={category} className="bg-[#1e2228]">
              {/* Accordion Header */}
              <button
                type="button"
                onClick={() => toggleCategory(category)}
                className="w-full px-2.5 py-2 flex items-center justify-between hover:bg-[#252a32] transition text-left"
              >
                <div className="flex items-center gap-2 min-w-0">
                  {isOpen ? (
                    <ChevronDown className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
                  )}
                  {repPart && (
                    <div className="w-7 h-7 rounded bg-[#111317] border border-neutral-800 flex items-center justify-center shrink-0 overflow-hidden">
                      <PartThumbnailImg part={repPart} className="w-6 h-6" />
                    </div>
                  )}
                  <span className="text-xs font-medium text-neutral-200 truncate">{category}</span>
                </div>
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#15181d] text-neutral-400 shrink-0">
                  {parts.length}
                </span>
              </button>

              {/* Accordion Body */}
              {isOpen && (
                <div className="px-2.5 pb-2.5 pt-1 bg-[#191c22]">
                  <div className="grid grid-cols-2 gap-2">
                    {visibleParts.map(({ base: part, variants }) => {
                      const isFav = favoritePartIds.includes(part.id);
                      const hasVariants = variants.length > 1;
                      const isExpanded = expandedVariantId === part.id;
                      return (
                        <React.Fragment key={part.id}>
                          <div
                            onClick={() => addPart(part.id)}
                            onMouseEnter={(e) => {
                              if (isCoarsePointer || isDrawer) return;
                              cancelHidePreview();
                              const rect = e.currentTarget.getBoundingClientRect();
                              setHoverPreview({
                                part,
                                variants,
                                top: Math.min(rect.top, window.innerHeight - (hasVariants ? 380 : 290)),
                              });
                            }}
                            onMouseLeave={scheduleHidePreview}
                            title={`Adaugă ${part.name} în scenă`}
                            className="group relative bg-[#15181d] hover:bg-[#242933] border border-neutral-800 hover:border-blue-500/60 rounded-md p-2 cursor-pointer transition flex flex-col"
                          >
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleFavoritePart(part.id);
                              }}
                              className={`absolute top-1.5 right-1.5 z-10 p-1 rounded transition ${
                                isFav
                                  ? 'text-amber-400'
                                  : 'text-neutral-600 opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 hover:text-neutral-300'
                              }`}
                              title="Favorite"
                            >
                              <Star className="w-3 h-3" fill={isFav ? 'currentColor' : 'none'} />
                            </button>

                            <div className="aspect-square w-full flex items-center justify-center bg-[#111317] rounded mb-1.5 overflow-hidden">
                              <PartThumbnailImg part={part} className="w-20 h-20" />
                            </div>

                            <div
                              className="text-[11px] font-medium text-neutral-200 leading-tight line-clamp-2"
                              title={part.name}
                            >
                              {part.name}
                            </div>
                            <div className="flex items-center justify-between mt-1 text-[10px] text-neutral-500 gap-1">
                              <span className="flex items-center gap-1">
                                <span>{part.lengthStuds}M</span>
                                {scenePartCounts.get(part.id) ? (
                                  <span
                                    className="px-1 rounded bg-emerald-500/15 text-emerald-300 font-mono text-[9px]"
                                    title="Număr de bucăți în documentul curent"
                                  >
                                    ×{scenePartCounts.get(part.id)}
                                  </span>
                                ) : null}
                              </span>
                              {hasVariants ? (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setExpandedVariantId(isExpanded ? null : part.id);
                                  }}
                                  className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-medium transition ${
                                    isExpanded
                                      ? 'bg-blue-600 text-white'
                                      : 'bg-amber-500/15 text-amber-300 hover:bg-amber-500/30'
                                  }`}
                                  title="Vezi variantele cu stickere / printuri"
                                  data-testid={`variants-badge-${part.id}`}
                                >
                                  +{variants.length - 1} stickere
                                  {isExpanded ? (
                                    <ChevronDown className="w-2.5 h-2.5" />
                                  ) : (
                                    <ChevronRight className="w-2.5 h-2.5" />
                                  )}
                                </button>
                              ) : (
                                <span className="inline-flex items-center gap-0.5 text-blue-400 opacity-0 group-hover:opacity-100 transition">
                                  <Plus className="w-2.5 h-2.5" /> Adaugă
                                </span>
                              )}
                            </div>
                          </div>

                          {hasVariants && isExpanded && (
                            <div
                              className="col-span-2 rounded-md bg-[#111317] border border-amber-500/30 p-2 space-y-1.5"
                              data-testid={`variants-drawer-${part.id}`}
                            >
                              <div className="text-[10px] font-medium text-amber-300">
                                Variante & Stickere ({variants.length})
                              </div>
                              <div className="grid grid-cols-2 gap-1.5 max-h-60 overflow-y-auto">
                                {variants.map((v) => (
                                  <button
                                    key={v.id}
                                    type="button"
                                    onClick={() => addPart(v.id)}
                                    className="flex flex-col items-center text-left p-1.5 rounded bg-[#181b20] hover:bg-[#242933] border border-neutral-800 hover:border-blue-500/60 transition"
                                    title={v.name}
                                  >
                                    <div className="w-full aspect-square bg-[#0e1014] rounded flex items-center justify-center mb-1 overflow-hidden">
                                      <PartThumbnailImg part={v} className="w-16 h-16" />
                                    </div>
                                    <div className="w-full text-[10px] text-neutral-200 leading-tight line-clamp-2">
                                      {v.name}
                                    </div>
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </div>

                  {parts.length > limit && (
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedLimits((prev) => ({
                          ...prev,
                          [category]: limit + 40,
                        }))
                      }
                      className="w-full mt-2 py-1.5 rounded bg-[#15181d] hover:bg-[#252a32] border border-neutral-800 text-[11px] text-blue-400 font-medium transition"
                    >
                      Încarcă mai multe ({parts.length - limit} rămase)
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {groupedByCategory.length === 0 && (
          <div className="py-10 text-center text-xs text-neutral-500">
            Nicio piesă nu corespunde filtrelor.
          </div>
        )}
      </div>
      )}

      {/* Large Hover Preview Popover */}
      {!isCoarsePointer && !isDrawer && hoverPreview && (
        <div
          style={{ top: Math.max(56, hoverPreview.top) }}
          onMouseEnter={cancelHidePreview}
          onMouseLeave={scheduleHidePreview}
          className={`fixed left-[312px] z-40 ${
            hoverPreview.variants.length > 1 ? 'w-72 pointer-events-auto' : 'w-60 pointer-events-none'
          } bg-[#181b20]/95 backdrop-blur-md border border-neutral-700 rounded-lg shadow-2xl p-3`}
        >
          <div className="w-full aspect-square bg-[#111317] rounded-md border border-neutral-800 flex items-center justify-center mb-2.5 overflow-hidden">
            <PartThumbnailImg part={hoverPreview.part} className="w-52 h-52" />
          </div>
          <div className="text-xs font-semibold text-neutral-100 leading-snug">
            {hoverPreview.part.name}
          </div>
          <div className="text-[11px] text-neutral-400 mt-1">
            {hoverPreview.part.category} • {hoverPreview.part.lengthStuds}M
            {hoverPreview.part.holeCount > 0 ? ` • ${hoverPreview.part.holeCount} găuri` : ''}
          </div>
          {hoverPreview.variants.length > 1 && (
            <div className="mt-2.5 pt-2 border-t border-neutral-800">
              <div className="text-[10px] font-medium text-amber-300 mb-1.5">
                Variante & Stickere ({hoverPreview.variants.length}) — click pentru a adăuga:
              </div>
              <div className="grid grid-cols-3 gap-1.5 max-h-40 overflow-y-auto">
                {hoverPreview.variants.map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    onClick={() => addPart(v.id)}
                    className="p-1 rounded bg-[#111317] hover:bg-[#242933] border border-neutral-800 hover:border-blue-500/60 flex flex-col items-center transition"
                    title={v.name}
                  >
                    <PartThumbnailImg part={v} className="w-14 h-14" />
                    <span className="text-[9px] text-neutral-300 truncate w-full text-center mt-0.5">
                      {v.geometrySpec.kind === 'ldraw' ? v.geometrySpec.ldrawId : v.id}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </aside>
  );
};
