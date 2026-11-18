import type { ProjectData } from '../core/types';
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
import { buildChainDriveDemoProject } from '../simulation/movements507Demo';

/**
 * Soluție extrasă #1 (Set 8419 — Excavator):
 * Lanț cinematic complet Conic 90° (20T↔12T) -> Cardan (3712+3326a) la 20° -> Șurub Melc (4716) -> Roată 24T + Cupă (2950).
 */
export function buildSolution8419BucketCardanProject(): ProjectData {
  const tilt = (20 * Math.PI) / 180;
  const sinT = Math.sin(tilt);
  const cosT = Math.cos(tilt);
  const b = new LegoModelBuilder('sol8419b');

  // Etaj 1: Intrare laterală cu angrenaj conic 90° (identic cutiei din 8419)
  b.addBeamSpan([-2, 2, 0], [-2, 4, 0], [1, 0, 0], LEGO_PALETTE.yellow, 'Lagăr Intrare St', { fixed: true })
    .addBeamSpan([2, 2, 0], [2, 4, 0], [1, 0, 0], LEGO_PALETTE.yellow, 'Lagăr Intrare Dr', { fixed: true })
    .addAxle(6, 'Ax Manivelă 8419 (X)', [-0.5, 3, 0], [1, 0, 0], LEGO_PALETTE.black)
    .addPart('ldraw-32072', 'Roțită Acționare 8419', LEGO_PALETTE.red, [-3.2, 3, 0], qGearOnAxis([1, 0, 0]))
    .addGear('ldraw-32269', 'Coroană Conică 20T', [1.0, 3, 0], [1, 0, 0], 0, LEGO_PALETTE.lightBluishGrey)
    .addGear('ldraw-32270', 'Pinion Conic 12T', [0, 3, 1.5], [0, 0, 1], Math.PI / 12, LEGO_PALETTE.tan)
    // Etaj 2: Arbore intermediar spre cuplajul cardanic (4M la z=3.0 -> z=1.0..5.0 curat față de 20T)
    .addAxle(4, 'Ax Intermediar spre Cardan', [0, 3, 3.0], [0, 0, 1], LEGO_PALETTE.black)
    .addBeamSpan([0, 2, 3.0], [0, 4, 3.0], [0, 0, 1], LEGO_PALETTE.yellow, 'Lagăr Intermediar', { fixed: true })
    .addPart('ldraw-3712', 'Furcă Intrare Cardan (3712)', LEGO_PALETTE.lightBluishGrey, [0, 3, 5.0], Q_ID)
    .addPart('ldraw-3326a', 'Cruce Cardanică (3326a)', LEGO_PALETTE.lightBluishGrey, [0, 3, 6.5], Q_ID)
    .addPart(
      'ldraw-3712',
      'Furcă Ieșire Cardan 20°',
      LEGO_PALETTE.lightBluishGrey,
      [sinT * 1.5, 3, 6.5 + cosT * 1.5],
      qMul(qEuler(0, Math.PI + tilt, 0), qEuler(0, 0, Math.PI / 2))
    );

  // Etaj 3: Arbore înclinat la 20° cu șurub melc (4716) ce antrenează roata 24T + braț cupă 2950
  const wormDist = 3.5;
  const wx = sinT * wormDist;
  const wz = 6.5 + cosT * wormDist;
  const axisTilt: [number, number, number] = [sinT, 0, cosT];
  const perpAxis: [number, number, number] = [cosT, 0, -sinT];

  b.addPart(
    'ldraw-32316',
    'Lagăr Arbore Melc 20°',
    LEGO_PALETTE.yellow,
    [sinT * 6.5, 1.0, 6.5 + cosT * 6.5],
    qMul(qEuler(0, tilt, 0), qEuler(Math.PI / 2, 0, 0)),
    { fixed: true }
  )
    .addPart('ldraw-3707', 'Ax Melc Înclinat (8M)', LEGO_PALETTE.black, [sinT * 4.5, 3, 6.5 + cosT * 4.5], qFromTo([1, 0, 0], axisTilt))
    .addPart('ldraw-4716', 'Șurub Melc Cupă (4716)', LEGO_PALETTE.lightBluishGrey, [wx, 3, wz], qGearOnAxis(axisTilt, (-3 * Math.PI) / 4))
    .addPart('ldraw-32523', 'Lagăr Braț Cupă', LEGO_PALETTE.yellow, [wx - cosT * 2.0, 0, wz + sinT * 2.0], qBeamOrientation([0, 1, 0], perpAxis), { fixed: true })
    .addPart('ldraw-3706', 'Ax Pivot Cupă (6M)', LEGO_PALETTE.black, [wx + cosT * 0.5, 1.0, wz - sinT * 0.5], qFromTo([1, 0, 0], perpAxis))
    .addPart('ldraw-3648b', 'Roată 24T Cupă', LEGO_PALETTE.yellow, [wx, 1.0, wz], qGearOnAxis(perpAxis))
    .addPart(
      'ldraw-40490',
      'Braț 9M Cupă',
      LEGO_PALETTE.yellow,
      [wx + cosT * 2.6 + sinT * 4.0, 1.0, wz - sinT * 2.6 + cosT * 4.0],
      qBeamOrientation(axisTilt, perpAxis)
    )
    .addPart(
      'ldraw-32556',
      'Pin Pivot Cupă (3L)',
      LEGO_PALETTE.lightBluishGrey,
      [wx + cosT * 2.2 + sinT * 8.0, 1.0, wz - sinT * 2.2 + cosT * 8.0],
      qFromTo([1, 0, 0], perpAxis)
    )
    .addPart(
      'ldraw-2950',
      'Cupă Excavator (2950)',
      LEGO_PALETTE.yellow,
      [wx + sinT * 8.0, 1.0, wz + cosT * 8.0],
      qEuler(0, tilt, 0)
    );

  return b.buildProject('builtin-sol-8419-bucket', 'Soluție 8419: Conic 90° + Cardan + Melc Cupă');
}

