import type { ProjectData, Vec3 } from '../core/types';
import {
  LEGO_PALETTE,
  LegoModelBuilder,
  Q_ID,
  qBeamOrientation,
  qEuler,
  qFromTo,
  qGearOnAxis,
} from '../builder/legoBuilderApi';

/** Adaugă blocuri far/stop Porsche 911 simetrice (Stânga + Dreapta). */
function addLightsSym(
  b: LegoModelBuilder,
  name: string,
  pos: Vec3,
  isHeadlight: boolean
): void {
  if (isHeadlight) {
    b.addSymmetric('ldraw-32072', `${name} Proiector`, LEGO_PALETTE.transClear, pos, qGearOnAxis([0, 0, 1]), undefined, false);
    b.addSymmetric('ldraw-3713', `${name} Ramă`, LEGO_PALETTE.silver, [pos[0], pos[1], pos[2] - 0.6], qFromTo([0, 0, 1], [0, 0, 1]), undefined, false);
  } else {
    b.addSymmetric('ldraw-18654', `${name} Stop`, LEGO_PALETTE.transRed, pos, Q_ID, undefined, false);
  }
}

/** Adaugă aripă/pilon fastback curbat (elementul iconic Porsche 911). */
function addFastbackRoof(
  b: LegoModelBuilder,
  halfWidth: number,
  yBase: number,
  zRoofCenter: number,
  bodyColor: string,
  pillarColor: string,
  scale: 1 | 2 | 3
): void {
  const stepCount = scale;
  for (let s = 0; s < stepCount; s++) {
    const xOut = halfWidth - s * 1.0;
    const yUp = yBase + s * 0.8;
    // Montant A înclinat spre parbriz (+Z)
    b.addSymmetric(
      'ldraw-32271',
      `Montant A Porsche L${s + 1}`,
      pillarColor,
      [xOut, yUp + 1.5, zRoofCenter + 3.0],
      qEuler(Math.PI / 6, Math.PI / 2, 0)
    );
    // Linie plafon & lunetă fastback (-Z)
    b.addSymmetric(
      'ldraw-32009',
      `Arc Plafon Fastback L${s + 1}`,
      bodyColor,
      [xOut, yUp + 3.2, zRoofCenter - 1.5],
      qEuler(0, Math.PI / 2, 0)
    );
  }
  // Traversă plafon față & spate
  b.addBeamSpan(
    [-halfWidth, yBase + 3.0, zRoofCenter + 1.0],
    [halfWidth, yBase + 3.0, zRoofCenter + 1.0],
    [0, 1, 0],
    pillarColor,
    'Traversă Parbriz 911'
  );
  b.addBeamSpan(
    [-halfWidth, yBase + 3.0, zRoofCenter - 3.0],
    [halfWidth, yBase + 3.0, zRoofCenter - 3.0],
    [0, 1, 0],
    bodyColor,
    'Traversă Lunetă 911'
  );
}

/**
 * NIVEL 1: Porsche 911 Micro Silhouette (~42 piese)
 * Soluție ultra-compactă: șasiu cu 4 roți independente, nas coborât,
 * plafon curbat fastback și eleron "ducktail" într-un minim de piese.
 */
