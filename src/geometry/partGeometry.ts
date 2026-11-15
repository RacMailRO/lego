import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { TECHNIC_UNITS } from '../core/constants';
import type { GeometrySpec } from '../core/types';

const geometryCache = new Map<string, THREE.BufferGeometry>();

function specKey(spec: GeometrySpec): string {
  switch (spec.kind) {
    case 'beam':
      return `beam:${spec.holes}`;
    case 'pin':
      return `pin:${spec.length}`;
    case 'axle':
      return `axle:${spec.length}`;
    case 'bush':
      return `bush:${spec.length}`;
    case 'connector_perp':
      return 'connector_perp';
    case 'motor':
      return 'motor';
    case 'ldraw':
      return `ldraw:${spec.ldrawId}`;
  }
}

/**
 * Returns a shared, cached, high-resolution BufferGeometry for a given GeometrySpec.
 * All geometries are centered at (0, 0, 0) in local part coordinates.
 */
export function getPartGeometry(spec: GeometrySpec): THREE.BufferGeometry {
  const key = specKey(spec);
  const cached = geometryCache.get(key);
  if (cached) return cached;

  let geom: THREE.BufferGeometry;
  switch (spec.kind) {
    case 'beam':
      geom = createBeamGeometry(spec.holes);
      break;
    case 'pin':
      geom = createPinGeometry(spec.length);
      break;
    case 'axle':
      geom = createAxleGeometry(spec.length);
      break;
    case 'bush':
      geom = createBushGeometry(spec.length);
      break;
    case 'connector_perp':
      geom = createPerpConnectorGeometry();
      break;
    case 'motor':
      geom = createMotorGeometry();
      break;
    case 'ldraw':
      geom = new THREE.BoxGeometry(1, 1, 1);
      break;
  }

  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  geometryCache.set(key, geom);
  return geom;
}

/**
 * Procedural Technic Liftarm Beam with N circular holes along X, hole axes along Z.
 */
function createBeamGeometry(holes: number): THREE.BufferGeometry {
  const {
    PITCH,
    BEAM_WIDTH,
    BEAM_THICKNESS,
    HOLE_RADIUS,
    CURVE_SEGMENTS,
    BEVEL_SIZE,
    BEVEL_THICKNESS,
    BEVEL_SEGMENTS,
  } = TECHNIC_UNITS;

  const halfSpan = ((holes - 1) * PITCH) / 2;
  const outerR = BEAM_WIDTH / 2 - BEVEL_SIZE;
  const holeR = HOLE_RADIUS + BEVEL_SIZE;

  const shape = new THREE.Shape();
  // Start at top-left tangent
  shape.moveTo(-halfSpan, outerR);
  // Left semicircle
  shape.absarc(-halfSpan, 0, outerR, Math.PI / 2, (3 * Math.PI) / 2, false);
  // Bottom edge
  shape.lineTo(halfSpan, -outerR);
  // Right semicircle
  shape.absarc(halfSpan, 0, outerR, -Math.PI / 2, Math.PI / 2, false);
  // Top edge back to start
  shape.lineTo(-halfSpan, outerR);

  for (let i = 0; i < holes; i++) {
    const cx = (i - (holes - 1) / 2) * PITCH;
    const holePath = new THREE.Path();
    holePath.absarc(cx, 0, holeR, 0, Math.PI * 2, true);
    shape.holes.push(holePath);
  }

  const extrudeDepth = BEAM_THICKNESS - 2 * BEVEL_THICKNESS;
  const geom = new THREE.ExtrudeGeometry(shape, {
    depth: extrudeDepth,
    bevelEnabled: true,
    bevelSegments: BEVEL_SEGMENTS,
    steps: 1,
    bevelSize: BEVEL_SIZE,
    bevelThickness: BEVEL_THICKNESS,
    curveSegments: CURVE_SEGMENTS,
  });

  // Center along Z
  geom.translate(0, 0, -extrudeDepth / 2);
  geom.computeVertexNormals();
  return geom;
}

/**
 * High-resolution hollow Technic Pin along Z axis using LatheGeometry (64 radial segments).
 */
