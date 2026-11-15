import * as THREE from 'three';
import type { PartInstance, ProjectData, Quat, Vec3 } from '../core/types';
import {
  LEGO_PALETTE,
  LegoModelBuilder,
  qBeamOrientation,
  qFromTo,
} from '../builder/legoBuilderApi';
import { solveConnectWithDOF } from '../snap/dofConnectSolver';
import { getWorldConnectionPoints } from '../snap/snapEngine';
import { splitCompleteUniversalJoints } from '../snap/universalJointSplit';

/**
 * „Ansamblu roată" — model de test pentru cuplarea a două subansamble (pașii 26–36 din
 * instrucțiunile suspensiei cu butuc, disc de frână și arbore cardanic).
 *
 * Sistem de axe (1 unitate = 1 stud): X = spre roată, Y = sus, Z = longitudinal.
 *
 *  - Cadru RIGID (fix): grindă 5M + liftarm T, legate cu câte 2 pini cu fricțiune, plus
 *    2 lagăre „pin cu gaură" (15100) prin care trece arborele de antrenare.
 *  - Piese ARTICULATE: brațul superior și cel inferior (5M) pivotează pe pini fără fricțiune
 *    în jurul axei Z; butucul este prins doar de brațul superior (pasul 33), deci basculează.
 *  - Arbore: ax 5.5 cu opritor → articulație cardanică 3L (61903) → ax 3M, toate pe axa X.
 *  - Butuc: rulment 11950 + disc 35189 (se rotește în rulment) + fuzetă CV 32494.
 *
 * Modelul este livrat în starea de DUPĂ pasul 34: butucul este basculat în sus, iar axul de 3M
 * nu este încă introdus în fuzeta CV. Pasul 35 se execută cu unealta Cuplare/Aliniere (`C`):
 * click pe axul de 3M (sursă), apoi pe alezajul în cruce al fuzetei CV (țintă).
 */

export const ANSAMBLU_ROATA_ID = 'builtin-ansamblu-roata';
export const ANSAMBLU_ROATA_REFERINTA_ID = 'builtin-ansamblu-roata-referinta';

/** ID-urile pieselor implicate în pasul critic 35 și în pasul 36. */
export const ANSAMBLU_ROATA_PARTS = {
  frameRail: 'ar-cadru-grinda',
  frameTee: 'ar-cadru-t',
  upperArm: 'ar-brat-sup',
  lowerArm: 'ar-brat-inf',
  driveAxle: 'ar-ax-antrenare',
  universalJoint: 'ar-cardan',
  couplingAxle: 'ar-ax-cuplare',
  hubBearing: 'ar-butuc-rulment',
  hubDisc: 'ar-butuc-disc',
  cvJoint: 'ar-butuc-cv',
  hubUpperPin: 'ar-pin-butuc-sup',
  hubLowerPin: 'ar-pin-butuc-inf',
} as const;

/** Unghiul (radiani) cu care butucul este basculat în sus înainte de pasul 35. */
export const ANSAMBLU_ROATA_HUB_TILT = (55 * Math.PI) / 180;

/** Pivotul exterior al brațului superior: butucul basculează în jurul acestei axe Z. */
const HUB_PIVOT: Vec3 = [4, 1, 0];
const HUB_X = 4;

const Q_AXIS_Z = qFromTo([1, 0, 0], [0, 0, 1]);
/** Z local → X lume (roți, butuc, cardan aliniate pe axa arborelui). */
const Q_Z_TO_X: Quat = [0, Math.SQRT1_2, 0, Math.SQRT1_2];
/** Ax întors la 180° în jurul lui Y (X local → −X lume). */
const Q_FLIP_X: Quat = [0, 1, 0, 0];

function qBasis(x: Vec3, y: Vec3, z: Vec3): Quat {
  const m = new THREE.Matrix4().makeBasis(
    new THREE.Vector3(...x),
    new THREE.Vector3(...y),
    new THREE.Vector3(...z)
  );
  const q = new THREE.Quaternion().setFromRotationMatrix(m);
  return [q.x, q.y, q.z, q.w];
}

/** Rotește o poziție/orientare în jurul axei Z care trece prin `pivot`. */
function tiltAboutZ(pos: Vec3, quat: Quat, pivot: Vec3, angle: number): { pos: Vec3; quat: Quat } {
  const qT = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), angle);
  const p = new THREE.Vector3(...pos).sub(new THREE.Vector3(...pivot)).applyQuaternion(qT);
  const q = qT.clone().multiply(new THREE.Quaternion(...quat)).normalize();
  return {
    pos: [p.x + pivot[0], p.y + pivot[1], p.z + pivot[2]],
    quat: [q.x, q.y, q.z, q.w],
  };
}

