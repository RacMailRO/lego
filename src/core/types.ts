import type { GearMeshKind, JointType } from '../simulation/mateDetector';
import type { PartCategory } from './constants';

export type Vec3 = [number, number, number];
/** Quaternion [x, y, z, w] */
export type Quat = [number, number, number, number];
export type EditorMode = 'edit' | 'preview';

/**
 * Extensible connector types for the Snap & Mechanical Simulation systems.
 */
export type ConnectionType =
  | 'rigid'
  | 'axial'
  | 'rotational'
  | 'sliding'
  | 'pin'
  | 'gear'
  | 'ball'
  | 'universal';

/**
 * Geometric socket/plug kind used to validate physical compatibility.
 */
export type ConnectorKind =
  | 'pin_hole'      // Standard 4.8mm circular Technic hole
  | 'pin_male'      // Standard 4.8mm friction/non-friction pin end
  | 'axle_bore'     // Cross-shaped axle socket
  | 'axle_shaft'    // Cross-shaped axle shaft
  | 'gear_mesh'     // Gear tooth pitch circle (for future Faza 3)
  | 'ball_socket'
  | 'ball_stud'
  /** System stud (top of a plate/brick) or a Technic pin tip, which fits the same receptacles */
  | 'stud'
  /** Stud receptacle on the underside of a System plate, tile or brick */
  | 'anti_stud'
  /** A tyre, and the wheel rim it is pulled onto */
  | 'tyre'
  | 'rim';

export interface ConnectionPoint {
  id: string;
  label: string;
  kind: ConnectorKind;
  /** Default mechanical connection type created when mated */
  defaultConnectionType: ConnectionType;
  /** Local position relative to part origin */
  position: Vec3;
  /** Local unit axis vector (direction of hole/pin/axle) */
  axis: Vec3;
  /** Local reference up vector for roll alignment */
  up: Vec3;
  /** Whether mating works from either side along the axis (e.g. a through-hole) */
  bidirectional?: boolean;
  /** Length in studs of the connector segment this point was sampled from (LDraw parts) */
  segmentLength?: number;
  /**
   * Extra half-stud position on an axle (where a ½-length part such as a half bush sits);
   * only offered to parts whose own connector is at most ~½ stud long.
   */
  halfStep?: boolean;
}

export type GeometrySpec =
  | { kind: 'beam'; holes: number }
  | { kind: 'pin'; length: number }
  | { kind: 'axle'; length: number }
  | { kind: 'bush'; length: number }
  | { kind: 'connector_perp' }
  | { kind: 'motor' }
  | { kind: 'ldraw'; ldrawId: string };

export interface PartDefinition {
  id: string;
  name: string;
  category: PartCategory;
  /** Physical bounding dimensions in stud pitch units [x, y, z] */
  dimensions: Vec3;
  /** Length in studs (for filtering) */
  lengthStuds: number;
  /** Number of holes (for filtering) */
  holeCount: number;
  /** Functionality tags (for filtering/search) */
  functionality: string[];
  /** Approximate mass in grams (for mechanical simulation) */
  massGrams: number;
  /** Default Technic color hex */
  defaultColor: string;
  /** Accepted mechanical connection types */
  supportedConnections: ConnectionType[];
  /** Primary rotation axes in local space, if applicable */
  rotationAxes: Vec3[];
  /** Geometric connection points in local space */
  connectionPoints: ConnectionPoint[];
  /** Parametric geometry specification */
  geometrySpec: GeometrySpec;
  /** Whether the part is asymmetric under reflection */
  asymmetric?: boolean;
}

