import type { Connection, PartInstance, Quat, Vec3 } from '../core/types';
import type { Mate } from './mateDetector';
import type { KinematicComponentSpec, MobilityOptions } from './mobility';
import { analyzeSceneMobility } from './sceneMobility';

export interface AssemblyMember {
  partId: string;
  name: string;
  mode: 'rotate' | 'translate';
  pivot: Vec3;
  axis: Vec3;
  ratio: number;
  minVal?: number;
  maxVal?: number;
}

/** One independent motion (1 DOF) of an assembly. */
export interface AssemblyMode {
  id: string;
  name: string;
  driverPartId?: string;
  members: AssemblyMember[];
  summary: string;
}

export interface MechanismAssembly {
  id: string;
  name: string;
  kind: 'steering' | 'wheel' | 'geartrain' | 'hinge';
  /** Every part that can move in this assembly. */
  partIds: string[];
  /** Members of the first motion (the legacy analysis has exactly one). */
  members: AssemblyMember[];
  gearRatioSummary: string;
  /** Number of independent motions; `modes` lists them, widest first. */
  dof?: number;
  modes?: AssemblyMode[];
}

export interface ChainLoop {
  id: string;
  links: Array<{ partId: string; position: Vec3; quaternion: Quat }>;
  arcLengths: number[];
  totalLength: number;
  modeId: string;
  driverPartId: string;
  driverRatio: number;
  drivers?: Array<{ modeId: string; ratio: number }>;
  pitchRadius: number;
  directionSign: 1 | -1;
}

export interface SliderCrank {
  rodPartId: string;
  pistonPartId: string;
  /** The part carrying the crank pin the rod turns on (its pose gives the pin exactly). */
  crankPartId?: string;
  crankPinRest: Vec3;
  pistonBallRest: Vec3;
  cylinderAxis: Vec3;
}

export interface GearboxSelectorSpec {
  id: string;
  label: string;
  ringPartId: string;
  slideAxis: Vec3;
  shiftDistance: number;
  /** The side the ring already grips in the built model (0: built in neutral). States are absolute. */
  restState?: -1 | 1;
  negGearPartId?: string;
  posGearPartId?: string;
  /** A driving ring end to end with this one that the catch grips and that pushes it: slides with it. */
  pusherPartId?: string;
  negLabel?: string;
  posLabel?: string;
  catchCluster?: {
    partIds: string[];
    pivot: Vec3;
    axis: Vec3;
    angleForPosShift: number;
    modeId?: string;
    modeAxisSign?: number;
  };
  /**
   * A changeover drum drives this ring: a towball in the drum's cam groove drags a fork (and the
   * ring) along the drum axis as the drum turns (shiftDrums.ts).
   */
  drum?: {
    drumPartId: string;
    /** Parts that slide with the ring: the towball in the groove and the fork carrying it. */
    followerPartIds: string[];
    /** World direction of the drum's local +Z, along which the groove offset is measured. */
    axis: Vec3;
    /** Angle of the towball about the drum axis, in the drum's local frame (from +X towards +Y). */
    followerAngle: number;
    /** Groove offset under the towball at rest. */
    restOffset: number;
    /** Groove centre along local +Z, sampled evenly over one turn. */
    samples: number[];
    modeId?: string;
    /** Drum turn (radians about `axis`) per radian of the mode. */
    modeAxisSign?: number;
  };
}

/**
 * An eccentric cam (Technic Engine Crank Disk) pushing pistons that ride on its rim: as the
 * cam turns, each follower slides along its own line through the cam centre.
 */
export interface CamFollowerSpec {
  camPartId: string;
  followerPartIds: string[];
  /** Cam centre and turning axis (world). */
  centre: Vec3;
  axis: Vec3;
  /** Outward unit direction of each follower's line, its rest distance from the centre. */
  followerDirs: Vec3[];
  restDistances: number[];
  /** Rim circle: offset of its centre from the cam axis (studs) and direction at rest (world). */
  eccentricity: number;
  restEccDir: Vec3;
  /** Rim radius each follower rides on, so its rest distance holds at rest. */
  radii: number[];
  modeId?: string;
  modeAxisSign?: number;
}

export interface MechanismAnalysis {
  anchoredIds: Set<string>;
  movableIds: Set<string>;
  passiveDof?: number;
  assemblies: MechanismAssembly[];
  assemblyByPartId: Map<string, MechanismAssembly>;
  mates?: Mate[];
  chainLoops?: ChainLoop[];
  sliderCranks?: SliderCrank[];
  kinematicComponents?: KinematicComponentSpec[];
  gearboxSelectors?: GearboxSelectorSpec[];
  camFollowers?: CamFollowerSpec[];
}

/** The analysis is a pure function of the parts array, which the store replaces on every change. */
const analysisCache = new WeakMap<PartInstance[], MechanismAnalysis>();

/**
 * DOF & Mechanism Map for the scene. Mechanisms are discovered from the geometry: connectors
 * give the mates, the mates give constraints, and the motions are the null space of those
 * constraints (see sceneMobility / mobility). No part ids or names are consulted.
 */
export function analyzeMechanisms(
  parts: PartInstance[],
  _connections: Connection[],
  mobilityOptions?: MobilityOptions
): MechanismAnalysis {
  if (mobilityOptions) {
    return analyzeSceneMobility(parts, mobilityOptions).analysis;
  }
  let analysis = analysisCache.get(parts);
  if (!analysis) {
    analysis = analyzeSceneMobility(parts).analysis;
    analysisCache.set(parts, analysis);
  }
  return analysis;
}
