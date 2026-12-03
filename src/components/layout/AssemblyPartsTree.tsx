import React, { useMemo, useState } from 'react';
import { Box, ChevronDown, ChevronRight, Layers } from 'lucide-react';
import { getPartDefinition } from '../../parts/library';
import { useStudioStore } from '../../store/useStudioStore';

/**
 * The parts of one mechanism as a virtual group: same-type parts are folded
 * into one row ("Gear 24 Tooth ×6") that opens to the single parts.
 * Clicking a row selects it in the scene.
 */
export const AssemblyPartsTree: React.FC<{ partIds: string[]; indent?: number }> = ({
  partIds,
  indent = 0,
}) => {
  const parts = useStudioStore((s) => s.parts);
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const selectPart = useStudioStore((s) => s.selectPart);
  const setSelectedIds = useStudioStore((s) => s.setSelectedIds);
  const [open, setOpen] = useState<Record<string, boolean>>({});

  const typeGroups = useMemo(() => {
    const partMap = new Map(parts.map((p) => [p.id, p]));
    const byType = new Map<string, { label: string; ids: string[] }>();
    for (const id of partIds) {
      const p = partMap.get(id);
      if (!p) continue;
      const label = getPartDefinition(p.partId)?.name ?? p.name;
      const entry = byType.get(p.partId) ?? { label, ids: [] };
      entry.ids.push(id);
      byType.set(p.partId, entry);
    }
    return Array.from(byType.entries())
      .map(([key, v]) => ({ key, ...v }))
      .sort((a, b) => b.ids.length - a.ids.length || a.label.localeCompare(b.label));
  }, [parts, partIds]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const nameOf = useMemo(() => {
    const m = new Map(parts.map((p) => [p.id, p.name]));
    return (id: string) => m.get(id) ?? id;
  }, [parts]);

  const rowClass = (selected: boolean) =>
    `flex items-center gap-1.5 w-full min-w-0 pr-1.5 py-0.5 rounded text-[11px] text-left transition ${
      selected ? 'bg-blue-600/25 text-blue-200' : 'text-neutral-300 hover:bg-[#242933]'
    }`;

  const partRow = (id: string, depth: number) => (
    <button
      key={id}
      type="button"
      style={{ paddingLeft: `${indent + depth * 12 + 6}px` }}
      onClick={(e) => selectPart(id, e.shiftKey || e.ctrlKey, true)}
      className={rowClass(selectedSet.has(id))}
      title="Selectează piesa"
    >
      <Box className="w-3 h-3 text-neutral-500 shrink-0" />
      <span className="truncate">{nameOf(id)}</span>
    </button>
  );

  return (
    <div className="space-y-px">
      {typeGroups.map((g) => {
        if (g.ids.length === 1) return partRow(g.ids[0], 0);
        const isOpen = Boolean(open[g.key]);
        const anySelected = g.ids.some((id) => selectedSet.has(id));
        return (
          <div key={g.key}>
            <div className={rowClass(anySelected)}>
              <button
                type="button"
                style={{ marginLeft: `${indent + 2}px` }}
                onClick={() => setOpen((prev) => ({ ...prev, [g.key]: !prev[g.key] }))}
                className="p-0.5 rounded hover:bg-neutral-700 text-neutral-400 shrink-0"
                title={isOpen ? 'Restrânge' : 'Extinde'}
              >
                {isOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              </button>
              <button
                type="button"
                onClick={(e) => setSelectedIds(g.ids, e.shiftKey || e.ctrlKey)}
                className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
                title="Selectează toate piesele de acest tip din mecanism"
              >
                <Layers className="w-3 h-3 text-sky-400 shrink-0" />
                <span className="truncate">{g.label}</span>
                <span className="ml-auto shrink-0 text-[10px] text-neutral-500">×{g.ids.length}</span>
              </button>
            </div>
            {isOpen && g.ids.map((id) => partRow(id, 1))}
          </div>
        );
      })}
    </div>
  );
};