/**
 * Construiește ansamblul în starea de după pasul 34: butucul basculat cu `hubTiltRad` în jurul
 * pinului brațului superior, axul de 3M încă neintrodus în fuzeta CV.
 * Ordinea pieselor urmează pașii de construcție (bara „Pași de construcție").
 */
export function buildAnsambluRoataProject(hubTiltRad: number = ANSAMBLU_ROATA_HUB_TILT): ProjectData {
  return buildAssembly(hubTiltRad, false, ANSAMBLU_ROATA_ID, 'Ansamblu roată');
}

/**
 * Poziția de referință după pașii 35–36: butuc vertical, axul de 3M în fuzeta CV, iar brațul
 * inferior prins de butuc cu al doilea pin albastru (paralelogram închis). Servește drept etalon
 * pentru rezultatul Cuplării/Alinierii.
 */
export function buildAnsambluRoataReferenceProject(): ProjectData {
  return buildAssembly(0, true, ANSAMBLU_ROATA_REFERINTA_ID, 'Ansamblu roată — referință după pasul 36');
}

function buildAssembly(hubTiltRad: number, withStep36Pin: boolean, id: string, name: string): ProjectData {
  const P = ANSAMBLU_ROATA_PARTS;
  const b = new LegoModelBuilder('ar');
  const fixed = { fixed: true };
  const qBeamXHolesZ = qBeamOrientation([1, 0, 0], [0, 0, 1]);

  // ── Pașii 26–27: cadru rigid + lagărele arborelui ─────────────────────────────────────────
  b.addPart('ldraw-32316', 'Cadru: Grindă 5M', LEGO_PALETTE.black, [-3, 0, 1], qBeamXHolesZ, fixed, P.frameRail);
  // Liftarm T: bara transversală verticală la x=0 (găuri y=-1,0,+1), piciorul spre −X (x=-1,-2)
  b.addPart(
    'ldraw-60484',
    'Cadru: Liftarm T 3x3',
    LEGO_PALETTE.lightBluishGrey,
    [-2, 0, 2],
    qBasis([0, -1, 0], [0, 0, 1], [-1, 0, 0]),
    fixed,
    P.frameTee
  );
  b.addPart('ldraw-2780', 'Cadru: Pin Fricțiune A', LEGO_PALETTE.black, [-2, 0, 1.5], Q_AXIS_Z, fixed, 'ar-cadru-pin-a');
  b.addPart('ldraw-2780', 'Cadru: Pin Fricțiune B', LEGO_PALETTE.black, [-1, 0, 1.5], Q_AXIS_Z, fixed, 'ar-cadru-pin-b');
  // 15100: pinul intră în grindă (z=1), gaura rămâne pe axa arborelui (z=0), orientată pe X
  const qLagar = qBasis([0, 0, 1], [1, 0, 0], [0, 1, 0]);
  b.addPart('ldraw-15100', 'Lagăr Arbore Interior', LEGO_PALETTE.blue, [-5, 0, 0], qLagar, fixed, 'ar-lagar-int');
  b.addPart('ldraw-15100', 'Lagăr Arbore Exterior', LEGO_PALETTE.blue, [-3, 0, 0], qLagar, fixed, 'ar-lagar-ext');

  // ── Pașii 28–32: brațe de suspensie articulate (pivot pe Z) ───────────────────────────────
  b.addPart('ldraw-3673', 'Pivot Braț Superior', LEGO_PALETTE.lightBluishGrey, [0, 1, 1.5], Q_AXIS_Z, undefined, 'ar-pivot-sup');
  b.addPart('ldraw-32316', 'Braț Superior 5M', LEGO_PALETTE.black, [2, 1, 1], qBeamXHolesZ, undefined, P.upperArm);
  b.addPart('ldraw-3673', 'Pivot Braț Inferior', LEGO_PALETTE.lightBluishGrey, [0, -1, 1.5], Q_AXIS_Z, undefined, 'ar-pivot-inf');
  b.addPart('ldraw-32316', 'Braț Inferior 5M', LEGO_PALETTE.black, [2, -1, 1], qBeamXHolesZ, undefined, P.lowerArm);

  // ── Pasul 33: butuc (rulment + disc + fuzetă CV), prins doar de brațul superior ──────────
  const hub = (pos: Vec3) => tiltAboutZ(pos, Q_Z_TO_X, HUB_PIVOT, hubTiltRad);
  const bearing = hub([HUB_X, 0, 0]);
  const disc = hub([HUB_X + 1.825, 0, 0]);
  const cv = hub([HUB_X + 0.625, 0, 0]);
  b.addPart('ldraw-11950', 'Butuc: Rulment Port-Fuzetă', LEGO_PALETTE.lightBluishGrey, bearing.pos, bearing.quat, undefined, P.hubBearing);
  b.addPart('ldraw-35189', 'Butuc: Disc de Frână', LEGO_PALETTE.darkBluishGrey, disc.pos, disc.quat, undefined, P.hubDisc);
  b.addPart('ldraw-32494', 'Butuc: Fuzetă CV', LEGO_PALETTE.lightBluishGrey, cv.pos, cv.quat, undefined, P.cvJoint);
  // Pin 3L: secțiunile de 2M trec prin braț (z=1) și rulment (z=0); capătul de 1M rămâne liber
  b.addPart('ldraw-6558', 'Pin Butuc–Braț Superior', LEGO_PALETTE.blue, [4, 1, 1], qFromTo([1, 0, 0], [0, 0, -1]), undefined, P.hubUpperPin);

  // ── Pasul 34: arbore de antrenare cu articulație cardanică ───────────────────────────────
  // Ax 5.5 cu opritor: capătul scurt (1M) în furca cardanului, cel lung prin cele două lagăre
  b.addPart('ldraw-32209', 'Ax Antrenare 5.5 cu Opritor', LEGO_PALETTE.darkBluishGrey, [-3.35, 0, 0], Q_FLIP_X, undefined, P.driveAxle);
  b.addPart('ldraw-61903', 'Articulație Cardanică 3L', LEGO_PALETTE.lightBluishGrey, [0, 0, 0], Q_Z_TO_X, undefined, P.universalJoint);
  b.addPart('ldraw-4519', 'Ax 3M spre Butuc (pas 35)', LEGO_PALETTE.tan, [2, 0, 0], [0, 0, 0, 1], undefined, P.couplingAxle);

  // ── Pasul 36: al doilea pin albastru leagă brațul inferior de butuc ─────────────────────
  if (withStep36Pin) {
    b.addPart('ldraw-6558', 'Pin Butuc–Braț Inferior (pas 36)', LEGO_PALETTE.blue, [4, -1, 1], qFromTo([1, 0, 0], [0, 0, -1]), undefined, P.hubLowerPin);
  }

  return b.buildProject(id, name);
}

