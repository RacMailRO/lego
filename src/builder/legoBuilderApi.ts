import * as THREE from 'three';
import type { PartInstance, ProjectData, Quat, Vec3 } from '../core/types';
import { ensureLDrawPartRegistered } from '../parts/library';
import { buildCollisionContext } from '../simulation/collision';
import { detectSceneConnections } from '../simulation/sceneMates';
import { analyzeSceneMobility } from '../simulation/sceneMobility';

/** Culori standard LEGO Technic compatibile cu LDraw. */
export const LEGO_PALETTE = {
  black: '#1B2A34',
  darkBluishGrey: '#6C6E68',
  lightBluishGrey: '#A0A5A9',
  white: '#F4F4F4',
  red: '#C91A09',
  darkRed: '#720E0F',
  yellow: '#F2CD37',
  orange: '#FE8A18',
  lime: '#BBE90B',
  blue: '#0055BF',
  darkBlue: '#0A3463',
  tan: '#E4CD9E',
  silver: '#898788',
  transClear: '#FCFCFC',
  transOrange: '#F08F1C',
  transRed: '#C91A09',
} as const;

export const Q_ID: Quat = [0, 0, 0, 1];
export const Q_BEAM_Z_HOLE_X: Quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
export const Q_AXLE_Z: Quat = [0, Math.SQRT1_2, 0, Math.SQRT1_2];
export const Q_AXLE_Y: Quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2];

const ODD_BEAM_BY_LENGTH: Array<{ len: number; id: string }> = [
  { len: 1, id: 'ldraw-18654' },
  { len: 3, id: 'ldraw-32523' },
  { len: 5, id: 'ldraw-32316' },
  { len: 7, id: 'ldraw-32524' },
  { len: 9, id: 'ldraw-40490' },
  { len: 11, id: 'ldraw-32525' },
  { len: 13, id: 'ldraw-41239' },
  { len: 15, id: 'ldraw-32278' },
];

const AXLE_PART_BY_LENGTH: Array<{ len: number; id: string }> = [
  { len: 2, id: 'ldraw-32062' },
  { len: 3, id: 'ldraw-4519' },
  { len: 4, id: 'ldraw-3705' },
  { len: 5, id: 'ldraw-32073' },
  { len: 6, id: 'ldraw-3706' },
  { len: 8, id: 'ldraw-3707' },
  { len: 10, id: 'ldraw-3737' },
  { len: 11, id: 'ldraw-23948' },
  { len: 12, id: 'ldraw-3708' },
];

/** Construiește cuaternion din unghiuri Euler XYZ (radiani). */
export function qEuler(rx: number, ry: number, rz: number): Quat {
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, 'XYZ'));
  return [q.x, q.y, q.z, q.w];
}

/** Construiește cuaternion din axă și unghi (radiani). */
export function qAxisAngle(axis: Vec3, rad: number): Quat {
  const v = new THREE.Vector3(...axis).normalize();
  const q = new THREE.Quaternion().setFromAxisAngle(v, rad);
  return [q.x, q.y, q.z, q.w];
}

/** Rotește vectorul local `fromDir` la `toDir`. */
export function qFromTo(fromDir: Vec3, toDir: Vec3): Quat {
  const a = new THREE.Vector3(...fromDir).normalize();
  const b = new THREE.Vector3(...toDir).normalize();
  const q = new THREE.Quaternion().setFromUnitVectors(a, b);
  return [q.x, q.y, q.z, q.w];
}

/** Înmulțește două cuaternioane: a * b. */
export function qMul(a: Quat, b: Quat): Quat {
  const q = new THREE.Quaternion(...a).multiply(new THREE.Quaternion(...b));
  return [q.x, q.y, q.z, q.w];
}

/** Orientează o piesă al cărei ax principal este +Z (roată dințată, bucșă) pe `worldAxis`. */
export function qGearOnAxis(worldAxis: Vec3, phaseRad = 0): Quat {
  const base = qFromTo([0, 0, 1], worldAxis);
  if (phaseRad === 0) return base;
  return qMul(qAxisAngle(worldAxis, phaseRad), base);
}

/**
 * Orientează o grindă dreaptă LDraw (lungime pe Z, găuri pe Y) astfel încât lungimea
 * să fie pe `lengthDir` iar găurile pe `holeAxis`.
 */
export function qBeamOrientation(lengthDir: Vec3, holeAxis: Vec3): Quat {
  const zAxis = new THREE.Vector3(...lengthDir).normalize();
  const yAxis = new THREE.Vector3(...holeAxis).normalize();
  const xAxis = new THREE.Vector3().crossVectors(yAxis, zAxis).normalize();
  const orthoY = new THREE.Vector3().crossVectors(zAxis, xAxis).normalize();
  const m = new THREE.Matrix4().makeBasis(xAxis, orthoY, zAxis);
  const q = new THREE.Quaternion().setFromRotationMatrix(m);
  return [q.x, q.y, q.z, q.w];
}

