import * as THREE from 'three';
import { create } from 'zustand';
import { ensureConnectorsExtracted } from '../ldraw/connectorRegistry';
import type {
  CameraPreset,
  Connection,
  EditorMode,
  FlexPathPoint,
  GroupInstance,
  LeftSidebarTab,
  MirrorAxis,
  PartInstance,
  ProjectData,
  Quat,
  SceneSnapshot,
  SnapCandidate,
  ToolMode,
  Vec3,
} from '../core/types';
import { yieldFrame } from '../core/yieldFrame';
import { ensureLDrawPartRegistered, getPartDefinition } from '../parts/library';
import { mirrorPartQuaternion, pickLocalMirrorAxis } from '../parts/mirrorAxis';
import { getPartWorldBounds } from '../parts/partBounds';
import { getCachedLDrawGeometry, loadLDrawPartGeometry } from '../ldraw/ldrawLoader';
import { splitShockAbsorbersInScene } from '../snap/universalJointSplit';
import {
  composePreviewPoses,
  composePreviewPosesWithMeta,
  getAssemblyModes,
  type RestPose,
} from '../simulation/kinematicSolver';
import {
  analyzeMechanisms,
  type GearboxSelectorSpec,
  type MechanismAnalysis,
} from '../simulation/mechanismGraph';
import {
  buildGearboxCouplingTable,
  computeModeStrokeRate,
  drivenSelectorState,
  engageSelectors,
  engagedDriveTrain,
  type GearboxCouplingTable,
} from '../simulation/gearboxCoupling';
import {
  autoAlignGearPhases,
  seatNearMissBevelGears,
  seatNearMissStudsInHoles,
  autoResolvePartOverlaps,
  buildCollisionContext,
  detectPoseCollisions,
  findMotionLimits,
  posesChangeOccupiedSpace,
  probeBoundaryCollisions,
  type BoundaryCollisionProbe,
  type CollisionContext,
  type MotionLimits,
} from '../simulation/collision';
import { GEARBOX_SLIDING_PART_IDS } from '../simulation/gearboxDemo';
import {
  applyLivePreviewPoses,
  applyLiveVehicleTransform,
  clearLivePreviewPoses,
  getLivePreviewMovedIds,
  getLivePreviewPose,
  hasLivePreviewSlots,
  resetLiveVehicleTransform,
} from '../simulation/livePreviewBridge';
import {
  computeTerrainContactPose,
  computeVehicleFootprint,
  computeVehicleGroupTransform,
  computeGroundSettle,
  composeSettledPose,
  ZERO_GROUND_SETTLE,
  type GroundSettle,
  integrateVehicleMotion,
  ZERO_VEHICLE_POSE,
  type PreviewEnvironmentConfig,
  type PreviewScenePreset,
  type VehicleFootprint,
  type VehiclePose,
} from '../simulation/previewEnvironment';
import { discoverRemoteControls, type RemoteControlLayout } from '../simulation/remoteControl';
import { detectSceneMatesCached, type MisalignedConnector } from '../simulation/sceneMates';
import {
  bandPose,
  bandStretch,
  detectRubberBands,
  isRubberBandPart,
  type PoseLookup,
  type RubberBandSpec,
} from '../simulation/rubberBands';
import { alignSmallMisalignments, solveSubassemblyAlignment } from '../snap/dofConnectSolver';
import { pruneBrokenConnections } from '../snap/snapEngine';
import { deformFlexMembers, syncFlexToMembers } from '../flex/flexPath';

const MAX_HISTORY = 60;

function isCompactWindow(): boolean {
  return typeof window !== 'undefined' && window.innerWidth < 1024;
}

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
    version: '2.0.0',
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
  hiddenPartIds: string[];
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
  /** Motion the user is holding (dragging): rubber bands do not pull it back meanwhile */
  previewHeldModeId: string | null;
  /** Currently selected movable part in Preview mode for direction arrows */
  previewSelectedPart: { partId: string; localHitOffset: Vec3 | null } | null;
  /** Exact colliding parts & ghost pose when a simulation motion hits a collision or limit */
  previewCollisionDebug: BoundaryCollisionProbe | null;
  previewCollisionCount: number;
  /** X-Ray highlight for a selected overlap pair or unconnected part in the Problems panel */
  inspectedIssue: { movingIds: string[]; obstacleIds: string[] } | null;
  problemsPanelOpen: boolean;
  partSearchOpen: boolean;
  tutorialOpen: boolean;
  leftSidebarOpen: boolean;
  rightSidebarOpen: boolean;
  viewportMaximized: boolean;
  leftSidebarTab: LeftSidebarTab;
  _preMaximizeSidebars: { left: boolean; right: boolean } | null;
  viewportToast: { text: string; seq: number } | null;
  motorPlaying: boolean;
  motorRpm: number;
  gearboxSlideX: number;
  gearboxSelectorStates: Record<string, -1 | 0 | 1>;
  previewEnvironment: PreviewEnvironmentConfig;
  modelLoadingProgress: { name: string; loaded: number; total: number; stage?: string } | null;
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
  /** Draw the parts that stop a motion (X-ray) in the scene; their names are listed either way. */
  showCollisionXRay: boolean;
  /** Temporary fixed/anchored part IDs for Connect & Align mode */
  alignPinnedIds: string[];
  /** Optional 3D gizmo mode inside Connect & Align tool for constrained dragging */
  connectGizmoMode: 'off' | 'move' | 'rotate';
  /** Deadband tolerance (studs) used when strict DOF alignment is over-constrained */
  connectJointTolerance: number;
  /** Feedback banner for Connect/Align and Subassembly alignment actions */
  connectFeedback: { ok: boolean; message: string } | null;
  viewportTheme: 'dark' | 'light';
  renderStyle: 'matte' | 'clay' | 'glossy';
  buildStepsOpen: boolean;
  buildStepLimit: number | null;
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
  setPreviewHeldMode: (modeId: string | null) => void;
  setPreviewSelectedPart: (
    selection: { partId: string; localHitOffset: Vec3 | null } | null
  ) => void;
  /** Lets stretched rubber bands pull their motions back toward rest (one frame of dtSec) */
  relaxRubberBands: (dtSec: number) => void;
  setPreviewModesBatch: (
    nextValues: Record<string, number>,
    /** skipLimits: true for every motion, or the motions that turn freely (continuous channels) */
    options?: { skipLimits?: boolean | ReadonlySet<string>; checkCollisions?: boolean }
  ) => { feasible: boolean; clampedValues: Record<string, number> };
  commitGearboxSelectorFromMode: (modeId: string) => void;
  resetPreviewPose: () => void;
  setMotorPlaying: (playing: boolean) => void;
  setMotorRpm: (rpm: number) => void;
  stepMotors: (dtSec: number) => void;
  setGearboxSlideX: (slideX: number) => void;
  setGearboxSelectorState: (selectorId: string, pos: -1 | 0 | 1) => void;
  setPreviewEnvironment: (patch: Partial<PreviewEnvironmentConfig>) => void;
  resetVehiclePose: () => void;
  autoResolveOverlaps: () => void;
  alignMisalignedConnector: (partAId: string, delta: Vec3, item?: MisalignedConnector) => void;
  /** Closes every near-miss joint (offset ≤ 0.1 stud) with its subassembly; returns how many. */
  alignAllSmallMisalignments: () => number;
  setConnectJointTolerance: (tol: number) => void;
  setConnectFeedback: (fb: { ok: boolean; message: string } | null) => void;
  setInspectedIssue: (issue: { movingIds: string[]; obstacleIds: string[] } | null) => void;
  setProblemsPanelOpen: (open: boolean) => void;
  setPartSearchOpen: (open: boolean) => void;
  setTutorialOpen: (open: boolean) => void;
  setLeftSidebarOpen: (open: boolean, overlayExclusive?: boolean) => void;
  setRightSidebarOpen: (open: boolean, overlayExclusive?: boolean) => void;
  toggleLeftSidebar: (overlayExclusive?: boolean) => void;
  toggleRightSidebar: (overlayExclusive?: boolean) => void;
  setLeftSidebarTab: (tab: LeftSidebarTab) => void;
  openLeftSidebarWithTab: (tab: LeftSidebarTab, overlayExclusive?: boolean) => void;
  setViewportMaximized: (maximized: boolean, isOverlay?: boolean) => void;
  toggleViewportMaximized: (isOverlay?: boolean) => void;
  showViewportToast: (text: string) => void;
  setIsolatedAssemblyId: (id: string | null) => void;
  setActiveTool: (tool: ToolMode) => void;
  setConnectGizmoMode: (mode: 'off' | 'move' | 'rotate') => void;
  toggleAlignPin: (partIds: string[]) => void;
  removeAlignPin: (partId: string) => void;
  clearAlignPins: () => void;
  markDirty: () => void;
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
  setShowCollisionXRay: (show: boolean) => void;
  setViewportTheme: (theme: 'dark' | 'light') => void;
  setRenderStyle: (style: 'matte' | 'clay' | 'glossy') => void;
  setBuildStepsOpen: (open: boolean) => void;
  setBuildStepLimit: (limit: number | null) => void;
  jumpToHistoryIndex: (index: number) => void;
  truncatePartsToStep: (stepCount: number) => void;
  setActiveSnapCandidate: (candidate: SnapCandidate | null) => void;
  setHoveredId: (id: string | null) => void;
  triggerCamera: (preset: CameraPreset) => void;
  toggleFavoritePart: (partId: string) => void;
  addMeasurePoint: (pt: Vec3) => void;
  clearMeasurePoints: () => void;

  // Selection
  selectPart: (id: string, additive?: boolean, ignoreGroup?: boolean) => void;
  setSelectedIds: (ids: string[], additive?: boolean) => void;
  selectAllParts: () => void;
  selectConnectedAssembly: () => void;
  selectSamePartType: () => void;
  clearSelection: () => void;

  // Flexible elements (hoses, cables, flex axles, chains)
  /** Control point being edited with the viewport gizmo */
  flexEditPoint: { groupId: string; index: number } | null;
  setFlexEditPoint: (v: { groupId: string; index: number } | null) => void;
  /** Sets a flexible element's path points and re-places its member parts along the new curve */
  applyFlexPoints: (
    groupId: string,
    points: FlexPathPoint[],
    options?: { recordHistory?: boolean; up?: Vec3 }
  ) => void;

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
  setSelectionColor: (color: string, opacity?: number) => void;
  toggleAxisLock: (axis: 'x' | 'y' | 'z') => void;
  applySnapCandidate: (candidate: SnapCandidate) => void;
  applyDirectConnection: (
    candidate: SnapCandidate,
    movingPartIds: string[],
    recordPhysicalConnection: boolean
  ) => void;
  applySolvedConnectTransforms: (
    transforms: Map<string, { position: Vec3; quaternion: Quat }>,
    newConnection?: Omit<Connection, 'id'>,
    replacements?: Map<string, PartInstance[]>
  ) => void;
  cloneAndSnapCandidate: (candidate: SnapCandidate) => void;
  removeConnection: (connectionId: string) => void;
  pruneConnections: () => void;

  // Groups, Visibility, Copy/Paste, Duplicate, Mirror
  groupSelection: () => void;
  ungroupSelection: () => void;
  selectGroup: (groupId: string, additive?: boolean) => void;
  renameGroup: (groupId: string, name: string) => void;
  setGroupParent: (groupId: string, parentId: string | null) => void;
  movePartsToGroup: (partIds: string[], targetGroupId: string | null) => void;
  autoGroupConnectedParts: () => void;
  togglePartVisibility: (partIds: string[]) => void;
  hideSelectedParts: () => void;
  showAllParts: () => void;
  toggleGroupVisibility: (groupId: string) => void;
  copySelection: () => void;
  pasteClipboard: () => void;
  duplicateSelection: () => void;
  mirrorSelection: (axis: MirrorAxis) => void;
  alignSelection: (axis: 'x' | 'y' | 'z') => void;

  // Project Persistence
  setProjectName: (name: string) => void;
  newProject: () => void;
  loadProject: (project: ProjectData) => void;
  setModelLoadingProgress: (p: { name: string; loaded: number; total: number; stage?: string } | null) => void;
  loadModelWithProgress: (project: ProjectData) => Promise<void>;
  toProjectData: () => ProjectData;
  markSaved: () => void;
}