export interface PartInstance {
  id: string;
  partId: string;
  name: string;
  position: Vec3;
  quaternion: Quat;
  /** Optional non-unit local scale (e.g. stretched LDraw LSynth hoses or scaled cylinder primitives). */
  scale?: Vec3;
  color: string;
  opacity?: number;
  groupId: string | null;
  lockedAxes: { x: boolean; y: boolean; z: boolean };
  /** Optional mechanical metadata for future simulation */
  mechanical?: {
    fixed?: boolean;
    rpm?: number;
    direction?: 1 | -1;
  };
  /**
   * Member of a flexible element (hose, cable, flex axle, chain): where the part sits along the
   * owning group's path (arc-length fraction `t`) and its 4x4 transform (column-major) relative
   * to the path frame there. Lets the part follow when the path's control points are edited.
   */
  flexParam?: { t: number; local: number[] };
  /**
   * Instruction step from an imported LDraw model (`0 STEP` lines; a submodel's start and end
   * also close a step) and the submodel the part line belongs to. Parts keep instruction order,
   * so the build-steps bar can page through whole steps like a printed manual.
   */
  buildStep?: number;
  submodel?: string;
}

/** Control point of a flexible element's path (scene coordinates, studs). */
export interface FlexPathPoint {
  position: Vec3;
  /** Unit direction the path leaves this point in */
  tangent: Vec3;
  /** Bezier handle lengths (studs) before / after the point */
  prevDist: number;
  nextDist: number;
}

export interface FlexPathData {
  points: FlexPathPoint[];
  /** Shape as imported, for "reset" */
  originalPoints: FlexPathPoint[];
  /** Reference normal at the first point (keeps the segments' roll stable while editing) */
  up: Vec3;
  originalUp: Vec3;
  looped?: boolean;
  /** Path length (studs) when the members were parametrized */
  restLength: number;
}

export interface GroupInstance {
  id: string;
  name: string;
  partIds: string[];
  /** Optional parent group ID for nested scene hierarchy */
  parentId?: string | null;
  /** Subassembly flag if saved/marked as reusable */
  isSubassembly?: boolean;
  /** Flexible element (LDCad path: hose, cable, flex axle, chain) whose path can be edited */
  flex?: FlexPathData;
}

export interface Connection {
  id: string;
  type: ConnectionType;
  partAId: string;
  pointAId: string;
  partBId: string;
  pointBId: string;
  /**
   * Present on connections detected from geometry (simulation/sceneMates): the kinematic
   * joint and the physical connectors involved. Part A is the male side (pin, axle, ball).
   * Connections made by hand with the snap tool do not have these fields.
   */
  joint?: JointType;
  connectorAId?: string;
  connectorBId?: string;
  /** Pin with friction ribs (revolute joints only) */
  friction?: boolean;
  /** Gear meshes only */
  gear?: { kind: GearMeshKind; teethA: number; teethB: number };
}

export interface SnapCandidate {
  /** World-space target position for the active part */
  targetPosition: Vec3;
  /** World-space target quaternion for the active part */
  targetQuaternion: Quat;
  /** Distance between the two mating points before snap */
  distance: number;
  /** Source point on the moving part */
  movingPartId: string;
  movingPointId: string;
  movingWorldPos: Vec3;
  /** Target point on the stationary part */
  targetPartId: string;
  targetPointId: string;
  targetWorldPos: Vec3;
  /** Resulting mechanical connection type */
  connectionType: ConnectionType;
}

export type ToolMode = 'select' | 'move' | 'rotate' | 'connect' | 'measure';
export type LeftSidebarTab = 'all' | 'favorites' | 'scene' | 'models' | 'pdf';
export type StudioMode = 'construction' | 'simulation';
export type MirrorAxis = 'x' | 'y' | 'z';
export type CameraPreset = 'reset' | 'front' | 'side' | 'top' | 'iso' | 'fit_selection' | 'fit_model';

export interface SceneSnapshot {
  parts: PartInstance[];
  groups: GroupInstance[];
  connections: Connection[];
}

export interface ProjectData {
  version: string;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  scene: SceneSnapshot;
}

export interface ProjectVersionEntry {
  versionId: string;
  projectId: string;
  savedAt: string;
  label: string;
  data: ProjectData;
}
