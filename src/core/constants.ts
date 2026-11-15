import ldrawColorsJson from './ldrawColors.json';

/**
 * Standard Modular Coordinate System for Technic Studio 3D.
 *
 * 1.0 scene unit = 1 Technic stud pitch (8.0 mm in real-world dimensions).
 * All parts, holes, axles, pins, and connection points are defined
 * in exact multiples or fractions of PITCH so assemblies align without drift.
 */
export const TECHNIC_UNITS = {
  /** Standard stud-to-stud center distance (8.0 mm = 1.0 unit) */
  PITCH: 1.0,
  /** Beam cross-section width (7.2 mm -> 0.90 units; leaves subtle clearance between stacked beams) */
  BEAM_WIDTH: 0.9,
  /** Beam thickness / height (7.8 mm -> 0.975 units) */
  BEAM_THICKNESS: 0.96,
  /** Standard Technic pin/axle hole radius (2.4 mm -> 0.30 units) */
  HOLE_RADIUS: 0.3,
  /** Counterbore outer radius on beam holes (3.1 mm -> 0.3875 units) */
  COUNTERBORE_RADIUS: 0.385,
  /** Counterbore recess depth (0.8 mm -> 0.10 units) */
  COUNTERBORE_DEPTH: 0.08,
  /** Pin outer radius for snug fit inside HOLE_RADIUS */
  PIN_RADIUS: 0.296,
  /** Pin center collar flange radius */
  PIN_COLLAR_RADIUS: 0.375,
  /** Cross-axle outer radius */
  AXLE_RADIUS: 0.294,
  /** Cross-axle blade thickness (1.8 mm -> 0.225 units) */
  AXLE_BLADE_THICKNESS: 0.22,
  /** Bushing outer radius */
  BUSH_OUTER_RADIUS: 0.46,
  /** High-resolution radial segments for circular surfaces (no visible faceting) */
  CURVE_SEGMENTS: 48,
  /** High-resolution lathe segments for cylindrical parts */
  LATHE_SEGMENTS: 64,
  /** Crisp industrial edge bevel size */
  BEVEL_SIZE: 0.018,
  BEVEL_THICKNESS: 0.018,
  BEVEL_SEGMENTS: 3,
} as const;

export interface TechnicColor {
  id: string;
  name: string;
  hex: string;
}

export const TECHNIC_COLORS: TechnicColor[] = [
  { id: 'dark-bluish-gray', name: 'Dark Bluish Gray', hex: '#585c62' },
  { id: 'light-bluish-gray', name: 'Light Bluish Gray', hex: '#a0a5a9' },
  { id: 'black', name: 'Technic Black', hex: '#232629' },
  { id: 'white', name: 'White', hex: '#e8eaed' },
  { id: 'red', name: 'Technic Red', hex: '#c91a09' },
  { id: 'yellow', name: 'Technic Yellow', hex: '#f2cd37' },
  { id: 'blue', name: 'Technic Blue', hex: '#0055bf' },
  { id: 'orange', name: 'Technic Orange', hex: '#fe8a18' },
  { id: 'lime', name: 'Technic Lime', hex: '#bbd732' },
  { id: 'teal', name: 'Dark Azure', hex: '#078bc9' },
];

export type LegoColorGroup = 'Solid' | 'Transparent' | 'Chrome' | 'Pearl' | 'Metallic' | 'Rubber';

export interface LegoColor {
  id: string;
  code: number;
  name: string;
  hex: string;
  opacity: number;
  group: LegoColorGroup;
}

export const LEGO_COLORS: LegoColor[] = ldrawColorsJson as LegoColor[];

export const PART_CATEGORIES = [
  'Technic Beams',
  'Half Beams',
  'Liftarms',
  'Frames',
  'Axles',
  'Bushings',
  'Pins',
  'Connectors',
  'Gears',
  'Differential',
  'Wheels',
  'Tires',
  'Steering Components',
  'Suspension Components',
  'Universal Joints',
  'Turntables',
  'Panels',
  'Motors',
  'Mechanical Components',
] as const;

export type PartCategory = (typeof PART_CATEGORIES)[number];