/**
 * Soluție extrasă #2 (Set 8419 — Mecanism Ridicare Braț):
 * Șurub melc autoblocant (4716) cu manivelă superioară ce acționează o roată 24T și brațul lung 13M
 * fără să permită coborârea brațului sub propria greutate.
 */
export function buildSolution8419WormBoomProject(): ProjectData {
  const b = new LegoModelBuilder('sol8419w');
  b.addBeamSpan([-2, 0, -2], [-2, 4, -2], [1, 0, 0], LEGO_PALETTE.darkBluishGrey, 'Stâlp Ridicător Față', { fixed: true })
    .addBeamSpan([2, 0, -2], [2, 4, -2], [1, 0, 0], LEGO_PALETTE.darkBluishGrey, 'Stâlp Ridicător Spate', { fixed: true })
    .addAxle(6, 'Ax Melc Autoblocant', [0, 4, -2], [1, 0, 0], LEGO_PALETTE.black)
    .addPart('ldraw-4716', 'Șurub Melc Ridicare (4716)', LEGO_PALETTE.lightBluishGrey, [0, 4, -2], qGearOnAxis([1, 0, 0], (-3 * Math.PI) / 4))
    .addPart('ldraw-32072', 'Manivelă Comandă Braț', LEGO_PALETTE.red, [-3.0, 4, -2], qGearOnAxis([1, 0, 0]))
    .addBeamSpan([-1, 1, 0], [-1, 3, 0], [0, 0, 1], LEGO_PALETTE.darkBluishGrey, 'Suport Pivot Braț St', { fixed: true })
    .addBeamSpan([1, 1, 0], [1, 3, 0], [0, 0, 1], LEGO_PALETTE.darkBluishGrey, 'Suport Pivot Braț Dr', { fixed: true })
    .addAxle(6, 'Ax Pivot Braț Principal', [0, 2, -0.5], [0, 0, 1], LEGO_PALETTE.black)
    .addGear('ldraw-3648b', 'Roată Melcată 24T Braț', [0, 2, -2], [0, 0, 1], 0, LEGO_PALETTE.yellow)
    .addBeamSpan([0, 2, 1.5], [12, 2, 1.5], [0, 0, 1], LEGO_PALETTE.yellow, 'Braț Principal 13M Excavator');

  return b.buildProject('builtin-sol-8419-boom', 'Soluție 8419: Ridicător Melc Autoblocant (1:24)');
}

/**
 * Soluție extrasă #3 (Set 9392 — Quad Bike):
 * Direcție compactă cu cremalieră, pinioane conice HOG la 90° și fuzete port-roatǎ 42003.
 */
export function buildSolution9392AckermannProject(): ProjectData {
  const b = new LegoModelBuilder('sol9392s');
  b.addRackAndPinionSteering({
    center: [0, 2.5, 0],
    trackHalfWidth: 7.5,
    wheelRimId: 'ldraw-44772',
    tyreId: 'ldraw-44771',
    hasHogKnob: true,
    colorScheme: {
      frame: LEGO_PALETTE.darkBluishGrey,
      steering: LEGO_PALETTE.orange,
      wheel: LEGO_PALETTE.lightBluishGrey,
      tyre: LEGO_PALETTE.black,
    },
  });
  return b.buildProject('builtin-sol-9392-steer', 'Soluție 9392: Direcție Compactă HOG cu Fuzete');
}