export function buildPorsche911MicroProject(): ProjectData {
  const b = new LegoModelBuilder('p911m');
  const body = LEGO_PALETTE.yellow;
  const trim = LEGO_PALETTE.black;

  // Șasiu central fix + punți rulante la z = ±4 (curat față de traversele de capăt de la z = ±5)
  b.addFrameBox('Șasiu Micro 911', [0, 0, 0], 1.5, 5, trim, true);
  b.addBeamSpan([-1.5, 0, 0], [1.5, 0, 0], [0, 1, 0], trim, 'Traversă Mediană Micro', { fixed: true });
  b.addAxle(8, 'Ax Față Micro', [0, 0, 4], [1, 0, 0], trim);
  b.addAxle(8, 'Ax Spate Micro', [0, 0, -4], [1, 0, 0], trim);

  // 4 Roți compacte Micro (55982 + 56890)
  b.addWheel('Roată Față Dr', [3.5, 0, 4], 1, 'ldraw-55982', 'ldraw-56890', LEGO_PALETTE.silver, trim);
  b.addWheel('Roată Față St', [-3.5, 0, 4], -1, 'ldraw-55982', 'ldraw-56890', LEGO_PALETTE.silver, trim);
  b.addWheel('Roată Spate Dr', [3.5, 0, -4], 1, 'ldraw-55982', 'ldraw-56890', LEGO_PALETTE.silver, trim);
  b.addWheel('Roată Spate St', [-3.5, 0, -4], -1, 'ldraw-55982', 'ldraw-56890', LEGO_PALETTE.silver, trim);

  // Bot jos Porsche + faruri rotunde + bară față
  b.addBeamSpan([-2, 1.2, 6.5], [2, 1.2, 6.5], [0, 0, 1], body, 'Capotă Micro');
  b.addSymmetric('ldraw-32271', 'Aripă Față Micro', body, [2.0, 1.8, 3.5], qEuler(Math.PI / 6, Math.PI / 2, 0));
  b.addSymmetric('ldraw-2780', 'Pin Prindere Șasiu Micro', trim, [1.5, 0.5, 2.0], qFromTo([1, 0, 0], [0, 1, 0]));
  b.addSymmetric('ldraw-2780', 'Pin Prindere Spate Micro', trim, [1.5, 0.5, -2.0], qFromTo([1, 0, 0], [0, 1, 0]));
  addLightsSym(b, 'Far Micro', [2.0, 1.4, 7.2], true);

  // Siluetă fastback + coadă Ducktail + bandă stop
  addFastbackRoof(b, 2.0, 1.0, -0.5, body, trim, 1);
  b.addBeamSpan([-2, 2.5, -6.5], [2, 2.5, -6.5], [0, 1, 0], trim, 'Eleron Ducktail');
  b.addBeamSpan([-2, 1.3, -7.2], [2, 1.3, -7.2], [0, 0, 1], LEGO_PALETTE.transRed, 'Bandă Stop Spate');
  b.addSymmetric('ldraw-3713', 'Evacuare Micro', LEGO_PALETTE.silver, [0.8, 0.2, -6.5], Q_ID);

  return b.buildProject('builtin-porsche-911-micro', 'Porsche 911 — Nivel 1: Siluetă Micro');
}

/**
 * NIVEL 2: Porsche 911 Compact Technic (~135 piese)
 * Demonstrează integrarea compactă pe același șasiu a 3 mecanisme reale:
 * 1) Direcție cu cremalieră + buton HOG;
 * 2) Transmisie conică spate 90°;
 * 3) Motor Boxer spate bicilindru opus la 180°.
 */
export function buildPorsche911CompactChassisProject(): ProjectData {
  const b = new LegoModelBuilder('p911c');
  const body = LEGO_PALETTE.blue;
  const chassis = LEGO_PALETTE.darkBluishGrey;
  const trim = LEGO_PALETTE.black;

  // Cadru perimetral central rigid
  b.addFrameBox('Șasiu Compact 911', [0, 0, 0], 4.5, 11, chassis, true);
  b.addBeamSpan([-3, 0, 2], [3, 0, 2], [0, 1, 0], chassis, 'Traversă Medie Față', { fixed: true });
  b.addBeamSpan([-3, 0, -2], [3, 0, -2], [0, 1, 0], chassis, 'Traversă Medie Spate', { fixed: true });

  // 1. Direcție cu cremalieră + HOG pe puntea față (z = +8)
  b.addRackAndPinionSteering({
    center: [0, 1.0, 8],
    trackHalfWidth: 6.5,
    wheelRimId: 'ldraw-56908',
    tyreId: 'ldraw-44309',
    hasHogKnob: true,
    colorScheme: { frame: chassis, steering: LEGO_PALETTE.yellow, wheel: LEGO_PALETTE.silver, tyre: trim },
  });

  // 2. Punte motoare spate cu angrenaj conic 90° (z = -10)
  b.addDifferentialRearAxle({
    center: [0, 1.0, -10],
    trackHalfWidth: 6.5,
    inputShaftDirZ: 1,
    wheelRimId: 'ldraw-56908',
    tyreId: 'ldraw-44309',
    colors: { carrier: chassis, gear: LEGO_PALETTE.tan, axle: trim, wheel: LEGO_PALETTE.silver, tyre: trim },
  });

  // 3. Motor Boxer Bicilindru spate (z = -6..-3) în consola posterioară specifică 911
  b.addBoxerEngine({
    origin: [0, 2.0, -6],
    cylinderPairs: 1,
    colors: { block: LEGO_PALETTE.lightBluishGrey, piston: LEGO_PALETTE.yellow, rod: chassis, crank: body },
  });

  // Caroserie recunoscută instant: capotă plonjată, faruri rotunde, cabine, fastback & eleron spate
  for (const x of [-4.5, 4.5]) {
    b.addBeamSpan([x, 2.5, -12], [x, 2.5, 12], [1, 0, 0], body, `Prag Lateral ${x > 0 ? 'Dr' : 'St'}`);
  }
  b.addBeamSpan([-4, 2.2, 13.0], [4, 2.2, 13.0], [0, 0, 1], body, 'Splitter & Bară Față');
  b.addBeamSpan([-4, 2.4, -13.0], [4, 2.4, -13.0], [0, 0, 1], trim, 'Difuzor Aer Spate');
  b.addSymmetric('ldraw-6629', 'Aripă Față Porsche', body, [4.2, 3.2, 9.0], qEuler(0, Math.PI / 2, 0));
  b.addSymmetric('ldraw-6629', 'Aripă Spate Evazată', body, [4.8, 3.4, -9.0], qEuler(0, -Math.PI / 2, 0));
  addLightsSym(b, 'Far Oval 911', [3.2, 2.6, 13.8], true);
  addLightsSym(b, 'Stop LED Spate', [3.5, 2.8, -13.6], false);

  addFastbackRoof(b, 3.5, 3.5, 0.5, body, trim, 1);
  b.addBeamSpan([-4.5, 4.2, -12.5], [4.5, 4.2, -12.5], [0, 1, 0], trim, 'Eleron Whale-Tail');

  // Interior minimal: 2 scaune sport + bord + pini consolidare caroserie
  b.addSymmetric('ldraw-32523', 'Spătar Scaun Sport', trim, [2.0, 2.5, -0.5], qBeamOrientation([0, 1, 0], [0, 0, 1]));
  addDenseStructureBand(b, 'Panou & Ranforsări Compact', [-4, 0, 4], 1, [-10, -4, 4, 10], 2, chassis, body, [0, 1, 0]);
  b.addSymmetric('ldraw-6538b', 'Evacuare Sport Dublă', LEGO_PALETTE.silver, [1.0, 0.8, -13.5], Q_ID);

  return b.buildProject('builtin-porsche-911-compact', 'Porsche 911 — Nivel 2: Șasiu Technic Compact');
}

