import * as THREE from 'three';
import type { PartInstance, ProjectData } from '../core/types';
import {
  LEGO_PALETTE,
  LegoModelBuilder,
  Q_ID,
  qBeamOrientation,
  qEuler,
  qFromTo,
  qGearOnAxis,
  qMul,
} from '../builder/legoBuilderApi';

const LBG = '#A0A5A9';
const DBG = '#6C6E68';
const BLK = '#1B2A34';
const YEL = '#F2CD37';
const RED = '#C91A09';
const BLU = '#0055BF';

function qGearX(phaseRad = 0): [number, number, number, number] {
  const qAxis = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.PI / 2, 0, 'XYZ'));
  if (phaseRad !== 0) {
    const qRoll = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), phaseRad);
    qRoll.multiply(qAxis);
    return [qRoll.x, qRoll.y, qRoll.z, qRoll.w];
  }
  return [qAxis.x, qAxis.y, qAxis.z, qAxis.w];
}

function makePart(
  id: string,
  partId: string,
  name: string,
  color: string,
  position: [number, number, number],
  quaternion: [number, number, number, number],
  mechanical?: PartInstance['mechanical']
): PartInstance {
  return {
    id,
    partId,
    name,
    color,
    position,
    quaternion,
    groupId: null,
    lockedAxes: { x: false, y: false, z: false },
    ...(mechanical ? { mechanical } : {}),
  };
}

function wrapProject(id: string, name: string, parts: PartInstance[]): ProjectData {
  const now = '2026-11-14T00:00:00.000Z';
  return {
    version: '1.0.0',
    id,
    name,
    createdAt: now,
    updatedAt: now,
    scene: { parts, groups: [], connections: [] },
  };
}

/**
 * 507 Movements #116: Transmisie prin Lanț (Chain & Sprocket Drive)
 * Două pinioane 16T (94925) la y=1 și y=5 conectate printr-o buclă închisă de 24 zale (3711).
 */
export function buildChainDriveDemoProject(): ProjectData {
  const qBeamVert = qEuler(Math.PI / 2, 0, -Math.PI / 2);
  const qAxisX = qGearX(0);
  const qId: [number, number, number, number] = [0, 0, 0, 1];

  const parts: PartInstance[] = [
    makePart('cd-beam-l', 'ldraw-40490', 'Beam 9M Stânga', YEL, [-2.5, 3.0, 0], qBeamVert, { fixed: true }),
    makePart('cd-beam-r', 'ldraw-40490', 'Beam 9M Dreapta', YEL, [2.5, 3.0, 0], qBeamVert, { fixed: true }),
    makePart('cd-motor', 'motor-m', 'Motor M (60 RPM)', DBG, [-5.6, 1.0, 0], qId, {
      fixed: true,
      rpm: 60,
      direction: 1,
    }),
    // Ax jos (y = 1)
    makePart('cd-axle-bot', 'ldraw-3707', 'Ax 8 Jos', BLK, [-0.5, 1.0, 0], qId),
    makePart('cd-sprocket-bot', 'ldraw-94925', 'Pinion 16T Jos', LBG, [0.5, 1.0, 0], qAxisX),
    // Ax sus (y = 5)
    makePart('cd-axle-top', 'ldraw-3707', 'Ax 8 Sus', BLK, [0.0, 5.0, 0], qId),
    makePart('cd-sprocket-top', 'ldraw-94925', 'Pinion 16T Sus', LBG, [0.5, 5.0, 0], qAxisX),
    makePart('cd-indicator-top', 'ldraw-32072', 'Indicator Ieșire', YEL, [3.65, 5.0, 0], qAxisX),
  ];

  // Buclă închisă de zale 3711 în planul x = 0.5, în jurul pinioanelor de la (y=1, z=0) și (y=5, z=0) cu R=1.0
  // Pasul unei zale este ~0.8 studuri; generăm 24 de puncte echidistante pe stadionul R=1.0, L=4.0
  const R = 1.05;
  const straight = 4.0;
  const halfCirc = Math.PI * R;
  const perimeter = 2 * straight + 2 * halfCirc;
  const N = 24;

  for (let i = 0; i < N; i++) {
    const s = (i / N) * perimeter;
    let y = 0;
    let z = 0;
    let ty = 0;
    let tz = 0;

    if (s < straight) {
      // Latura dreaptă (z = +R), urcând de la y=1 la y=5
      y = 1.0 + s;
      z = R;
      ty = 1;
      tz = 0;
    } else if (s < straight + halfCirc) {
      // Semicercul de sus (centru y=5, z=0) de la +R la -R
      const a = (s - straight) / R;
      y = 5.0 + R * Math.sin(a);
      z = R * Math.cos(a);
      ty = Math.cos(a);
      tz = -Math.sin(a);
    } else if (s < 2 * straight + halfCirc) {
      // Latura stângă (z = -R), coborând de la y=5 la y=1
      y = 5.0 - (s - straight - halfCirc);
      z = -R;
      ty = -1;
      tz = 0;
    } else {
      // Semicercul de jos (centru y=1, z=0) de la -R la +R
      const a = (s - 2 * straight - halfCirc) / R;
      y = 1.0 - R * Math.sin(a);
      z = -R * Math.cos(a);
      ty = -Math.cos(a);
      tz = Math.sin(a);
    }

    // Orientăm axa Z locală a zalei (3711) de-a lungul tangentei (0, ty, tz)
    const qLink = new THREE.Quaternion().setFromUnitVectors(
      new THREE.Vector3(0, 0, 1),
      new THREE.Vector3(0, ty, tz).normalize()
    );
    parts.push(
      makePart(`cd-link-${i}`, 'ldraw-3711', `Zala Lanț #${i + 1}`, BLK, [0.5, y, z], [
        qLink.x,
        qLink.y,
        qLink.z,
        qLink.w,
      ])
    );
  }

  return wrapProject('builtin-507-chain', '507 #116: Transmisie prin Lanț', parts);
}

