import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Search, Star, X } from 'lucide-react';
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
import { useStudioStore } from '../../store/useStudioStore';
import { PartThumbnailImg } from './PartsSidebar';

const MAX_RESULTS = 150;

function isStickerOrPatternVariant(part: PartDefinition): boolean {
  if (part.geometrySpec.kind !== 'ldraw') return false;
  return /[dp]\d+$/i.test(part.geometrySpec.ldrawId) || /\bsticker\b/i.test(part.name);
}

export const PartSearchModal: React.FC = () => {
  const open = useStudioStore((s) => s.partSearchOpen);
  const setOpen = useStudioStore((s) => s.setPartSearchOpen);
  const addPart = useStudioStore((s) => s.addPart);
  const favoritePartIds = useStudioStore((s) => s.favoritePartIds);
  const toggleFavoritePart = useStudioStore((s) => s.toggleFavoritePart);

  const [query, setQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<'ALL' | PartCategory>('ALL');
  const [allPartsVersion, setAllPartsVersion] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return subscribeAllLDrawPartsUpdated(() => {
      setAllPartsVersion((v) => v + 1);
      if (open && query.trim().length >= 2) {
        void loadAllLDrawPartsIndex().then(() => setAllPartsVersion((v) => v + 1));
      }
    });
  }, [open, query]);

  useEffect(() => {
    if (!open || query.trim().length < 2 || isAllLDrawPartsLoaded()) return;
    let cancelled = false;
    void loadAllLDrawPartsIndex().then(() => {
      if (!cancelled) setAllPartsVersion((v) => v + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [open, query]);

  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 20);
    return () => window.clearTimeout(t);
  }, [open]);

  const ldrawParts = useMemo(
    () => PARTS_LIBRARY.filter((p) => p.geometrySpec.kind === 'ldraw'),
    []
  );

  const availableCategories = useMemo(() => {
    const counts = new Map<PartCategory, number>();
    for (const p of ldrawParts) {
      counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
    }
    return PART_CATEGORIES.filter((c) => (counts.get(c) ?? 0) > 0).map((c) => ({
      category: c,
      count: counts.get(c) ?? 0,
    }));
  }, [ldrawParts]);

  const indexedLowerIds = useMemo(() => {
    const set = new Set<string>();
    for (const p of ldrawParts) {
      if (p.geometrySpec.kind === 'ldraw') set.add(p.geometrySpec.ldrawId.toLowerCase());
    }
    return set;
  }, [ldrawParts]);

  const matches = useMemo<PartDefinition[]>(() => {
    void allPartsVersion;
    const filtered = ldrawParts.filter((p) => {
      if (selectedCategory !== 'ALL' && p.category !== selectedCategory) return false;
      return matchesPartSearch(p, query);
    });
    const sorted = filtered.sort((a, b) => {
      const aVar = isStickerOrPatternVariant(a) ? 1 : 0;
      const bVar = isStickerOrPatternVariant(b) ? 1 : 0;
      if (aVar !== bVar) return aVar - bVar;
      if (a.lengthStuds !== b.lengthStuds) return a.lengthStuds - b.lengthStuds;
      if (a.holeCount !== b.holeCount) return a.holeCount - b.holeCount;
      return a.name.localeCompare(b.name, undefined, { numeric: true });
    });
    if (selectedCategory === 'ALL' && query.trim().length >= 2) {
      return [...sorted, ...searchExtendedLDrawParts(query, indexedLowerIds, 100)];
    }
    return sorted;
  }, [ldrawParts, query, selectedCategory, allPartsVersion, indexedLowerIds]);

  if (!open) return null;

  const visibleMatches = matches.slice(0, MAX_RESULTS);

  const handleSelectPart = (partId: string, keepOpen: boolean) => {
    addPart(partId);
    if (!keepOpen) setOpen(false);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/70 backdrop-blur-xs pt-3 sm:pt-12 px-2.5 sm:px-4"
      onClick={() => setOpen(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-5xl max-h-[90dvh] sm:max-h-[82vh] bg-[#1e2228] border border-neutral-700/80 rounded-xl shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            setOpen(false);
          }
        }}
      >
        {/* Search Header */}
        <div className="p-3.5 border-b border-neutral-800 flex items-center gap-3 bg-[#181b20]">
          <Search className="w-5 h-5 text-blue-400 shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && visibleMatches.length > 0) {
                e.preventDefault();
                handleSelectPart(visibleMatches[0].id, e.shiftKey);
              }
            }}
            placeholder="Caută rapid piesa după nume, dimensiune (ex: 5 7, 3M), cod LDraw (ex: 64179, 2780)..."
            className="flex-1 bg-transparent text-sm text-neutral-100 placeholder-neutral-500 focus:outline-none"
          />
          <span className="text-[11px] text-neutral-500 shrink-0 hidden sm:inline">
            {matches.length} rezultate • Shift+Click adaugă multiplu
          </span>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="p-1 rounded text-neutral-400 hover:text-white hover:bg-neutral-800 transition"
            title="Închide (Esc)"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Category Filter Chips */}
        <div className="px-3.5 py-2 border-b border-neutral-800 bg-[#191c22] flex items-center gap-1.5 overflow-x-auto shrink-0">
          <button
            type="button"
            onClick={() => setSelectedCategory('ALL')}
            className={`px-2.5 py-1 rounded-full text-[11px] font-medium whitespace-nowrap transition ${
              selectedCategory === 'ALL'
                ? 'bg-blue-600 text-white'
                : 'bg-[#15181d] text-neutral-400 hover:text-neutral-200 border border-neutral-800'
            }`}
          >
            Toate ({ldrawParts.length})
          </button>
          {availableCategories.map(({ category, count }) => (
            <button
              key={category}
              type="button"
              onClick={() => setSelectedCategory(category)}
              className={`px-2.5 py-1 rounded-full text-[11px] font-medium whitespace-nowrap transition ${
                selectedCategory === category
                  ? 'bg-blue-600 text-white'
                  : 'bg-[#15181d] text-neutral-400 hover:text-neutral-200 border border-neutral-800'
              }`}
            >
              {category} ({count})
            </button>
          ))}
        </div>

        {/* Large Visual Results Grid */}
        <div className="flex-1 overflow-y-auto p-3.5">
          {visibleMatches.length === 0 ? (
            <div className="py-16 text-center text-sm text-neutral-500">
              Nicio piesă găsită pentru „{query}”. Încearcă alt cuvânt cheie sau cod LDraw.
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
                {visibleMatches.map((part) => {
                  const isFav = favoritePartIds.includes(part.id);
                  return (
                    <div
                      key={part.id}
                      onClick={(e) => handleSelectPart(part.id, e.shiftKey)}
                      className="group relative bg-[#15181d] hover:bg-[#242933] border border-neutral-800 hover:border-blue-500/70 rounded-lg p-2.5 cursor-pointer transition flex flex-col"
                    >
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleFavoritePart(part.id);
                        }}
                        className={`absolute top-2 right-2 z-10 p-1 rounded transition ${
                          isFav
                            ? 'text-amber-400'
                            : 'text-neutral-600 opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 hover:text-neutral-300'
                        }`}
                        title="Favorite"
                      >
                        <Star className="w-3.5 h-3.5" fill={isFav ? 'currentColor' : 'none'} />
                      </button>

                      <div className="aspect-square w-full flex items-center justify-center bg-[#111317] rounded-md mb-2 overflow-hidden">
                        <PartThumbnailImg part={part} className="w-28 h-28" />
                      </div>

                      <div
                        className="text-xs font-medium text-neutral-100 leading-snug line-clamp-2"
                        title={part.name}
                      >
                        {part.name}
                      </div>
                      <div className="mt-auto pt-1.5 flex items-center justify-between gap-1 text-[10px]">
                        <span className="px-1.5 py-0.5 rounded bg-neutral-800/90 text-neutral-300 truncate">
                          {part.category}
                        </span>
                        <span className="text-neutral-500 font-mono shrink-0">
                          {part.lengthStuds}M
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>

              {matches.length > MAX_RESULTS && (
                <div className="mt-3 text-center text-xs text-neutral-500">
                  Afișate primele {MAX_RESULTS} din {matches.length} piese — adaugă un cuvânt în plus pentru a filtra mai precis.
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