/** Oglindește un cuaternion față de planul YZ (inversând X -> -X). */
export function mirrorQuatYZ(q: Quat): Quat {
  return [q[0], -q[1], -q[2], q[3]];
}

function closestPartByLength(table: Array<{ len: number; id: string }>, lengthStuds: number): string {
  let best = table[0];
  let bestErr = Math.abs(best.len - lengthStuds);
  for (const item of table) {
    const err = Math.abs(item.len - lengthStuds);
    if (err < bestErr) {
      best = item;
      bestErr = err;
    }
  }
  return best.id;
}

function rotateXY(dx: number, dy: number, angleRad: number): [number, number] {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  return [dx * c - dy * s, dx * s + dy * c];
}

export interface BlueprintPartSpec {
  id?: string;
  partId: string;
  name: string;
  color: string;
  position: Vec3;
  quaternion?: Quat;
  eulerDeg?: Vec3;
  mirrorX?: boolean;
  mechanical?: PartInstance['mechanical'];
}

export interface LegoBlueprint {
  id: string;
  name: string;
  parts: BlueprintPartSpec[];
}

export interface RackSteeringOptions {
  center: Vec3;
  trackHalfWidth: number;
  fixedFrame?: boolean;
  hasHogKnob?: boolean;
  hasCockpitWheel?: boolean;
  cockpitPos?: Vec3;
  wheelRimId?: string;
  tyreId?: string;
  colorScheme?: { frame: string; steering: string; wheel: string; tyre: string };
}

export interface BoxerEngineOptions {
  /** Centrul arborelui cotit pentru primul cilindru (axele cilindrilor pe ±X, spațierea pe Z). */
  origin: Vec3;
  /** Număr de perechi opuse (1 = Flat-2, 2 = Flat-4, 3 = Flat-6). */
  cylinderPairs: 1 | 2 | 3;
  cylinderSpacingZ?: number;
  fixedCylinders?: boolean;
  colors?: { block: string; piston: string; rod: string; crank: string };
}

export interface DifferentialRearAxleOptions {
  center: Vec3;
  trackHalfWidth: number;
  inputShaftDirZ?: 1 | -1;
  wheelRimId?: string;
  tyreId?: string;
  fixedCarrier?: boolean;
  colors?: { carrier: string; gear: string; axle: string; wheel: string; tyre: string };
}

export interface DoubleWishboneOptions {
  hubCenter: Vec3;
  side: 1 | -1;
  armLength?: number;
  fixedChassisMounts?: boolean;
  wheelRimId?: string;
  tyreId?: string;
  colors?: { arm: string; hub: string; rim: string; tyre: string };
}

export interface HingedFlapOptions {
  namePrefix: string;
  hingePos: Vec3;
  hingeAxis: Vec3;
  panelBeamId?: string;
  panelOffsetFromHinge: Vec3;
  panelOrientation: Quat;
  color: string;
  accentColor?: string;
  extraStruts?: Array<{ partId: string; name: string; color?: string; offset: Vec3; quat: Quat }>;
}

export interface BuilderValidationSummary {
  partCount: number;
  connectionCount: number;
  dof: number;
  passiveDof: number;
  assemblyCount: number;
  restOverlapCount: number;
}

/**
 * API fluent & declarativ (LLM-ready) pentru generarea programatică a modelelor LEGO Technic
 * cu mecanisme funcționale validate (direcție, suspensie, motoare boxer, diferențial, uși/capote).
 */
export class LegoModelBuilder {
  private parts: PartInstance[] = [];
  private seq = 0;
  private prefix: string;

  constructor(prefix = 'llm') {
    this.prefix = prefix;
  }

  private nextId(tag?: string): string {
    this.seq += 1;
    return `${this.prefix}-${tag ?? 'p'}-${this.seq}`;
  }

  get partCount(): number {
    return this.parts.length;
  }

  /** Adaugă o piesă individuală folosind convenția de origine LDraw (Scene Y-up în stud-uri). */
  addPart(
    partId: string,
    name: string,
    color: string,
    position: Vec3,
    quaternion: Quat = Q_ID,
    mechanical?: PartInstance['mechanical'],
    explicitId?: string
  ): this {
    const normalizedId =
      partId.startsWith('ldraw-') || partId === 'motor-m' || !/^\d/.test(partId)
        ? partId
        : `ldraw-${partId}`;
    if (normalizedId.startsWith('ldraw-')) {
      ensureLDrawPartRegistered(normalizedId.slice(6));
    }
    this.parts.push({
      id: explicitId ?? this.nextId(),
      partId: normalizedId,
      name,
      color,
      position: [position[0], position[1], position[2]],
      quaternion: [quaternion[0], quaternion[1], quaternion[2], quaternion[3]],
      groupId: null,
      lockedAxes: { x: false, y: false, z: false },
      ...(mechanical ? { mechanical } : {}),
    });
    return this;
  }