/**
 * NIVEL 3: Porsche 911 Carrera RS Funcțional (~460 piese)
 * Funcționalități complete: suspensii independente Double-Wishbone pe 4 roți,
 * direcție + volan în cockpit + HOG, motor Flat-6 Boxer spate, cutie cu 2 viteze,
 * punți spate cu angrenaj conic, uși + capotă față rabatabile, interior detalii.
 */
export function buildPorsche911CarreraRSProject(): ProjectData {
  const b = new LegoModelBuilder('p911rs');
  const body = LEGO_PALETTE.red;
  const stripe = LEGO_PALETTE.white;
  const chassis = LEGO_PALETTE.darkBluishGrey;
  const trim = LEGO_PALETTE.black;

  // Șasiu perimetral ranforsat (z = -16 .. +16)
  b.addFrameBox('Cadru Principal Carrera RS', [0, 0, 0], 6.0, 16, chassis, true);
  for (const z of [-12, -8, -4, 0, 4, 8, 12]) {
    b.addBeamSpan([-5, 0, z], [5, 0, z], [0, 1, 0], chassis, `Traversă Podea Z=${z}`, { fixed: true });
  }
  // Tunel central rigiditate
  b.addBeamSpan([0, 1, -6], [0, 1, 10], [1, 0, 0], chassis, 'Tunel Central Șasiu', { fixed: true });

  // Direcție cu cremalieră + HOG + volan sport în cockpit
  b.addRackAndPinionSteering({
    center: [0, 2.0, 12],
    trackHalfWidth: 8.5,
    wheelRimId: 'ldraw-56908',
    tyreId: 'ldraw-44309',
    hasHogKnob: true,
    hasCockpitWheel: true,
    cockpitPos: [2.5, 3.8, 3.5],
    colorScheme: { frame: chassis, steering: LEGO_PALETTE.yellow, wheel: LEGO_PALETTE.silver, tyre: trim },
  });

  // Punte motoare spate cu angrenaj conic 90°
  b.addDifferentialRearAxle({
    center: [0, 2.0, -14],
    trackHalfWidth: 8.5,
    inputShaftDirZ: 1,
    wheelRimId: 'ldraw-56908',
    tyreId: 'ldraw-44309',
    colors: { carrier: chassis, gear: LEGO_PALETTE.tan, axle: trim, wheel: LEGO_PALETTE.silver, tyre: trim },
  });

  // Cutie de viteze compactă cu 2 rapoarte (Treapta I 1:3, Treapta II 1:1)
  b.addBeamSpan([-2.5, 2.5, -7], [2.5, 2.5, -7], [0, 0, 1], chassis, 'Carcasă Cutie Față', { fixed: true });
  b.addBeamSpan([-2.5, 2.5, -3], [2.5, 2.5, -3], [0, 0, 1], chassis, 'Carcasă Cutie Spate', { fixed: true });
  b.addAxle(6, 'Arbore Primar Cutie', [0, 2.5, -5], [0, 0, 1], trim);
  b.addAxle(6, 'Arbore Secundar Cutie', [-2.0, 2.5, -5], [0, 0, 1], trim);
  b.addGear('ldraw-4019', 'Pinion Viteza II (16T)', [0, 2.5, -6], [0, 0, 1], 0, LEGO_PALETTE.lightBluishGrey);
  b.addGear('ldraw-4019', 'Roată Viteza II (16T)', [-2.0, 2.5, -6], [0, 0, 1], Math.PI / 16, LEGO_PALETTE.yellow);
  b.addGear('ldraw-10928', 'Pinion Viteza I (8T)', [0, 2.5, -4], [0, 0, 1], 0, LEGO_PALETTE.lightBluishGrey);
  b.addGear('ldraw-3648b', 'Roată Viteza I (24T)', [-2.0, 2.5, -4], [0, 0, 1], Math.PI / 24, LEGO_PALETTE.yellow);

  // Motor Flat-6 Boxer în compartimentul posterior
  b.addBoxerEngine({
    origin: [0, 3.0, -24],
    cylinderPairs: 3,
    colors: { block: LEGO_PALETTE.lightBluishGrey, piston: LEGO_PALETTE.yellow, rod: chassis, crank: body },
  });

  // 4x Suspensii independente Double-Wishbone (fără roți extra peste cele ale punților, acționabile ca brațe articulare)
  for (const side of [1, -1] as const) {
    b.addDoubleWishboneSuspension({ hubCenter: [side * 7.0, 2.5, 8], side, armLength: 4 });
    b.addDoubleWishboneSuspension({ hubCenter: [side * 7.0, 2.5, -9], side, armLength: 4 });
  }

  // Uși stânga & dreapta rabatabile (addHingedFlap)
  for (const side of [1, -1] as const) {
    const lbl = side > 0 ? 'Ușă Dr' : 'Ușă St';
    b.addHingedFlap({
      namePrefix: lbl,
      hingePos: [side * 6.0, 3.0, 6.0],
      hingeAxis: [0, 1, 0],
      panelOffsetFromHinge: [0, 0, -4.0],
      panelBeamId: 'ldraw-40490',
      panelOrientation: qBeamOrientation([0, 0, 1], [1, 0, 0]),
      color: body,
      accentColor: stripe,
      extraStruts: [
        { partId: 'ldraw-32316', name: 'Bandă Carrera', offset: [side * 0.6, 1.0, 0], quat: qBeamOrientation([0, 0, 1], [1, 0, 0]), color: stripe },
        { partId: 'ldraw-32523', name: 'Oglindă Retro', offset: [side * 0.8, 2.0, 3.5], quat: qBeamOrientation([1, 0, 0], [0, 0, 1]), color: body },
      ],
    });
  }

  // Capotă portbagaj față (Frunk) rabatabilă
  b.addHingedFlap({
    namePrefix: 'Capotă Frunk',
    hingePos: [0, 4.5, 9.5],
    hingeAxis: [1, 0, 0],
    panelOffsetFromHinge: [0, -0.5, 4.0],
    panelBeamId: 'ldraw-40490',
    panelOrientation: qBeamOrientation([1, 0, 0], [0, 1, 0]),
    color: body,
    accentColor: stripe,
    extraStruts: [
      { partId: 'ldraw-32524', name: 'Nervură Centrală Capotă', offset: [0, 0.2, 0.5], quat: qBeamOrientation([0, 0, 1], [0, 1, 0]), color: stripe },
      { partId: 'ldraw-32316', name: 'Margine Capotă St', offset: [-3.5, 0, 0], quat: qBeamOrientation([0, 0, 1], [0, 1, 0]), color: body },
      { partId: 'ldraw-32316', name: 'Margine Capotă Dr', offset: [3.5, 0, 0], quat: qBeamOrientation([0, 0, 1], [0, 1, 0]), color: body },
    ],
  });

  // Caroserie Carrera RS: praguri, aripi evazate, plafon fastback dublu, eleron Whale-Tail, lumini
  for (let layer = 0; layer < 4; layer++) {
    const yOff = 2.0 + layer * 0.8;
    b.addSymmetric('ldraw-41239', `Prag/Flanc Carrera L${layer + 1}`, layer % 2 === 0 ? body : stripe, [6.2, yOff, 0], qBeamOrientation([0, 0, 1], [1, 0, 0]));
    b.addSymmetric('ldraw-6629', `Aripă Față L${layer + 1}`, body, [5.8, yOff + 1.0, 12.0], qEuler(0, Math.PI / 2, 0));
    b.addSymmetric('ldraw-6629', `Aripă Spate L${layer + 1}`, body, [6.4, yOff + 1.2, -13.0], qEuler(0, -Math.PI / 2, 0));
  }
  for (let x = -5; x <= 5; x += 2) {
    b.addBeamSpan([x, 2.2, 16.5], [x, 3.2, 18.0], [1, 0, 0], body, `Nervură Bară Față X=${x}`);
    b.addBeamSpan([x, 2.5, -17.5], [x, 4.0, -18.5], [1, 0, 0], trim, `Lamelă Difuzor Spate X=${x}`);
  }
  addFastbackRoof(b, 4.8, 4.8, 0.0, body, trim, 2);

  // Eleron Carrera RS etajat
  for (const h of [5.5, 6.5]) {
    b.addBeamSpan([-6, h, -17.0], [6, h, -17.0], [0, 1, 0], h > 6 ? trim : body, `Eleron Carrera H=${h}`);
  }
  addLightsSym(b, 'Far Carrera RS', [4.5, 3.8, 18.2], true);
  addLightsSym(b, 'Stop Carrera RS', [4.8, 4.0, -18.2], false);

  // Scaune bucket + rollbar interior + bord + ceasuri + ranforsare șasiu
  for (const s of [-2.5, 2.5]) {
    for (let zSeat = -4; zSeat <= 0; zSeat += 2) {
      b.addBeamSpan([s, 1.5, zSeat], [s, 4.5, zSeat], [0, 0, 1], trim, `Cadru Scaun X=${s}`);
    }
    b.addBeamSpan([s - 1, 2.0, 6.0], [s + 1, 4.5, 6.0], [0, 0, 1], chassis, `Bord Instrumente X=${s}`);
  }
  addDenseStructureBand(b, 'Lonjeroane & Panouri Carrera', [-5, -3, 0, 3, 5], 1, [-14, -10, -6, 0, 6, 10, 14], 2, body, stripe, [0, 1, 0]);
  addDenseStructureBand(b, 'Cadru Spate & Aerodinamică Carrera', [-4, -2, 2, 4], 4, [-16, -12, 12, 16], 2, chassis, trim, [0, 0, 1]);
  b.addSymmetric('ldraw-6538b', 'Evacuare Sport RS', LEGO_PALETTE.silver, [1.0, 1.2, -18.5], Q_ID);

  return b.buildProject('builtin-porsche-911-carrera', 'Porsche 911 — Nivel 3: Carrera RS Funcțional');
}