/**
 * 507 Movements #1: Tren de Roți Dințate (8T → 24T → 24T)
 * Demonstrează reducția de turație (1:3) și inversarea sensului de rotație pe 3 axe paralele.
 */
export function buildGearTrainDemoProject(): ProjectData {
  const qBeamVert = qEuler(Math.PI / 2, 0, -Math.PI / 2);
  const qId: [number, number, number, number] = [0, 0, 0, 1];

  const parts: PartInstance[] = [
    makePart('gt-beam-l', 'ldraw-40490', 'Beam 9M Stânga', YEL, [-2.5, 3.0, 0], qBeamVert, { fixed: true }),
    makePart('gt-beam-r', 'ldraw-40490', 'Beam 9M Dreapta', YEL, [2.5, 3.0, 0], qBeamVert, { fixed: true }),
    makePart('gt-motor', 'motor-m', 'Motor M (60 RPM)', DBG, [-5.6, 1.0, 0], qId, {
      fixed: true,
      rpm: 60,
      direction: 1,
    }),
    // Ax jos (y = 1): 8T (R = 0.5)
    makePart('gt-axle-1', 'ldraw-3707', 'Ax 8 Intrare', BLK, [-0.5, 1.0, 0], qId),
    makePart('gt-gear-8', 'ldraw-10928', 'Pinion 8T (Intrare)', LBG, [0.0, 1.0, 0], qGearX(Math.PI / 8)),
    // Ax mijloc (y = 3): 24T (R = 1.5), distanță 0.5 + 1.5 = 2.0 studuri
    makePart('gt-axle-2', 'ldraw-3707', 'Ax 8 Intermediar', BLK, [0.0, 3.0, 0], qId),
    makePart('gt-gear-24', 'ldraw-3648b', 'Roată 24T (Inversare)', RED, [0.0, 3.0, 0], qGearX(0)),
    // Ax sus (y = 6): 24T (R = 1.5), distanță 1.5 + 1.5 = 3.0 studuri
    makePart('gt-axle-3', 'ldraw-3707', 'Ax 8 Ieșire', BLK, [0.0, 6.0, 0], qId),
    makePart('gt-gear-24-top', 'ldraw-3648b', 'Roată 24T (Ieșire)', BLU, [0.0, 6.0, 0], qGearX(Math.PI / 24)),
    makePart('gt-indicator', 'ldraw-32072', 'Indicator Ieșire', YEL, [3.65, 6.0, 0], qGearX(0)),
  ];

  return wrapProject('builtin-507-geartrain', '507 #1: Tren Roți Dințate (8T→24T→24T)', parts);
}

/**
 * 507 Movements #155: Cremalieră și Pinion (Rack & Pinion)
 * Convertește mișcarea de rotație a pinionului 8T în translație liniară a cremalierei 1x8 (6630).
 */
