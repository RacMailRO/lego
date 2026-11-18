export interface ChangelogEntry {
  version: string;
  date: string;
  branch: string;
  title: string;
  changes: string[];
}

export const APP_VERSION = '0.1.0';
export const GIT_BRANCH: string =
  typeof __GIT_BRANCH__ !== 'undefined' ? __GIT_BRANCH__ : 'feat/generalized-simulation';

export const CHANGELOG_ENTRIES: ChangelogEntry[] = [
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