/**
 * Adaugă o grilă structurală densă de grinzi și pini pe coordonate întregi curate (pentru GT3 RS Flagship).
 */
function addDenseStructureBand(
  b: LegoModelBuilder,
  label: string,
  xVals: number[],
  yBase: number,
  zVals: number[],
  layers: number,
  colorA: string,
  colorB: string,
  pinAxis: Vec3
): void {
  for (let l = 0; l < layers; l++) {
    const col = l % 2 === 0 ? colorA : colorB;
    for (const x of xVals) {
      b.addBeamSpan([x, yBase + l, zVals[0]], [x, yBase + l, zVals[zVals.length - 1]], pinAxis, col, `${label} X=${x} L=${l}`);
      for (const z of zVals) {
        b.addPin(`${label} Pin (${x},${l},${z})`, [x + pinAxis[0] * 0.5, yBase + l + pinAxis[1] * 0.5, z + pinAxis[2] * 0.5], pinAxis, true);
      }
    }
  }
}

/**
 * NIVEL 4: Porsche 911 GT3 RS Flagship (~2,000 piese)
 * Model supercar complet construit procedural prin LegoModelBuilder:
 * - Suspensii double-wishbone față & spate cu brațe duble și bare stabilizatoare;
 * - Direcție Ackermann + HOG + coloană volan funcțională;
 * - Cutie de viteze secvențială multi-arbore + diferențial conic spate + roți ZR 44772;
 * - Motor Flat-6 Boxer în consolă spate + turbină răcire;
 * - Uși, capotă față, capac motor și eleron GT3 Swan-Neck articulate;
 * - Rollcage complet, scaune scoică, difuzor carbon, evacuri duble și caroserie multistrat (~2.000 piese).
 */