export function buildRackPinionDemoProject(): ProjectData {
  const qId: [number, number, number, number] = [0, 0, 0, 1];
  const qAxleZ = qEuler(0, Math.PI / 2, 0);
  // 32316 vertical cu găuri pe axa Z (găuri la y = 0.5, 1.5, 2.5, 3.5, 4.5)
  const qBeamVertZ = qEuler(Math.PI / 2, 0, 0);
  // Pin vertical pe Y
  const qPinY = qEuler(0, 0, Math.PI / 2);

  const parts: PartInstance[] = [
    // Suport fix + Motor M pentru pinion la (0, 2.5, -1.5)
    makePart('rp-support', 'ldraw-32316', 'Suport Pinion', DBG, [0, 2.5, -1.5], qBeamVertZ, { fixed: true }),
    makePart('rp-motor', 'motor-m', 'Motor M (60 RPM)', DBG, [0, 2.5, -4.6], qEuler(0, -Math.PI / 2, 0), {
      fixed: true,
      rpm: 60,
      direction: 1,
    }),
    // Ax pinion 6M pe Z la (0, 2.5, -0.5) și pinion 16T (R=1.0) la z = 0
    makePart('rp-axle', 'ldraw-3706', 'Ax Pinion', BLK, [0, 2.5, -0.5], qAxleZ),
    makePart('rp-pinion', 'ldraw-4019', 'Pinion 16T', LBG, [0, 2.5, 0], qId),
    // Cremalieră 1x8 (6630) pe axa X la (0.5, 1.375, 0) -> găuri la x = -3.0 și x = +4.0
    makePart('rp-rack', 'ldraw-6630', 'Cremalieră 1x8', RED, [0.5, 1.375, 0], qId),
    // Două sănii 6536 (la x = -3.0 și x = +4.0) blochează rotația cremalierei și o lasă doar să culiseze pe X
    makePart('rp-pin-l', 'ldraw-2780', 'Pin Stânga', BLK, [-3.0, 0.625, 0], qPinY),
    makePart('rp-cross-l', 'ldraw-6536', 'Sanie Stânga (6536)', BLU, [-3.0, 0.125, 1.0], qEuler(Math.PI / 2, 0, 0)),
    makePart('rp-pin-r', 'ldraw-2780', 'Pin Dreapta', BLK, [4.0, 0.625, 0], qPinY),
    makePart('rp-cross-r', 'ldraw-6536', 'Sanie Dreapta (6536)', BLU, [4.0, 0.125, 1.0], qEuler(Math.PI / 2, 0, 0)),
    makePart('rp-guide-axle', 'ldraw-3707', 'Ax Ghidaj Liniar', BLK, [0.5, 0.125, 1.0], qId, { fixed: true }),
  ];

  return wrapProject('builtin-507-rack', '507 #155: Cremalieră și Pinion', parts);
}

/**
 * 507 Movements #82: Bielă-Manivelă (Slider-Crank / Piston)
 * Convertește rotația continuă a vibrochenului (2853a) în mișcare liniară alternativă a pistonului (2851) în cilindru (2850a).
 */
export function buildSliderCrankDemoProject(): ProjectData {
  const qId: [number, number, number, number] = [0, 0, 0, 1];
  const qAxleZ = qEuler(0, Math.PI / 2, 0);
  const qBeamVertZ = qEuler(Math.PI / 2, 0, 0);

  // Geometry of the linkage (studs): crank radius 0.5, rod 2 between its eye and its ball.
  // The bore sits over the crank axle (x = 0); at rest the crank pin is at x = -0.5, so the
  // rod leans by asin(0.5 / 2) and its ball is ROD_RISE above the axle.
  const rodLean = -Math.asin(0.25);
  const ROD_RISE = Math.sqrt(2 * 2 - 0.5 * 0.5);
  const qRod: [number, number, number, number] = [0, 0, Math.sin(rodLean / 2), Math.cos(rodLean / 2)];

  const parts: PartInstance[] = [
    // Cadru fix: grindă verticală cu găuri pe Z la (0, 2.5, +1.5) + cilindru cu alezajul deasupra
    // axului (x = 0). Originea cilindrului e la capătul de sus; blocul coboară 2,4 sub ea.
    makePart('sc-beam-l', 'ldraw-32524', 'Beam 7M Suport', YEL, [0, 2.5, 1.5], qBeamVertZ, { fixed: true }),
    makePart('sc-cylinder', 'ldraw-2850a', 'Cilindru Motor (2850a)', LBG, [0, 4.8, -0.5], qId, { fixed: true }),
    // Ax vibrochen pe +Z (z = 0..4) ca să nu intersecteze biela de la z = -0.5
    makePart('sc-axle', 'ldraw-3705', 'Ax Vibrochen', BLK, [0, 1.5, 2.0], qAxleZ),
    makePart('sc-crank', 'ldraw-2853a', 'Vibrochen (2853a)', YEL, [0, 1.5, 0], qId),
    makePart('sc-wheel', 'ldraw-32072', 'Volantă Indicator', RED, [0, 1.5, 2.5], qId),
    // Bielă (2852) cu ochiul pe manetonul (-0.5, 1.5, -0.25), înclinată până când bila ei ajunge
    // pe axa alezajului; Piston (2851) cu cupa exact pe bilă
    makePart('sc-rod', 'ldraw-2852', 'Bielă (2852)', DBG, [-0.5, 1.5, -0.5], qRod),
    makePart('sc-piston', 'ldraw-2851', 'Piston (2851)', LBG, [0, 1.5 + ROD_RISE, -0.5], qId),
  ];

  return wrapProject('builtin-507-slidercrank', '507 #82: Bielă-Manivelă (Piston)', parts);
}