function createPinGeometry(length: number): THREE.BufferGeometry {
  const { PIN_RADIUS, PIN_COLLAR_RADIUS, LATHE_SEGMENTS } = TECHNIC_UNITS;
  const halfL = length / 2;
  const innerR = 0.155;
  const tipR = 0.23;
  const lipR = PIN_RADIUS + 0.015;
  const shaftR = PIN_RADIUS - 0.008;
  const collarR = PIN_COLLAR_RADIUS;

  // Profile in (radius, y) plane; LatheGeometry revolves around Y, then we rotate X by 90 deg -> Z.
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(innerR, -halfL),
    new THREE.Vector2(tipR, -halfL),
    new THREE.Vector2(lipR, -halfL + 0.07),
    new THREE.Vector2(lipR, -halfL + 0.12),
    new THREE.Vector2(shaftR, -halfL + 0.15),
    new THREE.Vector2(shaftR, -halfL + 0.42),
    // Friction groove
    new THREE.Vector2(shaftR - 0.025, -halfL + 0.45),
    new THREE.Vector2(shaftR - 0.025, -halfL + 0.55),
    new THREE.Vector2(shaftR, -halfL + 0.58),
    new THREE.Vector2(shaftR, -0.075),
    // Center collar
    new THREE.Vector2(collarR, -0.055),
    new THREE.Vector2(collarR, 0.055),
    new THREE.Vector2(shaftR, 0.075),
    new THREE.Vector2(shaftR, halfL - 0.58),
    // Second friction groove
    new THREE.Vector2(shaftR - 0.025, halfL - 0.55),
    new THREE.Vector2(shaftR - 0.025, halfL - 0.45),
    new THREE.Vector2(shaftR, halfL - 0.42),
    new THREE.Vector2(shaftR, halfL - 0.15),
    new THREE.Vector2(lipR, halfL - 0.12),
    new THREE.Vector2(lipR, halfL - 0.07),
    new THREE.Vector2(tipR, halfL),
    new THREE.Vector2(innerR, halfL),
    // Close hollow bore
    new THREE.Vector2(innerR, -halfL),
  ];

  const geom = new THREE.LatheGeometry(pts, LATHE_SEGMENTS);
  geom.rotateX(Math.PI / 2);
  geom.computeVertexNormals();
  return geom;
}

/**
 * High-resolution Technic Cross Axle along Z axis.
 */
function createAxleGeometry(length: number): THREE.BufferGeometry {
  const { AXLE_RADIUS, AXLE_BLADE_THICKNESS, CURVE_SEGMENTS } = TECHNIC_UNITS;
  const r = AXLE_RADIUS;
  const t = AXLE_BLADE_THICKNESS / 2;
  const fillet = 0.035;

  // Cross-section "+" shape with smooth inner corners
  const shape = new THREE.Shape();
  shape.moveTo(-t, r);
  shape.lineTo(t, r);
  shape.lineTo(t, t + fillet);
  shape.quadraticCurveTo(t, t, t + fillet, t);
  shape.lineTo(r, t);
  shape.lineTo(r, -t);
  shape.lineTo(t + fillet, -t);
  shape.quadraticCurveTo(t, -t, t, -t - fillet);
  shape.lineTo(t, -r);
  shape.lineTo(-t, -r);
  shape.lineTo(-t, -t - fillet);
  shape.quadraticCurveTo(-t, -t, -t - fillet, -t);
  shape.lineTo(-r, -t);
  shape.lineTo(-r, t);
  shape.lineTo(-t - fillet, t);
  shape.quadraticCurveTo(-t, t, -t, t + fillet);
  shape.closePath();

  const bevelT = 0.025;
  const depth = length - 2 * bevelT;
  const geom = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: true,
    bevelSegments: 3,
    steps: 1,
    bevelSize: 0.014,
    bevelThickness: bevelT,
    curveSegments: CURVE_SEGMENTS,
  });

  geom.translate(0, 0, -depth / 2);
  geom.computeVertexNormals();
  return geom;
}

/**
 * High-resolution Technic Bush (1M) along Z axis using LatheGeometry.
 */
function createBushGeometry(length: number): THREE.BufferGeometry {
  const { HOLE_RADIUS, BUSH_OUTER_RADIUS, LATHE_SEGMENTS } = TECHNIC_UNITS;
  const halfL = (length * 0.94) / 2;
  const innerR = HOLE_RADIUS;
  const outerR = BUSH_OUTER_RADIUS;
  const grooveR = outerR - 0.055;

  const pts: THREE.Vector2[] = [
    new THREE.Vector2(innerR, -halfL),
    new THREE.Vector2(outerR - 0.04, -halfL),
    new THREE.Vector2(outerR, -halfL + 0.04),
    new THREE.Vector2(outerR, -0.14),
    new THREE.Vector2(grooveR, -0.10),
    new THREE.Vector2(grooveR, 0.10),
    new THREE.Vector2(outerR, 0.14),
    new THREE.Vector2(outerR, halfL - 0.04),
    new THREE.Vector2(outerR - 0.04, halfL),
    new THREE.Vector2(innerR, halfL),
    new THREE.Vector2(innerR, -halfL),
  ];

  const geom = new THREE.LatheGeometry(pts, LATHE_SEGMENTS);
  geom.rotateX(Math.PI / 2);
  geom.computeVertexNormals();
  return geom;
}

