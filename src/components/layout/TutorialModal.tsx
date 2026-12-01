import React, { useCallback, useEffect, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Compass,
  Crosshair,
  FolderOpen,
  HelpCircle,
  Layers,
  Link2,
  MousePointerClick,
  Play,
  Smartphone,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import { useStudioStore } from '../../store/useStudioStore';
import { useViewportMode } from '../../hooks/useViewportMode';

const ONBOARDING_SEEN_KEY = 'technic_studio_onboarding_seen_v1';

const Kbd: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <kbd className="inline-flex items-center px-1.5 py-0.5 rounded bg-[#111419] border border-neutral-600/80 text-neutral-100 font-mono text-[10px] shadow-xs">
    {children}
  </kbd>
);

interface TutorialStep {
  id: string;
  title: string;
  subtitle: string;
  icon: React.FC<{ className?: string }>;
  accentClass: string;
  whenToUse: string;
  bullets: Array<{ label: string; keys?: string[]; detail: string }>;
  tip?: string;
}

const TUTORIAL_STEPS: TutorialStep[] = [
  {
    id: 'nav',
    title: 'Navigare & Selecție rapidă',
    subtitle: 'Cum selectezi piese sau întregi subansamble fără să creezi grupuri manuale',
    icon: Compass,
    accentClass: 'text-sky-400',
    whenToUse: 'Oricând lucrezi într-un model mare și vrei să izolezi sau să selectezi rapid o zonă.',
    bullets: [
      {
        label: 'Selectează tot subansamblul fizic',
        keys: ['L'],
        detail: 'Selectează automat toate piesele conectate fizic între ele (fără să fie nevoie de grupuri Ctrl+G).',
      },
      {
        label: 'Selectează piese de același tip',
        keys: ['Shift', 'L'],
        detail: 'Găsește toate exemplarele identice din scenă (ex: toți pinii albaștri sau toate grinzile L 3×5).',
      },
      {
        label: 'Încadrare cameră',
        keys: ['F'],
        detail: 'Apropie și centrează camera pe piesa selectată (sau pe întreg modelul dacă nimic nu e selectat).',
      },
      {
        label: 'Ascunde temporar / Arată tot',
        keys: ['H', 'Alt+H'],
        detail: 'Ascunde caroseria sau straturile exterioare ca să vezi clar mecanismul interior; Alt+H le readuce.',
      },
      {
        label: 'Căutare rapidă de piese',
        keys: ['Ctrl+K'],
        detail: 'Deschide căutarea instantanee după nume, lungime (ex: 3 5) sau cod LDraw (ex: 32526).',
      },
    ],
    tip: 'Click și trage pe fundal pentru selecție în cadru (Marquee). Ține Shift pentru a adăuga/scoate piese.',
  },
  {
    id: 'multi-anchor',
    title: 'Ancorare inteligentă din prima',
    subtitle: 'Pentru piese cu mai multe găuri (ex. grindă L 3×5) — alegi exact ce gaură se leagă de ce pin',
    icon: Crosshair,
    accentClass: 'text-emerald-400',
    whenToUse: 'Când plasezi o piesă nouă cu multiple puncte de conectare (grinzi, L-uri, cadre, conectori).',
    bullets: [
      {
        label: '1. Alege gaura de pe piesa ta (opțional)',
        keys: ['Click gaură verde'],
        detail: 'Treci cu mouse-ul peste piesa selectată — apar punctele verzi. Click pe gaura dorită pentru a o bloca ca „Ancoră activă”.',
      },
      {
        label: '2. Schimbă gaura live pe țintă',
        keys: ['Tab', 'Shift+Tab'],
        detail: 'Când ții cursorul pe un pin sau gaură țintă și vezi fantoma galbenă, apasă Tab ca să treci succesiv prin toate găurile compatibile ale piesei!',
      },
      {
        label: '3. Rotește & întoarce înainte de click',
        keys: ['Q / E', 'F'],
        detail: 'Q / E rotește fantoma cu ±90° în jurul pinului țintă (cu Shift: ±15°). F întoarce piesa la 180° pe fața opusă.',
      },
      {
        label: '4. Plasează sau clonează direct',
        keys: ['Click', 'Shift+Click'],
        detail: 'Click fixează piesa exact în poziția previzualizată. Shift+Click plasează o clonă păstrând gaura și orientarea aleasă.',
      },
      {
        label: '5. Ancorare în 2 puncte (pivot)',
        keys: ['Click punct 2', 'Esc'],
        detail: 'După primul click, grinzile și L-urile îți permit să dai click și pe al 2-lea punct ca să se rotească exact pe amândouă — sau apasă Esc dacă e deja gata.',
      },
    ],
    tip: 'Nu trebuie să rotești piesa „din ochi” înainte: Tab + Q/E + F orientează fantoma exact la destinație înainte de click.',
  },
  {
    id: 'edit-fast',
    title: 'Editare rapidă cu pași minimi',
    subtitle: 'Comutare instantanee Mutare ↔ Rotire și transformări precise din tastatură',
    icon: Wrench,
    accentClass: 'text-blue-400',
    whenToUse: 'Când ajustezi manual poziția sau unghiul unei piese ori al unei selecții.',
    bullets: [
      {
        label: 'Comută Mutare ↔ Rotire dintr-o tastă',
        keys: ['Space'],
        detail: 'În modul Editare, Space schimbă instant între gizmo-ul de Mutare și cel de Rotire (funcționează și pentru Mută/Rotește IK din Conectare).',
      },
      {
        label: 'Mutare pe grid relativ la cameră',
        keys: ['Săgeți', 'PgUp/PgDn'],
        detail: 'Mută cu 1M pe direcția camerei (Shift pentru pas fin 0.25M). Când ești aproape de un pin compatibil, apasă Enter pentru Snap.',
      },
      {
        label: 'Rotire rapidă cu 90°',
        keys: ['Q/E', 'W/S', 'A/D'],
        detail: 'Rotește piesa selectată în jurul axelor principale Y / X / Z (Shift folosește pasul fin din bară, implicit 15°).',
      },
      {
        label: 'Duplicare & Pivot inteligent',
        keys: ['Ctrl+D'],
        detail: 'Ctrl+D duplică selecția (tasta C este acum dedicată exclusiv modului Conectare). Folosește „Pivot: Pin” pentru rotire chiar pe articulația conectată.',
      },
    ],
  },
  {
    id: 'dof-connect',
    title: 'Conectare & Aliniere DOF (C)',
    subtitle: 'Leagă subansamble sau aliniază puncte fără a rupe articulațiile existente',
    icon: Link2,
    accentClass: 'text-cyan-400',
    whenToUse: 'Când două subansamble sunt deja montate pe axe/balamale și trebuie rotite cinematic ca să se întâlnească.',
    bullets: [
      {
        label: 'Aliniere punct-la-punct cu cinematica activă',
        keys: ['C'],
        detail: 'Apasă C → Click pe conectorul Sursă A → Click pe conectorul Țintă B. Solverul DOF rotește doar articulațiile libere păstrând legăturile intacte.',
      },
      {
        label: 'Ancore temporare de pas',
        keys: ['Fixează selecția'],
        detail: 'Selectează șasiul sau piesa pe care vrei s-o ții nemișcată și apasă „Fixează selecția” — toate celelalte subansamble se vor mișca spre ea.',
      },
      {
        label: 'Tragere cu restricții în 3D',
        keys: ['Mută (IK)', 'Rotește (IK)'],
        detail: 'Poți trage de piese în 3D păstrând îmbinările blocate, sau poți seta exact unghiul/distanța în tab-ul „2 Piese”.',
      },
    ],
  },
  {
    id: 'subassemblies',
    title: 'Subansamble mari & Toleranță joc',
    subtitle: 'Potrivirea modelelor mari (ex. Bugatti 42083) fără grupuri manuale',
    icon: Layers,
    accentClass: 'text-amber-400',
    whenToUse: 'Când ai 2–3 subansamble mari (ex. punți/cutie/cadru) aproape aliniate și o piesă de legătură (ex. L 3×5) nu pică exact la 0.00M.',
    bullets: [
      {
        label: 'Fără grupuri manuale necesare',
        detail: 'Solverul tratează fiecare subansamblu conectat fizic ca un corp coerent prin DOF — nu trebuie să creezi grupuri Ctrl+G după ce ai construit.',
      },
      {
        label: 'Selectează zona cu probleme',
        keys: ['Doar selecția'],
        detail: 'Selectează o piesă din zonă (sau apasă L) și intră în Conectare (C) → tab „Subansamble” → „Doar selecția” ca să eviți punctele nealiniate din alte părți ale mașinii.',
      },
      {
        label: 'Bifează doar punctele dorite sau aliniază 1-click',
        detail: 'Poți debifa zgomotul cu „Niciuna” și să apeși „Aliniază” direct pe perechea care te interesează, ori folosește iconița Ochi (X-Ray) s-o vezi în 3D.',
      },
      {
        label: 'Toleranță joc progresivă',
        keys: ['0M', '0.05M–0.25M'],
        detail: 'Solverul încearcă mereu alinierea strictă (0M). Dacă o buclă închisă este supraconstrânsă din proiectare, crește toleranța la 0.05M–0.15M.',
      },
    ],
  },
  {
    id: 'project',
    title: 'Proiect: salvare, import & export',
    subtitle: 'Toate acțiunile despre proiect sunt grupate în meniul „Proiect ▾” din bara de sus',
    icon: FolderOpen,
    accentClass: 'text-amber-400',
    whenToUse: 'Când începi un proiect nou, salvezi o versiune, deschizi un proiect vechi sau schimbi fișiere cu alte aplicații.',
    bullets: [
      {
        label: 'Proiect nou / Deschide / Modelele mele',
        detail: 'Din „Proiect ▾” pornești de la zero, deschizi un proiect salvat în browser sau sari direct în tab-ul „Modele” → „Proiectele Mele”.',
      },
      {
        label: 'Salvează, Salvează ca… și Istoric versiuni',
        keys: ['Ctrl+S'],
        detail: 'Salvarea rapidă păstrează o versiune nouă; „Salvează ca…” creează o copie cu alt nume. Istoricul îți permite să revii la orice versiune anterioară. Autosave rulează la 30 s.',
      },
      {
        label: 'Import & Export',
        detail: 'Import acceptă JSON (proiect Technic Studio), MPD și LDR (LDraw / Studio). Export JSON descarcă proiectul ca fișier ca să-l muți pe alt dispozitiv.',
      },
      {
        label: 'Indicator modificări nesalvate',
        detail: 'Un punct portocaliu lângă „Proiect” arată că ai modificări care nu au fost încă salvate. Meniul se navighează și din tastatură (↑ / ↓, Enter, Esc).',
      },
    ],
    tip: 'Pe telefon, aceleași acțiuni sunt în meniul ⋮ din dreapta sus, secțiunea „Proiect”.',
  },
  {
    id: 'mobile',
    title: 'Pe telefon & tabletă',
    subtitle: 'Construiește și editează doar cu degetul — fără tastatură',
    icon: Smartphone,
    accentClass: 'text-pink-400',
    whenToUse: 'Când folosești aplicația pe un telefon (sub 768 px lățime) sau pe o tabletă cu ecran tactil.',
    bullets: [
      {
        label: 'Bara de jos',
        detail: 'Modele, Piese, Cameră (încadrare, reset, vederi Izometric/Față/Lateral/Sus), Pași de construcție și Inspector / Mecanisme (în Preview). Același buton închide panoul deschis.',
      },
      {
        label: 'Bara de unelte din stânga (mod Editare)',
        detail: 'Selectează, Mută, Rotește, Conectează și Măsoară, plus Undo / Redo. Când ai piese ascunse apare un ochi cu numărul lor — atinge-l ca să le arăți pe toate.',
      },
      {
        label: 'Bara de acțiuni pentru selecție',
        detail: 'Atinge o piesă: jos apare numele ei și butoane pentru Rotire 90° pe Y / X / Z, Ansamblu (tot subansamblul conectat), Încadrează, Duplică, Ascunde și Șterge. Derulează lateral pentru toate; X deselectează.',
      },
      {
        label: 'Gesturi în scena 3D',
        keys: ['1 deget', '2 degete'],
        detail: 'Un deget rotește camera, două degete apropie / depărtează și deplasează vederea. Săgețile gizmo-ului sunt mai mari pe ecran tactil, ca să le prinzi ușor.',
      },
      {
        label: 'Panouri laterale',
        detail: 'Biblioteca și Inspectorul se deschid ca sertare; închide-le cu X, atingând zona întunecată sau glisând spre margine (stânga pentru bibliotecă, dreapta pentru inspector).',
      },
      {
        label: 'Ecran complet & meniul ⋮',
        detail: 'Butonul ⤢ ascunde barele pentru mai mult spațiu (unealta de editare rămâne disponibilă). Meniul ⋮ conține vizualizarea (fundal, muchii, stil, conectori), Snap, Proiect și Ghidul.',
      },
    ],
    tip: 'Pe telefon, Preview → „Telecomandă” îți dă glisoare pentru fiecare mecanism, iar Terenul se alege tot de acolo.',
  },
  {
    id: 'preview',
    title: 'Validare, Preview & Simulare',
    subtitle: 'Verificare suprapuneri OBB și testare live a mecanismelor construite',
    icon: Play,
    accentClass: 'text-emerald-400',
    whenToUse: 'Oricând vrei să verifici dacă piesele se lovesc între ele sau să miști suspensiile, direcția și cutia de viteze.',
    bullets: [
      {
        label: 'Panoul Probleme & Validare',
        detail: 'Click pe indicatorul de validare din bara de jos pentru a vedea suprapunerile OBB, piesele neconectate sau conectorii aproape aliniați (cu buton X-Ray și Aliniere directă).',
      },
      {
        label: 'Mod Preview (Simulare)',
        detail: 'Comută din bara de sus pe „Preview” și trage direct de roți, volan, manete sau pornește motorul electric — modelul revine exact la poziția inițială când ieși.',
      },
      {
        label: 'Pași de construcție & Modele',
        detail: 'Butonul „Pași” derulează ordinea construcției; tab-ul „Modele” îți permite să salvezi proiectul propriu în folderul „Proiectele Mele”.',
      },
    ],
  },
];