export interface PreviewSession {
  rest: Map<string, RestPose>;
  restParts: PartInstance[];
  unshiftedRestParts: PartInstance[];
  baseGearboxSelectors: GearboxSelectorSpec[];
  activeSelectorStates: Record<string, -1 | 0 | 1>;
  analysis: MechanismAnalysis;
  collisionContext: CollisionContext;
  modeLimits: Map<string, MotionLimits>;
  /** Per motion: whether posing it changes the space its parts fill (see modeChangesOccupiedSpace). */
  modeChangesSpace: Map<string, boolean>;
  /** Per motion: the stationary parts that stop it at the ends of its own range. */
  modeLimitBlockers: Map<string, Set<string>>;
  modeBaselineOverlaps: Map<string, Set<string> | undefined>;
  boundaryProbeCache: Map<string, BoundaryCollisionProbe | null>;
  partCount: number;
  gearboxBaseX: Record<string, number>;
  gearboxCoupling: GearboxCouplingTable;
  remoteLayout: RemoteControlLayout | null;
  vehicleFootprint: VehicleFootprint | null;
  vehiclePose: VehiclePose;
  /** Gravity rest on the floor of the current mechanism pose (body settles / tilts on its wheels). */
  vehicleSettle: GroundSettle;
  /** Settle of the rest pose; settles are applied relative to it so the rest pose never jumps. */
  restSettle: GroundSettle | null;
  /** Rubber bands with the motions that stretch them (springs back toward rest) */
  rubberBands: RubberBandSpec[];
  bandModes: BandModeLoad[];
}

/** A motion that stretches a rubber band, and which way: value > 0, value < 0 or both. */
export interface BandModeLoad {
  band: number;
  modeId: string;
  stretchesPos: boolean;
  stretchesNeg: boolean;
}

/** The bands of the current preview session, posed whenever motion poses are applied */
let activeBands: { specs: RubberBandSpec[]; rest: Map<string, RestPose> } | null = null;

/** Pose updates plus the pose (and stretch) of every rubber band whose anchors they move. */
function withRubberBandPoses<T extends { id: string; position: Vec3; quaternion: Quat }>(
  updates: T[]
): Array<T | { id: string; position: Vec3; quaternion: Quat; scale: Vec3 }> {
  if (!activeBands || activeBands.specs.length === 0) return updates;
  const byId = new Map<string, { position: Vec3; quaternion: Quat }>(updates.map((u) => [u.id, u]));
  const rest = activeBands.rest;
  const restOf: PoseLookup = (id) => rest.get(id);
  const nowOf: PoseLookup = (id) => byId.get(id) ?? rest.get(id);
  const out: Array<T | { id: string; position: Vec3; quaternion: Quat; scale: Vec3 }> = [...updates];
  for (const spec of activeBands.specs) {
    const pose = bandPose(spec, nowOf, restOf);
    if (pose) out.push(pose);
  }
  return out;
}

const BAND_PROBE_STEP = 0.1;
/** Time constant (s) of a rubber band pulling its motion back to rest */
const BAND_RETURN_TIME = 0.12;

/** Which motions stretch which band: probed one motion at a time from the rest pose. */
function findBandModes(analysis: MechanismAnalysis, rest: Map<string, RestPose>, bands: RubberBandSpec[]): BandModeLoad[] {
  if (bands.length === 0) return [];
  const loads: BandModeLoad[] = [];
  const modes = analysis.assemblies.flatMap(getAssemblyModes);
  bands.forEach((spec, band) => {
    const anchorIds = new Set(spec.anchors.map((a) => a.partId));
    for (const mode of modes) {
      if (!mode.members.some((m) => anchorIds.has(m.partId))) continue;
      const stretchAt = (value: number) => {
        const byId = new Map(composePreviewPoses(analysis, rest, { [mode.id]: value }).map((u) => [u.id, u]));
        return bandStretch(spec, (id) => byId.get(id) ?? rest.get(id));
      };
      const pos = stretchAt(BAND_PROBE_STEP);
      const neg = stretchAt(-BAND_PROBE_STEP);
      const stretchesPos = pos > 1e-3;
      const stretchesNeg = neg > 1e-3;
      if (stretchesPos || stretchesNeg) loads.push({ band, modeId: mode.id, stretchesPos, stretchesNeg });
    }
  });
  return loads;
}

function getModePartIds(analysis: MechanismAnalysis, modeId: string): Set<string> {
  const ids = new Set<string>();
  const mode = analysis.assemblies.flatMap(getAssemblyModes).find((m) => m.id === modeId);
  for (const member of mode?.members ?? []) ids.add(member.partId);

  for (const loop of analysis.chainLoops ?? []) {
    const matches =
      loop.modeId === modeId || (loop.drivers ?? []).some((d) => d.modeId === modeId);
    if (!matches) continue;
    for (const link of loop.links) ids.add(link.partId);
  }

  for (const sc of analysis.sliderCranks ?? []) {
    if ((sc.crankPartId && ids.has(sc.crankPartId)) || ids.has(sc.rodPartId)) {
      ids.add(sc.rodPartId);
      ids.add(sc.pistonPartId);
    }
  }

  // A changeover drum slides its fork and ring as it turns
  for (const sel of analysis.gearboxSelectors ?? []) {
    if (sel.drum?.modeId !== modeId) continue;
    ids.add(sel.ringPartId);
    for (const id of sel.drum.followerPartIds) ids.add(id);
  }
  return ids;
}

function getModeMaxScanRad(
  analysis: MechanismAnalysis,
  modeId: string,
  restParts: PartInstance[]
): number {
  let ownerAsm = null;
  let targetMode = null;
  for (const asm of analysis.assemblies) {
    const found = getAssemblyModes(asm).find((m) => m.id === modeId);
    if (found) {
      ownerAsm = asm;
      targetMode = found;
      break;
    }
  }
  if (!targetMode) return Math.PI;
  const mechId = modeId.replace(/^mode-/, '');
  const comp = (analysis.kinematicComponents ?? []).find((c) =>
    c.drivers.some((d) => d.mechanismId === mechId)
  );
  if (comp?.joints.some((j) => j.gear?.kind === 'screw')) {
    const partById = new Map(restParts.map((p) => [p.id, p]));
    const strokeRate = computeModeStrokeRate(targetMode, partById);
    if (strokeRate > 1e-4) {
      return Math.min(Math.PI * 24, Math.max(Math.PI * 0.5, 6.0 / strokeRate));
    }
    return Math.PI * 16;
  }
  if (
    comp?.hasClosedLoop &&
    (ownerAsm?.kind === 'geartrain' || targetMode.members.some((m) => Math.abs(m.ratio) < 0.6))
  ) {
    return Math.PI * 2;
  }
  return Math.PI;
}

/** Whether posing a motion changes the space its parts fill (false for a wheel spinning in place). */
function modeChangesOccupiedSpace(session: PreviewSession, modeId: string): boolean {
  let changes = session.modeChangesSpace.get(modeId);
  if (changes === undefined) {
    const ids = getModePartIds(session.analysis, modeId);
    const updates = composePreviewPoses(session.analysis, session.rest, { [modeId]: 1 }).filter((u) => ids.has(u.id));
    changes = posesChangeOccupiedSpace(updates, session.collisionContext);
    session.modeChangesSpace.set(modeId, changes);
  }
  return changes;
}

/** The stationary parts that stop a motion at the ends of its own range (none where it is free). */
function getModeLimitBlockers(
  session: PreviewSession,
  modeId: string,
  limits: MotionLimits,
  selectorStates?: Record<string, -1 | 0 | 1>
): Set<string> {
  const key = `${modeId}@${limits.minRad.toFixed(4)},${limits.maxRad.toFixed(4)}`;
  let blockers = session.modeLimitBlockers.get(key);
  if (!blockers) {
    blockers = new Set<string>();
    const movedIds = getModePartIds(session.analysis, modeId);
    const stationaryIds = new Set(session.restParts.filter((p) => !movedIds.has(p.id)).map((p) => p.id));
    const evaluate = (rad: number) =>
      composePreviewPoses(session.analysis, session.rest, { [modeId]: rad }, selectorStates).filter((u) =>
        movedIds.has(u.id)
      );
    const ends: Array<[boolean, number, 1 | -1]> = [
      [limits.boundedNeg, limits.minRad, -1],
      [limits.boundedPos, limits.maxRad, 1],
    ];
    for (const [bounded, rad, dir] of ends) {
      if (!bounded) continue;
      const probe = probeBoundaryCollisions(evaluate, rad, dir, session.restParts, session.collisionContext, stationaryIds);
      for (const id of probe?.obstacleIds ?? []) blockers.add(id);
    }
    session.modeLimitBlockers.set(key, blockers);
  }
  return blockers;
}

export function getPreviewModeLimits(
  session: PreviewSession,
  modeId: string,
  activeModeValues?: Record<string, number>,
  selectorStates?: Record<string, -1 | 0 | 1>
): MotionLimits {
  // The range of a motion depends on another posed motion in two ways only. A motion of the same
  // assembly poses its parts too, so its value counts, unless it merely spins parts in place
  // (a wheel on its axle). A motion elsewhere takes its parts out of the obstacles, which only
  // widens the range if one of them is what stops this motion on its own, and never depends on
  // how far it is posed. Anything else would rescan the whole range on every frame it moves.
  const asmOf = (id: string) =>
    session.analysis.assemblies.find((a) => getAssemblyModes(a).some((m) => m.id === id))?.id;
  const ownAsm = asmOf(modeId);
  const otherActiveEntries = Object.entries(activeModeValues ?? {})
    .filter(([k, v]) => k !== modeId && Math.abs(v) > 1e-4)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const coupledEntries = otherActiveEntries.filter(
    ([k]) => asmOf(k) === ownAsm && modeChangesOccupiedSpace(session, k)
  );
  const scan = (coupled: Array<[string, number]>, elsewhereIds: string[]): MotionLimits => {
    const cacheKey =
      coupled.length === 0 && elsewhereIds.length === 0
        ? modeId
        : `${modeId}|${coupled.map(([k, v]) => `${k}=${v.toFixed(2)}`).join(',')}|${elsewhereIds.join(',')}`;
    let cached = session.modeLimits.get(cacheKey);
    if (!cached) {
      const catchSel = (session.analysis.gearboxSelectors ?? []).find(
        (sel) => sel.catchCluster?.modeId === modeId
      );
      if (catchSel?.catchCluster && Math.abs(catchSel.catchCluster.angleForPosShift) > 1e-6) {
        const minAbs = catchSel.negGearPartId ? -1 : 0;
        const maxAbs = catchSel.posGearPartId ? 1 : 0;
        const stepRad =
          catchSel.catchCluster.angleForPosShift / (catchSel.catchCluster.modeAxisSign ?? 1);
        const a1 = minAbs * stepRad;
        const a2 = maxAbs * stepRad;
        cached = {
          minRad: Math.min(a1, a2),
          maxRad: Math.max(a1, a2),
          boundedNeg: true,
          boundedPos: true,
        };
        session.modeLimits.set(cacheKey, cached);
        return cached;
      }

      const modeMovedIds = getModePartIds(session.analysis, modeId);
      const otherValuesObj: Record<string, number> = {};
      const allMovedIds = new Set(modeMovedIds);
      for (const [k, v] of coupled) {
        otherValuesObj[k] = v;
        for (const id of getModePartIds(session.analysis, k)) allMovedIds.add(id);
      }
      const notObstacleIds = new Set(allMovedIds);
      for (const k of elsewhereIds) {
        for (const id of getModePartIds(session.analysis, k)) notObstacleIds.add(id);
      }
      const stationaryIds = new Set(
        session.restParts.filter((p) => !notObstacleIds.has(p.id)).map((p) => p.id)
      );
      const maxScanRad = getModeMaxScanRad(session.analysis, modeId, session.restParts);
      let lastFeasible = true;
      cached = findMotionLimits(
        (angleRad) => {
          const res = composePreviewPosesWithMeta(
            session.analysis,
            session.rest,
            { ...otherValuesObj, [modeId]: angleRad },
            selectorStates
          );
          lastFeasible = res.feasible;
          return allMovedIds.size > 0
            ? res.updates.filter((u) => allMovedIds.has(u.id))
            : res.updates;
        },
        session.restParts,
        session.collisionContext,
        stationaryIds,
        maxScanRad,
        () => lastFeasible
      );
      if (cacheKey !== modeId && session.modeLimits.size > 64) {
        for (const k of session.modeLimits.keys()) {
          if (k.includes('|')) session.modeLimits.delete(k);
        }
      }
      session.modeLimits.set(cacheKey, cached);
    }
    return cached;
  };

  const alone = scan([], []);
  if (otherActiveEntries.length === 0) return alone;
  // A posed motion elsewhere stops being an obstacle; once it is out of the way the next stop may
  // be another posed motion (a clamshell behind both a hood and the doors), so repeat until no
  // posed motion's part is what stops this one
  const elsewhereIds: string[] = [];
  let reach = alone;
  for (;;) {
    const blockers = getModeLimitBlockers(session, modeId, reach, selectorStates);
    const more = otherActiveEntries
      .filter(([k]) => !elsewhereIds.includes(k) && asmOf(k) !== ownAsm)
      .filter(([k]) => [...getModePartIds(session.analysis, k)].some((id) => blockers.has(id)))
      .map(([k]) => k);
    if (more.length === 0) break;
    elsewhereIds.push(...more);
    elsewhereIds.sort();
    reach = scan([], elsewhereIds);
  }
  if (coupledEntries.length === 0) return reach;
  return scan(coupledEntries, elsewhereIds);
}

