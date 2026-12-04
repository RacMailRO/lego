import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import {
  Lock,
  Unlock,
  Link2,
  Unlink,
  Box,
  FolderOpen,
  FolderPlus,
  ChevronRight,
  ChevronDown,
  Eye,
  EyeOff,
  Network,
  Pencil,
  Ungroup,
  PanelRightClose,
  X,
  SlidersHorizontal,
  ListTree,
  Cog,
  AlertTriangle,
  Copy,
  Check,
} from 'lucide-react';
import { LEGO_COLORS, TECHNIC_COLORS } from '../../core/constants';
import { getPartDefinition } from '../../parts/library';
import { useStudioStore } from '../../store/useStudioStore';
import type { GroupInstance, Quat, Vec3 } from '../../core/types';
import { MechanismMapPanel } from '../viewport/MechanismMapPanel';
import { ConnectAlignPanel } from '../viewport/ConnectAlignPanel';
import { ProblemsPanel } from './ProblemsPanel';
import { FlexPathInspector } from './FlexPathInspector';
import { AssemblyPartsTree } from './AssemblyPartsTree';

type InspectorTab = 'part' | 'tree' | 'mech' | 'problems';

export const InspectorPanel: React.FC<{ isDrawer?: boolean }> = ({ isDrawer = false }) => {
  const parts = useStudioStore((s) => s.parts);
  const groups = useStudioStore((s) => s.groups);
  const connections = useStudioStore((s) => s.connections);
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const hiddenPartIds = useStudioStore((s) => s.hiddenPartIds);
  const editorMode = useStudioStore((s) => s.editorMode);
  const activeTool = useStudioStore((s) => s.activeTool);
  const previewSession = useStudioStore((s) => s.previewSession);
  const problemsPanelOpen = useStudioStore((s) => s.problemsPanelOpen);
  const setRightSidebarOpen = useStudioStore((s) => s.setRightSidebarOpen);
  const setProblemsPanelOpen = useStudioStore((s) => s.setProblemsPanelOpen);
  const analysis = editorMode === 'preview' ? previewSession?.analysis ?? null : null;

  const selectPart = useStudioStore((s) => s.selectPart);
  const setPartTransform = useStudioStore((s) => s.setPartTransform);
  const moveSelectionDelta = useStudioStore((s) => s.moveSelectionDelta);
  const setSelectionColor = useStudioStore((s) => s.setSelectionColor);
  const toggleAxisLock = useStudioStore((s) => s.toggleAxisLock);
  const removeConnection = useStudioStore((s) => s.removeConnection);
  const activePivotConnectionId = useStudioStore((s) => s.activePivotConnectionId);
  const setActivePivotConnectionId = useStudioStore((s) => s.setActivePivotConnectionId);
  const groupSelection = useStudioStore((s) => s.groupSelection);
  const ungroupSelection = useStudioStore((s) => s.ungroupSelection);
  const selectGroup = useStudioStore((s) => s.selectGroup);
  const renameGroup = useStudioStore((s) => s.renameGroup);
  const setGroupParent = useStudioStore((s) => s.setGroupParent);
  const movePartsToGroup = useStudioStore((s) => s.movePartsToGroup);
  const autoGroupConnectedParts = useStudioStore((s) => s.autoGroupConnectedParts);
  const togglePartVisibility = useStudioStore((s) => s.togglePartVisibility);
  const hideSelectedParts = useStudioStore((s) => s.hideSelectedParts);
  const showAllParts = useStudioStore((s) => s.showAllParts);
  const toggleGroupVisibility = useStudioStore((s) => s.toggleGroupVisibility);

  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [hierarchySearch, setHierarchySearch] = useState('');
  const [showAllRootParts, setShowAllRootParts] = useState(false);
  const [showAllColors, setShowAllColors] = useState(false);
  const [colorSearch, setColorSearch] = useState('');
  const [colorGroup, setColorGroup] = useState<'ALL' | 'Solid' | 'Transparent' | 'Metal' | 'Rubber'>('ALL');
  const [tab, setTab] = useState<InspectorTab>(editorMode === 'preview' ? 'mech' : 'part');
  const [mechGroupsOpen, setMechGroupsOpen] = useState(false);
  const [openVirtualAssemblies, setOpenVirtualAssemblies] = useState<Record<string, boolean>>({});
  const [copiedPartId, setCopiedPartId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const treeScrollRef = useRef<HTMLDivElement>(null);

  // Entering the preview shows the mechanisms, going back to editing shows the part
  const [tabMode, setTabMode] = useState(editorMode);
  if (tabMode !== editorMode) {
    setTabMode(editorMode);
    setTab(editorMode === 'preview' ? 'mech' : 'part');
  }

  // The status-bar "problems" button opens its own tab; closing it returns to the previous one
  const activeTab: InspectorTab = problemsPanelOpen
    ? 'problems'
    : tab === 'mech' && !analysis
      ? 'tree'
      : tab;
  const openTab = (next: InspectorTab) => {
    if (next === 'problems') {
      setProblemsPanelOpen(true);
      return;
    }
    if (problemsPanelOpen) setProblemsPanelOpen(false);
    setTab(next);
  };

  // Keep the selected part in view in the hierarchy
  useEffect(() => {
    if (activeTab !== 'tree' || selectedIds.length === 0) return;
    const el = treeScrollRef.current?.querySelector<HTMLElement>(`[data-part-row="${CSS.escape(selectedIds[0])}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeTab, selectedIds]);

  const filteredLegoColors = useMemo(() => {
    const q = colorSearch.trim().toLowerCase();
    return LEGO_COLORS.filter((c) => {
      if (colorGroup === 'Solid' && c.group !== 'Solid') return false;
      if (colorGroup === 'Transparent' && c.group !== 'Transparent') return false;
      if (colorGroup === 'Metal' && c.group !== 'Metallic' && c.group !== 'Pearl' && c.group !== 'Chrome') return false;
      if (colorGroup === 'Rubber' && c.group !== 'Rubber') return false;
      if (!q) return true;
      return c.name.toLowerCase().includes(q) || String(c.code).includes(q);
    });
  }, [colorSearch, colorGroup]);

  const hiddenSet = useMemo(() => new Set(hiddenPartIds), [hiddenPartIds]);

  const selectedParts = useMemo(
    () => parts.filter((p) => selectedIds.includes(p.id)),
    [parts, selectedIds]
  );

  const primary = selectedParts[0] ?? null;
  const primaryDef = primary ? getPartDefinition(primary.partId) : null;
  const copiedName = Boolean(primary && copiedPartId === primary.id);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyPartName = async () => {
    if (!primary) return;
    const partId = primary.id;
    const text = primary.name;
    let copied = false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      // Fallback below
    }
    if (!copied && typeof document !== 'undefined') {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        copied = document.execCommand('copy');
      } finally {
        document.body.removeChild(textarea);
      }
    }
    if (copied) {
      setCopiedPartId(partId);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedPartId(null);
        copyTimerRef.current = null;
      }, 1500);
    }
  };

  const activeGroup = useMemo(() => {
    if (!primary?.groupId) return null;
    return groups.find((g) => g.id === primary.groupId) ?? null;
  }, [primary, groups]);

  const eulerDeg = useMemo(() => {
    if (!primary) return [0, 0, 0];
    const q = new THREE.Quaternion(...primary.quaternion);
    const e = new THREE.Euler().setFromQuaternion(q, 'XYZ');
    return [
      THREE.MathUtils.radToDeg(e.x),
      THREE.MathUtils.radToDeg(e.y),
      THREE.MathUtils.radToDeg(e.z),
    ];
  }, [primary]);

  const relatedConnections = useMemo(() => {
    if (selectedIds.length === 0) return [];
    const set = new Set(selectedIds);
    return connections.filter((c) => set.has(c.partAId) || set.has(c.partBId));
  }, [connections, selectedIds]);

  const handlePosChange = (axisIdx: 0 | 1 | 2, valStr: string) => {
    const val = parseFloat(valStr);
    if (Number.isNaN(val) || !primary) return;
    const delta: Vec3 = [0, 0, 0];
    delta[axisIdx] = val - primary.position[axisIdx];
    moveSelectionDelta(delta, true);
  };

  const handleRotChange = (axisIdx: 0 | 1 | 2, degStr: string) => {
    const deg = parseFloat(degStr);
    if (Number.isNaN(deg) || !primary) return;
    const nextDeg = [...eulerDeg];
    nextDeg[axisIdx] = deg;
    const e = new THREE.Euler(
      THREE.MathUtils.degToRad(nextDeg[0]),
      THREE.MathUtils.degToRad(nextDeg[1]),
      THREE.MathUtils.degToRad(nextDeg[2]),
      'XYZ'
    );
    const q = new THREE.Quaternion().setFromEuler(e);
    const quat: Quat = [q.x, q.y, q.z, q.w];
    setPartTransform(primary.id, primary.position, quat, true);
  };

  return (
    <aside
      className={`${
        isDrawer ? 'w-full' : 'w-72 shrink-0'
      } bg-[#1e2228] border-l border-neutral-800 flex flex-col h-full`}
    >
      <div className="flex items-stretch border-b border-neutral-800 bg-[#1b1f26]" role="tablist">
        {(
          [
            ['part', 'Piesă', SlidersHorizontal, selectedIds.length > 1 ? String(selectedIds.length) : null],
            ['tree', 'Ierarhie', ListTree, String(parts.length)],
            ...(analysis
              ? ([['mech', 'Mecanisme', Cog, String(analysis.assemblies.length)]] as const)
              : []),
            ['problems', 'Probleme', AlertTriangle, null],
          ] as const
        ).map(([key, label, Icon, badge]) => {
          const active = activeTab === key;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => openTab(key)}
              title={label}
              data-testid={`inspector-tab-${key}`}
              className={`flex-1 min-w-0 inline-flex items-center justify-center gap-1 px-1 py-2 text-[11px] border-b-2 transition ${
                active
                  ? 'border-blue-400 text-neutral-100 bg-[#1e2228]'
                  : 'border-transparent text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <Icon className="w-3.5 h-3.5 shrink-0" />
              {active && <span className="truncate">{label}</span>}
              {badge && <span className="text-[9px] text-neutral-500 shrink-0">{badge}</span>}
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => setRightSidebarOpen(false)}
          className="px-2 text-neutral-400 hover:text-white hover:bg-neutral-800 transition shrink-0"
          title="Ascunde panoul"
          data-testid="close-inspector-btn"
        >
          {isDrawer ? <X className="w-4 h-4" /> : <PanelRightClose className="w-3.5 h-3.5" />}
        </button>
      </div>

      {activeTab === 'part' && (
      <div className="flex-1 overflow-y-auto p-3 space-y-4">
        {!primary ? (
          <div className="text-xs text-neutral-500 py-6 px-3 text-center border border-dashed border-neutral-800 rounded space-y-2">
            <div>Selectează o piesă din scenă sau din ierarhie.</div>
            <button
              type="button"
              onClick={() => openTab('tree')}
              className="text-blue-400 hover:text-blue-300"
            >
              Deschide ierarhia →
            </button>
          </div>
        ) : (
          <>
            {/* Header Info */}
            <div className="bg-[#15181d] border border-neutral-800 rounded p-2.5">
              <div className="flex items-start justify-between gap-1.5">
                <div className="text-xs font-semibold text-neutral-100 min-w-0 break-words">
                  {selectedParts.length > 1
                    ? activeGroup
                      ? `${activeGroup.name} (${selectedParts.length} piese)`
                      : `Selecție multiplă (${selectedParts.length} piese)`
                    : primary.name}
                </div>
                {selectedParts.length === 1 && (
                  <button
                    type="button"
                    onClick={handleCopyPartName}
                    data-testid="copy-part-name-btn"
                    aria-label="Copiază numele piesei"
                    title={copiedName ? 'Copiat!' : 'Copiază numele piesei'}
                    className="p-1 -mr-1 -mt-0.5 rounded shrink-0 text-neutral-400 hover:text-neutral-100 hover:bg-neutral-800 transition"
                  >
                    {copiedName ? (
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </button>
                )}
              </div>
              <div className="text-[11px] text-neutral-400 mt-0.5">
                {primaryDef?.category} • {primaryDef?.massGrams ?? 0}g
              </div>
            </div>

            {editorMode === 'edit' && <FlexPathInspector />}

            {/* Numeric Position */}
            <div>
              <div className="text-[11px] font-medium text-neutral-400 mb-1.5">
                Poziție (unități modulare 1M = 8mm)
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {(['X', 'Y', 'Z'] as const).map((label, idx) => {
                  const axisKey = label.toLowerCase() as 'x' | 'y' | 'z';
                  const locked = primary.lockedAxes[axisKey];
                  return (
                    <div key={label} className="bg-[#15181d] border border-neutral-800 rounded p-1.5">
                      <div className="flex items-center justify-between mb-1">
                        <span
                          className={`text-[10px] font-bold ${
                            label === 'X'
                              ? 'text-red-400'
                              : label === 'Y'
                              ? 'text-emerald-400'
                              : 'text-blue-400'
                          }`}
                        >
                          {label}
                        </span>
                        <button
                          type="button"
                          onClick={() => toggleAxisLock(axisKey)}
                          title={locked ? `Deblochează axa ${label}` : `Blochează axa ${label}`}
                          className={`p-0.5 rounded ${
                            locked ? 'text-amber-400' : 'text-neutral-600 hover:text-neutral-300'
                          }`}
                        >
                          {locked ? <Lock className="w-2.5 h-2.5" /> : <Unlock className="w-2.5 h-2.5" />}
                        </button>
                      </div>
                      <input
                        type="number"
                        step={0.5}
                        disabled={locked}
                        value={Number(primary.position[idx].toFixed(3))}
                        onChange={(e) => handlePosChange(idx as 0 | 1 | 2, e.target.value)}
                        className="w-full bg-transparent text-xs font-mono text-neutral-200 focus:outline-none disabled:opacity-40"
                      />
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Numeric Rotation */}
            {selectedParts.length === 1 && (
              <div>
                <div className="text-[11px] font-medium text-neutral-400 mb-1.5">
                  Rotație (grade)
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(['X', 'Y', 'Z'] as const).map((label, idx) => (
                    <div key={label} className="bg-[#15181d] border border-neutral-800 rounded p-1.5">
                      <div className="text-[10px] font-bold text-neutral-500 mb-1">{label}°</div>
                      <input
                        type="number"
                        step={15}
                        value={Number(eulerDeg[idx].toFixed(1))}
                        onChange={(e) => handleRotChange(idx as 0 | 1 | 2, e.target.value)}
                        className="w-full bg-transparent text-xs font-mono text-neutral-200 focus:outline-none"
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Color Swatches */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-[11px] font-medium text-neutral-400">Culoare LEGO</span>
                <button
                  type="button"
                  onClick={() => setShowAllColors((v) => !v)}
                  className="text-[10px] text-blue-400 hover:text-blue-300 transition"
                >
                  {showAllColors ? 'Restrânge' : `Toate (${LEGO_COLORS.length})`}
                </button>
              </div>
              <div className="grid grid-cols-5 gap-1.5">
                {TECHNIC_COLORS.map((c) => {
                  const active =
                    (primary.color ?? '').toLowerCase() === c.hex.toLowerCase() &&
                    (primary.opacity ?? 1) === 1;
                  return (
                    <button
                      key={c.id}
                      type="button"
                      title={c.name}
                      onClick={() => setSelectionColor(c.hex, 1)}
                      className={`h-6 rounded border transition ${
                        active
                          ? 'border-white scale-105 ring-1 ring-blue-400'
                          : 'border-neutral-700 hover:border-neutral-400'
                      }`}
                      style={{ backgroundColor: c.hex }}
                    />
                  );
                })}
              </div>

              {showAllColors && (
                <div className="mt-2.5 pt-2 border-t border-neutral-800 space-y-2">
                  <input
                    type="text"
                    value={colorSearch}
                    onChange={(e) => setColorSearch(e.target.value)}
                    placeholder="Caută culoare sau cod (ex. trans, azure)..."
                    className="w-full px-2 py-1 text-[11px] rounded bg-[#15181d] border border-neutral-700/80 text-neutral-200 placeholder:text-neutral-500 focus:outline-none focus:border-blue-500"
                  />
                  <div className="flex flex-wrap gap-1">
                    {(
                      [
                        ['ALL', 'Toate'],
                        ['Solid', 'Solid'],
                        ['Transparent', 'Trans'],
                        ['Metal', 'Metal/Pearl'],
                        ['Rubber', 'Cauciuc'],
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setColorGroup(key)}
                        className={`px-1.5 py-0.5 rounded text-[10px] transition ${
                          colorGroup === key
                            ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
                            : 'bg-[#15181d] text-neutral-400 hover:text-neutral-200'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="grid grid-cols-8 gap-1 max-h-48 overflow-y-auto pr-0.5">
                    {filteredLegoColors.map((c) => {
                      const active =
                        (primary.color ?? '').toLowerCase() === c.hex.toLowerCase() &&
                        Math.abs((primary.opacity ?? 1) - c.opacity) < 0.05;
                      const isTrans = c.opacity < 1;
                      return (
                        <button
                          key={c.id}
                          type="button"
                          title={`${c.name} (#${c.code})${isTrans ? ' [Transparent]' : ''}`}
                          onClick={() => setSelectionColor(c.hex, c.opacity)}
                          className={`relative h-5 rounded border transition overflow-hidden ${
                            active
                              ? 'border-white scale-110 ring-1 ring-blue-400 z-10'
                              : 'border-neutral-700 hover:border-neutral-300'
                          }`}
                          style={
                            isTrans
                              ? {
                                  backgroundImage:
                                    'linear-gradient(45deg, #3f3f46 25%, transparent 25%), linear-gradient(-45deg, #3f3f46 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #3f3f46 75%), linear-gradient(-45deg, transparent 75%, #3f3f46 75%)',
                                  backgroundSize: '8px 8px',
                                  backgroundPosition: '0 0, 0 4px, 4px -4px, -4px 0px',
                                }
                              : undefined
                          }
                        >
                          <span
                            className="absolute inset-0"
                            style={{ backgroundColor: c.hex, opacity: c.opacity }}
                          />
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Connections */}
            <div>
              <div className="flex items-center justify-between text-[11px] font-medium text-neutral-400 mb-1.5">
                <span className="inline-flex items-center gap-1">
                  <Link2 className="w-3 h-3" /> Conexiuni ({relatedConnections.length})
                </span>
              </div>
              {relatedConnections.length === 0 ? (
                <div className="text-[11px] text-neutral-500 bg-[#15181d] border border-neutral-800 rounded p-2">
                  Nicio conexiune Snap activă.
                </div>
              ) : (
                <div className="space-y-1 max-h-32 overflow-y-auto">
                  {relatedConnections.map((conn) => {
                    const otherId =
                      selectedIds.includes(conn.partAId) ? conn.partBId : conn.partAId;
                    const other = parts.find((p) => p.id === otherId);
                    return (
                      <div
                        key={conn.id}
                        className="flex items-center justify-between bg-[#15181d] border border-neutral-800 rounded px-2 py-1 text-[11px]"
                      >
                        <div className="truncate">
                          <span className="text-cyan-400 uppercase text-[10px] font-semibold mr-1.5">
                            {conn.type}
                          </span>
                          <span className="text-neutral-300">{other?.name ?? 'Piesă'}</span>
                        </div>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setActivePivotConnectionId(conn.id)}
                            title="Folosește ca pivot de rotație"
                            className={`px-1 py-0.5 rounded text-[10px] ${
                              activePivotConnectionId === conn.id
                                ? 'bg-amber-500/25 text-amber-300'
                                : 'text-neutral-500 hover:text-amber-300'
                            }`}
                          >
                            Pivot
                          </button>
                          <button
                            type="button"
                            onClick={() => removeConnection(conn.id)}
                            title="Deconectează"
                            className="text-neutral-500 hover:text-red-400 p-0.5"
                          >
                            <Unlink className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </div>
      )}

      {activeTab === 'tree' && (
        <div className="flex-1 min-h-0 flex flex-col p-3">
          <div className="flex items-center justify-between gap-1 mb-1.5">
            <div className="text-[11px] font-medium text-neutral-400 truncate">
              Ierarhie (<span className="text-amber-300 font-semibold">{parts.length}</span>, {groups.length} gr.)
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {selectedIds.length > 0 && (
                <button
                  type="button"
                  onClick={hideSelectedParts}
                  className="p-1 rounded bg-[#15181d] hover:bg-neutral-700 text-neutral-300 transition"
                  title="Ascunde selecția (H)"
                  data-testid="hide-selected-btn"
                >
                  <EyeOff className="w-3 h-3" />
                </button>
              )}
              {hiddenPartIds.length > 0 && (
                <button
                  type="button"
                  onClick={showAllParts}
                  className="px-1.5 py-0.5 rounded bg-amber-600/25 hover:bg-amber-600/40 text-amber-300 text-[10px] font-medium transition inline-flex items-center gap-1"
                  title="Arată toate piesele ascunse (Alt+H)"
                  data-testid="show-all-parts-btn"
                >
                  <Eye className="w-3 h-3" />
                  {hiddenPartIds.length}
                </button>
              )}
              {selectedIds.length >= 2 && (
                <button
                  type="button"
                  onClick={groupSelection}
                  className="p-1 rounded bg-blue-600/25 hover:bg-blue-600/40 text-blue-300 transition"
                  title="Grupează piesele selectate (Ctrl+G)"
                  data-testid="group-selection-btn"
                >
                  <FolderPlus className="w-3 h-3" />
                </button>
              )}
              {selectedParts.some((p) => p.groupId) && (
                <button
                  type="button"
                  onClick={ungroupSelection}
                  className="p-1 rounded bg-amber-600/25 hover:bg-amber-600/40 text-amber-300 transition"
                  title="Degrupează selecția (Ctrl+U)"
                  data-testid="ungroup-selection-btn"
                >
                  <Ungroup className="w-3 h-3" />
                </button>
              )}
              {parts.length >= 2 && (
                <button
                  type="button"
                  onClick={autoGroupConnectedParts}
                  className="px-1.5 py-0.5 rounded bg-emerald-600/20 hover:bg-emerald-600/35 text-emerald-300 text-[10px] font-medium transition inline-flex items-center gap-1"
                  title="Creează automat grupuri din piesele conectate / ansambluri"
                  data-testid="auto-group-btn"
                >
                  <Network className="w-3 h-3" />
                  Auto
                </button>
              )}
            </div>
          </div>

          {parts.length > 8 && (
            <input
              type="text"
              value={hierarchySearch}
              onChange={(e) => setHierarchySearch(e.target.value)}
              placeholder="Caută piesă sau grup..."
              className="w-full mb-1.5 px-2 py-1 rounded bg-[#15181d] border border-neutral-800 text-[11px] text-neutral-200 placeholder-neutral-500 focus:outline-none focus:border-blue-500/60"
            />
          )}

          <div ref={treeScrollRef} className="flex-1 min-h-0 space-y-1 overflow-y-auto pr-0.5">
            {analysis && analysis.assemblies.length > 0 && !hierarchySearch.trim() && (
              <div className="pb-1 mb-1 border-b border-neutral-800">
                <button
                  type="button"
                  onClick={() => setMechGroupsOpen((v) => !v)}
                  className="w-full flex items-center gap-1 px-1 py-1 rounded text-[11px] text-emerald-300 hover:bg-[#242933]"
                  title="Grupuri virtuale: piesele fiecărui mecanism mobil"
                >
                  {mechGroupsOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                  <Cog className="w-3 h-3" />
                  <span className="font-medium">Mecanisme</span>
                  <span className="ml-auto text-[10px] text-neutral-500">{analysis.assemblies.length}</span>
                </button>
                {mechGroupsOpen &&
                  analysis.assemblies.map((asm) => {
                    const isOpen = Boolean(openVirtualAssemblies[asm.id]);
                    return (
                      <div key={asm.id}>
                        <button
                          type="button"
                          onClick={() => setOpenVirtualAssemblies((prev) => ({ ...prev, [asm.id]: !prev[asm.id] }))}
                          className="w-full flex items-center gap-1 pl-4 pr-1.5 py-0.5 rounded text-[11px] text-neutral-300 hover:bg-[#242933]"
                          title={asm.name}
                        >
                          {isOpen ? (
                            <ChevronDown className="w-3 h-3 shrink-0" />
                          ) : (
                            <ChevronRight className="w-3 h-3 shrink-0" />
                          )}
                          <span className="truncate">{asm.name}</span>
                          <span className="ml-auto shrink-0 text-[10px] text-neutral-500">{asm.partIds.length}</span>
                        </button>
                        {isOpen && <AssemblyPartsTree partIds={asm.partIds} indent={22} />}
                      </div>
                    );
                  })}
              </div>
            )}

            {(() => {
              const q = hierarchySearch.trim().toLowerCase();
              const renderPartRow = (p: (typeof parts)[number], depth: number) => {
                const isSelected = selectedIds.includes(p.id);
                const isHidden = hiddenSet.has(p.id);
                return (
                  <div
                    key={p.id}
                    data-part-row={p.id}
                    style={{ paddingLeft: `${depth * 12 + 6}px` }}
                    className={`group flex items-center justify-between gap-1 pr-1.5 py-1 rounded text-[11px] transition ${
                      isSelected
                        ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
                        : 'bg-[#15181d] text-neutral-300 hover:bg-[#242933]'
                    } ${isHidden ? 'opacity-45' : ''}`}
                  >
                    <button
                      type="button"
                      onClick={(e) => selectPart(p.id, e.shiftKey || e.ctrlKey, true)}
                      className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
                      title="Click: selectează doar această piesă pentru editare"
                    >
                      <Box className="w-3 h-3 text-neutral-500 shrink-0" />
                      <span className="truncate">{p.name}</span>
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        togglePartVisibility([p.id]);
                      }}
                      className={`p-0.5 rounded transition shrink-0 ${
                        isHidden
                          ? 'text-amber-400 hover:bg-neutral-700'
                          : 'text-neutral-500 opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 hover:text-neutral-200 hover:bg-neutral-700'
                      }`}
                      title={isHidden ? 'Arată piesa' : 'Ascunde piesa'}
                      data-testid={`toggle-part-vis-${p.id}`}
                    >
                      {isHidden ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                    </button>
                  </div>
                );
              };

              const renderGroupNode = (g: GroupInstance, depth: number): React.ReactNode => {
                const childGroups = groups.filter((cg) => (cg.parentId ?? null) === g.id);
                const directParts = parts.filter((p) => p.groupId === g.id);
                const filteredDirectParts = q
                  ? directParts.filter((p) => p.name.toLowerCase().includes(q))
                  : directParts;
                const groupMatches = !q || g.name.toLowerCase().includes(q) || filteredDirectParts.length > 0;
                if (!groupMatches && childGroups.length === 0) return null;

                const isExpanded = q ? true : Boolean(expandedGroups[g.id]);
                const allGroupPartIds = directParts.map((p) => p.id);
                const isSelected = allGroupPartIds.some((pid) => selectedIds.includes(pid));
                const allHidden =
                  allGroupPartIds.length > 0 && allGroupPartIds.every((pid) => hiddenSet.has(pid));

                return (
                  <div key={g.id} className="space-y-0.5">
                    <div
                      style={{ paddingLeft: `${depth * 12 + 4}px` }}
                      className={`group flex items-center justify-between gap-1 pr-1.5 py-1 rounded text-[11px] transition ${
                        isSelected
                          ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
                          : 'bg-[#15181d] text-neutral-300 hover:bg-[#242933]'
                      } ${allHidden ? 'opacity-50' : ''}`}
                    >
                      <div className="flex items-center gap-1 min-w-0 flex-1">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedGroups((prev) => ({ ...prev, [g.id]: !prev[g.id] }))
                          }
                          className="p-0.5 rounded hover:bg-neutral-700 text-neutral-400 shrink-0"
                          title={isExpanded ? 'Restrânge grupul' : 'Extinde grupul'}
                        >
                          {isExpanded ? (
                            <ChevronDown className="w-3 h-3" />
                          ) : (
                            <ChevronRight className="w-3 h-3" />
                          )}
                        </button>
                        {renamingGroupId === g.id ? (
                          <input
                            type="text"
                            autoFocus
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onBlur={() => {
                              renameGroup(g.id, renameValue);
                              setRenamingGroupId(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                renameGroup(g.id, renameValue);
                                setRenamingGroupId(null);
                              } else if (e.key === 'Escape') {
                                setRenamingGroupId(null);
                              }
                            }}
                            className="flex-1 min-w-0 px-1 py-0.5 rounded bg-neutral-900 border border-blue-500 text-[11px] text-neutral-100 focus:outline-none"
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => selectGroup(g.id, e.shiftKey || e.ctrlKey)}
                            onDoubleClick={() => {
                              setRenamingGroupId(g.id);
                              setRenameValue(g.name);
                            }}
                            className="inline-flex items-center gap-1.5 min-w-0 flex-1 text-left truncate"
                            title={`${g.name} (Click: selectează tot grupul, Dublu-click: redenumește)`}
                          >
                            <FolderOpen className="w-3 h-3 text-amber-400 shrink-0" />
                            <span className="truncate">{g.name}</span>
                          </button>
                        )}
                      </div>

                      <div className="flex items-center gap-0.5 shrink-0">
                        {selectedIds.length > 0 && (
                          <button
                            type="button"
                            onClick={() => movePartsToGroup(selectedIds, g.id)}
                            className="px-1 py-0.5 rounded text-[9px] text-emerald-300 opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 hover:bg-emerald-600/30 transition"
                            title="Mută piesele selectate în acest grup"
                          >
                            +Mută
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setRenamingGroupId(g.id);
                            setRenameValue(g.name);
                          }}
                          className="p-0.5 rounded text-neutral-500 opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 hover:text-neutral-200 hover:bg-neutral-700 transition"
                          title="Redenumește grupul"
                        >
                          <Pencil className="w-2.5 h-2.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleGroupVisibility(g.id)}
                          className={`p-0.5 rounded transition ${
                            allHidden
                              ? 'text-amber-400 hover:bg-neutral-700'
                              : 'text-neutral-500 opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 hover:text-neutral-200 hover:bg-neutral-700'
                          }`}
                          title={allHidden ? 'Arată grupul' : 'Ascunde grupul'}
                          data-testid={`toggle-group-vis-${g.id}`}
                        >
                          {allHidden ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                        </button>
                        <span className="text-[10px] text-neutral-500 pl-0.5">{directParts.length}</span>
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="space-y-0.5">
                        {groups.length > 1 && (
                          <div
                            style={{ paddingLeft: `${(depth + 1) * 12 + 4}px` }}
                            className="flex items-center gap-1 pr-1.5 py-0.5 text-[10px] text-neutral-500"
                          >
                            <span>Părinte:</span>
                            <select
                              value={g.parentId ?? ''}
                              onChange={(e) => setGroupParent(g.id, e.target.value || null)}
                              className="flex-1 min-w-0 bg-[#15181d] border border-neutral-800 rounded px-1 py-0.5 text-[10px] text-neutral-300"
                            >
                              <option value="">(Rădăcină)</option>
                              {groups
                                .filter((other) => other.id !== g.id)
                                .map((other) => (
                                  <option key={other.id} value={other.id}>
                                    {other.name}
                                  </option>
                                ))}
                            </select>
                          </div>
                        )}
                        {childGroups.map((cg) => renderGroupNode(cg, depth + 1))}
                        {filteredDirectParts.map((p) => renderPartRow(p, depth + 1))}
                      </div>
                    )}
                  </div>
                );
              };

              const rootGroups = groups.filter((g) => !g.parentId);
              const rootParts = parts.filter((p) => !p.groupId);
              const filteredRootParts = q
                ? rootParts.filter((p) => p.name.toLowerCase().includes(q))
                : rootParts;
              const visibleRootParts =
                showAllRootParts || q ? filteredRootParts : filteredRootParts.slice(0, 80);

              return (
                <>
                  {rootGroups.map((g) => renderGroupNode(g, 0))}
                  {visibleRootParts.map((p) => renderPartRow(p, 0))}
                  {!q && !showAllRootParts && filteredRootParts.length > 80 && (
                    <button
                      type="button"
                      onClick={() => setShowAllRootParts(true)}
                      className="w-full py-1 text-center text-[10px] text-blue-400 hover:text-blue-300"
                    >
                      Arată toate cele {filteredRootParts.length} piese negrupate…
                    </button>
                  )}
                </>
              );
            })()}
          </div>
        </div>
      )}

      {activeTab === 'mech' && analysis && <MechanismMapPanel analysis={analysis} expanded embedded />}
      {activeTab === 'problems' && <ProblemsPanel embedded />}
      {editorMode === 'edit' && activeTool === 'connect' && <ConnectAlignPanel />}
    </aside>
  );
};