/**
 * Diferențial cu 3 roți conice 12T (6589) antrenat de un Motor M printr-o roată conică dublă 20T (32269).
 */
export function create507DifferentialProject(): ProjectData {
  const qId: [number, number, number, number] = [0, 0, 0, 1];
  const qAxleY = qEuler(0, 0, Math.PI / 2);
  const qAxleZ = qEuler(0, Math.PI / 2, 0);
  const qBeamZ = qEuler(0, Math.PI / 2, Math.PI / 2);
  const qGearY = qEuler(Math.PI / 2, 0, 0);
  const qGearNegZ = qEuler(Math.PI, 0, 0);
  const TAN = '#E4CD9E';

  const parts: PartInstance[] = [
    // Cadru fix: două grinzi 5M pe X cu găuri pe Z la z = -2 și z = +2, plus traversă pentru axul motorului
    makePart('diff-beam-l', 'ldraw-32316', 'Cadru Stânga (5M)', BLK, [0, 3.0, -2.0], qBeamZ, { fixed: true }),
    makePart('diff-beam-r', 'ldraw-32316', 'Cadru Dreapta (5M)', BLK, [0, 3.0, 2.0], qBeamZ, { fixed: true }),
    makePart('diff-support-in', 'ldraw-32523', 'Suport Intrare (3M)', YEL, [0, 0.5, 0.3], qId, { fixed: true }),

    // Motor M pe axa Y, antrenând axul de intrare și roata 20T (32269)
    makePart('diff-motor', 'motor-m', 'Motor M (60 RPM)', DBG, [0, -3.85, 0.3], qAxleY, {
      fixed: true,
      rpm: 60,
      direction: 1,
    }),
    makePart('diff-axle-in', 'ldraw-3705', 'Ax Intrare (4M)', BLK, [0, -0.75, 0.3], qAxleY),
    makePart('diff-gear-in', 'ldraw-32269', 'Roată Conică Dublă 20T', BLU, [0, 1.5, 0.3], qGearY),

    // Carcasă diferențial 28T (62821) centrată la (0, 3, 0)
    makePart('diff-housing', 'ldraw-62821', 'Diferențial 28T (62821)', LBG, [0, 3.0, 0], qId),

    // Cele 3 roți conice interioare 12T (6589): satelit sus + planetare stânga/dreapta
    makePart('diff-spider', 'ldraw-6589', 'Roată Satelit 12T', TAN, [0, 3.36, 0], qGearY),
    makePart('diff-bevel-l', 'ldraw-6589', 'Roată Planetară Stânga 12T', TAN, [0, 3.0, -0.325], qId),
    makePart('diff-bevel-r', 'ldraw-6589', 'Roată Planetară Dreapta 12T', TAN, [0, 3.0, 0.325], qGearNegZ),

    // Arborii de ieșire stânga / dreapta cu indicatoare de rotație
    makePart('diff-axle-l', 'ldraw-3705', 'Ax Ieșire Stânga (4M)', BLK, [0, 3.0, -2.4], qAxleZ),
    makePart('diff-axle-r', 'ldraw-3705', 'Ax Ieșire Dreapta (4M)', BLK, [0, 3.0, 2.4], qAxleZ),
    makePart('diff-ind-l', 'ldraw-32072', 'Indicator Ieșire Stânga', YEL, [0, 3.0, -3.5], qId),
    makePart('diff-ind-r', 'ldraw-32072', 'Indicator Ieșire Dreapta', YEL, [0, 3.0, 3.5], qId),
  ];

  return wrapProject('builtin-507-differential', 'Diferențial 28T cu Motor', parts);
}

/**
 * 507 Movements #7: Transmisie Conică la 90° (Bevel Gears 12T ↔ 20T, raport 5:3).
 */