/**
 * Soluție extrasă #4 (Set 9392 — Transmisie cu Lanț la Piston):
 * Buclă închisă de lanț 3711 cu 26 de zale pe două pinioane 16T care antrenează sincron un cilindru motor.
 */
export function buildSolution9392ChainPistonProject(): ProjectData {
  const base = buildChainDriveDemoProject();
  const extra = new LegoModelBuilder('sol9392cp');
  const rodLean = -Math.asin(0.25);
  const ROD_RISE = Math.sqrt(3.75);
  const qRotY = qEuler(0, Math.PI / 2, 0);

  // Pe capătul stâng al axului superior (pivot [-4.5, 5.0, 0], rotit +90° în jurul lui Y: +Z->+X, +X->-Z)
  extra
    .addPart('ldraw-2850a', 'Cilindru Motor Monocilindru', LEGO_PALETTE.lightBluishGrey, [-5.0, 5.0 + 3.3, 0], qRotY, { fixed: true })
    .addPart('ldraw-2853a', 'Vibrochen Antrenat de Lanț', LEGO_PALETTE.yellow, [-4.5, 5.0, 0], qRotY)
    .addPart('ldraw-2852', 'Bielă Motor', LEGO_PALETTE.darkBluishGrey, [-5.0, 5.0, 0.5], qMul(qRotY, qEuler(0, 0, rodLean)))
    .addPart('ldraw-2851', 'Piston Motor', LEGO_PALETTE.yellow, [-5.0, 5.0 + ROD_RISE, 0], qRotY);

  // Înlocuim axul superior cu unul 8M (3707) centrat la x = -0.65 (-4.65 .. +3.35) => oprește în vibrochenul -4.5 fără să atingă biela -5.0
  const built = extra.buildProject('tmp', 'tmp');
  const parts = base.scene.parts.map((p) => {
    if (p.id === 'cd-axle-top') {
      return {
        ...p,
        partId: 'ldraw-3707',
        name: 'Ax Superior Lanț → Motor (8M)',
        position: [-0.65, 5.0, 0] as [number, number, number],
      };
    }
    if (p.id === 'cd-indicator-top') {
      return {
        ...p,
        position: [1.4, 5.0, 0] as [number, number, number],
      };
    }
    return p;
  });

  return {
    ...base,
    id: 'builtin-sol-9392-chainpiston',
    name: 'Soluție 9392: Lanț 24 Zale către Monocilindru',
    scene: {
      ...base.scene,
      parts: [...parts, ...built.scene.parts],
    },
  };
}

/**
 * Soluție extrasă #5 (Set 42122 — Jeep Wrangler):
 * Coloană HOG pe acoperiș ce transmite mișcarea printr-un cot conic dublu la cremaliera punții față.
 */
export function buildSolution42122HogRelayProject(): ProjectData {
  const b = new LegoModelBuilder('sol42122');
  b.addRackAndPinionSteering({
    center: [0, 1.5, 0],
    trackHalfWidth: 7.5,
    wheelRimId: 'ldraw-44772',
    tyreId: 'ldraw-44771',
    hasHogKnob: true,
    hasCockpitWheel: true,
    cockpitPos: [2.5, 3.0, -7.0],
    colorScheme: {
      frame: LEGO_PALETTE.black,
      steering: LEGO_PALETTE.yellow,
      wheel: LEGO_PALETTE.darkBluishGrey,
      tyre: LEGO_PALETTE.black,
    },
  });
  return b.buildProject('builtin-sol-42122-hog', 'Soluție 42122: Coloană HOG & Volan Dublu-Cabină');
}

/**
 * Soluție extrasă #6 (Set 42006 — Claws/Gripper):
 * Gheară sincronizată simetric: un melc 4716 rotește prima roată 24T, care angrenează a doua roată 24T
 * în sens opus pentru deschiderea/închiderea simultană a celor două brațe de prindere.
 */