/**
 * A ring shifted by a drum or lever is in whatever gear its driver now holds it: when the moved
 * modes include such a driver, the new selector states (and the controls they change), else null.
 */
function followDrivenSelectors(
  session: PreviewSession,
  states: Record<string, -1 | 0 | 1>,
  values: Record<string, number>,
  movedModeIds: string[]
): Pick<StudioState, 'gearboxSelectorStates' | 'previewSession'> | null {
  const moved = new Set(movedModeIds);
  const wanted: Record<string, -1 | 0 | 1> = {};
  for (const sel of session.baseGearboxSelectors) {
    const driver = sel.drum?.modeId ?? sel.catchCluster?.modeId;
    if (!driver || !moved.has(driver)) continue;
    const st = drivenSelectorState(sel, values);
    if (st !== undefined && st !== (states[sel.id] ?? 0)) wanted[sel.id] = st;
  }
  if (Object.keys(wanted).length === 0) return null;
  const next = engageSelectors(session.gearboxCoupling, states, wanted);
  if (Object.keys(wanted).every((id) => next[id] === (states[id] ?? 0))) return null;
  const remoteLayout = discoverRemoteControls(
    session.analysis,
    session.restParts,
    session.baseGearboxSelectors,
    next,
    Object.keys(session.gearboxBaseX).length > 0
  );
  return {
    gearboxSelectorStates: next,
    previewSession: { ...session, activeSelectorStates: next, remoteLayout },
  };
}

/** Selector states of the model as built: each ring in the gear it was assembled in. */
function restSelectorStates(selectors: GearboxSelectorSpec[]): Record<string, -1 | 0 | 1> {
  return Object.fromEntries(selectors.map((sel) => [sel.id, sel.restState ?? 0]));
}

function buildPreviewSession(parts: PartInstance[], connections: Connection[]): PreviewSession {
  const analysis = analyzeMechanisms(parts, connections);
  const gearboxBaseX: Record<string, number> = {};
  for (const id of GEARBOX_SLIDING_PART_IDS) {
    const p = parts.find((part) => part.id === id);
    if (p) gearboxBaseX[id] = p.position[0];
  }
  const baseGearboxSelectors = analysis.gearboxSelectors ?? [];
  const hasGearboxSlide = Object.keys(gearboxBaseX).length > 0;
  const gearboxCoupling = buildGearboxCouplingTable(analysis);
  const remoteLayout = discoverRemoteControls(
    analysis,
    parts,
    baseGearboxSelectors,
    restSelectorStates(baseGearboxSelectors),
    hasGearboxSlide
  );
  const vehicleFootprint = computeVehicleFootprint(parts, remoteLayout, analysis);
  const rest = new Map(parts.map((p) => [p.id, { position: p.position, quaternion: p.quaternion }]));
  const bands = detectRubberBands(parts);
  activeBands = { specs: bands, rest };
  const session: PreviewSession = {
    rest,
    restParts: parts,
    unshiftedRestParts: parts,
    baseGearboxSelectors,
    activeSelectorStates: restSelectorStates(baseGearboxSelectors),
    analysis,
    // A band stretches over the parts it loops: never an obstacle to them
    collisionContext: buildCollisionContext(
      bands.length > 0 ? parts.filter((p) => !isRubberBandPart(p)) : parts,
      analysis.mates ?? [],
      { checkRestOverlaps: false }
    ),
    modeLimits: new Map(),
    modeChangesSpace: new Map(),
    modeLimitBlockers: new Map(),
    modeBaselineOverlaps: new Map(),
    boundaryProbeCache: new Map(),
    partCount: parts.length,
    gearboxBaseX,
    gearboxCoupling,
    remoteLayout,
    vehicleFootprint,
    vehiclePose: { ...ZERO_VEHICLE_POSE },
    vehicleSettle: { ...ZERO_GROUND_SETTLE },
    restSettle: null,
    rubberBands: bands,
    bandModes: findBandModes(analysis, rest, bands),
  };
  warmChannelLimits(session);
  return session;
}

/**
 * Scans the travel of every remote-control channel while the browser is idle, so the first
 * press of a control does not stall for the whole scan. Stops once the session is replaced.
 */
function warmChannelLimits(session: PreviewSession): void {
  if (typeof window === 'undefined' || typeof window.requestIdleCallback !== 'function') return;
  const pending = (session.remoteLayout?.channels ?? []).filter((c) => !c.continuous).map((c) => c.modeId);
  const next = () => {
    const modeId = pending.shift();
    if (!modeId || useStudioStore.getState().previewSession?.modeLimits !== session.modeLimits) return;
    const limits = getPreviewModeLimits(session, modeId);
    getModeLimitBlockers(session, modeId, limits);
    window.requestIdleCallback(next);
  };
  window.requestIdleCallback(next);
}

function skipsLimits(skip: boolean | ReadonlySet<string> | undefined, modeId: string): boolean {
  return typeof skip === 'boolean' ? skip : Boolean(skip?.has(modeId));
}

function expandGearboxCoupledValues(
  session: PreviewSession,
  selectorStates: Record<string, -1 | 0 | 1>,
  prevValues: Record<string, number>,
  clampedPatch: Record<string, number>,
  skipLimits: boolean | ReadonlySet<string>
): Record<string, number> {
  const merged: Record<string, number> = { ...prevValues, ...clampedPatch };
  for (const [modeId, targetVal] of Object.entries(clampedPatch)) {
    const train = engagedDriveTrain(session.gearboxCoupling, selectorStates, modeId);
    const prev = prevValues[modeId] ?? 0;
    // Engaged paths that disagree lock the box: nothing in it turns
    if (!train) {
      merged[modeId] = prev;
      continue;
    }
    if (train.size === 1) continue;
    let delta = targetVal - prev;
    if (!skipsLimits(skipLimits, modeId)) {
      // Every shaft the train turns stops it at its own limits
      let lo = -Infinity;
      let hi = Infinity;
      for (const [other, f] of train) {
        if (other === modeId || Math.abs(f) < 1e-9) continue;
        const lim = getPreviewModeLimits(session, other);
        const cur = prevValues[other] ?? 0;
        const atMin = lim.boundedNeg ? (lim.minRad - cur) / f : f > 0 ? -Infinity : Infinity;
        const atMax = lim.boundedPos ? (lim.maxRad - cur) / f : f > 0 ? Infinity : -Infinity;
        lo = Math.max(lo, Math.min(atMin, atMax));
        hi = Math.min(hi, Math.max(atMin, atMax));
      }
      delta = lo > hi ? 0 : Math.max(lo, Math.min(hi, delta));
    }
    merged[modeId] = prev + delta;
    for (const [other, f] of train) {
      if (other !== modeId) merged[other] = (prevValues[other] ?? 0) + delta * f;
    }
  }
  return merged;
}

/** Applies the vehicle pose plus the current ground settle to the live vehicle group. */
function applySettledVehicleTransform(session: PreviewSession, prevPose: VehiclePose): void {
  if (!session.vehicleFootprint) return;
  const pose = session.vehiclePose;
  const settled = composeSettledPose(pose, session.vehicleSettle, session.restSettle ?? ZERO_GROUND_SETTLE);
  const tf = computeVehicleGroupTransform(settled, session.vehicleFootprint);
  applyLiveVehicleTransform(tf.position, tf.quaternion, [
    pose.x - prevPose.x,
    pose.y - prevPose.y,
    pose.z - prevPose.z,
  ]);
}

/**
 * Recomputes how the posed model rests on the floor (e.g. a suspension pushing a wheel down
 * lifts and tilts the body). Returns true when the settle changed.
 */
function updateGroundSettle(
  session: PreviewSession,
  updates: Array<{ id: string; position: Vec3; quaternion: Quat }>
): boolean {
  if (!session.vehicleFootprint) return false;
  if (!session.restSettle) session.restSettle = computeGroundSettle(session.restParts, session.vehicleFootprint);
  const byId = new Map(updates.map((u) => [u.id, u]));
  // A part spinning in place on its axle (a wheel, a crank disk, a cam) keeps its rest contact:
  // an off-centre disk hanging below the chassis would otherwise lift the model on every turn
  const posed = session.restParts.map((p) => {
    const u = byId.get(p.id);
    if (!u) return p;
    const spinsInPlace =
      Math.hypot(u.position[0] - p.position[0], u.position[1] - p.position[1], u.position[2] - p.position[2]) < 1e-3;
    return spinsInPlace ? p : { ...p, position: u.position, quaternion: u.quaternion };
  });
  const next = computeGroundSettle(posed, session.vehicleFootprint);
  const prev = session.vehicleSettle;
  const changed =
    Math.abs(next.dy - prev.dy) > 1e-5 ||
    Math.abs(next.pitch - prev.pitch) > 1e-6 ||
    Math.abs(next.roll - prev.roll) > 1e-6;
  session.vehicleSettle = next;
  return changed;
}

function stepLiveVehicleFromModes(
  session: PreviewSession,
  prevValues: Record<string, number>,
  nextValues: Record<string, number>,
  preset: PreviewScenePreset,
  updates?: Array<{ id: string; position: Vec3; quaternion: Quat }>
): void {
  if (!session.vehicleFootprint) return;
  const settleChanged = updates ? updateGroundSettle(session, updates) : false;
  const nextPose = session.remoteLayout
    ? integrateVehicleMotion(
        session.vehiclePose,
        prevValues,
        nextValues,
        session.remoteLayout,
        session.analysis,
        session.vehicleFootprint,
        preset
      )
    : null;
  if (!nextPose && !settleChanged) return;
  const prevPose = session.vehiclePose;
  if (nextPose) session.vehiclePose = nextPose;
  applySettledVehicleTransform(session, prevPose);
}

function applyPoseUpdates(
  parts: PartInstance[],
  motionUpdates: Array<{ id: string; position: Vec3; quaternion: Quat }>
): PartInstance[] | null {
  const updates: Array<{ id: string; position: Vec3; quaternion: Quat; scale?: Vec3 }> = withRubberBandPoses(motionUpdates);
  if (hasLivePreviewSlots()) {
    applyLivePreviewPoses(updates);
    return null;
  }
  const map = new Map(updates.map((u) => [u.id, u]));
  return parts.map((p) => {
    const u = map.get(p.id);
    if (!u) return p;
    return u.scale ? { ...p, position: u.position, quaternion: u.quaternion, scale: u.scale } : { ...p, position: u.position, quaternion: u.quaternion };
  });
}

function applyRestPartsState(
  s: StudioState,
  resolved: PartInstance[]
): Partial<StudioState> {
  if (s.previewSession) {
    clearLivePreviewPoses();
    const nextSession = buildPreviewSession(resolved, s.connections);
    const updates = new Map(
      composePreviewPoses(nextSession.analysis, nextSession.rest, s.previewModeValues, s.gearboxSelectorStates).map((u) => [u.id, u])
    );
    return {
      previewSession: nextSession,
      previewCollisionDebug: null,
      parts: resolved.map((p) => {
        const u = updates.get(p.id);
        return u ? { ...p, position: u.position, quaternion: u.quaternion } : p;
      }),
    };
  }
  return { parts: resolved, previewCollisionDebug: null };
}

/**
 * The parts the viewport shows: the build up to the current step, without hidden parts, and in
 * preview only the isolated assembly when one is isolated.
 */