export function create507BevelGearProject(): ProjectData {
  const b = new LegoModelBuilder('507b');
  b.addBeamSpan([-2, 0, 0], [-2, 2, 0], [1, 0, 0], LEGO_PALETTE.yellow, 'Lagăr Ax Ieșire St', { fixed: true })
    .addBeamSpan([2, 0, 0], [2, 2, 0], [1, 0, 0], LEGO_PALETTE.yellow, 'Lagăr Ax Ieșire Dr', { fixed: true })
    .addAxle(6, 'Ax Ieșire (X)', [-0.5, 1, 0], [1, 0, 0], LEGO_PALETTE.black)
    .addGear('ldraw-32269', 'Coroană Conică 20T', [1.0, 1, 0], [1, 0, 0], 0, LEGO_PALETTE.lightBluishGrey)
    .addPart('ldraw-32072', 'Roțită Indicator Ieșire', LEGO_PALETTE.blue, [-3.2, 1, 0], qGearOnAxis([1, 0, 0]))
    .addGear('ldraw-32270', 'Pinion Conic 12T', [0, 1, 1.5], [0, 0, 1], Math.PI / 12, LEGO_PALETTE.tan)
    .addBeamSpan([0, 0, 3.0], [0, 2, 3.0], [0, 0, 1], LEGO_PALETTE.yellow, 'Lagăr Ax Intrare', { fixed: true })
    .addAxle(3, 'Ax Intrare (Z)', [0, 1, 2.5], [0, 0, 1], LEGO_PALETTE.black)
    .addPart('ldraw-32072', 'Roțită Antrenare Intrare', LEGO_PALETTE.red, [0, 1, 4.0], qGearOnAxis([0, 0, 1]));
  return b.buildProject('builtin-507-bevel', '507 #7: Transmisie Conică 90° (20T ↔ 12T)');
}

/**
 * 507 Movements #15: Reductor Melc–Roată Melcată 1:24 (Worm Screw + 24T Spur).
 */
export function create507WormGearProject(): ProjectData {
  const b = new LegoModelBuilder('507w');
  b.addBeamSpan([0, 2, -2], [0, 4, -2], [0, 0, 1], LEGO_PALETTE.darkBluishGrey, 'Lagăr Melc Față', { fixed: true })
    .addBeamSpan([0, 2, 2], [0, 4, 2], [0, 0, 1], LEGO_PALETTE.darkBluishGrey, 'Lagăr Melc Spate', { fixed: true })
    .addAxle(8, 'Ax Intrare Melc', [0, 3, -0.5], [0, 0, 1], LEGO_PALETTE.black)
    .addPart('ldraw-32072', 'Manivelă Intrare Melc', LEGO_PALETTE.red, [0, 3, -4.0], qGearOnAxis([0, 0, 1]))
    .addPart('ldraw-4716', 'Șurub Melc (4716)', LEGO_PALETTE.lightBluishGrey, [0, 3, 0], qGearOnAxis([0, 0, 1], (-3 * Math.PI) / 4))
    .addBeamSpan([-2, 0, 0], [-2, 2, 0], [1, 0, 0], LEGO_PALETTE.darkBluishGrey, 'Lagăr Roată 24T St', { fixed: true })
    .addBeamSpan([2, 0, 0], [2, 2, 0], [1, 0, 0], LEGO_PALETTE.darkBluishGrey, 'Lagăr Roată 24T Dr', { fixed: true })
    .addAxle(6, 'Ax Ieșire 24T', [0.5, 1, 0], [1, 0, 0], LEGO_PALETTE.black)
    .addGear('ldraw-3648b', 'Roată Dințată 24T', [0, 1, 0], [1, 0, 0], 0, LEGO_PALETTE.yellow)
    .addPart('ldraw-32072', 'Roțită Ieșire 1:24', LEGO_PALETTE.blue, [3.0, 1, 0], qGearOnAxis([1, 0, 0]));
  return b.buildProject('builtin-507-worm', '507 #15: Reductor Melc–Roată 24T (1:24)');
}

/**
 * 507 Movements #27: Reductor Compus în 2 Trepte (8T->24T x 8T->24T = 1:9).
 */