/**
 * Perpendicular Connector 2M:
 * - Left half centered at x = -0.5 with a Z-axis pin hole
 * - Right half centered at x = +0.5 with a Y-axis pin/axle hole
 */
function createPerpConnectorGeometry(): THREE.BufferGeometry {
  const {
    BEAM_WIDTH,
    BEAM_THICKNESS,
    HOLE_RADIUS,
    CURVE_SEGMENTS,
    BEVEL_SIZE,
    BEVEL_THICKNESS,
    BEVEL_SEGMENTS,
  } = TECHNIC_UNITS;

  const outerR = BEAM_WIDTH / 2 - BEVEL_SIZE;
  const holeR = HOLE_RADIUS + BEVEL_SIZE;
  const extrudeDepth = BEAM_THICKNESS - 2 * BEVEL_THICKNESS;

  // Left half (x in [-0.95, 0.02], hole at x = -0.5 along Z)
  const leftShape = new THREE.Shape();
  leftShape.moveTo(-0.5, outerR);
  leftShape.absarc(-0.5, 0, outerR, Math.PI / 2, (3 * Math.PI) / 2, false);
  leftShape.lineTo(0.02, -outerR);
  leftShape.lineTo(0.02, outerR);
  leftShape.closePath();

  const leftHole = new THREE.Path();
  leftHole.absarc(-0.5, 0, holeR, 0, Math.PI * 2, true);
  leftShape.holes.push(leftHole);

  const leftGeom = new THREE.ExtrudeGeometry(leftShape, {
    depth: extrudeDepth,
    bevelEnabled: true,
    bevelSegments: BEVEL_SEGMENTS,
    steps: 1,
    bevelSize: BEVEL_SIZE,
    bevelThickness: BEVEL_THICKNESS,
    curveSegments: CURVE_SEGMENTS,
  });
  leftGeom.translate(0, 0, -extrudeDepth / 2);

  // Right half (x in [-0.02, +0.95], hole at x = +0.5 along Y)
  const rightShape = new THREE.Shape();
  rightShape.moveTo(0.5, -outerR);
  rightShape.absarc(0.5, 0, outerR, -Math.PI / 2, Math.PI / 2, false);
  rightShape.lineTo(-0.02, outerR);
  rightShape.lineTo(-0.02, -outerR);
  rightShape.closePath();

  const rightHole = new THREE.Path();
  rightHole.absarc(0.5, 0, holeR, 0, Math.PI * 2, true);
  rightShape.holes.push(rightHole);

  const rightGeom = new THREE.ExtrudeGeometry(rightShape, {
    depth: extrudeDepth,
    bevelEnabled: true,
    bevelSegments: BEVEL_SEGMENTS,
    steps: 1,
    bevelSize: BEVEL_SIZE,
    bevelThickness: BEVEL_THICKNESS,
    curveSegments: CURVE_SEGMENTS,
  });
  rightGeom.translate(0, 0, -extrudeDepth / 2);
  // Rotate right half 90 degrees around X so its hole axis is Y
  rightGeom.rotateX(Math.PI / 2);

  const leftNonIdx = leftGeom.index ? leftGeom.toNonIndexed() : leftGeom;
  const rightNonIdx = rightGeom.index ? rightGeom.toNonIndexed() : rightGeom;
  const merged = mergeGeometries([leftNonIdx, rightNonIdx], false);
  leftGeom.dispose();
  rightGeom.dispose();
  merged.computeVertexNormals();
  return merged;
}

/**
 * Technic Power Functions M-Motor housing oriented along +X,
 * with a coaxial front output hub centered at [2.4, 0, 0].
 */
function createMotorGeometry(): THREE.BufferGeometry {
  // Main 3M x 3M x 4.4M housing body (x: -2.4 .. +2.0)
  const body = new THREE.BoxGeometry(4.4, 2.86, 2.86);
  body.translate(-0.2, 0, 0);
  // Front cylindrical output collar (+X face, x: +2.0 .. +2.4)
  const collar = new THREE.CylinderGeometry(0.68, 0.78, 0.4, 24);
  collar.rotateZ(-Math.PI / 2);
  collar.translate(2.2, 0, 0);
  // Rear cable strain-relief block (-X face)
  const rearCap = new THREE.BoxGeometry(0.35, 1.2, 1.4);
  rearCap.translate(-2.55, -0.45, 0);

  const parts = [body, collar, rearCap].map((g) => (g.index ? g.toNonIndexed() : g));
  const merged = mergeGeometries(parts, false);
  body.dispose();
  collar.dispose();
  rearCap.dispose();
  merged.computeVertexNormals();
  return merged;
}