export function buildSolution42006ClamshellGripperProject(): ProjectData {
  const b = new LegoModelBuilder('sol42006g');

  // Cadru fix cu lagăre pentru melc + ambele roți 24T distanțate la 3.0 studuri
  b.addBeamSpan([-2, 3, -1], [5, 3, -1], [0, 0, 1], LEGO_PALETTE.darkBluishGrey, 'Cadru Gheară Față', { fixed: true })
    .addBeamSpan([-2, 1, -1], [5, 1, -1], [0, 0, 1], LEGO_PALETTE.darkBluishGrey, 'Bază Gheară Față', { fixed: true })
    // Arbore superior cu șurub melc (y = 4, X axle) -> melc la x = 0 angrenează roata 24T stânga la (0, 2, 0)
    .addBeamSpan([-2, 3, 0], [-2, 5, 0], [1, 0, 0], LEGO_PALETTE.darkBluishGrey, 'Suport Melc St', { fixed: true })
    .addBeamSpan([6, 3, 0], [6, 5, 0], [1, 0, 0], LEGO_PALETTE.darkBluishGrey, 'Suport Melc Dr', { fixed: true })
    .addAxle(10, 'Ax Comandă Melc Gheară', [1.5, 4, 0], [1, 0, 0], LEGO_PALETTE.black)
    .addPart('ldraw-4716', 'Șurub Melc Gheară', LEGO_PALETTE.lightBluishGrey, [0, 4, 0], qGearOnAxis([1, 0, 0], (-3 * Math.PI) / 4))
    .addPart('ldraw-32072', 'Roțită Închidere Gheară', LEGO_PALETTE.red, [-3.0, 4, 0], qGearOnAxis([1, 0, 0]))
    // Braț/Falcă Stânga pe roata 24T de la [0, 2, 0]
    .addAxle(4, 'Ax Falcă Stânga', [0, 2, 0.25], [0, 0, 1], LEGO_PALETTE.black)
    .addGear('ldraw-3648b', 'Roată 24T Falcă St', [0, 2, 0], [0, 0, 1], 0, LEGO_PALETTE.yellow)
    .addBeamSpan([-4, 2, 1.5], [0, 2, 1.5], [0, 0, 1], LEGO_PALETTE.yellow, 'Braț Prindere Stânga')
    // Braț/Falcă Dreapta pe roata 24T de la [+3, 2, 0] (distanță 3.0 -> rotație sincronă inversă!)
    .addAxle(4, 'Ax Falcă Dreapta', [3, 2, 0.25], [0, 0, 1], LEGO_PALETTE.black)
    .addGear('ldraw-3648b', 'Roată 24T Falcă Dr', [3, 2, 0], [0, 0, 1], Math.PI / 24, LEGO_PALETTE.yellow)
    .addBeamSpan([3, 2, 1.5], [7, 2, 1.5], [0, 0, 1], LEGO_PALETTE.yellow, 'Braț Prindere Dreapta');

  return b.buildProject('builtin-sol-42006-gripper', 'Soluție 42006: Gheară Sincronizată Melc + 24T×2');
}

export interface ExtractedSolutionCatalogItem {
  id: string;
  name: string;
  subfolder: string;
  description: string;
  build: () => ProjectData;
}

export const EXTRACTED_TECHNICAL_SOLUTIONS: ExtractedSolutionCatalogItem[] = [
  {
    id: 'builtin-sol-8419-bucket',
    name: '8419: Conic 90° + Cardan + Melc Cupă',
    subfolder: 'Excavatoare & Brațe (8419 / 42006)',
    description: 'Soluție din 8419: transfer la 90° (20T↔12T) urmat de un cardan la 20° (3712+3326a) către șurubul melc 4716 al cupei 2950.',
    build: buildSolution8419BucketCardanProject,
  },
  {
    id: 'builtin-sol-8419-boom',
    name: '8419: Ridicător Melc Autoblocant (1:24)',
    subfolder: 'Excavatoare & Brațe (8419 / 42006)',
    description: 'Mecanism ireversibil din 8419: șurubul melc 4716 menține brațul ridicat sub sarcină fără blocare activă.',
    build: buildSolution8419WormBoomProject,
  },
  {
    id: 'builtin-sol-42006-gripper',
    name: '42006: Gheară Sincronizată Melc + 24T×2',
    subfolder: 'Excavatoare & Brațe (8419 / 42006)',
    description: 'Inspirat de gheara 42006: un singur melc acționează două roți 24T cuplate între ele pentru prindere simetrică.',
    build: buildSolution42006ClamshellGripperProject,
  },
  {
    id: 'builtin-sol-9392-steer',
    name: '9392: Direcție Compactă HOG cu Fuzete',
    subfolder: 'Direcție & Punți (9392 / 42122)',
    description: 'Soluția compactă de direcție din 9392: cremalieră glisantă cu conic 90° și port-fuzete 42003.',
    build: buildSolution9392AckermannProject,
  },
  {
    id: 'builtin-sol-42122-hog',
    name: '42122: Coloană HOG & Volan Dublu-Cabină',
    subfolder: 'Direcție & Punți (9392 / 42122)',
    description: 'Arhitectură din Jeep Wrangler 42122 cu comandă HOG superioară, volan de bord și cremalieră.',
    build: buildSolution42122HogRelayProject,
  },
  {
    id: 'builtin-sol-9392-chainpiston',
    name: '9392: Lanț 26 Zale către Monocilindru',
    subfolder: 'Transmisii & Motoare (9392)',
    description: 'Soluția punte spate → motor din 9392: lanțul 3711 antrenează sincron arborele cotit și pistonul monocilindrului.',
    build: buildSolution9392ChainPistonProject,
  },
];