export function create507CompoundGearProject(): ProjectData {
  const b = new LegoModelBuilder('507cg');
  b.addBeamSpan([-3, 0, -1], [3, 0, -1], [0, 0, 1], LEGO_PALETTE.darkBluishGrey, 'Cadru Față', { fixed: true })
    .addBeamSpan([-3, 0, 3], [3, 0, 3], [0, 0, 1], LEGO_PALETTE.darkBluishGrey, 'Cadru Spate', { fixed: true })
    .addAxle(6, 'Ax Intrare', [-2, 0, 0.5], [0, 0, 1], LEGO_PALETTE.black)
    .addPart('ldraw-32072', 'Roțită Intrare', LEGO_PALETTE.red, [-2, 0, -2.0], qGearOnAxis([0, 0, 1]))
    .addGear('ldraw-10928', 'Pinion Treapta 1 (8T)', [-2, 0, 0], [0, 0, 1], 0, LEGO_PALETTE.lightBluishGrey)
    .addAxle(6, 'Ax Intermediar Compus', [0, 0, 1], [0, 0, 1], LEGO_PALETTE.black)
    .addGear('ldraw-3648b', 'Roată Treapta 1 (24T)', [0, 0, 0], [0, 0, 1], 0, LEGO_PALETTE.yellow)
    .addGear('ldraw-10928', 'Pinion Treapta 2 (8T)', [0, 0, 2], [0, 0, 1], 0, LEGO_PALETTE.lightBluishGrey)
    .addAxle(6, 'Ax Ieșire Redus 1:9', [2, 0, 1.5], [0, 0, 1], LEGO_PALETTE.black)
    .addGear('ldraw-3648b', 'Roată Ieșire (24T)', [2, 0, 2], [0, 0, 1], 0, LEGO_PALETTE.yellow)
    .addPart('ldraw-32072', 'Roțită Ieșire 1:9', LEGO_PALETTE.blue, [2, 0, 4.0], qGearOnAxis([0, 0, 1]));
  return b.buildProject('builtin-507-compound', '507 #27: Reductor Compus 2 Trepte (1:9)');
}

/**
 * 507 Movements #46: Mecanism Paralelogram Patrulater (Four-Bar Parallel Linkage).
 */
export function create507ParallelogramLinkageProject(): ProjectData {
  const b = new LegoModelBuilder('507fb');
  b.addBeamSpan([-3, 0, 0], [3, 0, 0], [0, 0, 1], LEGO_PALETTE.darkBluishGrey, 'Bază Fixă Patrulater', { fixed: true })
    .addPin('Pivot St Bază', [-2, 0, 0.5], [0, 0, 1])
    .addPin('Pivot Dr Bază', [2, 0, 0.5], [0, 0, 1])
    .addBeamSpan([-2, 0, 1], [-2, 4, 1], [0, 0, 1], LEGO_PALETTE.red, 'Manivelă Stânga 5M')
    .addBeamSpan([2, 0, 1], [2, 4, 1], [0, 0, 1], LEGO_PALETTE.red, 'Manivelă Dreapta 5M')
    .addPin('Pivot St Bielă', [-2, 4, 1.5], [0, 0, 1])
    .addPin('Pivot Dr Bielă', [2, 4, 1.5], [0, 0, 1])
    .addBeamSpan([-3, 4, 2], [3, 4, 2], [0, 0, 1], LEGO_PALETTE.yellow, 'Bielă Paralelă Superioară');
  return b.buildProject('builtin-507-fourbar', '507 #46: Mecanism Patrulater Paralelogram');
}

/**
 * 507 Movements #84: Motor Boxer în 2 Cilindri Opuși la 180°.
 */
export function create507BoxerTwinProject(): ProjectData {
  const b = new LegoModelBuilder('507bx');
  b.addBoxerEngine({
    origin: [0, 2, -2],
    cylinderPairs: 1,
  });
  return b.buildProject('builtin-507-boxertwin', '507 #84: Motor Boxer Bicilindru Opus (180°)');
}

/**
 * 507 Movements #95: Pârghie Cotită la 90° (Bell-Crank 3×5 L).
 */
export function create507BellCrankProject(): ProjectData {
  const b = new LegoModelBuilder('507bc');
  b.addBeamSpan([-5, 0, -1], [5, 0, -1], [0, 0, 1], LEGO_PALETTE.darkBluishGrey, 'Bază Fixă Bell-Crank', { fixed: true })
    .addPin('Pivot Intrare St', [-4, 0, -0.5], [0, 0, 1])
    .addBeamSpan([-4, 0, 0], [-4, 2, 0], [0, 0, 1], LEGO_PALETTE.blue, 'Pârghie Intrare')
    .addPin('Pivot Cotit Fix', [0, 0, -0.5], [0, 0, 1])
    .addPart('ldraw-32526', 'Pârghie Cotită 90° (3×5 L)', LEGO_PALETTE.yellow, [0, 4, 0], qEuler(-Math.PI / 2, 0, 0))
    .addPin('Pin Cuplaj Intrare', [-4, 2, 0.5], [0, 0, 1])
    .addPin('Pin Braț Vertical', [0, 2, 0.5], [0, 0, 1])
    .addBeamSpan([-4, 2, 1], [0, 2, 1], [0, 0, 1], LEGO_PALETTE.red, 'Tijă Orizontală Tracțiune')
    .addPin('Pin Braț Ieșire', [2, 0, 0.5], [0, 0, 1])
    .addBeamSpan([2, 0, 1], [2, -2, 1], [0, 0, 1], LEGO_PALETTE.red, 'Bielă Verticală Ieșire');
  return b.buildProject('builtin-507-bellcrank', '507 #95: Pârghie Cotită la 90° (Bell-Crank)');
}