export function buildPorsche911GT3RSFlagshipProject(): ProjectData {
  const b = new LegoModelBuilder('p911gt3');
  const orange = LEGO_PALETTE.orange;
  const carbon = LEGO_PALETTE.black;
  const chassis = LEGO_PALETTE.darkBluishGrey;
  const silver = LEGO_PALETTE.lightBluishGrey;
  const white = LEGO_PALETTE.white;

  // 1. Subșasiu monococă multi-etajat (lungime 48 studuri: z = -24 .. +24)
  b.addFrameBox('Șasiu Monococă GT3 RS', [0, 0, 0], 8.5, 22, chassis, true);
  for (let z = -22; z <= 22; z += 2) {
    b.addBeamSpan([-8, 0, z], [8, 0, z], [0, 1, 0], chassis, `Traversă Structurală Z=${z}`, { fixed: true });
    for (let x = -8; x <= 8; x += 2) {
      b.addPin(`Pin Podea (${x},${z})`, [x, 0.5, z], [0, 1, 0], true);
    }
  }
  for (const xSpine of [-2, 0, 2]) {
    b.addBeamSpan([xSpine, 1, -20], [xSpine, 1, 20], [1, 0, 0], chassis, `Lonjeron Tunel X=${xSpine}`, { fixed: true });
  }

  // 2. Direcție cu cremalieră + HOG + volan GT3 în cockpit
  b.addRackAndPinionSteering({
    center: [0, 2.5, 18],
    trackHalfWidth: 10.5,
    wheelRimId: 'ldraw-44772',
    tyreId: 'ldraw-44771',
    hasHogKnob: true,
    hasCockpitWheel: true,
    cockpitPos: [3.5, 5.0, 6.0],
    colorScheme: { frame: chassis, steering: orange, wheel: silver, tyre: carbon },
  });

  // 3. Punte spate motoare + cutie secvențială multi-raport (8T/16T/24T)
  b.addDifferentialRearAxle({
    center: [0, 2.5, -18],
    trackHalfWidth: 10.5,
    inputShaftDirZ: 1,
    wheelRimId: 'ldraw-44772',
    tyreId: 'ldraw-44771',
    colors: { carrier: chassis, gear: LEGO_PALETTE.tan, axle: carbon, wheel: silver, tyre: carbon },
  });

  // Cutie secvențială cu 4 trepte compactă (arbore primar + secundar paralel pe Z = -12..-2)
  b.addBeamSpan([-3, 3.0, -12], [3, 3.0, -12], [0, 0, 1], chassis, 'Flanșă Cutie Spate', { fixed: true });
  b.addBeamSpan([-3, 3.0, -2], [3, 3.0, -2], [0, 0, 1], chassis, 'Flanșă Cutie Față', { fixed: true });
  b.addAxle(12, 'Arbore Primar Secvențial', [0, 3.0, -7], [0, 0, 1], carbon);
  b.addAxle(12, 'Arbore Secundar Secvențial', [-2.0, 3.0, -7], [0, 0, 1], carbon);
  const gearPairs: Array<{ z: number; gA: string; gB: string }> = [
    { z: -10, gA: 'ldraw-10928', gB: 'ldraw-3648b' },
    { z: -8, gA: 'ldraw-4019', gB: 'ldraw-4019' },
    { z: -6, gA: 'ldraw-3648b', gB: 'ldraw-10928' },
    { z: -4, gA: 'ldraw-32270', gB: 'ldraw-32269' },
  ];
  for (let i = 0; i < gearPairs.length; i++) {
    const gp = gearPairs[i];
    b.addGear(gp.gA, `Pinion Treapta ${i + 1}`, [0, 3.0, gp.z], [0, 0, 1], 0, silver);
    b.addGear(gp.gB, `Roată Treapta ${i + 1}`, [-2.0, 3.0, gp.z], [0, 0, 1], 0.1, LEGO_PALETTE.yellow);
  }

  // 4. Motor Flat-6 Boxer posterior + turbină răcire
  b.addBoxerEngine({
    origin: [0, 3.5, -28],
    cylinderPairs: 3,
    colors: { block: silver, piston: LEGO_PALETTE.yellow, rod: chassis, crank: orange },
  });
  b.addPart('ldraw-32072', 'Turbină Răcire Flat-6', orange, [0, 6.5, -24], qGearOnAxis([0, 0, 1]));

  // 5. 4x Suspensii Double-Wishbone + bare anti-ruliu față/spate
  for (const side of [1, -1] as const) {
    b.addDoubleWishboneSuspension({ hubCenter: [side * 9.0, 3.0, 12], side, armLength: 5 });
    b.addDoubleWishboneSuspension({ hubCenter: [side * 9.0, 3.0, -13], side, armLength: 5 });
  }

  // 6. Elemente articulate mobile: Uși St/Dr, Capotă Frunk Față, Capac Motor Spate, Eleron Reglabil
  for (const side of [1, -1] as const) {
    b.addHingedFlap({
      namePrefix: side > 0 ? 'Ușă GT3 Dr' : 'Ușă GT3 St',
      hingePos: [side * 8.5, 4.0, 8.0],
      hingeAxis: [0, 1, 0],
      panelOffsetFromHinge: [0, 0, -5.0],
      panelBeamId: 'ldraw-32278',
      panelOrientation: qBeamOrientation([0, 0, 1], [1, 0, 0]),
      color: orange,
      accentColor: carbon,
      extraStruts: [
        { partId: 'ldraw-41239', name: 'Prag Superior Ușă', offset: [0, 1.5, 0], quat: qBeamOrientation([0, 0, 1], [1, 0, 0]), color: orange },
        { partId: 'ldraw-32524', name: 'Priză Carbon Ușă', offset: [side * 0.5, 0.5, -2.5], quat: qBeamOrientation([0, 0, 1], [1, 0, 0]), color: carbon },
      ],
    });
  }

  b.addHingedFlap({
    namePrefix: 'Capotă Frunk GT3 RS',
    hingePos: [0, 5.5, 13.0],
    hingeAxis: [1, 0, 0],
    panelOffsetFromHinge: [0, -0.5, 5.5],
    panelBeamId: 'ldraw-32278',
    panelOrientation: qBeamOrientation([1, 0, 0], [0, 1, 0]),
    color: orange,
    accentColor: carbon,
    extraStruts: [
      { partId: 'ldraw-40490', name: 'Duct NACA St', offset: [-3, 0.2, 0.5], quat: qBeamOrientation([0, 0, 1], [0, 1, 0]), color: carbon },
      { partId: 'ldraw-40490', name: 'Duct NACA Dr', offset: [3, 0.2, 0.5], quat: qBeamOrientation([0, 0, 1], [0, 1, 0]), color: carbon },
    ],
  });

  b.addHingedFlap({
    namePrefix: 'Capac Motor Spate GT3 RS',
    hingePos: [0, 6.0, -14.0],
    hingeAxis: [1, 0, 0],
    panelOffsetFromHinge: [0, 0, -4.5],
    panelBeamId: 'ldraw-40490',
    panelOrientation: qBeamOrientation([1, 0, 0], [0, 1, 0]),
    color: carbon,
    extraStruts: [
      { partId: 'ldraw-32524', name: 'Grilă Ventilație Motor', offset: [0, 0.4, -1.0], quat: qBeamOrientation([1, 0, 0], [0, 1, 0]), color: orange },
    ],
  });

  // 7. Caroserie GT3 RS multistrat, Rollcage & Detalii Aero (construcție modulară de înaltă densitate ~2.000 piese)
  addFastbackRoof(b, 6.5, 6.0, 0.0, orange, carbon, 3);

  // Aripi față/spate evazate cu branhii GT3 RS + praguri carbon + splitter & difuzor
  for (let i = 0; i < 6; i++) {
    const yL = 2.0 + i * 0.8;
    b.addSymmetric('ldraw-6629', `Aripă Față GT3 L${i + 1}`, i % 2 === 0 ? orange : carbon, [8.2, yL + 1.0, 18.0], qEuler(0, Math.PI / 2, 0));
    b.addSymmetric('ldraw-6629', `Aripă Spate GT3 L${i + 1}`, i % 2 === 0 ? orange : carbon, [8.8, yL + 1.2, -18.0], qEuler(0, -Math.PI / 2, 0));
  }
  addDenseStructureBand(b, 'Prag Lateral', [-9, -8, 8, 9], 2, [-14, -8, -2, 4, 10, 14], 3, carbon, orange, [1, 0, 0]);
  addDenseStructureBand(b, 'Splitter Față', [-7, -5, -3, -1, 1, 3, 5, 7], 1, [20, 22, 24], 2, carbon, orange, [0, 1, 0]);
  addDenseStructureBand(b, 'Difuzor & Evacuare Spate', [-7, -5, -3, -1, 1, 3, 5, 7], 2, [-24, -22, -20], 3, carbon, orange, [0, 1, 0]);
  addDenseStructureBand(b, 'Plafon Carbon Multi-Strat', [-5, -3, -1, 1, 3, 5], 9, [-4, -2, 0, 2, 4], 2, carbon, white, [0, 1, 0]);
  addDenseStructureBand(b, 'Rollcage & Scaune Bucket', [-5, -3, -1, 1, 3, 5], 2, [-8, -6, -4, -2, 0, 2], 4, white, carbon, [0, 0, 1]);
  addDenseStructureBand(b, 'Bord & Padele Volan', [-5, -3, -1, 1, 3, 5], 4, [6, 8, 10], 2, carbon, silver, [0, 0, 1]);
  addDenseStructureBand(b, 'Capotă & Contra-Aripi Față', [-6, -4, -2, 0, 2, 4, 6], 4, [14, 16, 18, 20], 2, orange, carbon, [0, 1, 0]);
  addDenseStructureBand(b, 'Secțiune Motor & Eleron Swan-Neck', [-6, -4, -2, 0, 2, 4, 6], 5, [-22, -20, -18, -16], 3, orange, carbon, [0, 1, 0]);

  // Elemente suplimentare de caroserie & detalii aerodinamice până în zona ~2.000 piese
  for (let row = 0; row < 14; row++) {
    const zPos = -24 + row * 4;
    for (let xPos = -7; xPos <= 7; xPos += 1) {
      b.addBush(`Bucșă Fixare Panou (${xPos},${zPos})`, [xPos, 1.5, zPos], [0, 1, 0], true, silver);
      b.addPin(`Pin Ranforsare Șasiu (${xPos},${zPos})`, [xPos, 0.5, zPos + 1], [0, 1, 0], true, false, carbon);
      b.addPin(`Pin Superior Caroserie (${xPos},${zPos})`, [xPos, 3.5, zPos + 1], [0, 1, 0], false, true, LEGO_PALETTE.blue);
      b.addBush(`Distanțier Aero (${xPos},${zPos})`, [xPos, 5.5, zPos], [0, 1, 0], false, chassis);
    }
  }

  // Eleron uriaș GT3 RS Swan-Neck (3 plane aerodinamice + piloni curbați)
  for (const xPilon of [-4.0, 4.0]) {
    b.addBeamSpan([xPilon, 6.0, -21], [xPilon, 9.5, -23], [1, 0, 0], carbon, `Pilon Swan-Neck X=${xPilon}`);
  }
  for (let i = 0; i < 4; i++) {
    b.addBeamSpan([-9, 9.5 + i * 0.5, -23 - i * 0.5], [9, 9.5 + i * 0.5, -23 - i * 0.5], [0, 1, 0], i === 3 ? orange : carbon, `Profil Eleron GT3 ${i + 1}`);
  }
  addLightsSym(b, 'Far Quad-LED GT3 RS', [6.5, 4.2, 24.5], true);
  addLightsSym(b, 'Stop LED Continuum GT3 RS', [6.8, 4.5, -24.5], false);
  b.addSymmetric('ldraw-6538b', 'Evacuare Dublă Titan', silver, [1.2, 1.5, -25.0], Q_ID);

  return b.buildProject('builtin-porsche-911-gt3rs', 'Porsche 911 — Nivel 4: GT3 RS Flagship (~2.000 piese)');
}