  /** Adaugă pereche simetrică Stânga/Dreapta față de planul YZ (`x -> -x`). */
  addSymmetric(
    partId: string,
    baseName: string,
    color: string,
    rightPos: Vec3,
    rightQuat: Quat = Q_ID,
    mechanical?: PartInstance['mechanical'],
    mirrorOrientation = true
  ): this {
    this.addPart(partId, `${baseName} (Dr)`, color, rightPos, rightQuat, mechanical);
    const leftPos: Vec3 = [-rightPos[0], rightPos[1], rightPos[2]];
    const leftQuat = mirrorOrientation ? mirrorQuatYZ(rightQuat) : rightQuat;
    this.addPart(partId, `${baseName} (St)`, color, leftPos, leftQuat, mechanical);
    return this;
  }

  /**
   * Plasează o grindă dreaptă impară astfel încât atât `startHole`, cât și `endHole`
   * să cadă exact pe găuri întregi ale grinzii, cu axa găurilor pe `holeAxis`.
   */
  addBeamSpan(
    startHole: Vec3,
    endHole: Vec3,
    holeAxis: Vec3,
    color: string,
    name = 'Grindă Tehnică',
    mechanical?: PartInstance['mechanical']
  ): this {
    const dx = endHole[0] - startHole[0];
    const dy = endHole[1] - startHole[1];
    const dz = endHole[2] - startHole[2];
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-4) {
      return this.addPart('ldraw-18654', name, color, startHole, qBeamOrientation([0, 0, 1], holeAxis), mechanical);
    }
    const dist = Math.round(len);
    const ux = dx / len;
    const uy = dy / len;
    const uz = dz / len;
    const isEvenDist = dist % 2 === 0;
    const beamLen = isEvenDist ? dist + 1 : dist + 2;
    const beamId = closestPartByLength(ODD_BEAM_BY_LENGTH, beamLen);
    const shift = isEvenDist ? 0 : 0.5;
    const mid: Vec3 = [
      (startHole[0] + endHole[0]) * 0.5 + ux * shift,
      (startHole[1] + endHole[1]) * 0.5 + uy * shift,
      (startHole[2] + endHole[2]) * 0.5 + uz * shift,
    ];
    return this.addPart(beamId, name, color, mid, qBeamOrientation([ux, uy, uz], holeAxis), mechanical);
  }

  /** Adaugă un ax cu lungimea dorită centrat la `center` pe `axis`. */
  addAxle(
    lengthStuds: number,
    name: string,
    center: Vec3,
    axis: Vec3,
    color: string = LEGO_PALETTE.black,
    mechanical?: PartInstance['mechanical']
  ): this {
    const axleId = closestPartByLength(AXLE_PART_BY_LENGTH, lengthStuds);
    return this.addPart(axleId, name, color, center, qFromTo([1, 0, 0], axis), mechanical);
  }

  /** Adaugă un pin (implicit frictionless 2M `3673`, sau cu fricțiune `2780`, sau 3L `6558`). */
  addPin(
    name: string,
    center: Vec3,
    axis: Vec3,
    friction = false,
    long3L = false,
    color?: string,
    mechanical?: PartInstance['mechanical']
  ): this {
    const partId = long3L ? (friction ? 'ldraw-6558' : 'ldraw-32556') : friction ? 'ldraw-2780' : 'ldraw-3673';
    const pinColor = color ?? (long3L ? LEGO_PALETTE.blue : friction ? LEGO_PALETTE.black : LEGO_PALETTE.lightBluishGrey);
    return this.addPart(partId, name, pinColor, center, qFromTo([1, 0, 0], axis), mechanical);
  }

  /** Adaugă o bucșă (`3713` 1M sau `32123a` 0.5M) orientată pe `axis`. */
  addBush(
    name: string,
    center: Vec3,
    axis: Vec3,
    halfStud = false,
    color: string = LEGO_PALETTE.lightBluishGrey
  ): this {
    return this.addPart(
      halfStud ? 'ldraw-32123a' : 'ldraw-3713',
      name,
      color,
      center,
      qFromTo([0, 0, 1], axis)
    );
  }

  /** Adaugă o roată dințată aliniată pe `axis` cu fază opțională de angrenare. */
  addGear(
    partId: string,
    name: string,
    center: Vec3,
    axis: Vec3,
    phaseRad = 0,
    color: string = LEGO_PALETTE.lightBluishGrey,
    mechanical?: PartInstance['mechanical']
  ): this {
    return this.addPart(partId, name, color, center, qGearOnAxis(axis, phaseRad), mechanical);
  }

  /** Adaugă un ansamblu jantă + anvelopă orientat cu fața exterioară spre ±X (`side`). */
  addWheel(
    name: string,
    center: Vec3,
    side: 1 | -1,
    rimId = 'ldraw-44772',
    tyreId = 'ldraw-44771',
    rimColor: string = LEGO_PALETTE.lightBluishGrey,
    tyreColor: string = LEGO_PALETTE.black
  ): this {
    const qWheel = qFromTo([0, 0, 1], [side, 0, 0]);
    this.addPart(`${rimId}`, `${name} Jantă`, rimColor, center, qWheel);
    if (tyreId) {
      this.addPart(`${tyreId}`, `${name} Anvelopă`, tyreColor, center, qWheel);
    }
    return this;
  }

  /** Construiește un dreptunghi structural din 4 grinzi Technic în planul XZ. */
  addFrameBox(
    name: string,
    center: Vec3,
    halfX: number,
    halfZ: number,
    color: string = LEGO_PALETTE.darkBluishGrey,
    fixed = true
  ): this {
    const mech = fixed ? { fixed: true } : undefined;
    const [cx, cy, cz] = center;
    this.addBeamSpan([cx + halfX, cy, cz - halfZ], [cx + halfX, cy, cz + halfZ], [1, 0, 0], color, `${name} Lonjeron Dr`, mech);
    this.addBeamSpan([cx - halfX, cy, cz - halfZ], [cx - halfX, cy, cz + halfZ], [1, 0, 0], color, `${name} Lonjeron St`, mech);
    this.addBeamSpan([cx - halfX, cy, cz + halfZ], [cx + halfX, cy, cz + halfZ], [0, 1, 0], color, `${name} Traversă Față`, mech);
    this.addBeamSpan([cx - halfX, cy, cz - halfZ], [cx + halfX, cy, cz - halfZ], [0, 1, 0], color, `${name} Traversă Spate`, mech);
    return this;
  }

  /** Adaugă un cilindru individual tip bielă-manivelă orientat la `bankAngleRad` în jurul lui Z. */
  addCylinderUnit(
    pivotPos: Vec3,
    bankAngleRad: number,
    label: string,
    colors: { block: string; piston: string; rod: string; crank: string },
    fixedCylinder = true,
    withTimingGear = false
  ): this {
    const [px, py, pz] = pivotPos;
    const rodLean = -Math.asin(0.25);
    const ROD_RISE = Math.sqrt(3.75);
    const qBank = qEuler(0, 0, bankAngleRad);
    const fixed = fixedCylinder ? { fixed: true } : undefined;

    const placeRotated = (dx: number, dy: number, dz: number, qLocal: Quat = Q_ID): { pos: Vec3; quat: Quat } => {
      const [rx, ry] = rotateXY(dx, dy, bankAngleRad);
      return {
        pos: [px + rx, py + ry, pz + dz],
        quat: qMul(qBank, qLocal),
      };
    };

    // Cadru fix al cilindrului decalată radial spre exterior (+2.0 în Y local) ca părțile opus-simetrice să nu se atingă
    const beamOffset = placeRotated(0, 2.0, 1.5, qEuler(Math.PI / 2, 0, 0));
    this.addPart('ldraw-32316', `Suport ${label}`, colors.block, beamOffset.pos, beamOffset.quat, fixed);

    const cylOffset = placeRotated(0, 3.3, -0.5, Q_ID);
    this.addPart('ldraw-2850b', `Cilindru ${label}`, colors.block, cylOffset.pos, cylOffset.quat, fixed);

    // Ax vibrochen 3M în +Z (z = 0..3), cu pinion sincer la z + 2.5, fără să atingă cilindrul următor
    this.addAxle(3, `Ax Cotit ${label}`, [px, py, pz + 1.5], [0, 0, 1], LEGO_PALETTE.black);
    if (withTimingGear) {
      this.addGear('ldraw-4019', `Pinion Sincron ${label} (16T)`, [px, py, pz + 2.5], [0, 0, 1], 0, LEGO_PALETTE.lightBluishGrey);
    }

    const crankOffset = placeRotated(0, 0, 0, Q_ID);
    this.addPart('ldraw-2853a', `Vibrochen ${label}`, colors.crank, crankOffset.pos, crankOffset.quat);

    const rodOffset = placeRotated(-0.5, 0, -0.5, qEuler(0, 0, rodLean));
    this.addPart('ldraw-2852', `Bielă ${label}`, colors.rod, rodOffset.pos, rodOffset.quat);

    const pistonOffset = placeRotated(0, ROD_RISE, -0.5, Q_ID);
    this.addPart('ldraw-2851', `Piston ${label}`, colors.piston, pistonOffset.pos, pistonOffset.quat);

    return this;
  }

  /**
   * Modul complet de direcție cu cremalieră (6630) + pinion (16T) + sănii glisante +
   * coloană de direcție (HOG și/sau volan) + roți pe punte față.
   */
  addRackAndPinionSteering(opts: RackSteeringOptions): this {
    const [cx, cy, cz] = opts.center;
    const w = opts.trackHalfWidth;
    const col = opts.colorScheme ?? {
      frame: LEGO_PALETTE.darkBluishGrey,
      steering: LEGO_PALETTE.yellow,
      wheel: LEGO_PALETTE.lightBluishGrey,
      tyre: LEGO_PALETTE.black,
    };
    const fixed = opts.fixedFrame !== false ? { fixed: true } : undefined;

    // Ansamblu cremalieră-pinion bazat pe geometria verificată fără coliziuni
    this.addPart('ldraw-32316', 'Suport Pinion Direcție', col.frame, [cx, cy + 1.125, cz - 1.5], qEuler(Math.PI / 2, 0, 0), fixed);
    this.addAxle(4, 'Ax Pinion Direcție', [cx, cy + 1.125, cz - 1.75], [0, 0, 1], LEGO_PALETTE.black);
    this.addGear('ldraw-4019', 'Pinion Direcție 16T', [cx, cy + 1.125, cz], [0, 0, 1], 0, col.wheel);
    this.addPart('ldraw-6630', 'Cremalieră Direcție 1x8', col.steering, [cx + 0.5, cy, cz], Q_ID);

    // Sănii glisante pe ax fix (translație liniară curată pe X)
    this.addPin('Pin Ghidaj St', [cx - 3.0, cy - 0.75, cz], [0, 1, 0]);
    this.addPin('Pin Ghidaj Dr', [cx + 4.0, cy - 0.75, cz], [0, 1, 0]);
    this.addPart('ldraw-6536', 'Sanie Ghidaj St', col.frame, [cx - 3.0, cy - 1.25, cz + 1.0], qEuler(Math.PI / 2, 0, 0));
    this.addPart('ldraw-6536', 'Sanie Ghidaj Dr', col.frame, [cx + 4.0, cy - 1.25, cz + 1.0], qEuler(Math.PI / 2, 0, 0));
    this.addAxle(8, 'Ax Ghidaj Cremalieră', [cx + 0.5, cy - 1.25, cz + 1.0], [1, 0, 0], LEGO_PALETTE.black, fixed);

    if (opts.hasHogKnob !== false) {
      // Pereche conică exactă la 90°: 12T (r_out=1.0) pe Z la +1.5 și 20T (r_out=1.5) pe Y la +1.0
      this.addGear('ldraw-32270', 'Conic 12T Direcție Oriz', [cx, cy + 1.125, cz - 3.5], [0, 0, 1], Math.PI / 12, col.wheel);
      this.addGear('ldraw-32269', 'Conic 20T Direcție Vert', [cx, cy + 2.125, cz - 5.0], [0, 1, 0], 0, col.wheel);
      // Ax HOG vertical situat integral deasupra axului orizontal și lagăr pe -X pentru a lăsa liberă zona volanului
      this.addAxle(6, 'Coloană HOG Verticală', [cx, cy + 5.125, cz - 5.0], [0, 1, 0], LEGO_PALETTE.black);
      this.addPart('ldraw-32523', 'Turn Suport HOG', col.frame, [cx - 1.0, cy + 6.125, cz - 5.0], qBeamOrientation([1, 0, 0], [0, 1, 0]), fixed);
      this.addPart('ldraw-32072', 'Buton Direcție HOG', col.steering, [cx, cy + 8.125, cz - 5.0], qGearOnAxis([0, 1, 0]));
    }

    if (opts.hasCockpitWheel && opts.cockpitPos) {
      const [wx, wy, wz] = opts.cockpitPos;
      this.addBeamSpan([wx, wy - 1, wz + 0.5], [wx, wy + 1, wz + 0.5], [0, 0, 1], col.frame, 'Consolă Volan', fixed);
      this.addAxle(4, 'Coloană Volan', [wx, wy, wz + 0.5], [0, 0, 1], LEGO_PALETTE.black);
      this.addPart('ldraw-2819', 'Volan Sport Cockpit', LEGO_PALETTE.black, [wx, wy, wz - 1.5], qEuler(-Math.PI / 2, 0, 0));
    }

    // Fuzete cu cross-block 42003 (pivot vertical Y + alezaj X pentru axul roții) + roți față
    for (const side of [1, -1] as const) {
      const hubX = cx + side * (w - 1.8);
      const wheelX = cx + side * (w + 0.6);
      const sideLabel = side > 0 ? 'Dr' : 'St';
      this.addPart('ldraw-32523', `Suport Fuzetă Față ${sideLabel}`, col.frame, [hubX, cy - 1.25, cz + 2.0], qBeamOrientation([0, 0, 1], [0, 1, 0]), fixed);
      this.addPin(`Pivot Fuzetă Față ${sideLabel}`, [hubX, cy - 0.75, cz + 2.0], [0, 1, 0]);
      this.addPart('ldraw-42003', `Fuzetă Față ${sideLabel}`, col.steering, [hubX, cy, cz + 2.0], qEuler(Math.PI / 2, 0, 0));
      this.addAxle(4, `Ax Roată Față ${sideLabel}`, [hubX + side * 1.5, cy, cz + 3.0], [1, 0, 0], LEGO_PALETTE.black);
      this.addWheel(`Roată Față ${sideLabel}`, [wheelX, cy, cz + 3.0], side, opts.wheelRimId, opts.tyreId, col.wheel, col.tyre);
    }

    return this;
  }

  /**
   * Motor Boxer (cilindri opuși pe ±X, cuplate printr-un arbore de sincronizare comun pentru mișcare sincronă).
   */
  addBoxerEngine(opts: BoxerEngineOptions): this {
    const [cx, cy, cz0] = opts.origin;
    const stepZ = opts.cylinderSpacingZ ?? 4.5;
    const col = opts.colors ?? {
      block: LEGO_PALETTE.lightBluishGrey,
      piston: LEGO_PALETTE.yellow,
      rod: LEGO_PALETTE.darkBluishGrey,
      crank: LEGO_PALETTE.yellow,
    };
    const fixed = opts.fixedCylinders !== false;
    const fixedMech = fixed ? { fixed: true } : undefined;

    for (let i = 0; i < opts.cylinderPairs; i++) {
      const bz = cz0 + i * stepZ;
      const idx = i + 1;
      // Bancurile sunt plasate la ±1.5 studuri în X (3.0 studuri între axe => fără conflict 16T↔16T)
      this.addCylinderUnit([cx + 1.5, cy, bz], -Math.PI / 2, `Boxer ${idx} Dr`, col, fixed, true);
      this.addCylinderUnit([cx - 1.5, cy, bz], Math.PI / 2, `Boxer ${idx} St`, col, fixed, true);
    }

    // Arbore inferior comun cu roți 24T (R=1.5) la dY = -2.0 (triunghi pitagoreic exact 3-4-5:
    // distanța până la ambele pinioane 16T R=1.0 de la [±1.5, 0] este sqrt(1.5^2 + 2.0^2) = 2.500!)
    const syncDy = -2.0;
    const firstZ = cz0 + 2.5;
    const lastZ = cz0 + (opts.cylinderPairs - 1) * stepZ + 2.5;
    const syncCenterZ = (firstZ + lastZ) * 0.5;
    const minSpan = lastZ - firstZ + 2.0;
    const syncLen = [4, 5, 6, 8, 10, 12].find((l) => l >= minSpan) ?? 12;
    const bearOffset = syncLen * 0.5 - 0.5;
    const bearFrontZ = syncCenterZ - bearOffset;
    const bearRearZ = syncCenterZ + bearOffset;

    this.addPart('ldraw-32523', 'Lagăr Față Arbore Distribuție', col.block, [cx, cy + syncDy - 1.0, bearFrontZ], qBeamOrientation([0, 1, 0], [0, 0, 1]), fixedMech);
    this.addPart('ldraw-32523', 'Lagăr Spate Arbore Distribuție', col.block, [cx, cy + syncDy - 1.0, bearRearZ], qBeamOrientation([0, 1, 0], [0, 0, 1]), fixedMech);
    this.addAxle(syncLen, 'Arbore Distribuție Boxer', [cx, cy + syncDy, syncCenterZ], [0, 0, 1], LEGO_PALETTE.black);

    for (let i = 0; i < opts.cylinderPairs; i++) {
      const gz = cz0 + i * stepZ + 2.5;
      this.addGear('ldraw-3648b', `Roată Distribuție Boxer ${i + 1} (24T)`, [cx, cy + syncDy, gz], [0, 0, 1], Math.PI / 24, col.crank);
    }

    return this;
  }

  /**
   * Punte spate cu angrenaj conic 90° (20T ↔ 12T) și arbore cardanic + roți spate fără coliziuni.
   */
  addDifferentialRearAxle(opts: DifferentialRearAxleOptions): this {
    const [cx, cy, cz] = opts.center;
    const dirZ = opts.inputShaftDirZ ?? 1;
    const col = opts.colors ?? {
      carrier: LEGO_PALETTE.darkBluishGrey,
      gear: LEGO_PALETTE.tan,
      axle: LEGO_PALETTE.black,
      wheel: LEGO_PALETTE.lightBluishGrey,
      tyre: LEGO_PALETTE.black,
    };
    const fixed = opts.fixedCarrier !== false ? { fixed: true } : undefined;

    // Punte și lagăre fixe la ±2.5 studuri
    this.addBeamSpan([cx - 2.5, cy - 1, cz], [cx - 2.5, cy + 1, cz], [1, 0, 0], col.carrier, 'Lagăr Punte Spate St', fixed);
    this.addBeamSpan([cx + 2.5, cy - 1, cz], [cx + 2.5, cy + 1, cz], [1, 0, 0], col.carrier, 'Lagăr Punte Spate Dr', fixed);
    if (opts.trackHalfWidth > 6.5) {
      this.addAxle(10, 'Ax Central Diferențial', [cx, cy, cz], [1, 0, 0], col.axle);
      for (const side of [1, -1] as const) {
        const sLabel = side > 0 ? 'Dr' : 'St';
        this.addPart('ldraw-6538b', `Cuplaj Planetar ${sLabel}`, col.carrier, [cx + side * 5.0, cy, cz], qFromTo([0, 0, 1], [1, 0, 0]));
        const outerLen = Math.max(3, Math.ceil(opts.trackHalfWidth - 5.0 + 0.5));
        this.addAxle(outerLen, `Semi-Ax Planetar ${sLabel}`, [cx + side * (5.0 + outerLen * 0.5), cy, cz], [1, 0, 0], col.axle);
      }
    } else {
      this.addAxle(12, 'Ax Planetar Spate', [cx, cy, cz], [1, 0, 0], col.axle);
    }

    // Coroană conică 20T (r_out=1.5 -> x+1.0) și Pinion conic 12T (r_out=1.0 -> z+dirZ*1.5)
    this.addGear('ldraw-32269', 'Coroană Conică 20T Diferențial', [cx + 1.0, cy, cz], [1, 0, 0], 0, col.gear);
    this.addGear('ldraw-32270', 'Pinion Conic 12T Intrare', [cx, cy, cz + dirZ * 1.5], [0, 0, 1], Math.PI / 12, col.gear);
    this.addBeamSpan([cx, cy - 1, cz + dirZ * 3.0], [cx, cy + 1, cz + dirZ * 3.0], [0, 0, 1], col.carrier, 'Lagăr Cardan Diferențial', fixed);
    this.addAxle(3, 'Arbore Cardanic Intrare', [cx, cy, cz + dirZ * 2.5], [0, 0, 1], col.axle);

    // Roți spate pe capetele axului planetar
    for (const side of [1, -1] as const) {
      const label = side > 0 ? 'Spate Dr' : 'Spate St';
      this.addWheel(`Roată ${label}`, [cx + side * opts.trackHalfWidth, cy, cz], side, opts.wheelRimId, opts.tyreId, col.wheel, col.tyre);
    }

    return this;
  }

  /** Adaugă suspensie independentă tip Double-Wishbone pe o roată. */
  addDoubleWishboneSuspension(opts: DoubleWishboneOptions): this {
    const [hx, hy, hz] = opts.hubCenter;
    const armLen = opts.armLength ?? 4;
    const inX = hx - opts.side * armLen;
    const sideLabel = opts.side > 0 ? 'Dr' : 'St';
    const col = opts.colors ?? {
      arm: LEGO_PALETTE.red,
      hub: LEGO_PALETTE.lightBluishGrey,
      rim: LEGO_PALETTE.lightBluishGrey,
      tyre: LEGO_PALETTE.black,
    };
    const fixed = opts.fixedChassisMounts !== false ? { fixed: true } : undefined;

    // Port-fuzeta 42003 are cele 2 găuri de pin pe Y-1 și Y0, iar alezajul de roată pe Y+1
    this.addBeamSpan([inX, hy - 1, hz - 1], [inX, hy + 1, hz - 1], [0, 0, 1], LEGO_PALETTE.darkBluishGrey, `Turn Suspensie ${sideLabel}`, fixed);
    this.addPin(`Pivot Inf Interior ${sideLabel}`, [inX, hy - 1, hz - 0.5], [0, 0, 1]);
    this.addPin(`Pivot Sup Interior ${sideLabel}`, [inX, hy, hz - 0.5], [0, 0, 1]);

    this.addBeamSpan([inX, hy - 1, hz], [hx, hy - 1, hz], [0, 0, 1], col.arm, `Braț Suspensie Inf ${sideLabel}`);
    this.addBeamSpan([inX, hy, hz], [hx, hy, hz], [0, 0, 1], col.arm, `Braț Suspensie Sup ${sideLabel}`);

    this.addPin(`Pivot Inf Exterior ${sideLabel}`, [hx, hy - 1, hz + 0.5], [0, 0, 1]);
    this.addPin(`Pivot Sup Exterior ${sideLabel}`, [hx, hy, hz + 0.5], [0, 0, 1]);
    this.addPart('ldraw-42003', `Port-Fuzetă Suspensie ${sideLabel}`, col.hub, [hx, hy, hz + 1.0], Q_ID);

    if (opts.wheelRimId) {
      this.addAxle(4, `Fuzetă Roată ${sideLabel}`, [hx + opts.side * 1.5, hy + 1, hz + 1.0], [1, 0, 0], LEGO_PALETTE.black);
      this.addWheel(`Roată Suspensie ${sideLabel}`, [hx + opts.side * 2.5, hy + 1, hz + 1.0], opts.side, opts.wheelRimId, opts.tyreId, col.rim, col.tyre);
    }

    return this;
  }

  /** Adaugă un element mobil articulat (ușă laterală, capotă față, capac motor, eleron reglabil). */
  addHingedFlap(opts: HingedFlapOptions): this {
    const [hx, hy, hz] = opts.hingePos;
    this.addPin(`${opts.namePrefix} Balama`, opts.hingePos, opts.hingeAxis, false, false, LEGO_PALETTE.lightBluishGrey);
    const panelPos: Vec3 = [
      hx + opts.panelOffsetFromHinge[0],
      hy + opts.panelOffsetFromHinge[1],
      hz + opts.panelOffsetFromHinge[2],
    ];
    this.addPart(
      opts.panelBeamId ?? 'ldraw-32524',
      `${opts.namePrefix} Panou Principal`,
      opts.color,
      panelPos,
      opts.panelOrientation
    );
    if (opts.extraStruts) {
      for (const s of opts.extraStruts) {
        this.addPart(
          s.partId,
          `${opts.namePrefix} ${s.name}`,
          s.color ?? opts.accentColor ?? opts.color,
          [panelPos[0] + s.offset[0], panelPos[1] + s.offset[1], panelPos[2] + s.offset[2]],
          s.quat
        );
      }
    }
    return this;
  }

  /** Importă un blueprint JSON (format preferat pentru generare de către un LLM). */
  static fromBlueprint(spec: LegoBlueprint): ProjectData {
    const builder = new LegoModelBuilder(spec.id);
    for (const item of spec.parts) {
      const quat = item.quaternion
        ? item.quaternion
        : item.eulerDeg
        ? qEuler((item.eulerDeg[0] * Math.PI) / 180, (item.eulerDeg[1] * Math.PI) / 180, (item.eulerDeg[2] * Math.PI) / 180)
        : Q_ID;
      if (item.mirrorX) {
        builder.addSymmetric(item.partId, item.name, item.color, item.position, quat, item.mechanical);
      } else {
        builder.addPart(item.partId, item.name, item.color, item.position, quat, item.mechanical, item.id);
      }
    }
    return builder.buildProject(spec.id, spec.name);
  }

  /** Generează ghidul JSON & regulile geometrice pentru un LLM care construiește modele LEGO Technic. */
  static describeForLLM(): string {
    return [
      'LEGO Technic Studio Builder API Guide (1 stud = 1.0 unit, Y-up):',
      '- Straight beams (holes along local Y, length along local Z): 18654(1M), 32523(3M), 32316(5M), 32524(7M), 40490(9M), 32525(11M), 41239(13M), 32278(15M)',
      '- Bent beams: 32526 (3x5 L 90deg), 32140 (2x4 L), 32271 (3x7 53deg), 6629 (4x6 53deg), 32009 (Double 45deg)',
      '- Axles (along local X): 32062(2M), 4519(3M), 3705(4M), 32073(5M), 3706(6M), 3707(8M), 3737(10M), 3708(12M)',
      '- Pins (along local X): 3673(2M free), 2780(2M friction), 6558(3M friction), 32556(3M free), 3749(Axle-Pin)',
      '- Gears (axis local Z): 10928(8T, R=0.5), 32270(12T d-bevel, R=0.75, r_perp=0.5), 4019(16T, R=1.0), 32269(20T d-bevel, R=1.25, r_perp=1.0), 3648b(24T, R=1.5), 3649(40T, R=2.5), 4716(Worm, R_w=0.5), 6630(Rack 8L, pitchY=+0.125)',
      '- Wheels: 44772+44771 (Supercar ZR R=4.3), 56908+44309 / 56904+44309 (Compact R=2.7), 55982+56890 (Micro R=1.5)',
      '- Composite helpers: addRackAndPinionSteering(), addBoxerEngine(), addDifferentialRearAxle(), addDoubleWishboneSuspension(), addHingedFlap(), addBeamSpan(), addSymmetric()',
    ].join('\n');
  }

  /** Construiește `ProjectData` final, pregătit pentru Viewport3D, Librărie și Simulator Mecanic. */
  buildProject(id: string, name: string, computeConnections = false): ProjectData {
    const parts = this.parts.map((p) => ({
      ...p,
      position: [...p.position] as Vec3,
      quaternion: [...p.quaternion] as Quat,
    }));
    const now = '2026-11-14T00:00:00.000Z';
    const connections = computeConnections ? detectSceneConnections(parts).connections : [];
    return {
      version: '1.0.0',
      id,
      name,
      createdAt: now,
      updatedAt: now,
      scene: {
        parts,
        groups: [],
        connections,
      },
    };
  }

  /** Rulează validarea completă de îmbinări, mobilitate și coliziuni pe modelul construit. */
  validate(withCollision = true): BuilderValidationSummary {
    const parts = this.parts;
    const { connections } = detectSceneConnections(parts);
    const mob = analyzeSceneMobility(parts);
    const restOverlapCount = withCollision ? buildCollisionContext(parts, mob.mates).restOverlaps.size : 0;
    return {
      partCount: parts.length,
      connectionCount: connections.length,
      dof: mob.mobility.dof,
      passiveDof: mob.mobility.passiveDof,
      assemblyCount: mob.analysis.assemblies.length,
      restOverlapCount,
    };
  }
}