/**
 * 507 Movements #106: Cuplaj Cardanic la Unghi de 30° (Universal Joint).
 */
export function create507UniversalJointProject(): ProjectData {
  const tilt = Math.PI / 6;
  const sinT = Math.sin(tilt);
  const cosT = Math.cos(tilt);
  const b = new LegoModelBuilder('507uj');

  b.addBeamSpan([0, 0, -3], [0, 2, -3], [0, 0, 1], LEGO_PALETTE.darkBluishGrey, 'Lagăr Intrare Cardan', { fixed: true })
    .addAxle(4, 'Ax Intrare Cardan', [0, 2, -2.5], [0, 0, 1], LEGO_PALETTE.black)
    .addPart('ldraw-32072', 'Roțită Intrare Cardan', LEGO_PALETTE.red, [0, 2, -4.0], qGearOnAxis([0, 0, 1]))
    .addPart('ldraw-3712', 'Furcă Intrare (3712)', LEGO_PALETTE.lightBluishGrey, [0, 2, -1.5], Q_ID)
    .addPart('ldraw-3326a', 'Cruce Cardanică (3326a)', LEGO_PALETTE.lightBluishGrey, [0, 2, 0], Q_ID)
    .addPart(
      'ldraw-3712',
      'Furcă Ieșire 30° (3712)',
      LEGO_PALETTE.lightBluishGrey,
      [sinT * 1.5, 2, cosT * 1.5],
      qMul(qEuler(0, Math.PI + tilt, 0), qEuler(0, 0, Math.PI / 2))
    )
    .addPart(
      'ldraw-3705',
      'Ax Ieșire Înclinat 30°',
      LEGO_PALETTE.black,
      [sinT * 2.5, 2, cosT * 2.5],
      qFromTo([1, 0, 0], [sinT, 0, cosT])
    )
    .addPart(
      'ldraw-32316',
      'Lagăr Ieșire Cardan 30°',
      LEGO_PALETTE.darkBluishGrey,
      [sinT * 3.0, 0.0, cosT * 3.0],
      qMul(qEuler(0, tilt, 0), qEuler(Math.PI / 2, 0, 0)),
      { fixed: true }
    )
    .addPart(
      'ldraw-32072',
      'Roțită Ieșire Cardan',
      LEGO_PALETTE.blue,
      [sinT * 4.0, 2, cosT * 4.0],
      qGearOnAxis([sinT, 0, cosT])
    );
  return b.buildProject('builtin-507-ujoint', '507 #106: Cuplaj Cardanic la 30° (Universal Joint)');
}

/**
 * 507 Movements #120: Transmisie cu Masă Rotativă 28T și Pinion 16T (Turntable).
 */
export function create507TurntableDriveProject(): ProjectData {
  const b = new LegoModelBuilder('507tt');
  b.addPart('ldraw-99009', 'Bază Fixă Masă Rotativă', LEGO_PALETTE.black, [0, 0, 0], Q_ID, { fixed: true })
    .addPart('ldraw-99010', 'Coroană Rotativă 28T', LEGO_PALETTE.lightBluishGrey, [0, 0, 0], Q_ID)
    .addPart('ldraw-32523', 'Lagăr Pinion Masă', LEGO_PALETTE.darkBluishGrey, [1, -1.0, 2.5], qBeamOrientation([1, 0, 0], [0, 1, 0]), { fixed: true })
    .addAxle(4, 'Ax Pinion Antrenare', [0, 0.35, 2.5], [0, 1, 0], LEGO_PALETTE.black)
    .addGear('ldraw-4019', 'Pinion 16T', [0, 0.35, 2.5], [0, 1, 0], 0, LEGO_PALETTE.tan)
    .addPart('ldraw-32072', 'Roțită Antrenare Masă', LEGO_PALETTE.red, [0, 1.85, 2.5], qGearOnAxis([0, 1, 0]));
  return b.buildProject('builtin-507-turntable', '507 #120: Placă Rotativă 28T cu Pinion');
}

export interface Classic507CatalogItem {
  id: string;
  name: string;
  subfolder: string;
  description: string;
  build: () => ProjectData;
}

