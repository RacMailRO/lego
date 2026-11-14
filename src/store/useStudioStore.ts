import * as THREE from 'three';
import { create } from 'zustand';
import type {
  CameraPreset,
  Connection,
  EditorMode,
  GroupInstance,
  MirrorAxis,
  PartInstance,
  ProjectData,
  Quat,
  SceneSnapshot,
  SnapCandidate,
  ToolMode,
  Vec3,
} from '../core/types';
import { getPartDefinition } from '../parts/library';
import { composePreviewPoses, type RestPose } from '../simulation/kinematicSolver';
import { analyzeMechanisms, type MechanismAnalysis } from '../simulation/mechanismGraph';
import { pruneBrokenConnections } from '../snap/snapEngine';

const MAX_HISTORY = 60;

function cloneSnapshot(snap: SceneSnapshot): SceneSnapshot {
  return {
    parts: snap.parts.map((p) => ({
      ...p,
      position: [...p.position] as Vec3,
      quaternion: [...p.quaternion] as Quat,
      lockedAxes: { ...p.lockedAxes },
      mechanical: p.mechanical ? { ...p.mechanical } : undefined,
    })),
    groups: snap.groups.map((g) => ({ ...g, partIds: [...g.partIds] })),
    connections: snap.connections.map((c) => ({ ...c })),
  };
}

function createEmptyProject(name = 'Proiect Technic Nou'): ProjectData {
  const now = new Date().toISOString();
  return {
    version: '1.0.0',
    id: crypto.randomUUID(),
    name,
    createdAt: now,
    updatedAt: now,
    scene: { parts: [], groups: [], connections: [] },
  };
}

export interface StudioState {
  // Project metadata
  projectId: string;
  projectName: string;
  createdAt: string;
  isDirty: boolean;
  lastSavedAt: string | null;

  // Scene data
  parts: PartInstance[];
  groups: GroupInstance[];
  connections: Connection[];

  // History
  past: SceneSnapshot[];
  future: SceneSnapshot[];

  // Selection & Clipboard
  selectedIds: string[];
  hoveredId: string | null;
  clipboard: SceneSnapshot | null;

  // Editor Tools & Settings
  editorMode: EditorMode;
  isolatedAssemblyId: string | null;
  /**
   * Preview works on a snapshot: the mechanism analysis and the rest pose are taken when
   * preview starts, every motion is computed from that rest pose, and leaving preview puts
   * the model back exactly as it was.
   */
  previewSession: PreviewSession | null;
  /** Current value of each motion, keyed by mode id (radians, or studs for sliding motions) */
  previewModeValues: Record<string, number>;
  activeTool: ToolMode;
  snapEnabled: boolean;
  snapDistance: number;
  rotationStepDeg: number;
  fineTransform: boolean;
  rotationPivotMode: 'auto_joint' | 'center';
  activePivotConnectionId: string | null;
  showEdges: boolean;
  /** Debug overlay: draw the physical connectors of the selected parts */
  showConnectors: boolean;
  viewportTheme: 'dark' | 'light';
  activeSnapCandidate: SnapCandidate | null;

  // Library UI state
  favoritePartIds: string[];
  recentPartIds: string[];

  // Measure tool
  measurePoints: Vec3[];

  // Camera command trigger
  cameraCommand: { preset: CameraPreset; seq: number } | null;