export interface AnsambluRoataCouplingResult {
  project: ProjectData;
  /** Piesele mutate de solver (ID-uri, inclusiv sub-piesele cardanului despărțit). */
  movedPartIds: string[];
  usedDofSolver: boolean;
}

/**
 * Pasul 35 executat cu aceeași funcție de Cuplare/Aliniere pe care o folosește unealta `C`
 * din viewport (`splitCompleteUniversalJoints` + `solveConnectWithDOF`):
 * sursă = axul de 3M de la capătul cardanului, țintă = alezajul în cruce al fuzetei CV.
 * Cadrul rămâne pe loc; cardanul se îndoaie, iar butucul basculează pe pinul brațului superior.
 */
export function coupleAnsambluRoataStep35(project: ProjectData): AnsambluRoataCouplingResult | null {
  const parts = project.scene.parts;
  const axle = parts.find((p) => p.id === ANSAMBLU_ROATA_PARTS.couplingAxle);
  const cv = parts.find((p) => p.id === ANSAMBLU_ROATA_PARTS.cvJoint);
  if (!axle || !cv) return null;

  const axleTip = getWorldConnectionPoints(axle).find((p) => p.point.kind === 'axle_shaft');
  const cvBore = getWorldConnectionPoints(cv).find((p) => p.point.kind === 'axle_bore');
  if (!axleTip || !cvBore) return null;

  const split = splitCompleteUniversalJoints(parts, axle, axleTip, cv, cvBore);
  const solved = solveConnectWithDOF(
    split.parts,
    split.sourcePart,
    split.sourcePoint,
    split.targetPart,
    split.targetPoint
  );
  if (!solved) return null;

  const nextParts: PartInstance[] = split.parts.map((p) => {
    const t = solved.transforms.get(p.id);
    return t ? { ...p, position: t.position, quaternion: t.quaternion } : p;
  });

  return {
    project: {
      ...project,
      scene: { ...project.scene, parts: nextParts },
    },
    movedPartIds: Array.from(solved.transforms.keys()),
    usedDofSolver: solved.usedDofSolver,
  };
}