export const CLASSIC_507_MECHANISMS: Classic507CatalogItem[] = [
  {
    id: 'builtin-507-geartrain',
    name: '507 #1: Tren de Angrenaje',
    subfolder: 'Roți Dințate & Cremaliere',
    description: 'Mișcarea #1 (Brown, 1868): două roți dințate 16T cuplate pe cadre fixe, cu raport de transmitere 1:1 și inversarea sensului de rotație.',
    build: buildGearTrainDemoProject,
  },
  {
    id: 'builtin-507-bevel',
    name: '507 #7: Transmisie Conică 90° (20T ↔ 12T)',
    subfolder: 'Angrenaje & Reductoare',
    description: 'Mișcarea #7: pereche de roți conice duble la 90° (20T/12T, raport 5:3) ce transferă rotația între doi arbori perpendiculari.',
    build: create507BevelGearProject,
  },
  {
    id: 'builtin-507-worm',
    name: '507 #15: Reductor Melc–Roată 24T (1:24)',
    subfolder: 'Angrenaje & Reductoare',
    description: 'Mișcarea #15: șurub melc (4716) angrenat la 90° cu o roată cilindrică 24T pentru reducere masivă 1:24 într-o singură treaptă.',
    build: create507WormGearProject,
  },
  {
    id: 'builtin-507-compound',
    name: '507 #27: Reductor Compus 2 Trepte (1:9)',
    subfolder: 'Angrenaje & Reductoare',
    description: 'Mișcarea #27: transmisie în două trepte (8T↔24T × 8T↔24T) cu raport total de reducere 1:9 pe un arbore intermediar comun.',
    build: create507CompoundGearProject,
  },
  {
    id: 'builtin-507-differential',
    name: 'Diferențial 28T cu Motor (62821)',
    subfolder: 'Angrenaje & Reductoare',
    description: 'Diferențial complet (62821) cu 3 roți conice 12T (6589) antrenat la 90° de o roată 20T (32269) și Motor M, cu doi arbori de ieșire.',
    build: create507DifferentialProject,
  },
  {
    id: 'builtin-507-chain',
    name: '507 #116: Transmisie cu Lanț (Pinion 16T)',
    subfolder: 'Transmisii cu Lanț',
    description: 'Mișcarea #116: două pinioane 16T cuplate printr-o buclă închisă de lanț 3711 cu 24 de zale antrenate de Motor M.',
    build: buildChainDriveDemoProject,
  },
  {
    id: 'builtin-507-turntable',
    name: '507 #120: Placă Rotativă 28T cu Pinion',
    subfolder: 'Angrenaje & Reductoare',
    description: 'Mișcarea #120: placă rotativă 28T (99009/99010) antrenată extern de un pinion 16T pentru rotație precisă de turelă.',
    build: create507TurntableDriveProject,
  },
  {
    id: 'builtin-507-rack',
    name: '507 #155: Pinion și Cremalieră',
    subfolder: 'Roți Dințate & Cremaliere',
    description: 'Mișcarea #155: pinion 16T angrenat cu o cremalieră 1x8 (6630) pe sănii glisante care transformă rotația în translație liniară.',
    build: buildRackPinionDemoProject,
  },
  {
    id: 'builtin-507-slidercrank',
    name: '507 #82: Bielă-Manivelă (Piston)',
    subfolder: 'Mecanisme cu Bielă-Manivelă',
    description: 'Conversie rotație → translație alternativă cu vibrochen (2853a), bielă (2852) și piston (2851).',
    build: buildSliderCrankDemoProject,
  },
  {
    id: 'builtin-507-boxertwin',
    name: '507 #84: Motor Boxer Bicilindru Opus (180°)',
    subfolder: 'Mecanisme cu Bielă-Manivelă',
    description: 'Mișcarea #84: doi cilindri opuși la 180° cuplați printr-un arbore inferior de sincronizare 16T↔24T pentru cursă alternativă sincronă.',
    build: create507BoxerTwinProject,
  },
  {
    id: 'builtin-507-fourbar',
    name: '507 #46: Mecanism Patrulater Paralelogram',
    subfolder: 'Pârghii & Articulații',
    description: 'Mișcarea #46: patrulater articulat cu două manivele egale ce menține biela superioară permanent paralelă cu baza.',
    build: create507ParallelogramLinkageProject,
  },
  {
    id: 'builtin-507-bellcrank',
    name: '507 #95: Pârghie Cotită la 90° (Bell-Crank)',
    subfolder: 'Pârghii & Articulații',
    description: 'Mișcarea #95: pârghie în L la 90° (3×5) ce redirecționează forța și mișcarea dintr-o direcție orizontală într-una verticală.',
    build: create507BellCrankProject,
  },
  {
    id: 'builtin-507-ujoint',
    name: '507 #106: Cuplaj Cardanic la 30° (Universal Joint)',
    subfolder: 'Cuplaje & Cardane',
    description: 'Mișcarea #106: cuplaj cardanic cu cruce (3712 + 3326a) care transmite rotația între doi arbori înclinați la 30°.',
    build: create507UniversalJointProject,
  },
];
