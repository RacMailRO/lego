import React, { useMemo } from 'react';
import * as THREE from 'three';
import { Lock, Unlock, Link2, Unlink, Box, FolderOpen } from 'lucide-react';
import { TECHNIC_COLORS } from '../../core/constants';
import { getPartDefinition } from '../../parts/library';
import { useStudioStore } from '../../store/useStudioStore';
import type { Quat, Vec3 } from '../../core/types';

export const InspectorPanel: React.FC = () => {
  const parts = useStudioStore((s) => s.parts);
  const groups = useStudioStore((s) => s.groups);
  const connections = useStudioStore((s) => s.connections);
  const selectedIds = useStudioStore((s) => s.selectedIds);

  const selectPart = useStudioStore((s) => s.selectPart);
  const setPartTransform = useStudioStore((s) => s.setPartTransform);
  const moveSelectionDelta = useStudioStore((s) => s.moveSelectionDelta);
  const setSelectionColor = useStudioStore((s) => s.setSelectionColor);
  const toggleAxisLock = useStudioStore((s) => s.toggleAxisLock);
  const removeConnection = useStudioStore((s) => s.removeConnection);
  const activePivotConnectionId = useStudioStore((s) => s.activePivotConnectionId);
  const setActivePivotConnectionId = useStudioStore((s) => s.setActivePivotConnectionId);

  const selectedParts = useMemo(
    () => parts.filter((p) => selectedIds.includes(p.id)),
    [parts, selectedIds]
  );

  const primary = selectedParts[0] ?? null;
  const primaryDef = primary ? getPartDefinition(primary.partId) : null;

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
    <aside className="w-72 shrink-0 bg-[#1e2228] border-l border-neutral-800 flex flex-col h-full">
      <div className="px-3 py-2.5 border-b border-neutral-800">
        <span className="text-xs font-semibold uppercase tracking-wider text-neutral-300">
          Inspector Proprietăți
        </span>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-4">
        {!primary ? (
          <div className="text-xs text-neutral-500 py-4 text-center border border-dashed border-neutral-800 rounded">
            Selectează o piesă sau un grup din scenă pentru a edita proprietățile.
          </div>
        ) : (
          <>
            {/* Header Info */}
            <div className="bg-[#15181d] border border-neutral-800 rounded p-2.5">
              <div className="text-xs font-semibold text-neutral-100">
                {selectedParts.length > 1
                  ? activeGroup
                    ? `${activeGroup.name} (${selectedParts.length} piese)`
                    : `Selecție multiplă (${selectedParts.length} piese)`
                  : primary.name}
              </div>
              <div className="text-[11px] text-neutral-400 mt-0.5">
                {primaryDef?.category} • {primaryDef?.massGrams ?? 0}g
              </div>
            </div>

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
              <div className="text-[11px] font-medium text-neutral-400 mb-1.5">Culoare Technic</div>
              <div className="grid grid-cols-5 gap-1.5">
                {TECHNIC_COLORS.map((c) => {
                  const active = (primary.color ?? '').toLowerCase() === c.hex.toLowerCase();
                  return (
                    <button
                      key={c.id}
                      type="button"
                      title={c.name}
                      onClick={() => setSelectionColor(c.hex)}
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

        {/* Scene Hierarchy */}
        <div className="pt-2 border-t border-neutral-800">
          <div className="text-[11px] font-medium text-neutral-400 mb-1.5">
            Ierarhie Scenă (<span className="text-amber-300 font-semibold">{parts.length} piese</span>, {groups.length} grupuri)
          </div>
          <div className="space-y-1 max-h-48 overflow-y-auto">
            {groups.map((g) => {
              const isSelected = g.partIds.some((pid) => selectedIds.includes(pid));
              return (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => g.partIds[0] && selectPart(g.partIds[0], false)}
                  className={`w-full flex items-center justify-between px-2 py-1 rounded text-left text-[11px] transition ${
                    isSelected
                      ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
                      : 'bg-[#15181d] text-neutral-300 hover:bg-[#242933]'
                  }`}
                >
                  <span className="inline-flex items-center gap-1.5 truncate">
                    <FolderOpen className="w-3 h-3 text-amber-400 shrink-0" />
                    {g.name}
                  </span>
                  <span className="text-[10px] text-neutral-500">{g.partIds.length}</span>
                </button>
              );
            })}

            {parts
              .filter((p) => !p.groupId)
              .map((p) => {
                const isSelected = selectedIds.includes(p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={(e) => selectPart(p.id, e.shiftKey || e.ctrlKey)}
                    className={`w-full flex items-center gap-1.5 px-2 py-1 rounded text-left text-[11px] transition ${
                      isSelected
                        ? 'bg-blue-600/25 text-blue-300 border border-blue-500/40'
                        : 'bg-[#15181d] text-neutral-300 hover:bg-[#242933]'
                    }`}
                  >
                    <Box className="w-3 h-3 text-neutral-500 shrink-0" />
                    <span className="truncate">{p.name}</span>
                  </button>
                );
              })}
          </div>
        </div>
      </div>
    </aside>
  );
};