  // Actions
  setEditorMode: (mode: EditorMode) => void;
  /** Rebuilds the preview snapshot if the scene changed while in preview */
  syncPreviewSession: () => void;
  setPreviewModeValue: (modeId: string, value: number) => void;
  resetPreviewPose: () => void;
  setIsolatedAssemblyId: (id: string | null) => void;
  setActiveTool: (tool: ToolMode) => void;
  applyKinematicTransforms: (
    updates: Array<{ id: string; position: Vec3; quaternion: Quat }>
  ) => void;
  setSnapEnabled: (enabled: boolean) => void;
  setSnapDistance: (dist: number) => void;
  setRotationStepDeg: (deg: number) => void;
  setFineTransform: (fine: boolean) => void;
  setRotationPivotMode: (mode: 'auto_joint' | 'center') => void;
  setActivePivotConnectionId: (id: string | null) => void;
  setShowEdges: (show: boolean) => void;
  setShowConnectors: (show: boolean) => void;
  setViewportTheme: (theme: 'dark' | 'light') => void;
  setActiveSnapCandidate: (candidate: SnapCandidate | null) => void;
  setHoveredId: (id: string | null) => void;
  triggerCamera: (preset: CameraPreset) => void;
  toggleFavoritePart: (partId: string) => void;
  addMeasurePoint: (pt: Vec3) => void;
  clearMeasurePoints: () => void;

  // Selection
  selectPart: (id: string, additive?: boolean) => void;
  clearSelection: () => void;

  // History
  pushHistory: () => void;
  undo: () => void;
  redo: () => void;

  // Part CRUD & Transforms
  addPart: (partId: string, position?: Vec3, quaternion?: Quat) => string | null;
  deleteSelection: () => void;
  setPartTransform: (id: string, position: Vec3, quaternion: Quat, recordHistory?: boolean) => void;
  moveSelectionDelta: (delta: Vec3, recordHistory?: boolean) => void;
  rotateSelectionDelta: (deltaQuat: Quat, pivot: Vec3, recordHistory?: boolean) => void;
  setSelectionColor: (color: string) => void;
  toggleAxisLock: (axis: 'x' | 'y' | 'z') => void;
  applySnapCandidate: (candidate: SnapCandidate) => void;
  removeConnection: (connectionId: string) => void;
  pruneConnections: () => void;

  // Groups, Copy/Paste, Duplicate, Mirror
  groupSelection: () => void;
  ungroupSelection: () => void;
  copySelection: () => void;
  pasteClipboard: () => void;
  duplicateSelection: () => void;
  mirrorSelection: (axis: MirrorAxis) => void;
  alignSelection: (axis: 'x' | 'y' | 'z') => void;

  // Project Persistence
  setProjectName: (name: string) => void;
  newProject: () => void;
  loadProject: (project: ProjectData) => void;
  toProjectData: () => ProjectData;
  markSaved: () => void;
}

export interface PreviewSession {
  rest: Map<string, RestPose>;
  analysis: MechanismAnalysis;
  partCount: number;
}

function buildPreviewSession(parts: PartInstance[], connections: Connection[]): PreviewSession {
  return {
    rest: new Map(parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }])),
    analysis: analyzeMechanisms(parts, connections),
    partCount: parts.length,
  };
}