export const TutorialModal: React.FC = () => {
  const open = useStudioStore((s) => s.tutorialOpen);
  const setOpen = useStudioStore((s) => s.setTutorialOpen);
  const [stepIdx, setStepIdx] = useState(0);
  const [dontShowAgain, setDontShowAgain] = useState(true);
  const { isMobile } = useViewportMode();

  // On phones, open the guide directly on the touch-controls step.
  const [prevOpen, setPrevOpen] = useState(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    const mobileIdx = TUTORIAL_STEPS.findIndex((st) => st.id === 'mobile');
    if (open && isMobile && mobileIdx >= 0) setStepIdx(mobileIdx);
  }

  useEffect(() => {
    try {
      const seen = localStorage.getItem(ONBOARDING_SEEN_KEY) === '1';
      if (!seen && window.innerWidth >= 768 && useStudioStore.getState().parts.length === 0) {
        setOpen(true);
      }
    } catch {
      // Ignore storage access errors in restricted environments
    }
  }, [setOpen]);

  const handleClose = useCallback(() => {
    try {
      if (dontShowAgain) {
        localStorage.setItem(ONBOARDING_SEEN_KEY, '1');
      } else {
        localStorage.removeItem(ONBOARDING_SEEN_KEY);
      }
    } catch {
      // Ignore storage access errors
    }
    setOpen(false);
  }, [dontShowAgain, setOpen]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
      } else if (e.key === 'ArrowRight') {
        setStepIdx((i) => Math.min(TUTORIAL_STEPS.length - 1, i + 1));
      } else if (e.key === 'ArrowLeft') {
        setStepIdx((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, handleClose]);

  if (!open) return null;

  const step = TUTORIAL_STEPS[stepIdx] ?? TUTORIAL_STEPS[0];
  const StepIcon = step.icon;
  const isLast = stepIdx === TUTORIAL_STEPS.length - 1;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-2.5 sm:p-4"
      onClick={handleClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="tutorial-modal-title"
        className="w-full max-w-3xl bg-[#1e2228] border border-neutral-700 rounded-xl shadow-2xl overflow-hidden text-neutral-200 flex flex-col max-h-[92dvh] sm:max-h-[88vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-neutral-800 bg-[#181c22]">
          <div className="flex items-center gap-2.5">
            <HelpCircle className="w-4 h-4 text-sky-400 shrink-0" />
            <div>
              <h2 id="tutorial-modal-title" className="text-sm font-semibold text-neutral-100">
                Ghid rapid Technic Studio 3D
              </h2>
              <p className="text-[11px] text-neutral-400">
                Pasul {stepIdx + 1} din {TUTORIAL_STEPS.length} • Când folosești fiecare unealtă
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="text-neutral-400 hover:text-neutral-100 p-1 rounded hover:bg-neutral-800 transition"
            title="Închide (Esc)"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Main Body: Step Sidebar + Step Content */}
        <div className="flex flex-1 min-h-0 flex-col sm:flex-row">
          {/* Step Sidebar */}
          <nav className="sm:w-56 shrink-0 bg-[#15181d] border-b sm:border-b-0 sm:border-r border-neutral-800 p-2 flex sm:flex-col gap-1 overflow-x-auto sm:overflow-y-auto">
            {TUTORIAL_STEPS.map((s, idx) => {
              const Icon = s.icon;
              const active = idx === stepIdx;
              return (
                <button
                  key={s.id}
                  ref={active ? (el) => el?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) : undefined}
                  type="button"
                  onClick={() => setStepIdx(idx)}
                  className={`flex items-center gap-2 px-2.5 py-2 rounded-lg text-left text-[11px] transition shrink-0 sm:shrink ${
                    active
                      ? 'bg-sky-600/20 border border-sky-500/40 text-sky-200 font-medium'
                      : 'border border-transparent text-neutral-400 hover:bg-neutral-800/70 hover:text-neutral-200'
                  }`}
                >
                  <span
                    className={`w-5 h-5 rounded-full flex items-center justify-center text-[10px] font-mono shrink-0 ${
                      active ? 'bg-sky-600 text-white' : 'bg-neutral-800 text-neutral-400'
                    }`}
                  >
                    {idx + 1}
                  </span>
                  <Icon className={`w-3.5 h-3.5 shrink-0 ${active ? s.accentClass : 'text-neutral-500'}`} />
                  <span className="truncate">{s.title}</span>
                </button>
              );
            })}
          </nav>

          {/* Content Area */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3.5">
            <div className="flex items-start gap-2.5">
              <div className="p-2 rounded-lg bg-[#15181d] border border-neutral-800 shrink-0">
                <StepIcon className={`w-5 h-5 ${step.accentClass}`} />
              </div>
              <div>
                <h3 className="text-sm font-semibold text-neutral-100">{step.title}</h3>
                <p className="text-xs text-neutral-400 mt-0.5">{step.subtitle}</p>
              </div>
            </div>

            <div className="rounded-lg bg-sky-950/25 border border-sky-700/40 px-3 py-2 text-[11px] text-sky-200 flex items-start gap-2">
              <Sparkles className="w-3.5 h-3.5 text-sky-400 shrink-0 mt-0.5" />
              <div>
                <span className="font-semibold text-sky-300">Când îl folosești: </span>
                {step.whenToUse}
              </div>
            </div>

            <ul className="space-y-2">
              {step.bullets.map((b, i) => (
                <li
                  key={i}
                  className="rounded-lg bg-[#15181d] border border-neutral-800/90 p-2.5 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-xs font-medium text-neutral-100">{b.label}</span>
                    {b.keys && b.keys.length > 0 && (
                      <div className="flex items-center gap-1 flex-wrap">
                        {b.keys.map((k) => (
                          <Kbd key={k}>{k}</Kbd>
                        ))}
                      </div>
                    )}
                  </div>
                  <p className="text-[11px] text-neutral-400 leading-relaxed">{b.detail}</p>
                </li>
              ))}
            </ul>

            {step.tip && (
              <div className="rounded-lg bg-amber-950/25 border border-amber-700/40 px-3 py-2 text-[11px] text-amber-200 leading-relaxed">
                <strong className="text-amber-300">Sfat: </strong>
                {step.tip}
              </div>
            )}

            {/* Quick comparison strip on final step */}
            {isLast && (
              <div className="rounded-lg bg-[#15181d] border border-neutral-800 p-3 space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-neutral-200">
                  <MousePointerClick className="w-3.5 h-3.5 text-sky-400" />
                  Rezumat: Ce metodă de îmbinare aleg?
                </div>
                <div className="grid sm:grid-cols-2 gap-1.5 text-[11px]">
                  <div className="p-2 rounded bg-[#1b1f26] border border-neutral-800/80">
                    <div className="font-medium text-emerald-300">Piesă nouă liberă</div>
                    <div className="text-neutral-400">
                      Click gaură verde + hover țintă + <Kbd>Tab</Kbd>/<Kbd>Q</Kbd>/<Kbd>E</Kbd>/<Kbd>F</Kbd> → Click
                    </div>
                  </div>
                  <div className="p-2 rounded bg-[#1b1f26] border border-neutral-800/80">
                    <div className="font-medium text-cyan-300">Piesă într-un mecanism</div>
                    <div className="text-neutral-400">
                      <Kbd>C</Kbd> (Conectare DOF) → Click Sursă A → Click Țintă B
                    </div>
                  </div>
                  <div className="p-2 rounded bg-[#1b1f26] border border-neutral-800/80">
                    <div className="font-medium text-amber-300">2–3 subansamble mari decalate</div>
                    <div className="text-neutral-400">
                      <Kbd>L</Kbd> pe zonă → <Kbd>C</Kbd> → tab Subansamble → Doar selecția
                    </div>
                  </div>
                  <div className="p-2 rounded bg-[#1b1f26] border border-neutral-800/80">
                    <div className="font-medium text-blue-300">Testare direcție / cutie / motor</div>
                    <div className="text-neutral-400">
                      Comută sus pe <strong>Preview</strong> și trage direct piesele mobile
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 px-4 py-2.5 border-t border-neutral-800 bg-[#181c22] flex-wrap">
          <label className="inline-flex items-center gap-2 text-[11px] text-neutral-400 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={dontShowAgain}
              onChange={(e) => setDontShowAgain(e.target.checked)}
              className="accent-sky-500 cursor-pointer"
            />
            Nu mai arăta automat la pornire
          </label>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={stepIdx === 0}
              onClick={() => setStepIdx((i) => Math.max(0, i - 1))}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-neutral-800 hover:bg-neutral-700 disabled:opacity-40 text-xs text-neutral-200 transition"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
              Înapoi
            </button>
            {isLast ? (
              <button
                type="button"
                onClick={handleClose}
                className="inline-flex items-center gap-1 px-3 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white transition"
              >
                Începe construcția
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setStepIdx((i) => Math.min(TUTORIAL_STEPS.length - 1, i + 1))}
                className="inline-flex items-center gap-1 px-3 py-1 rounded bg-sky-600 hover:bg-sky-500 text-xs font-semibold text-white transition"
              >
                Înainte
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