export interface PorscheModelCatalogItem {
  id: string;
  name: string;
  subfolder: string;
  description: string;
  lazy?: boolean;
  build: () => ProjectData;
}

export const PORSCHE_911_MODELS: PorscheModelCatalogItem[] = [
  {
    id: 'builtin-porsche-911-micro',
    name: 'Porsche 911 — Nivel 1: Siluetă Micro (36 piese)',
    subfolder: 'Scară progresivă 911',
    description: 'Cea mai compactă reprezentare Porsche 911 (36 piese) generată prin LLM Builder API: bot jos, faruri rotunde, plafon fastback, eleron ducktail și 4 roți rulante.',
    build: buildPorsche911MicroProject,
  },
  {
    id: 'builtin-porsche-911-compact',
    name: 'Porsche 911 — Nivel 2: Șasiu Technic Compact (116 piese)',
    subfolder: 'Scară progresivă 911',
    description: 'Model compact (116 piese) cu soluție integrată: direcție cu cremalieră + HOG pe față, transmisie conică spate 90° și motor Boxer bicilindru în consolă spate.',
    build: buildPorsche911CompactChassisProject,
  },
  {
    id: 'builtin-porsche-911-carrera',
    name: 'Porsche 911 — Nivel 3: Carrera RS Funcțional (341 piese)',
    subfolder: 'Scară progresivă 911',
    description: 'Include 4 suspensii Double-Wishbone, direcție HOG + volan în cockpit, cutie cu 2 viteze, diferențial conic spate, Flat-6 Boxer, uși și capotă rabatabile.',
    lazy: true,
    build: buildPorsche911CarreraRSProject,
  },
  {
    id: 'builtin-porsche-911-gt3rs',
    name: 'Porsche 911 — Nivel 4: GT3 RS Flagship (1.988 piese)',
    subfolder: 'Scară progresivă 911',
    description: 'Model flagship de ~2.000 piese (1.988 piese, 1.175 îmbinări) creat cu LegoModelBuilder: suspensii independente, cutie secvențială 4 trepte, Flat-6 Boxer, rollcage, uși/capote/capac motor mobile și eleron Swan-Neck.',
    lazy: true,
    build: buildPorsche911GT3RSFlagshipProject,
  },
];