export const useStudioStore = create<StudioState>((set, get) => ({
  projectId: crypto.randomUUID(),
  projectName: 'Proiect Technic Nou',
  createdAt: new Date().toISOString(),
  isDirty: false,
  lastSavedAt: null,

  parts: [],
  groups: [],
  connections: [],

  past: [],
  future: [],

  selectedIds: [],
  hoveredId: null,
  clipboard: null,

  editorMode: 'edit',
  isolatedAssemblyId: null,
  previewSession: null,
  previewModeValues: {},
  activeTool: 'move',
  snapEnabled: true,
  snapDistance: 0.75,
  rotationStepDeg: 15,
  fineTransform: false,
  rotationPivotMode: 'auto_joint',
  activePivotConnectionId: null,
  showEdges: true,
  showConnectors: false,
  viewportTheme: 'dark',
  activeSnapCandidate: null,

  favoritePartIds: ['beam-5m', 'pin-2m', 'axle-4m'],
  recentPartIds: [],

  measurePoints: [],
  cameraCommand: null,

  setEditorMode: (mode) =>
    set((s) => {
      // Leaving preview: restore the rest pose, the simulation must not edit the model
      const session = s.previewSession;
      const parts =
        mode === 'edit' && session
          ? s.parts.map((p) => {
              const rest = session.rest.get(p.id);
              return rest ? { ...p, position: rest.position, quaternion: rest.quaternion } : p;
            })
          : s.parts;
      return {
        editorMode: mode,
        parts,
        previewSession: mode === 'preview' ? buildPreviewSession(parts, s.connections) : null,
        previewModeValues: {},
        isolatedAssemblyId: mode === 'edit' ? null : s.isolatedAssemblyId,
        selectedIds: mode === 'preview' ? [] : s.selectedIds,
        hoveredId: null,
        activeSnapCandidate: null,
      };
    }),
  syncPreviewSession: () =>
    set((s) => {
      if (s.editorMode !== 'preview') return s;
      if (s.previewSession && s.previewSession.partCount === s.parts.length) return s;
      // The scene was replaced or edited: its current pose becomes the new rest pose
      return {
        previewSession: buildPreviewSession(s.parts, s.connections),
        previewModeValues: {},
        isolatedAssemblyId: null,
      };
    }),
  setPreviewModeValue: (modeId, value) =>
    set((s) => {
      const session = s.previewSession;
      if (!session) return s;
      const previewModeValues = { ...s.previewModeValues, [modeId]: value };
      const updates = new Map(
        composePreviewPoses(session.analysis, session.rest, previewModeValues).map((u) => [u.id, u])
      );
      return {
        previewModeValues,
        parts: s.parts.map((p) => {
          const u = updates.get(p.id);
          return u ? { ...p, position: u.position, quaternion: u.quaternion } : p;
        }),
      };
    }),
  resetPreviewPose: () =>
    set((s) => {
      const session = s.previewSession;
      if (!session) return s;
      return {
        previewModeValues: {},
        parts: s.parts.map((p) => {
          const rest = session.rest.get(p.id);
          return rest ? { ...p, position: rest.position, quaternion: rest.quaternion } : p;
        }),
      };
    }),
  setIsolatedAssemblyId: (id) => set({ isolatedAssemblyId: id }),
  setActiveTool: (tool) => set({ activeTool: tool, measurePoints: [] }),
  applyKinematicTransforms: (updates) =>
    set((s) => {
      if (updates.length === 0) return s;
      const map = new Map(updates.map((u) => [u.id, u]));
      return {
        parts: s.parts.map((p) => {
          const u = map.get(p.id);
          return u ? { ...p, position: u.position, quaternion: u.quaternion } : p;
        }),
      };
    }),
  setSnapEnabled: (enabled) => set({ snapEnabled: enabled, activeSnapCandidate: null }),
  setSnapDistance: (dist) => set({ snapDistance: Math.max(0.15, Math.min(2.5, dist)) }),
  setRotationStepDeg: (deg) => set({ rotationStepDeg: deg }),
  setFineTransform: (fine) => set({ fineTransform: fine }),
  setRotationPivotMode: (mode) => set({ rotationPivotMode: mode }),
  setActivePivotConnectionId: (id) => set({ activePivotConnectionId: id }),
  setShowEdges: (show) => set({ showEdges: show }),
  setShowConnectors: (show) => set({ showConnectors: show }),
  setViewportTheme: (theme) => set({ viewportTheme: theme }),
  setActiveSnapCandidate: (candidate) => set({ activeSnapCandidate: candidate }),
  setHoveredId: (id) => set({ hoveredId: id }),
  triggerCamera: (preset) =>
    set((s) => ({ cameraCommand: { preset, seq: (s.cameraCommand?.seq ?? 0) + 1 } })),

  toggleFavoritePart: (partId) =>
    set((s) => ({
      favoritePartIds: s.favoritePartIds.includes(partId)
        ? s.favoritePartIds.filter((id) => id !== partId)
        : [...s.favoritePartIds, partId],
    })),

  addMeasurePoint: (pt) =>
    set((s) => ({
      measurePoints: s.measurePoints.length >= 2 ? [pt] : [...s.measurePoints, pt],
    })),
  clearMeasurePoints: () => set({ measurePoints: [] }),

  selectPart: (id, additive = false) =>
    set((s) => {
      const part = s.parts.find((p) => p.id === id);
      if (!part) return s;

      // If part belongs to a group, select all parts in that group
      const idsToSelect = part.groupId
        ? s.parts.filter((p) => p.groupId === part.groupId).map((p) => p.id)
        : [id];

      if (!additive) {
        return { selectedIds: idsToSelect };
      }

      const allSelected = idsToSelect.every((i) => s.selectedIds.includes(i));
      if (allSelected) {
        return { selectedIds: s.selectedIds.filter((i) => !idsToSelect.includes(i)) };
      }
      return { selectedIds: Array.from(new Set([...s.selectedIds, ...idsToSelect])) };
    }),

  clearSelection: () => set({ selectedIds: [], activeSnapCandidate: null }),

  pushHistory: () =>
    set((s) => {
      const snap = cloneSnapshot({
        parts: s.parts,
        groups: s.groups,
        connections: s.connections,
      });
      const past = [...s.past, snap].slice(-MAX_HISTORY);
      return { past, future: [] };
    }),

  undo: () =>
    set((s) => {
      if (s.past.length === 0) return s;
      const previous = s.past[s.past.length - 1];
      const current = cloneSnapshot({
        parts: s.parts,
        groups: s.groups,
        connections: s.connections,
      });
      return {
        parts: previous.parts,
        groups: previous.groups,
        connections: previous.connections,
        past: s.past.slice(0, -1),
        future: [current, ...s.future].slice(0, MAX_HISTORY),
        selectedIds: [],
        activeSnapCandidate: null,
        isDirty: true,
      };
    }),

  redo: () =>
    set((s) => {
      if (s.future.length === 0) return s;
      const next = s.future[0];
      const current = cloneSnapshot({
        parts: s.parts,
        groups: s.groups,
        connections: s.connections,
      });
      return {
        parts: next.parts,
        groups: next.groups,
        connections: next.connections,
        past: [...s.past, current].slice(-MAX_HISTORY),
        future: s.future.slice(1),
        selectedIds: [],
        activeSnapCandidate: null,
        isDirty: true,
      };
    }),

  addPart: (partId, position, quaternion) => {
    const def = getPartDefinition(partId);
    if (!def) return null;

    const state = get();
    state.pushHistory();

    // Place slightly offset if parts already exist and no explicit position given
    const defaultPos: Vec3 = position ?? [0, 0.5, state.parts.length === 0 ? 0 : 0];
    const id = crypto.randomUUID();
    const instance: PartInstance = {
      id,
      partId: def.id,
      name: def.name,
      position: defaultPos,
      quaternion: quaternion ?? [0, 0, 0, 1],
      color: def.defaultColor,
      groupId: null,
      lockedAxes: { x: false, y: false, z: false },
    };

    const recent = [def.id, ...state.recentPartIds.filter((r) => r !== def.id)].slice(0, 8);
    set({
      parts: [...state.parts, instance],
      selectedIds: [id],
      recentPartIds: recent,
      isDirty: true,
    });
    return id;
  },

  deleteSelection: () => {
    const s = get();
    if (s.selectedIds.length === 0) return;
    s.pushHistory();

    const delSet = new Set(s.selectedIds);
    const remainingParts = s.parts.filter((p) => !delSet.has(p.id));
    const remainingConnections = s.connections.filter(
      (c) => !delSet.has(c.partAId) && !delSet.has(c.partBId)
    );
    const remainingGroups = s.groups
      .map((g) => ({ ...g, partIds: g.partIds.filter((pid) => !delSet.has(pid)) }))
      .filter((g) => g.partIds.length > 1);

    // Clear groupId on orphaned single-part groups
    const validGroupIds = new Set(remainingGroups.map((g) => g.id));
    const cleanedParts = remainingParts.map((p) =>
      p.groupId && !validGroupIds.has(p.groupId) ? { ...p, groupId: null } : p
    );

    set({
      parts: cleanedParts,
      groups: remainingGroups,
      connections: remainingConnections,
      selectedIds: [],
      activeSnapCandidate: null,
      isDirty: true,
    });
  },

  setPartTransform: (id, position, quaternion, recordHistory = false) => {
    if (recordHistory) get().pushHistory();
    set((s) => {
      const updatedParts = s.parts.map((p) => (p.id === id ? { ...p, position, quaternion } : p));
      return {
        parts: updatedParts,
        connections: pruneBrokenConnections(updatedParts, s.connections),
        isDirty: true,
      };
    });
  },

  moveSelectionDelta: (delta, recordHistory = false) => {
    const s = get();
    if (s.selectedIds.length === 0) return;
    if (recordHistory) s.pushHistory();

    const selSet = new Set(s.selectedIds);
    set({
      parts: s.parts.map((p) => {
        if (!selSet.has(p.id)) return p;
        return {
          ...p,
          position: [
            p.lockedAxes.x ? p.position[0] : p.position[0] + delta[0],
            p.lockedAxes.y ? p.position[1] : p.position[1] + delta[1],
            p.lockedAxes.z ? p.position[2] : p.position[2] + delta[2],
          ],
        };
      }),
      isDirty: true,
    });
  },

  rotateSelectionDelta: (deltaQuat, pivot, recordHistory = false) => {
    const s = get();
    if (s.selectedIds.length === 0) return;
    if (recordHistory) s.pushHistory();

    const selSet = new Set(s.selectedIds);
    const dq = new THREE.Quaternion(...deltaQuat);
    const pivotVec = new THREE.Vector3(...pivot);

    set({
      parts: s.parts.map((p) => {
        if (!selSet.has(p.id)) return p;
        const pos = new THREE.Vector3(...p.position)
          .sub(pivotVec)
          .applyQuaternion(dq)
          .add(pivotVec);
        const q = dq.clone().multiply(new THREE.Quaternion(...p.quaternion)).normalize();
        return {
          ...p,
          position: [pos.x, pos.y, pos.z],
          quaternion: [q.x, q.y, q.z, q.w],
        };
      }),
      isDirty: true,
    });
  },

  setSelectionColor: (color) => {
    const s = get();
    if (s.selectedIds.length === 0) return;
    s.pushHistory();
    const selSet = new Set(s.selectedIds);
    set({
      parts: s.parts.map((p) => (selSet.has(p.id) ? { ...p, color } : p)),
      isDirty: true,
    });
  },

  toggleAxisLock: (axis) => {
    const s = get();
    if (s.selectedIds.length === 0) return;
    const selSet = new Set(s.selectedIds);
    set({
      parts: s.parts.map((p) =>
        selSet.has(p.id)
          ? { ...p, lockedAxes: { ...p.lockedAxes, [axis]: !p.lockedAxes[axis] } }
          : p
      ),
    });
  },

  applySnapCandidate: (candidate) => {
    const s = get();
    const movingPart = s.parts.find((p) => p.id === candidate.movingPartId);
    if (!movingPart) return;

    const deltaPos: Vec3 = [
      candidate.targetPosition[0] - movingPart.position[0],
      candidate.targetPosition[1] - movingPart.position[1],
      candidate.targetPosition[2] - movingPart.position[2],
    ];

    const oldQuat = new THREE.Quaternion(...movingPart.quaternion);
    const newQuat = new THREE.Quaternion(...candidate.targetQuaternion);
    const deltaQuat = newQuat.clone().multiply(oldQuat.clone().invert());
    const pivot = new THREE.Vector3(...movingPart.position);

    const movingSet = new Set(s.selectedIds.includes(movingPart.id) ? s.selectedIds : [movingPart.id]);

    const updatedParts = s.parts.map((p) => {
      if (!movingSet.has(p.id)) return p;
      if (p.id === movingPart.id) {
        return {
          ...p,
          position: candidate.targetPosition,
          quaternion: candidate.targetQuaternion,
        };
      }
      // Move & rotate companion group parts relative to movingPart
      const relPos = new THREE.Vector3(...p.position)
        .sub(pivot)
        .applyQuaternion(deltaQuat)
        .add(pivot)
        .add(new THREE.Vector3(...deltaPos));
      const pQuat = deltaQuat.clone().multiply(new THREE.Quaternion(...p.quaternion)).normalize();
      return {
        ...p,
        position: [relPos.x, relPos.y, relPos.z] as Vec3,
        quaternion: [pQuat.x, pQuat.y, pQuat.z, pQuat.w] as Quat,
      };
    });

    // Prune any stale connections that are no longer geometrically coincident after moving
    const validExisting = pruneBrokenConnections(updatedParts, s.connections);

    // Avoid duplicate connection on the exact same pair of points
    const alreadyConnected = validExisting.some(
      (c) =>
        (c.partAId === candidate.movingPartId &&
          c.pointAId === candidate.movingPointId &&
          c.partBId === candidate.targetPartId &&
          c.pointBId === candidate.targetPointId) ||
        (c.partBId === candidate.movingPartId &&
          c.pointBId === candidate.movingPointId &&
          c.partAId === candidate.targetPartId &&
          c.pointAId === candidate.targetPointId)
    );

    const newConnections = alreadyConnected
      ? validExisting
      : [
          ...validExisting,
          {
            id: crypto.randomUUID(),
            type: candidate.connectionType,
            partAId: candidate.movingPartId,
            pointAId: candidate.movingPointId,
            partBId: candidate.targetPartId,
            pointBId: candidate.targetPointId,
          },
        ];

    set({
      parts: updatedParts,
      connections: newConnections,
      activeSnapCandidate: null,
      isDirty: true,
    });
  },

  removeConnection: (connectionId) => {
    const s = get();
    s.pushHistory();
    set({
      connections: s.connections.filter((c) => c.id !== connectionId),
      isDirty: true,
    });
  },

  pruneConnections: () => {
    const s = get();
    const valid = pruneBrokenConnections(s.parts, s.connections);
    if (valid.length !== s.connections.length) {
      set({ connections: valid });
    }
  },

  groupSelection: () => {
    const s = get();
    if (s.selectedIds.length < 2) return;
    s.pushHistory();

    const groupId = crypto.randomUUID();
    const selSet = new Set(s.selectedIds);
    const group: GroupInstance = {
      id: groupId,
      name: `Grup ${s.groups.length + 1}`,
      partIds: [...s.selectedIds],
    };

    const updatedGroups = s.groups
      .map((g) => ({ ...g, partIds: g.partIds.filter((pid) => !selSet.has(pid)) }))
      .filter((g) => g.partIds.length > 1);

    set({
      parts: s.parts.map((p) => (selSet.has(p.id) ? { ...p, groupId } : p)),
      groups: [...updatedGroups, group],
      isDirty: true,
    });
  },

  ungroupSelection: () => {
    const s = get();
    if (s.selectedIds.length === 0) return;
    const selSet = new Set(s.selectedIds);
    const affectedGroups = new Set(
      s.parts.filter((p) => selSet.has(p.id) && p.groupId).map((p) => p.groupId!)
    );
    if (affectedGroups.size === 0) return;

    s.pushHistory();
    set({
      parts: s.parts.map((p) =>
        p.groupId && affectedGroups.has(p.groupId) ? { ...p, groupId: null } : p
      ),
      groups: s.groups.filter((g) => !affectedGroups.has(g.id)),
      isDirty: true,
    });
  },

  copySelection: () => {
    const s = get();
    if (s.selectedIds.length === 0) return;
    const selSet = new Set(s.selectedIds);
    const parts = s.parts.filter((p) => selSet.has(p.id));
    const groupIds = new Set(parts.map((p) => p.groupId).filter(Boolean) as string[]);
    const groups = s.groups.filter((g) => groupIds.has(g.id));
    const connections = s.connections.filter(
      (c) => selSet.has(c.partAId) && selSet.has(c.partBId)
    );
    set({ clipboard: cloneSnapshot({ parts, groups, connections }) });
  },

  pasteClipboard: () => {
    const s = get();
    if (!s.clipboard || s.clipboard.parts.length === 0) return;
    s.pushHistory();

    const idMap = new Map<string, string>();
    const groupMap = new Map<string, string>();

    for (const p of s.clipboard.parts) {
      idMap.set(p.id, crypto.randomUUID());
    }
    for (const g of s.clipboard.groups) {
      groupMap.set(g.id, crypto.randomUUID());
    }

    const newParts: PartInstance[] = s.clipboard.parts.map((p) => ({
      ...p,
      id: idMap.get(p.id)!,
      position: [p.position[0] + 1.5, p.position[1], p.position[2] + 1.5],
      groupId: p.groupId ? groupMap.get(p.groupId) ?? null : null,
      lockedAxes: { ...p.lockedAxes },
    }));

    const newGroups: GroupInstance[] = s.clipboard.groups.map((g) => ({
      ...g,
      id: groupMap.get(g.id)!,
      name: `${g.name} (Copie)`,
      partIds: g.partIds.map((pid) => idMap.get(pid)!).filter(Boolean),
    }));

    const newConnections: Connection[] = s.clipboard.connections.map((c) => ({
      ...c,
      id: crypto.randomUUID(),
      partAId: idMap.get(c.partAId)!,
      partBId: idMap.get(c.partBId)!,
    }));

    set({
      parts: [...s.parts, ...newParts],
      groups: [...s.groups, ...newGroups],
      connections: [...s.connections, ...newConnections],
      selectedIds: newParts.map((p) => p.id),
      isDirty: true,
    });
  },

  duplicateSelection: () => {
    get().copySelection();
    get().pasteClipboard();
  },

  mirrorSelection: (axis) => {
    const s = get();
    if (s.selectedIds.length === 0) return;
    s.pushHistory();

    const selSet = new Set(s.selectedIds);
    const selectedParts = s.parts.filter((p) => selSet.has(p.id));

    // Compute selection bounding center along the mirror axis
    const axisIdx = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
    let minVal = Infinity;
    let maxVal = -Infinity;
    for (const p of selectedParts) {
      minVal = Math.min(minVal, p.position[axisIdx]);
      maxVal = Math.max(maxVal, p.position[axisIdx]);
    }
    const planeCoord = maxVal + 1.0;

    // Reflection vector
    const signVec = new THREE.Vector3(
      axis === 'x' ? -1 : 1,
      axis === 'y' ? -1 : 1,
      axis === 'z' ? -1 : 1
    );

    const idMap = new Map<string, string>();
    const groupMap = new Map<string, string>();
    for (const p of selectedParts) idMap.set(p.id, crypto.randomUUID());

    const groupIds = new Set(selectedParts.map((p) => p.groupId).filter(Boolean) as string[]);
    const sourceGroups = s.groups.filter((g) => groupIds.has(g.id));
    for (const g of sourceGroups) groupMap.set(g.id, crypto.randomUUID());

    const mirroredParts: PartInstance[] = selectedParts.map((p) => {
      const pos: Vec3 = [...p.position];
      pos[axisIdx] = 2 * planeCoord - pos[axisIdx];

      // Reflect basis vectors of part rotation matrix, then negate one axis to preserve det = +1
      const rotMat = new THREE.Matrix4().makeRotationFromQuaternion(
        new THREE.Quaternion(...p.quaternion)
      );
      const bx = new THREE.Vector3();
      const by = new THREE.Vector3();
      const bz = new THREE.Vector3();
      rotMat.extractBasis(bx, by, bz);

      bx.multiply(signVec);
      by.multiply(signVec);
      bz.multiply(signVec);
      if (axis === 'z') {
        bx.negate();
      } else {
        bz.negate();
      }

      const mirroredMat = new THREE.Matrix4().makeBasis(bx, by, bz);
      const mirroredQuat = new THREE.Quaternion().setFromRotationMatrix(mirroredMat).normalize();

      return {
        ...p,
        id: idMap.get(p.id)!,
        position: pos,
        quaternion: [mirroredQuat.x, mirroredQuat.y, mirroredQuat.z, mirroredQuat.w],
        groupId: p.groupId ? groupMap.get(p.groupId) ?? null : null,
        lockedAxes: { ...p.lockedAxes },
      };
    });

    const mirroredGroups: GroupInstance[] = sourceGroups.map((g) => ({
      ...g,
      id: groupMap.get(g.id)!,
      name: `${g.name} (Mirror ${axis.toUpperCase()})`,
      partIds: g.partIds.map((pid) => idMap.get(pid)!).filter(Boolean),
    }));

    const internalConnections = s.connections.filter(
      (c) => selSet.has(c.partAId) && selSet.has(c.partBId)
    );
    const mirroredConnections: Connection[] = internalConnections.map((c) => ({
      ...c,
      id: crypto.randomUUID(),
      partAId: idMap.get(c.partAId)!,
      partBId: idMap.get(c.partBId)!,
    }));

    set({
      parts: [...s.parts, ...mirroredParts],
      groups: [...s.groups, ...mirroredGroups],
      connections: [...s.connections, ...mirroredConnections],
      selectedIds: mirroredParts.map((p) => p.id),
      isDirty: true,
    });
  },

  alignSelection: (axis) => {
    const s = get();
    if (s.selectedIds.length < 2) return;
    s.pushHistory();
    const selSet = new Set(s.selectedIds);
    const selected = s.parts.filter((p) => selSet.has(p.id));
    const idx = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
    const avg = selected.reduce((acc, p) => acc + p.position[idx], 0) / selected.length;

    set({
      parts: s.parts.map((p) => {
        if (!selSet.has(p.id)) return p;
        const pos: Vec3 = [...p.position];
        pos[idx] = avg;
        return { ...p, position: pos };
      }),
      isDirty: true,
    });
  },

  setProjectName: (name) => set({ projectName: name, isDirty: true }),

  newProject: () => {
    const empty = createEmptyProject();
    set({
      projectId: empty.id,
      projectName: empty.name,
      createdAt: empty.createdAt,
      isDirty: false,
      lastSavedAt: null,
      parts: [],
      groups: [],
      connections: [],
      past: [],
      future: [],
      selectedIds: [],
      activeSnapCandidate: null,
      measurePoints: [],
    });
  },

  loadProject: (project) => {
    set({
      projectId: project.id,
      projectName: project.name,
      createdAt: project.createdAt,
      isDirty: false,
      lastSavedAt: project.updatedAt,
      parts: project.scene.parts,
      groups: project.scene.groups ?? [],
      connections: project.scene.connections ?? [],
      past: [],
      future: [],
      selectedIds: [],
      activeSnapCandidate: null,
      measurePoints: [],
    });
  },

  toProjectData: () => {
    const s = get();
    return {
      version: '1.0.0',
      id: s.projectId,
      name: s.projectName,
      createdAt: s.createdAt,
      updatedAt: new Date().toISOString(),
      scene: cloneSnapshot({
        parts: s.parts,
        groups: s.groups,
        connections: s.connections,
      }),
    };
  },

  markSaved: () => set({ isDirty: false, lastSavedAt: new Date().toISOString() }),
}));
