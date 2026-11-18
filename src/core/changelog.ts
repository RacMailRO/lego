export interface ChangelogEntry {
  version: string;
  date: string;
  branch: string;
  title: string;
  changes: string[];
}

export const APP_VERSION = '0.7.0';
export const GIT_BRANCH: string =
  typeof __GIT_BRANCH__ !== 'undefined' ? __GIT_BRANCH__ : 'feat/generalized-simulation';

export const CHANGELOG_ENTRIES: ChangelogEntry[] = [
  {
    version: '0.7.0',
    date: '2026-11-18',
    branch: 'feat/generalized-simulation',
    title: 'Curățare muchii coplanare interne (T-junctions și cusături LDraw)',
    changes: [
      'Înlocuit THREE.EdgesGeometry cu getCleanEdgesGeometry (src/geometry/cleanEdgesGeometry.ts) în PartMesh, InstancedPartsGroup și thumbnailGenerator.',
      'Sudat vârfurile adiacente la toleranță LDraw (0.0025 studs) și filtrat joncțiunile în T coplanare și cusăturile interne de pe fețele plane (ex. 32072, 32269), păstrând doar muchiile reale între suprafețe distincte (>= 28°).',
    ],
  },
  {
    version: '0.6.0',
    date: '2026-11-18',
    branch: 'feat/generalized-simulation',
    title: 'Cinematică melc–roată (507 #15), conică 90° (507 #7) și glisare subansamblu pe ax în Conectare/Aliniere',
    changes: [
      'Corectat semnul și aplicarea pe corpul melcului în ecuația cinematică a angrenajului melc–roată (src/simulation/mobility.ts) conform elicei drepte reale din 4716.dat, eliminând rotirea inversă și coliziunile între filet și dinți.',
      'Corectat poziționarea conică 90° 20T↔12T în create507BevelGearProject, buildSolution8419BucketCardanProject, addRackAndPinionSteering și addDifferentialRearAxle (raze conice exterioare 1.0 / 1.5 stud cu fază Math.PI/12), extinzând matchGears și autoAlignGearPhases pentru angrenaje conice perpendiculare și cu melc.',
      'Permis mutarea și glisarea solidară a întregului subansamblu de pe un ax (ax + roți dințate/bucșe cu alezaj în cruce) în Modul Conectare / Aliniere atât prin gizmo Mută (IK), click pe punct @stud, cât și prin modurile de glisare axială din panoul Mișcare DOF.',
    ],
  },
  {
    version: '0.5.1',
    date: '2026-11-18',
    branch: 'feat/generalized-simulation',
    title: 'Invalidare cache localStorage pre-origin-LDraw (9392) și rezolvare suprapuneri în modul Edit',
    changes: [
      'Migrat librăria de modele la technic_studio_model_library_v2 (curățare automată cheie veche v1 și ignorare proiecte v1.0.0 cu poziții decalat-centrate față de originea LDraw curentă) și prefix cache miniaturi v2.',
      'Forțat reîncărcarea din mpdUrl pentru modelele built-in fără override valid v2.0.0.',
      'Detectat automat activeMates în autoResolvePartOverlaps când este apelat cu lista goală din modul Edit, prevenind deplasarea pieselor deja îmbinate.',
    ],
  },
  {
    version: '0.5.0',
    date: '2026-11-18',
    branch: 'feat/generalized-simulation',
    title: 'Auto-fazare roată dințată + ax la conectare în editor',
    changes: [
      'Integrat autoAlignGearPhases în applySnapCandidate, applyDirectConnection și applySolvedConnectTransforms astfel încât angrenarea în editor să sincronizeze automat faza dinților împreună cu axul coaxial.',
    ],
  },
  {
    version: '0.4.0',
    date: '2026-11-18',
    branch: 'feat/generalized-simulation',
    title: 'Optimizare performanță: spatialGrid 3D, culling instanțiat și curățare cod legacy',
    changes: [
      'Adăugat broadphase spațial 3D (celule de 2 stud) în CollisionContext și detectPoseCollisions, plus sărirea pieselor nemișcate când suprapunerile de repaus au fost deja verificate.',
      'Activat frustum culling nativ pe instancedMesh și dezactivat umbrele pe straturile imprimate suprapuse, cu shadowSide=FrontSide.',
      'Înlocuit analiza completă SVD cu detectSceneMatesCached în saveModelToLibrary pentru salvare rapidă.',
      'Eliminat analizorul legacy bazat pe nume din mechanismGraph (0 erori oxlint).',
    ],
  },
  {
    version: '0.3.0',
    date: '2026-11-18',
    branch: 'feat/generalized-simulation',
    title: 'Aliniere sincronă roată dințată + ax coaxial (autoAlignGearPhases) și degajare direcție 9392',
    changes: [
      'Adăugat autoAlignGearPhases: aliniază automat faza dinților la angrenaje paralele și rotește rigid întregul cluster coaxial (ax + roți/bucșe cuplate prismatic) astfel încât axul cruciform să nu intersecteze gaura roții.',
      'Integrat autoAlignGearPhases în autoResolvePartOverlaps.',
      'Corectat ecartamentul roților față și axul de 4M în addRackAndPinionSteering (9392-steer) pentru bracare > ±45° fără lovirea suportului de fuzetă 32523.',
    ],
  },
  {
    version: '0.2.0',
    date: '2026-11-18',
    branch: 'feat/generalized-simulation',
    title: 'Generalizare lanțuri/șenile, sub-boxuri circulare și degajare coaxială',
    changes: [
      'Generalizat findClosedLinkLoops (pas până la 1.65 stud, zale scurte cu 2 găuri 57518, continuitate direcțională) și toleranțe cuplare lanț-pinion.',
      'Adăugat conectori gear pentru pinioanele de șenilă 32007 și 57519 și verificare antipodală la slerp pe cuaternioni în solverul de lanț.',
      'Generalizat degajarea geometrică pe întreaga buclă de lanț și pentru șenile dintr-o bucată (71372c01 pe 8419), plus piese coaxiale pe același ax.',
      'Eliminat depășirea colțurilor dreptunghiulare pe geometrii circulare în buildGeometrySubBoxes — validat 360° pe 9392, 8419 și 42006.',
    ],
  },
  {
    version: '0.1.0',
    date: '2026-11-18',
    branch: 'feat/generalized-simulation',
    title: 'Infrastructură versiune, branch activ și curățare bibliotecă modele',
    changes: [
      'Afișare versiune și branch Git curent în bara de stare (stânga-jos) cu modal interactiv de Changelog.',
      'Eliminare serie experimentală Porsche 911 din biblioteca activă de modele.',
    ],
  },
  {
    version: '0.0.1',
    date: '2026-11-16',
    branch: 'fix/mechanical-simulation',
    title: 'Snapshot inițial: Simulator cinematic, Cuplare/Aliniere DOF și 507 Mecanisme',
    changes: [
      'Extractor geometric de conectori LDraw, detector de îmbinări (mateDetector) și analiză analitică a mobilității (SVD/QL).',
      'Unealtă Cuplare/Aliniere cu solver Levenberg-Marquardt și divizare automată cardane/amortizoare.',
      'Modele demonstrative 507 Mecanisme, Soluții Tehnice Extrase și modele oficiale OMR (9392, 42122, 8419, 42031, 42006, 42049).',
    ],
  },
];