export function selectDisplayedParts(
  s: Pick<StudioState, 'parts' | 'buildStepLimit' | 'hiddenPartIds' | 'editorMode' | 'isolatedAssemblyId'> & {
    previewSession: { analysis: MechanismAnalysis } | null;
  }
): PartInstance[] {
  const stepParts = s.buildStepLimit !== null ? s.parts.slice(0, s.buildStepLimit) : s.parts;
  const hiddenSet = new Set(s.hiddenPartIds);
  const visible = hiddenSet.size > 0 ? stepParts.filter((p) => !hiddenSet.has(p.id)) : stepParts;
  if (s.editorMode !== 'preview' || !s.isolatedAssemblyId || !s.previewSession) return visible;
  const asm = s.previewSession.analysis.assemblies.find((a) => a.id === s.isolatedAssemblyId);
  if (!asm) return visible;
  const isoSet = new Set(asm.partIds);
  return visible.filter((p) => isoSet.has(p.id));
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
  flexEditPoint: null,

  past: [],
  future: [],

  selectedIds: [],
  hoveredId: null,
  hiddenPartIds: [],
  clipboard: null,

  editorMode: 'edit',
  isolatedAssemblyId: null,
  previewSession: null,
  previewModeValues: {},
  previewHeldModeId: null,
  previewSelectedPart: null,
  previewCollisionDebug: null,
  previewCollisionCount: 0,
  inspectedIssue: null,
  problemsPanelOpen: false,
  partSearchOpen: false,
  tutorialOpen: false,
  leftSidebarOpen: !isCompactWindow(),
  rightSidebarOpen: !isCompactWindow(),
  viewportMaximized: false,
  leftSidebarTab: isCompactWindow() ? 'models' : 'all',
  _preMaximizeSidebars: null,
  viewportToast: null,
  motorPlaying: true,
  motorRpm: 60,
  gearboxSlideX: 0,
  gearboxSelectorStates: {},
  previewEnvironment: {
    preset: 'studio',
    surfaceType: 'sand',
    groundColor: '#cbb086',
    cameraFollow: true,
    atmosphere: 'day',
  },
  modelLoadingProgress: null,
  activeTool: 'move',
  snapEnabled: true,
  snapDistance: 0.75,
  rotationStepDeg: 15,
  fineTransform: false,
  rotationPivotMode: 'auto_joint',
  activePivotConnectionId: null,
  showEdges: true,
  showConnectors: false,
  showCollisionXRay: false,
  alignPinnedIds: [],
  connectGizmoMode: 'off',
  connectJointTolerance: 0.05,
  connectFeedback: null,
  viewportTheme: 'dark',
  renderStyle: 'matte',
  buildStepsOpen: false,
  buildStepLimit: null,
  activeSnapCandidate: null,

  favoritePartIds: ['ldraw-32316', 'ldraw-2780', 'ldraw-3705'],
  recentPartIds: [],

  measurePoints: [],
  cameraCommand: null,

  setEditorMode: (mode) =>
    set((s) => {
      clearLivePreviewPoses();
      resetLiveVehicleTransform();
      // Leaving preview: restore the unshifted rest pose, the simulation must not edit the model
      const session = s.previewSession;
      const parts =
        mode === 'edit' && session
          ? session.unshiftedRestParts
          : s.parts;
      const firstMotor = parts.find((p) => p.partId === 'motor-m' || p.mechanical?.rpm !== undefined);
      const previewSession = mode === 'preview' ? buildPreviewSession(parts, s.connections) : null;
      return {
        editorMode: mode,
        parts,
        previewSession,
        previewModeValues: {},
        previewCollisionDebug: null,
        previewCollisionCount: 0,
        motorRpm: firstMotor?.mechanical?.rpm ?? s.motorRpm,
        gearboxSlideX: 0,
        gearboxSelectorStates: previewSession?.activeSelectorStates ?? {},
        isolatedAssemblyId: mode === 'edit' ? null : s.isolatedAssemblyId,
        previewSelectedPart: null,
        selectedIds: mode === 'preview' ? [] : s.selectedIds,
        hoveredId: null,
        activeSnapCandidate: null,
      };
    }),
  syncPreviewSession: () =>
    set((s) => {
      if (s.editorMode !== 'preview') return s;
      if (s.previewSession && s.previewSession.partCount === s.parts.length) return s;
      clearLivePreviewPoses();
      resetLiveVehicleTransform();
      const firstMotor = s.parts.find((p) => p.partId === 'motor-m' || p.mechanical?.rpm !== undefined);
      // The scene was replaced or edited: its current pose becomes the new rest pose
      const previewSession = buildPreviewSession(s.parts, s.connections);
      return {
        previewSession,
        previewModeValues: {},
        previewCollisionDebug: null,
        previewCollisionCount: 0,
        motorRpm: firstMotor?.mechanical?.rpm ?? s.motorRpm,
        gearboxSlideX: 0,
        gearboxSelectorStates: previewSession.activeSelectorStates,
        isolatedAssemblyId: null,
        previewSelectedPart: null,
      };
    }),
  setPreviewModeValue: (modeId, value) =>
    set((s) => {
      const session = s.previewSession;
      if (!session) return s;
      const limits = getPreviewModeLimits(
        session,
        modeId,
        s.previewModeValues,
        s.gearboxSelectorStates
      );
      let clamped = value;
      if (limits.boundedNeg && clamped < limits.minRad) clamped = limits.minRad;
      if (limits.boundedPos && clamped > limits.maxRad) clamped = limits.maxRad;

      const atNeg = limits.boundedNeg && value <= limits.minRad + 0.02;
      const atPos = limits.boundedPos && value >= limits.maxRad - 0.02;
      const prevClamped = s.previewModeValues[modeId] ?? 0;
      if (Math.abs(clamped - prevClamped) < 1e-6) {
        if (atNeg && session.boundaryProbeCache.has(`${modeId}:-1`) && s.previewCollisionDebug) return s;
        if (atPos && session.boundaryProbeCache.has(`${modeId}:1`) && s.previewCollisionDebug) return s;
        if (!atNeg && !atPos && s.previewCollisionDebug === null) return s;
      }

      const previewModeValues = expandGearboxCoupledValues(
        session,
        s.gearboxSelectorStates,
        s.previewModeValues,
        { [modeId]: clamped },
        false
      );
      const composed = composePreviewPoses(
        session.analysis,
        session.rest,
        previewModeValues,
        s.gearboxSelectorStates
      );

      let previewCollisionDebug: BoundaryCollisionProbe | null = null;
      let previewCollisionCount = 0;

      const hasOtherActiveModes = Object.entries(s.previewModeValues).some(
        ([k, v]) => k !== modeId && Math.abs(v) > 1e-4
      );
      const evaluateMode = (angleRad: number) =>
        composePreviewPoses(
          session.analysis,
          session.rest,
          expandGearboxCoupledValues(
            session,
            s.gearboxSelectorStates,
            s.previewModeValues,
            { [modeId]: angleRad },
            true
          ),
          s.gearboxSelectorStates
        );

      if (hasOtherActiveModes) {
        if (!session.modeBaselineOverlaps.has(modeId)) {
          const baselineRes = detectPoseCollisions(
            evaluateMode(0),
            session.restParts,
            session.collisionContext,
            session.analysis.anchoredIds,
            undefined,
            { skipUnchanged: false }
          );
          session.modeBaselineOverlaps.set(modeId, baselineRes.collidingPairs);
        }
        const curRes = detectPoseCollisions(
          composed,
          session.restParts,
          session.collisionContext,
          session.analysis.anchoredIds,
          session.modeBaselineOverlaps.get(modeId)
        );
        previewCollisionCount = curRes.count;
        if (curRes.count > 0 && curRes.movingCollidingIds && curRes.obstacleCollidingIds) {
          previewCollisionDebug = {
            movingIds: Array.from(curRes.movingCollidingIds),
            obstacleIds: Array.from(curRes.obstacleCollidingIds),
            ghostUpdates: [],
          };
        }
      }

      if (!previewCollisionDebug && (atNeg || atPos)) {
        const dir: 1 | -1 = atNeg ? -1 : 1;
        const boundaryRad = atNeg ? limits.minRad : limits.maxRad;
        const cacheKey = `${modeId}:${dir}`;
        if (!session.boundaryProbeCache.has(cacheKey)) {
          let evalProbe = evaluateMode;
          let probeStaticIds = session.analysis.anchoredIds;
          if (!hasOtherActiveModes) {
            const modeMovedIds = getModePartIds(session.analysis, modeId);
            probeStaticIds = new Set(
              session.restParts.filter((p) => !modeMovedIds.has(p.id)).map((p) => p.id)
            );
            evalProbe = (angleRad: number) => {
              const res = evaluateMode(angleRad);
              return modeMovedIds.size > 0 ? res.filter((u) => modeMovedIds.has(u.id)) : res;
            };
          }
          session.boundaryProbeCache.set(
            cacheKey,
            probeBoundaryCollisions(
              evalProbe,
              boundaryRad,
              dir,
              session.restParts,
              session.collisionContext,
              probeStaticIds
            )
          );
        }
        previewCollisionDebug = session.boundaryProbeCache.get(cacheKey) ?? null;
      }

      const nextParts = applyPoseUpdates(s.parts, composed);
      stepLiveVehicleFromModes(
        session,
        s.previewModeValues,
        previewModeValues,
        s.previewEnvironment.preset,
        composed
      );
      return {
        previewModeValues,
        previewCollisionDebug,
        previewCollisionCount,
        ...(nextParts ? { parts: nextParts } : {}),
        ...followDrivenSelectors(session, s.gearboxSelectorStates, previewModeValues, [modeId]),
      };
    }),
  setPreviewHeldMode: (modeId) => set({ previewHeldModeId: modeId }),
  setPreviewSelectedPart: (selection) => set({ previewSelectedPart: selection }),
  relaxRubberBands: (dtSec) => {
    const s = get();
    const session = s.previewSession;
    if (!session || session.bandModes.length === 0) return;
    const live = hasLivePreviewSlots();
    const partById = live ? null : new Map(s.parts.map((p) => [p.id, p]));
    const nowOf: PoseLookup = (id) => (live ? getLivePreviewPose(id) : partById?.get(id)) ?? session.rest.get(id);
    const patch: Record<string, number> = {};
    for (const load of session.bandModes) {
      if (load.modeId === s.previewHeldModeId || load.modeId in patch) continue;
      const v = s.previewModeValues[load.modeId] ?? 0;
      if (Math.abs(v) < 1e-4) continue;
      // Only a band that is stretched pulls, and only the way that lets it shorten
      if (!(v > 0 ? load.stretchesPos : load.stretchesNeg)) continue;
      if (bandStretch(session.rubberBands[load.band], nowOf) < 0.005) continue;
      const next = v * Math.exp(-dtSec / BAND_RETURN_TIME);
      patch[load.modeId] = Math.abs(next) < 2e-3 ? 0 : next;
    }
    if (Object.keys(patch).length > 0) get().setPreviewModesBatch(patch);
  },
  setPreviewModesBatch: (nextValues, options) => {
    const s = get();
    const session = s.previewSession;
    if (!session) return { feasible: false, clampedValues: {} };

    const combinedValues = { ...s.previewModeValues, ...nextValues };
    const clamped: Record<string, number> = {};
    for (const [modeId, raw] of Object.entries(nextValues)) {
      let val = raw;
      if (!skipsLimits(options?.skipLimits, modeId)) {
        const limits = getPreviewModeLimits(
          session,
          modeId,
          combinedValues,
          s.gearboxSelectorStates
        );
        if (limits.boundedNeg && val < limits.minRad) val = limits.minRad;
        if (limits.boundedPos && val > limits.maxRad) val = limits.maxRad;
      }
      clamped[modeId] = val;
    }

    const previewModeValues = expandGearboxCoupledValues(
      session,
      s.gearboxSelectorStates,
      s.previewModeValues,
      clamped,
      options?.skipLimits ?? false
    );
    const res = composePreviewPosesWithMeta(
      session.analysis,
      session.rest,
      previewModeValues,
      s.gearboxSelectorStates
    );
    if (!res.feasible) {
      return { feasible: false, clampedValues: {} };
    }
    const nextParts = applyPoseUpdates(s.parts, res.updates);
    stepLiveVehicleFromModes(
      session,
      s.previewModeValues,
      previewModeValues,
      s.previewEnvironment.preset,
      res.updates
    );

    let previewCollisionDebug: BoundaryCollisionProbe | null = null;
    let previewCollisionCount = 0;
    if (options?.checkCollisions) {
      const colRes = detectPoseCollisions(
        res.updates,
        session.restParts,
        session.collisionContext,
        session.analysis.anchoredIds
      );
      previewCollisionCount = colRes.count;
      if (colRes.count > 0 && colRes.movingCollidingIds && colRes.obstacleCollidingIds) {
        previewCollisionDebug = {
          movingIds: Array.from(colRes.movingCollidingIds),
          obstacleIds: Array.from(colRes.obstacleCollidingIds),
          ghostUpdates: [],
        };
      }
    }

    set({
      previewModeValues,
      previewCollisionDebug,
      previewCollisionCount,
      ...(nextParts ? { parts: nextParts } : {}),
      ...followDrivenSelectors(session, s.gearboxSelectorStates, previewModeValues, Object.keys(clamped)),
    });
    return { feasible: res.feasible, clampedValues: clamped };
  },
  commitGearboxSelectorFromMode: (modeId) => {
    const s = get();
    const session = s.previewSession;
    if (!session) return;
    // Releasing a drum or lever settles each ring it shifts fully into the gear it is nearest
    for (const sel of session.baseGearboxSelectors) {
      if (sel.drum?.modeId !== modeId && sel.catchCluster?.modeId !== modeId) continue;
      const st = drivenSelectorState(sel, s.previewModeValues);
      if (st !== undefined) get().setGearboxSelectorState(sel.id, st);
    }
  },
  resetPreviewPose: () =>
    set((s) => {
      const session = s.previewSession;
      if (!session) return s;
      const prevPose = session.vehiclePose;
      session.vehiclePose = { ...ZERO_VEHICLE_POSE };
      session.vehicleSettle = { ...ZERO_GROUND_SETTLE };
      const resetStates = restSelectorStates(session.baseGearboxSelectors);
      const nextLayout = discoverRemoteControls(
        session.analysis,
        session.restParts,
        session.baseGearboxSelectors,
        resetStates,
        Object.keys(session.gearboxBaseX).length > 0
      );
      const nextSession: PreviewSession = {
        ...session,
        activeSelectorStates: resetStates,
        remoteLayout: nextLayout,
      };
      applyLiveVehicleTransform([0, 0, 0], [0, 0, 0, 1], [-prevPose.x, -prevPose.y, -prevPose.z]);
      resetLiveVehicleTransform();
      if (hasLivePreviewSlots()) {
        const moved = getLivePreviewMovedIds();
        const resetUpdates: Array<{ id: string; position: Vec3; quaternion: Quat }> = [];
        for (const id of moved) {
          const r = session.rest.get(id);
          if (r) resetUpdates.push({ id, position: r.position, quaternion: r.quaternion });
        }
        if (resetUpdates.length > 0) applyLivePreviewPoses(resetUpdates);
        clearLivePreviewPoses();
        return {
          gearboxSelectorStates: resetStates,
          previewModeValues: {},
          previewCollisionDebug: null,
          previewCollisionCount: 0,
          previewSession: nextSession,
        };
      }
      clearLivePreviewPoses();
      return {
        gearboxSelectorStates: resetStates,
        previewModeValues: {},
        previewCollisionDebug: null,
        previewCollisionCount: 0,
        previewSession: nextSession,
        parts: s.parts.map((p) => {
          const rest = session.rest.get(p.id);
          if (!rest) return p;
          // A stretched band goes back to its own size too
          const band = session.rubberBands.find((b) => b.bandId === p.id);
          return band
            ? { ...p, position: rest.position, quaternion: rest.quaternion, scale: p.scale && band.rest.scale }
            : { ...p, position: rest.position, quaternion: rest.quaternion };
        }),
      };
    }),
  setMotorPlaying: (playing) => set({ motorPlaying: playing }),
  setMotorRpm: (rpm) => set({ motorRpm: rpm }),
  stepMotors: (dtSec) =>
    set((s) => {
      if (s.editorMode !== 'preview' || !s.motorPlaying || Math.abs(s.motorRpm) < 0.01) return s;
      const session = s.previewSession;
      if (!session) return s;
      const motors = session.restParts.filter(
        (p) => p.partId === 'motor-m' || p.mechanical?.rpm !== undefined
      );
      if (motors.length === 0) return s;

      const allModes = session.analysis.assemblies.flatMap(getAssemblyModes);
      const motorPatch: Record<string, number> = {};
      let changed = false;
      for (const motor of motors) {
        const mate = (session.analysis.mates ?? []).find(
          (m) => m.partAId === motor.id || m.partBId === motor.id
        );
        if (!mate) continue;
        const drivenId = mate.partAId === motor.id ? mate.partBId : mate.partAId;
        const mode = allModes.find((m) =>
          m.members.some((r) => r.partId === drivenId && r.mode === 'rotate')
        );
        if (!mode) continue;
        const drivenRatio = mode.members.find((r) => r.partId === drivenId)?.ratio ?? 1;
        if (Math.abs(drivenRatio) < 1e-6) continue;
        const dir = motor.mechanical?.direction ?? 1;
        const dMotor = ((s.motorRpm * dir * 2 * Math.PI) / 60) * dtSec;
        motorPatch[mode.id] =
          (motorPatch[mode.id] ?? s.previewModeValues[mode.id] ?? 0) + dMotor / drivenRatio;
        changed = true;
      }
      if (!changed) return s;

      const nextValues = expandGearboxCoupledValues(
        session,
        s.gearboxSelectorStates,
        s.previewModeValues,
        motorPatch,
        false
      );
      const nextParts = applyPoseUpdates(
        s.parts,
        composePreviewPoses(session.analysis, session.rest, nextValues, s.gearboxSelectorStates)
      );
      stepLiveVehicleFromModes(
        session,
        s.previewModeValues,
        nextValues,
        s.previewEnvironment.preset
      );
      return {
        previewModeValues: nextValues,
        ...(nextParts ? { parts: nextParts } : {}),
      };
    }),
  setGearboxSlideX: (slideX) =>
    set((s) => {
      const session = s.previewSession;
      if (!session) return s;
      let clamped = Math.max(0, Math.min(2.0, slideX));
      // Soft mechanical detents at 0.0 (1:1), 1.0 (Neutru), and 2.0 (1:3)
      for (const detent of [0, 1.0, 2.0]) {
        if (Math.abs(clamped - detent) < 0.06) {
          clamped = detent;
          break;
        }
      }
      const shiftedRestParts = session.restParts.map((p) => {
        const baseX = session.gearboxBaseX[p.id];
        if (baseX === undefined) return p;
        return {
          ...p,
          position: [baseX + clamped, p.position[1], p.position[2]] as Vec3,
        };
      });
      // Prevent sliding parts from intersecting the fixed frame beams
      const slidingUpdates = shiftedRestParts
        .filter((p) => session.gearboxBaseX[p.id] !== undefined)
        .map((p) => ({ id: p.id, position: p.position, quaternion: p.quaternion }));
      const col = detectPoseCollisions(
        slidingUpdates,
        session.restParts,
        session.collisionContext,
        session.analysis.anchoredIds
      );
      if (col.count > 0) {
        const movingIds = col.movingCollidingIds ? Array.from(col.movingCollidingIds) : [];
        const obstacleIds = col.obstacleCollidingIds ? Array.from(col.obstacleCollidingIds) : [];
        const movingSet = col.movingCollidingIds ?? new Set<string>();
        return {
          previewCollisionDebug: {
            movingIds,
            obstacleIds,
            ghostUpdates: slidingUpdates.filter((u) => movingSet.has(u.id)),
          },
        };
      }

      clearLivePreviewPoses();
      const nextSession = buildPreviewSession(shiftedRestParts, s.connections);
      // Preserve the original unshifted positions so subsequent slides remain absolute
      nextSession.gearboxBaseX = session.gearboxBaseX;
      nextSession.unshiftedRestParts = session.unshiftedRestParts;
      nextSession.baseGearboxSelectors = session.baseGearboxSelectors;
      nextSession.activeSelectorStates = session.activeSelectorStates;
      nextSession.vehiclePose = session.vehiclePose;
      nextSession.vehicleSettle = session.vehicleSettle;
      nextSession.restSettle = session.restSettle;
      if (session.vehicleFootprint) nextSession.vehicleFootprint = session.vehicleFootprint;

      const updates = new Map(
        composePreviewPoses(
          nextSession.analysis,
          nextSession.rest,
          s.previewModeValues,
          s.gearboxSelectorStates
        ).map((u) => [u.id, u])
      );
      return {
        gearboxSlideX: clamped,
        previewCollisionDebug: null,
        previewSession: nextSession,
        parts: shiftedRestParts.map((p) => {
          const u = updates.get(p.id);
          return u ? { ...p, position: u.position, quaternion: u.quaternion } : p;
        }),
      };
    }),
  setGearboxSelectorState: (selectorId, pos) =>
    set((s) => {
      const session = s.previewSession;
      if (!session) return s;
      const nextStates: Record<string, -1 | 0 | 1> = {
        ...s.gearboxSelectorStates,
        [selectorId]: pos,
      };
      const nextLayout = discoverRemoteControls(
        session.analysis,
        session.restParts,
        session.baseGearboxSelectors,
        nextStates,
        Object.keys(session.gearboxBaseX).length > 0
      );
      const nextModeValues = { ...s.previewModeValues };
      const catchInfo = session.gearboxCoupling.catchBySelectorId.get(selectorId);
      if (catchInfo) {
        const rest = session.baseGearboxSelectors.find((e) => e.id === selectorId)?.restState ?? 0;
        nextModeValues[catchInfo.modeId] = (pos - rest) * catchInfo.stepRad;
      }
      const nextSession: PreviewSession = {
        ...session,
        activeSelectorStates: nextStates,
        remoteLayout: nextLayout,
      };
      const res = composePreviewPosesWithMeta(
        nextSession.analysis,
        nextSession.rest,
        nextModeValues,
        nextStates
      );
      const nextParts = applyPoseUpdates(s.parts, res.updates);
      return {
        gearboxSelectorStates: nextStates,
        previewModeValues: nextModeValues,
        previewCollisionDebug: null,
        previewCollisionCount: 0,
        previewSession: nextSession,
        ...(nextParts ? { parts: nextParts } : {}),
      };
    }),
  setPreviewEnvironment: (patch) =>
    set((s) => {
      const nextEnv = { ...s.previewEnvironment, ...patch };
      const session = s.previewSession;
      if (session && session.vehicleFootprint && patch.preset !== undefined) {
        const prev = session.vehiclePose;
        const nextPose = computeTerrainContactPose(
          nextEnv.preset,
          prev.x,
          prev.z,
          prev.yaw,
          session.vehicleFootprint
        );
        session.vehiclePose = nextPose;
        applySettledVehicleTransform(session, prev);
      }
      return { previewEnvironment: nextEnv };
    }),
  resetVehiclePose: () => {
    const session = get().previewSession;
    if (!session) {
      resetLiveVehicleTransform();
      return;
    }
    const prev = session.vehiclePose;
    session.vehiclePose = { ...ZERO_VEHICLE_POSE };
    applyLiveVehicleTransform([0, 0, 0], [0, 0, 0, 1], [-prev.x, -prev.y, -prev.z]);
    resetLiveVehicleTransform();
    // The mechanisms keep their pose: keep the model resting on its wheels at the centre
    applySettledVehicleTransform(session, session.vehiclePose);
  },
  autoResolveOverlaps: () =>
    set((s) => {
      const session = s.previewSession;
      const sourceParts = session ? session.restParts : s.parts;
      const mates = session?.analysis.mates ?? [];
      const { parts: resolved, resolvedCount } = autoResolvePartOverlaps(sourceParts, mates);
      if (resolvedCount === 0) return s;
      return applyRestPartsState(s, resolved);
    }),
  alignAllSmallMisalignments: () => {
    const s = get();
    const session = s.previewSession;
    const sourceParts = session ? session.restParts : s.parts;
    const res = alignSmallMisalignments(sourceParts, {
      anchoredIds: new Set(s.alignPinnedIds),
      jointTolerance: s.connectJointTolerance,
    });
    if (res.aligned === 0) {
      set({ connectFeedback: { ok: true, message: 'Niciun conector aproape aliniat de închis.' } });
      return 0;
    }
    const aligned = autoAlignGearPhases(res.parts).parts;
    set((st) => ({
      ...applyRestPartsState(st, aligned),
      connections: pruneBrokenConnections(aligned, st.connections),
      past: session
        ? st.past
        : [...st.past, cloneSnapshot({ parts: st.parts, groups: st.groups, connections: st.connections })].slice(-MAX_HISTORY),
      ...(session ? {} : { future: [] }),
      isDirty: true,
      connectFeedback: {
        ok: true,
        message: `${res.aligned} ${res.aligned === 1 ? 'îmbinare aproape aliniată închisă' : 'îmbinări aproape aliniate închise'}.`,
      },
    }));
    return res.aligned;
  },

  alignMisalignedConnector: (partAId, delta, item) =>
    set((s) => {
      const session = s.previewSession;
      const sourceParts = session ? session.restParts : s.parts;
      if (item) {
        const { mates } = detectSceneMatesCached(sourceParts);
        const hasMates = mates.some(
          (m) => m.joint !== 'gear' && (m.partAId === item.partAId || m.partBId === item.partAId)
        );
        if (hasMates) {
          const res = solveSubassemblyAlignment({
            parts: sourceParts,
            misalignedItems: [item],
            extraAnchoredIds: new Set(s.alignPinnedIds),
            jointTolerance: s.connectJointTolerance,
          });
          if (!res.ok || res.transforms.size === 0) {
            return {
              connectFeedback: {
                ok: false,
                message: res.reason ?? 'Alinierea conectorului a eșuat.',
              },
            };
          }
          const updated = sourceParts.map((p) => {
            const t = res.transforms.get(p.id);
            return t ? { ...p, position: t.position, quaternion: t.quaternion } : p;
          });
          const aligned = autoAlignGearPhases(updated).parts;
          const past = session
            ? s.past
            : [
                ...s.past,
                cloneSnapshot({
                  parts: s.parts,
                  groups: s.groups,
                  connections: s.connections,
                }),
              ].slice(-MAX_HISTORY);
          const restPatch = applyRestPartsState(s, aligned);
          return {
            ...restPatch,
            connections: pruneBrokenConnections(aligned, s.connections),
            past,
            ...(session ? {} : { future: [] }),
            isDirty: true,
            connectFeedback: {
              ok: true,
              message: res.usedTolerance
                ? `Aliniat cu toleranță ±${s.connectJointTolerance.toFixed(2)} M (${res.movedPartCount} piese, deviație max. ${res.mateResidual.toFixed(3)} M).`
                : `Aliniat exact (${res.movedPartCount} piese ajustate).`,
            },
          };
        }
      }

      let changed = false;
      const resolved = sourceParts.map((p) => {
        if (p.id !== partAId) return p;
        changed = true;
        return {
          ...p,
          position: [
            p.position[0] + delta[0],
            p.position[1] + delta[1],
            p.position[2] + delta[2],
          ] as Vec3,
        };
      });
      if (!changed) return s;
      return {
        ...applyRestPartsState(s, resolved),
        isDirty: true,
        connectFeedback: { ok: true, message: 'Conector izolat aliniat.' },
      };
    }),
  setConnectJointTolerance: (tol) =>
    set({ connectJointTolerance: Math.max(0, Math.min(0.5, tol)) }),
  setConnectFeedback: (fb) => set({ connectFeedback: fb }),
  setIsolatedAssemblyId: (id) => set({ isolatedAssemblyId: id }),
  setInspectedIssue: (issue) => set({ inspectedIssue: issue }),
  setProblemsPanelOpen: (open) =>
    set(() =>
      open
        ? {
            problemsPanelOpen: true,
            rightSidebarOpen: true,
            viewportMaximized: false,
            _preMaximizeSidebars: null,
            ...(isCompactWindow() ? { leftSidebarOpen: false } : {}),
          }
        : { problemsPanelOpen: false }
    ),
  setPartSearchOpen: (open) => set({ partSearchOpen: open }),
  setTutorialOpen: (open) => set({ tutorialOpen: open }),
  setLeftSidebarOpen: (open, overlayExclusive) =>
    set(() => {
      if (!open) return { leftSidebarOpen: false };
      const exclusive = overlayExclusive ?? isCompactWindow();
      return {
        leftSidebarOpen: true,
        viewportMaximized: false,
        _preMaximizeSidebars: null,
        ...(exclusive ? { rightSidebarOpen: false } : {}),
      };
    }),
  setRightSidebarOpen: (open, overlayExclusive) =>
    set(() => {
      if (!open) return { rightSidebarOpen: false };
      const exclusive = overlayExclusive ?? isCompactWindow();
      return {
        rightSidebarOpen: true,
        viewportMaximized: false,
        _preMaximizeSidebars: null,
        ...(exclusive ? { leftSidebarOpen: false } : {}),
      };
    }),
  toggleLeftSidebar: (overlayExclusive) =>
    get().setLeftSidebarOpen(!get().leftSidebarOpen, overlayExclusive),
  toggleRightSidebar: (overlayExclusive) =>
    get().setRightSidebarOpen(!get().rightSidebarOpen, overlayExclusive),
  setLeftSidebarTab: (tab) => set({ leftSidebarTab: tab }),
  openLeftSidebarWithTab: (tab, overlayExclusive) =>
    set(() => {
      const exclusive = overlayExclusive ?? isCompactWindow();
      return {
        leftSidebarTab: tab,
        leftSidebarOpen: true,
        viewportMaximized: false,
        _preMaximizeSidebars: null,
        ...(exclusive ? { rightSidebarOpen: false } : {}),
      };
    }),
  setViewportMaximized: (maximized, isOverlay) =>
    set((s) => {
      if (maximized) {
        return {
          _preMaximizeSidebars: s.viewportMaximized
            ? s._preMaximizeSidebars
            : { left: s.leftSidebarOpen, right: s.rightSidebarOpen },
          viewportMaximized: true,
          leftSidebarOpen: false,
          rightSidebarOpen: false,
        };
      }
      const overlay = isOverlay ?? isCompactWindow();
      if (overlay) {
        return {
          viewportMaximized: false,
          leftSidebarOpen: false,
          rightSidebarOpen: false,
          _preMaximizeSidebars: null,
        };
      }
      return {
        viewportMaximized: false,
        leftSidebarOpen: s._preMaximizeSidebars?.left ?? true,
        rightSidebarOpen: s._preMaximizeSidebars?.right ?? true,
        _preMaximizeSidebars: null,
      };
    }),
  toggleViewportMaximized: (isOverlay) =>
    get().setViewportMaximized(!get().viewportMaximized, isOverlay),
  showViewportToast: (text) =>
    set((s) => ({
      viewportToast: { text, seq: (s.viewportToast?.seq ?? 0) + 1 },
    })),
  setActiveTool: (tool) =>
    set((s) => {
      const split =
        tool === 'connect'
          ? splitShockAbsorbersInScene(s.parts, s.connections, s.selectedIds, s.alignPinnedIds)
          : null;
      return {
        activeTool: tool,
        measurePoints: [],
        connectGizmoMode: tool === 'connect' ? s.connectGizmoMode : 'off',
        ...(split?.changed
          ? {
              parts: split.parts,
              connections: split.connections,
              selectedIds: split.selectedIds,
              alignPinnedIds: split.alignPinnedIds,
            }
          : {}),
      };
    }),
  setConnectGizmoMode: (mode) =>
    set((s) => {
      const split =
        mode !== 'off'
          ? splitShockAbsorbersInScene(s.parts, s.connections, s.selectedIds, s.alignPinnedIds)
          : null;
      return {
        connectGizmoMode: mode,
        ...(split?.changed
          ? {
              parts: split.parts,
              connections: split.connections,
              selectedIds: split.selectedIds,
              alignPinnedIds: split.alignPinnedIds,
            }
          : {}),
      };
    }),
  toggleAlignPin: (partIds) =>
    set((s) => {
      if (partIds.length === 0) return s;
      const current = new Set(s.alignPinnedIds);
      const allPinned = partIds.every((id) => current.has(id));
      if (allPinned) {
        for (const id of partIds) current.delete(id);
      } else {
        for (const id of partIds) current.add(id);
      }
      return { alignPinnedIds: Array.from(current) };
    }),
  removeAlignPin: (partId) =>
    set((s) => ({ alignPinnedIds: s.alignPinnedIds.filter((id) => id !== partId) })),
  clearAlignPins: () => set({ alignPinnedIds: [] }),
  markDirty: () => set({ isDirty: true }),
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
  setShowCollisionXRay: (show) => set({ showCollisionXRay: show }),
  setViewportTheme: (theme) => set({ viewportTheme: theme }),
  setRenderStyle: (style) => set({ renderStyle: style }),
  setBuildStepsOpen: (open) =>
    set((s) => ({
      buildStepsOpen: open,
      buildStepLimit: open ? (s.buildStepLimit ?? s.parts.length) : null,
    })),
  setBuildStepLimit: (limit) => set({ buildStepLimit: limit }),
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

  selectPart: (id, additive = false, ignoreGroup = false) =>
    set((s) => {
      const part = s.parts.find((p) => p.id === id);
      if (!part) return s;

      // If part belongs to a group (and not bypassed), select all parts in that group
      const idsToSelect =
        !ignoreGroup && part.groupId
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

  setSelectedIds: (ids, additive = false) =>
    set((s) => {
      const hiddenSet = new Set(s.hiddenPartIds);
      const validIds = ids.filter((id) => !hiddenSet.has(id));
      return {
        selectedIds: additive
          ? Array.from(new Set([...s.selectedIds, ...validIds]))
          : validIds,
        activeSnapCandidate: null,
      };
    }),

  selectAllParts: () =>
    set((s) => {
      const hiddenSet = new Set(s.hiddenPartIds);
      return {
        selectedIds: s.parts.filter((p) => !hiddenSet.has(p.id)).map((p) => p.id),
        activeSnapCandidate: null,
      };
    }),

  selectConnectedAssembly: () =>
    set((s) => {
      if (s.selectedIds.length === 0) return s;
      const hiddenSet = new Set(s.hiddenPartIds);
      const adj = new Map<string, string[]>();
      const link = (a: string, b: string) => {
        if (!adj.has(a)) adj.set(a, []);
        if (!adj.has(b)) adj.set(b, []);
        adj.get(a)!.push(b);
        adj.get(b)!.push(a);
      };
      for (const c of s.connections) {
        link(c.partAId, c.partBId);
      }
      const { mates } = detectSceneMatesCached(s.parts);
      for (const m of mates) {
        if (m.joint === 'gear') continue;
        link(m.partAId, m.partBId);
      }
      const visited = new Set<string>(s.selectedIds);
      const queue = [...s.selectedIds];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const nxt of adj.get(cur) ?? []) {
          if (!visited.has(nxt) && !hiddenSet.has(nxt)) {
            visited.add(nxt);
            queue.push(nxt);
          }
        }
      }
      return { selectedIds: Array.from(visited), activeSnapCandidate: null };
    }),

  selectSamePartType: () =>
    set((s) => {
      if (s.selectedIds.length === 0) return s;
      const hiddenSet = new Set(s.hiddenPartIds);
      const selSet = new Set(s.selectedIds);
      const targetTypes = new Set(
        s.parts.filter((p) => selSet.has(p.id)).map((p) => p.partId)
      );
      return {
        selectedIds: s.parts
          .filter((p) => !hiddenSet.has(p.id) && targetTypes.has(p.partId))
          .map((p) => p.id),
        activeSnapCandidate: null,
      };
    }),

  clearSelection: () =>
    set({
      selectedIds: [],
      activeSnapCandidate: null,
      flexEditPoint: null,
      previewSelectedPart: null,
    }),

  setFlexEditPoint: (v) => set({ flexEditPoint: v }),

  applyFlexPoints: (groupId, points, options) => {
    const s = get();
    const group = s.groups.find((g) => g.id === groupId);
    if (!group?.flex || points.length < 2) return;
    if (options?.recordHistory) s.pushHistory();
    const members = s.parts.filter((p) => p.groupId === groupId && p.flexParam);
    // Follow any rigid move of the whole element before applying the new shape
    const synced = syncFlexToMembers(group.flex, members);
    const flex = { ...synced, points, ...(options?.up ? { up: options.up } : {}) };
    const transforms = deformFlexMembers(flex, members);
    set((st) => ({
      groups: st.groups.map((g) => (g.id === groupId ? { ...g, flex } : g)),
      parts: st.parts.map((p) => {
        const t = transforms.get(p.id);
        if (!t) return p;
        const { scale: _oldScale, ...rest } = p;
        return { ...rest, position: t.position, quaternion: t.quaternion, ...(t.scale ? { scale: t.scale } : {}) };
      }),
      isDirty: true,
    }));
  },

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

  jumpToHistoryIndex: (targetIndex) =>
    set((s) => {
      const current = cloneSnapshot({
        parts: s.parts,
        groups: s.groups,
        connections: s.connections,
      });
      const timeline = [...s.past, current, ...s.future];
      if (targetIndex < 0 || targetIndex >= timeline.length || targetIndex === s.past.length) {
        return s;
      }
      const chosen = cloneSnapshot(timeline[targetIndex]);
      return {
        parts: chosen.parts,
        groups: chosen.groups,
        connections: chosen.connections,
        past: timeline.slice(0, targetIndex),
        future: timeline.slice(targetIndex + 1),
        selectedIds: [],
        activeSnapCandidate: null,
        isDirty: true,
      };
    }),

  truncatePartsToStep: (stepCount) => {
    const s = get();
    const clamped = Math.max(0, Math.min(stepCount, s.parts.length));
    if (clamped >= s.parts.length) return;
    s.pushHistory();
    const keptParts = s.parts.slice(0, clamped);
    const keptIds = new Set(keptParts.map((p) => p.id));
    const keptConnections = s.connections.filter(
      (c) => keptIds.has(c.partAId) && keptIds.has(c.partBId)
    );
    const usedGroupIds = new Set(keptParts.map((p) => p.groupId).filter(Boolean));
    const keptGroups = s.groups.filter((g) => usedGroupIds.has(g.id));
    set({
      parts: keptParts,
      connections: keptConnections,
      groups: keptGroups,
      selectedIds: [],
      buildStepLimit: clamped,
      activeSnapCandidate: null,
      isDirty: true,
    });
  },

  addPart: (partId, position, quaternion) => {
    const def = getPartDefinition(partId);
    if (!def) return null;

    const state = get();
    state.pushHistory();

    const quat: Quat = quaternion ?? [0, 0, 0, 1];
    const defaultPos: Vec3 = position ? [...position] : [0, 0.5, 0];

    // If no explicit position was provided, lift along Y above any overlapping existing parts
    // so the newly placed part is always visible, selectable, and never intersects scene geometry.
    if (!position && state.parts.length > 0) {
      const clearance = 0.25;
      const existingBounds = state.parts.map((p) =>
        getPartWorldBounds(p, getPartDefinition(p.partId))
      );
      for (let iter = 0; iter < 50; iter++) {
        const candBounds = getPartWorldBounds({ position: defaultPos, quaternion: quat }, def);
        let maxOverlapTop = -Infinity;
        for (const eb of existingBounds) {
          const overlapsX = candBounds.max.x > eb.min.x - 0.05 && candBounds.min.x < eb.max.x + 0.05;
          const overlapsY = candBounds.max.y > eb.min.y - 0.05 && candBounds.min.y < eb.max.y + 0.05;
          const overlapsZ = candBounds.max.z > eb.min.z - 0.05 && candBounds.min.z < eb.max.z + 0.05;
          if (overlapsX && overlapsY && overlapsZ) {
            if (eb.max.y > maxOverlapTop) maxOverlapTop = eb.max.y;
          }
        }
        if (maxOverlapTop === -Infinity) break;
        const bottomOffset = candBounds.min.y - defaultPos[1];
        defaultPos[1] = Math.ceil((maxOverlapTop + clearance - bottomOffset) * 4) / 4;
      }
    }

    const id = crypto.randomUUID();
    const instance: PartInstance = {
      id,
      partId: def.id,
      name: def.name,
      position: defaultPos,
      quaternion: quat,
      color: def.defaultColor,
      groupId: null,
      lockedAxes: { x: false, y: false, z: false },
    };

    const recent = [def.id, ...state.recentPartIds.filter((r) => r !== def.id)].slice(0, 8);
    const shouldSwitchToMove =
      state.activeTool === 'select' || state.activeTool === 'measure';
    set({
      parts: [...state.parts, instance],
      selectedIds: [id],
      recentPartIds: recent,
      ...(shouldSwitchToMove ? { activeTool: 'move' } : {}),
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

  setSelectionColor: (color, opacity = 1) => {
    const s = get();
    if (s.selectedIds.length === 0) return;
    s.pushHistory();
    const selSet = new Set(s.selectedIds);
    set({
      parts: s.parts.map((p) => (selSet.has(p.id) ? { ...p, color, opacity } : p)),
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

    const alignedParts = autoAlignGearPhases(updatedParts).parts;

    // Prune any stale connections that are no longer geometrically coincident after moving
    const validExisting = pruneBrokenConnections(alignedParts, s.connections);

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
      parts: alignedParts,
      connections: newConnections,
      activeSnapCandidate: null,
      isDirty: true,
    });
  },

  applyDirectConnection: (candidate, movingPartIds, recordPhysicalConnection) => {
    const s = get();
    const movingPart = s.parts.find((p) => p.id === candidate.movingPartId);
    if (!movingPart) return;

    s.pushHistory();

    const oldPos = new THREE.Vector3(...movingPart.position);
    const oldQuat = new THREE.Quaternion(...movingPart.quaternion);
    const newPos = new THREE.Vector3(...candidate.targetPosition);
    const newQuat = new THREE.Quaternion(...candidate.targetQuaternion);
    const deltaPos = newPos.clone().sub(oldPos);
    const deltaQuat = newQuat.clone().multiply(oldQuat.clone().invert());
    const pivot = oldPos;

    const movingSet = new Set(movingPartIds.length > 0 ? movingPartIds : [movingPart.id]);

    const updatedParts = s.parts.map((p) => {
      if (!movingSet.has(p.id)) return p;
      if (p.id === movingPart.id) {
        return {
          ...p,
          position: candidate.targetPosition,
          quaternion: candidate.targetQuaternion,
        };
      }
      const relPos = new THREE.Vector3(...p.position)
        .sub(pivot)
        .applyQuaternion(deltaQuat)
        .add(pivot)
        .add(deltaPos);
      const pQuat = deltaQuat.clone().multiply(new THREE.Quaternion(...p.quaternion)).normalize();
      return {
        ...p,
        position: [relPos.x, relPos.y, relPos.z] as Vec3,
        quaternion: [pQuat.x, pQuat.y, pQuat.z, pQuat.w] as Quat,
      };
    });

    const alignedParts = autoAlignGearPhases(updatedParts).parts;
    const validExisting = pruneBrokenConnections(alignedParts, s.connections);
    let finalConnections = validExisting;

    if (recordPhysicalConnection) {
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
      if (!alreadyConnected) {
        finalConnections = [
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
      }
    }

    set({
      parts: alignedParts,
      connections: finalConnections,
      activeSnapCandidate: null,
      isDirty: true,
    });
  },

  applySolvedConnectTransforms: (transforms, newConnection, replacements) => {
    const s = get();
    if (transforms.size === 0 && (!replacements || replacements.size === 0)) return;
    s.pushHistory();
    const expandedParts: PartInstance[] = [];
    for (const p of s.parts) {
      const rep = replacements?.get(p.id);
      if (rep) expandedParts.push(...rep);
      else expandedParts.push(p);
    }
    const updatedParts = expandedParts.map((p) => {
      const t = transforms.get(p.id);
      return t ? { ...p, position: t.position, quaternion: t.quaternion } : p;
    });
    const alignedParts = autoAlignGearPhases(updatedParts).parts;
    const validExisting = pruneBrokenConnections(alignedParts, s.connections);
    let finalConnections = validExisting;
    if (newConnection) {
      const alreadyConnected = validExisting.some(
        (c) =>
          (c.partAId === newConnection.partAId &&
            c.pointAId === newConnection.pointAId &&
            c.partBId === newConnection.partBId &&
            c.pointBId === newConnection.pointBId) ||
          (c.partBId === newConnection.partAId &&
            c.pointBId === newConnection.pointAId &&
            c.partAId === newConnection.partBId &&
            c.pointAId === newConnection.pointBId)
      );
      if (!alreadyConnected) {
        finalConnections = [
          ...validExisting,
          { id: crypto.randomUUID(), ...newConnection },
        ];
      }
    }
    set({
      parts: alignedParts,
      connections: finalConnections,
      activeSnapCandidate: null,
      isDirty: true,
    });
  },

  cloneAndSnapCandidate: (candidate) => {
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
    const idMap = new Map<string, string>();
    const clonedParts: PartInstance[] = [];

    for (const p of s.parts) {
      if (!movingSet.has(p.id)) continue;
      const newId = crypto.randomUUID();
      idMap.set(p.id, newId);

      let pos: Vec3;
      let quat: Quat;
      if (p.id === movingPart.id) {
        pos = [...candidate.targetPosition] as Vec3;
        quat = [...candidate.targetQuaternion] as Quat;
      } else {
        const relPos = new THREE.Vector3(...p.position)
          .sub(pivot)
          .applyQuaternion(deltaQuat)
          .add(pivot)
          .add(new THREE.Vector3(...deltaPos));
        const pQuat = deltaQuat.clone().multiply(new THREE.Quaternion(...p.quaternion)).normalize();
        pos = [relPos.x, relPos.y, relPos.z];
        quat = [pQuat.x, pQuat.y, pQuat.z, pQuat.w];
      }

      clonedParts.push({
        ...p,
        id: newId,
        position: pos,
        quaternion: quat,
        groupId: null,
        lockedAxes: { ...p.lockedAxes },
        mechanical: p.mechanical ? { ...p.mechanical } : undefined,
      });
    }

    const clonedMovingId = idMap.get(movingPart.id)!;
    const newConn: Connection = {
      id: crypto.randomUUID(),
      type: candidate.connectionType,
      partAId: clonedMovingId,
      pointAId: candidate.movingPointId,
      partBId: candidate.targetPartId,
      pointBId: candidate.targetPointId,
    };

    set({
      parts: [...s.parts, ...clonedParts],
      connections: [...s.connections, newConn],
      selectedIds: [clonedMovingId, ...clonedParts.filter((p) => p.id !== clonedMovingId).map((p) => p.id)],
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

  selectGroup: (groupId, additive = false) => {
    const s = get();
    const collectGroupPartIds = (gid: string): string[] => {
      const g = s.groups.find((gr) => gr.id === gid);
      const direct = g ? g.partIds : [];
      const childIds = s.groups.filter((gr) => gr.parentId === gid).flatMap((c) => collectGroupPartIds(c.id));
      return [...direct, ...childIds];
    };
    const hiddenSet = new Set(s.hiddenPartIds);
    const ids = collectGroupPartIds(groupId).filter((id) => !hiddenSet.has(id));
    if (ids.length === 0) return;
    if (additive) {
      const merged = Array.from(new Set([...s.selectedIds, ...ids]));
      set({ selectedIds: merged });
    } else {
      set({ selectedIds: ids });
    }
  },

  renameGroup: (groupId, name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    set((s) => ({
      groups: s.groups.map((g) => (g.id === groupId ? { ...g, name: trimmed } : g)),
      isDirty: true,
    }));
  },

  setGroupParent: (groupId, parentId) => {
    const s = get();
    if (groupId === parentId) return;
    // Prevent cycles: parentId cannot be a descendant of groupId
    let cur = parentId;
    while (cur) {
      if (cur === groupId) return;
      cur = s.groups.find((g) => g.id === cur)?.parentId ?? null;
    }
    s.pushHistory();
    set({
      groups: s.groups.map((g) => (g.id === groupId ? { ...g, parentId } : g)),
      isDirty: true,
    });
  },

  movePartsToGroup: (partIds, targetGroupId) => {
    const s = get();
    if (partIds.length === 0) return;
    s.pushHistory();
    const moveSet = new Set(partIds);
    const updatedGroups = s.groups.map((g) => {
      const filtered = g.partIds.filter((pid) => !moveSet.has(pid));
      if (targetGroupId && g.id === targetGroupId) {
        return { ...g, partIds: Array.from(new Set([...filtered, ...partIds])) };
      }
      return { ...g, partIds: filtered };
    });
    set({
      parts: s.parts.map((p) => (moveSet.has(p.id) ? { ...p, groupId: targetGroupId } : p)),
      groups: updatedGroups,
      isDirty: true,
    });
  },

  autoGroupConnectedParts: () => {
    const s = get();
    if (s.parts.length < 2) return;
    s.pushHistory();

    const analysis = analyzeMechanisms(s.parts, s.connections);
    const adj = new Map<string, Set<string>>();
    for (const p of s.parts) adj.set(p.id, new Set());
    for (const c of s.connections) {
      adj.get(c.partAId)?.add(c.partBId);
      adj.get(c.partBId)?.add(c.partAId);
    }
    for (const m of analysis.mates ?? []) {
      adj.get(m.partAId)?.add(m.partBId);
      adj.get(m.partBId)?.add(m.partAId);
    }

    const visited = new Set<string>();
    const components: string[][] = [];
    for (const p of s.parts) {
      if (visited.has(p.id)) continue;
      const comp: string[] = [];
      const queue = [p.id];
      visited.add(p.id);
      while (queue.length > 0) {
        const cur = queue.shift()!;
        comp.push(cur);
        for (const nb of adj.get(cur) ?? []) {
          if (!visited.has(nb)) {
            visited.add(nb);
            queue.push(nb);
          }
        }
      }
      components.push(comp);
    }

    const newGroups: GroupInstance[] = [];
    const partToGroup = new Map<string, string>();
    const multiPartComps = components.filter((c) => c.length >= 2);

    if (multiPartComps.length === 1 && analysis.assemblies.length > 0) {
      // Single connected model: create groups per mobile mechanism assembly + fixed chassis
      const assigned = new Set<string>();
      for (const asm of analysis.assemblies) {
        const gid = crypto.randomUUID();
        const ids = asm.partIds.filter((id) => !assigned.has(id));
        if (ids.length === 0) continue;
        ids.forEach((id) => {
          assigned.add(id);
          partToGroup.set(id, gid);
        });
        newGroups.push({ id: gid, name: asm.name, partIds: ids, parentId: null });
      }
      const remaining = multiPartComps[0].filter((id) => !assigned.has(id));
      if (remaining.length > 0) {
        const chassisId = crypto.randomUUID();
        remaining.forEach((id) => partToGroup.set(id, chassisId));
        newGroups.push({
          id: chassisId,
          name: 'Șasiu / Structură fixă',
          partIds: remaining,
          parentId: null,
        });
      }
    } else {
      let idx = 1;
      for (const comp of multiPartComps) {
        const compSet = new Set(comp);
        const subAsms = analysis.assemblies.filter((a) => a.partIds.some((id) => compSet.has(id)));
        const rootId = crypto.randomUUID();
        if (subAsms.length > 0) {
          const assigned = new Set<string>();
          newGroups.push({
            id: rootId,
            name: `Ansamblu conectat ${idx++}`,
            partIds: [],
            parentId: null,
          });
          for (const asm of subAsms) {
            const ids = asm.partIds.filter((id) => compSet.has(id) && !assigned.has(id));
            if (ids.length === 0) continue;
            const sgid = crypto.randomUUID();
            ids.forEach((id) => {
              assigned.add(id);
              partToGroup.set(id, sgid);
            });
            newGroups.push({ id: sgid, name: asm.name, partIds: ids, parentId: rootId });
          }
          const rest = comp.filter((id) => !assigned.has(id));
          rest.forEach((id) => partToGroup.set(id, rootId));
          const root = newGroups.find((g) => g.id === rootId);
          if (root) root.partIds = rest;
        } else {
          comp.forEach((id) => partToGroup.set(id, rootId));
          newGroups.push({
            id: rootId,
            name: `Grup conectat ${idx++}`,
            partIds: comp,
            parentId: null,
          });
        }
      }
    }

    // Flexible elements keep their own group (it carries the editable path), nested under the
    // assembly their first member landed in.
    const flexGroups = s.groups.filter((g) => g.flex);
    const flexOfPart = new Map<string, string>();
    for (const p of s.parts) {
      if (p.groupId && flexGroups.some((g) => g.id === p.groupId)) flexOfPart.set(p.id, p.groupId);
    }
    for (const g of newGroups) g.partIds = g.partIds.filter((id) => !flexOfPart.has(id));
    for (const fg of flexGroups) {
      const first = s.parts.find((p) => flexOfPart.get(p.id) === fg.id);
      newGroups.push({ ...fg, parentId: (first && partToGroup.get(first.id)) ?? null });
    }

    set({
      groups: newGroups,
      parts: s.parts.map((p) => ({
        ...p,
        groupId: flexOfPart.get(p.id) ?? partToGroup.get(p.id) ?? null,
      })),
      isDirty: true,
    });
  },

  togglePartVisibility: (partIds) =>
    set((s) => {
      if (partIds.length === 0) return s;
      const hidden = new Set(s.hiddenPartIds);
      const anyVisible = partIds.some((id) => !hidden.has(id));
      for (const id of partIds) {
        if (anyVisible) hidden.add(id);
        else hidden.delete(id);
      }
      return {
        hiddenPartIds: Array.from(hidden),
        selectedIds: anyVisible ? s.selectedIds.filter((id) => !hidden.has(id)) : s.selectedIds,
      };
    }),

  hideSelectedParts: () =>
    set((s) => {
      if (s.selectedIds.length === 0) return s;
      const hidden = new Set(s.hiddenPartIds);
      s.selectedIds.forEach((id) => hidden.add(id));
      return {
        hiddenPartIds: Array.from(hidden),
        selectedIds: [],
      };
    }),

  showAllParts: () => set({ hiddenPartIds: [] }),

  toggleGroupVisibility: (groupId) =>
    set((s) => {
      const collect = (gid: string): string[] => {
        const g = s.groups.find((gr) => gr.id === gid);
        const direct = g ? g.partIds : [];
        const children = s.groups.filter((gr) => gr.parentId === gid).flatMap((c) => collect(c.id));
        return [...direct, ...children];
      };
      const ids = collect(groupId);
      if (ids.length === 0) return s;
      const hidden = new Set(s.hiddenPartIds);
      const anyVisible = ids.some((id) => !hidden.has(id));
      for (const id of ids) {
        if (anyVisible) hidden.add(id);
        else hidden.delete(id);
      }
      return {
        hiddenPartIds: Array.from(hidden),
        selectedIds: anyVisible ? s.selectedIds.filter((id) => !hidden.has(id)) : s.selectedIds,
      };
    }),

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

    const idMap = new Map<string, string>();
    const groupMap = new Map<string, string>();
    for (const p of selectedParts) idMap.set(p.id, crypto.randomUUID());

    const groupIds = new Set(selectedParts.map((p) => p.groupId).filter(Boolean) as string[]);
    const sourceGroups = s.groups.filter((g) => groupIds.has(g.id));
    for (const g of sourceGroups) groupMap.set(g.id, crypto.randomUUID());

    const flipAxisByPartId = new Map<string, 0 | 1 | 2>();
    const mirroredParts: PartInstance[] = selectedParts.map((p) => {
      const pos: Vec3 = [...p.position];
      pos[axisIdx] = 2 * planeCoord - pos[axisIdx];

      let flipAxis = flipAxisByPartId.get(p.partId);
      if (flipAxis === undefined) {
        flipAxis = pickLocalMirrorAxis(p.partId, axis);
        flipAxisByPartId.set(p.partId, flipAxis);
      }
      const mirroredQuat = mirrorPartQuaternion(p.quaternion, axis, flipAxis);

      return {
        ...p,
        id: idMap.get(p.id)!,
        position: pos,
        quaternion: mirroredQuat,
        groupId: p.groupId ? groupMap.get(p.groupId) ?? null : null,
        lockedAxes: { ...p.lockedAxes },
      };
    });

    // A mirrored copy is a plain group: its path cannot be re-anchored through a reflection
    const mirroredGroups: GroupInstance[] = sourceGroups.map(({ flex: _flex, ...g }) => ({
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
      hiddenPartIds: [],
      activeSnapCandidate: null,
      measurePoints: [],
      connectFeedback: null,
      flexEditPoint: null,
    });
  },

  setModelLoadingProgress: (p) => set({ modelLoadingProgress: p }),

  loadModelWithProgress: async (project) => {
    let loaded = false;
    try {
      const uniqueLdrawIds = new Set<string>();
      for (const p of project.scene.parts) {
        const def = getPartDefinition(p.partId);
        if (def?.geometrySpec.kind === 'ldraw' && !getCachedLDrawGeometry(def.geometrySpec.ldrawId)) {
          uniqueLdrawIds.add(def.geometrySpec.ldrawId);
        }
      }
      const missing = [...uniqueLdrawIds];
      const total = missing.length;
      if (total > 0) {
        let loaded = 0;
        set({ modelLoadingProgress: { name: project.name, loaded: 0, total, stage: 'Geometrii 3D…' } });
        await yieldFrame();
        await Promise.all(
          missing.map((id) =>
            loadLDrawPartGeometry(id)
              .catch(() => null)
              .finally(() => {
                loaded++;
                set({
                  modelLoadingProgress: {
                    name: project.name,
                    loaded,
                    total,
                    stage: `Geometrii 3D (${loaded}/${total})…`,
                  },
                });
              })
          )
        );
      }

      set({ modelLoadingProgress: { name: project.name, loaded: 88, total: 100, stage: 'Încărcare scenă 3D…' } });
      await yieldFrame();
      // Parts outside the stored connector table (System parts, new LDraw parts) get their
      // connectors now, so the mechanism analysis and the checks see their studs and pins
      try {
        const ids = new Set<string>();
        for (const p of project.scene.parts) {
          const def = getPartDefinition(p.partId);
          if (def?.geometrySpec.kind === 'ldraw') ids.add(def.geometrySpec.ldrawId);
        }
        await ensureConnectorsExtracted([...ids]);
      } catch (err) {
        console.warn('Connector extraction failed during model load:', err);
      }
      // CAD files (LDCad, Studio) leave meshing gears at whatever angle they were dropped in:
      // turn each gear (with its axle) by less than a tooth so the teeth interlock
      try {
        // Bevel gears slid a little off their mesh along the axle go back onto it first
        const seated = seatNearMissBevelGears(project.scene.parts);
        if (seated.seatedCount > 0) project = { ...project, scene: { ...project.scene, parts: seated.parts } };
        const studsSeated = seatNearMissStudsInHoles(project.scene.parts);
        if (studsSeated.seatedCount > 0)
          project = { ...project, scene: { ...project.scene, parts: studsSeated.parts } };
        const phased = autoAlignGearPhases(project.scene.parts);
        if (phased.alignedCount > 0) project = { ...project, scene: { ...project.scene, parts: phased.parts } };
      } catch (err) {
        console.warn('Gear phase alignment failed during model load:', err);
      }
      get().loadProject(project);

      set({
        modelLoadingProgress: { name: project.name, loaded: 94, total: 100, stage: 'Analiză mecanisme & OBB…' },
      });
      await yieldFrame();
      try {
        get().setEditorMode('preview');
      } catch (err) {
        console.warn('Preview analysis failed during model load, falling back to edit mode:', err);
        get().setEditorMode('edit');
      }

      loaded = true;
    } finally {
      set({ modelLoadingProgress: null });
      // Fit once the loading overlay is gone and the panels have settled, so the camera
      // frames the whole model in the viewport's final size
      if (loaded) {
        const fit = () => get().triggerCamera('fit_model');
        requestAnimationFrame(() => requestAnimationFrame(fit));
        setTimeout(fit, 400);
      }
    }
  },

  loadProject: (project) => {
    for (const p of project.scene.parts) {
      if (p.partId.startsWith('ldraw-')) {
        ensureLDrawPartRegistered(p.partId.slice(6));
      }
    }
    set({
      projectId: project.id,
      projectName: project.name,
      createdAt: project.createdAt,
      isDirty: false,
      lastSavedAt: project.updatedAt,
      parts: project.scene.parts,
      groups: project.scene.groups ?? [],
      connections: project.scene.connections ?? [],
      editorMode: 'edit',
      previewSession: null,
      previewModeValues: {},
      previewHeldModeId: null,
      previewSelectedPart: null,
      previewCollisionDebug: null,
      previewCollisionCount: 0,
      past: [],
      future: [],
      selectedIds: [],
      hiddenPartIds: [],
      activeSnapCandidate: null,
      measurePoints: [],
      connectFeedback: null,
      flexEditPoint: null,
    });
  },

  toProjectData: () => {
    const s = get();
    return {
      version: '2.0.0',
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
