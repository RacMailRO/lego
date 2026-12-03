export interface ChangelogEntry {
  version: string;
  date: string;
  branch: string;
  title: string;
  changes: string[];
}

export const APP_VERSION = '0.21.1';
export const GIT_BRANCH: string =
  typeof __GIT_BRANCH__ !== 'undefined' ? __GIT_BRANCH__ : 'feat/generalized-simulation';

export const CHANGELOG_ENTRIES: ChangelogEntry[] = [
  {
    version: '0.21.1',
    date: '2026-12-03',
    branch: 'feat/pdf-assisted-build',
    title: 'Export MPD compatibil Studio, știfturi în găuri de pin, pini în tuburile plăcilor, pistonul 4369',
    changes: [
      'Exportul MPD scrie pinii „Type 2” remodelați de LDraw (61332, 42924, 39888, 44874, 65304, 65487, 42135) cu numărul original, ca BrickLink Studio 2.0 să-i recunoască.',
      'Orice știft (plăci 1x1 rotunde, plăci, cărămizi) se prinde într-o gaură de pin, cu baza la marginea găurii.',
      'Plăcile și cărămizile de minim 2x2 primesc câte o gaură de pin în fiecare tub de dedesubt (ex. grila 30622 sub plăci 2x2).',
      'Tija pistonului 4369 intră în găurile de pin; pistonul în discul 4368 nu mai apare ca suprapunere.',
    ],
  },
  {
    version: '0.21.0',
    date: '2026-12-03',
    branch: 'feat/pdf-assisted-build',
    title: 'Panou dreapta cu taburi, cutia de viteze 42232 (tamburi, diferențial), elastice, mai puține suprapuneri false',
    changes: [
      'Panoul din dreapta are taburi (Piesă, Ierarhie, Mecanisme, Probleme), fiecare pe toată înălțimea; ierarhia se derulează la piesa selectată.',
      'Mecanismele se pot extinde ca grupuri virtuale: piesele de același tip pe un rând (ex. Axle 5 ×13), clic selectează; căutare în ansambluri și secțiunea Comenzi restrângibilă.',
      'Fit model rulează la finalul încărcării modelului, după ce dispare ecranul de încărcare.',
      'Tamburii de schimbare (7445, 7446, 4158) mută inelele de cuplare după profilul canelurii; carcasa diferențialului se rotește cu roata dințată; pinionii conici 14T/22T noi și roțile 4143/65413 sunt recunoscute corect.',
      'Elasticele lucrează ca arcuri, direcția 42232 (cu ansamblul roții) e detectată complet, pistoanele nu mai sunt blocate de pini, ambreiajele cutiei de viteze au conectori.',
      'Suprapunerile false pe 42232 scad de la 686 la 176 (piese rotunde care se rotesc pe loc, cleme, bare prin găuri, tamburi, furci de cuplare); dinții roților care se angrenează sunt aliniați automat la încărcare.',
    ],
  },
  {
    version: '0.20.0',
    date: '2026-12-03',
    branch: 'feat/pdf-assisted-build',
    title: 'Căutare în toate piesele LDraw, date oficiale LEGO (masă, Design ID, conectori), index de piese automat',
    changes: [
      'Căutarea din bara de piese și din fereastra de căutare găsește și piesele non-Technic (System, neoficiale, .dat puse manual): peste 25.000 de piese, încărcate la cerere.',
      'Piesele se pot căuta și după Design ID-ul LEGO (de exemplu 63325 găsește placa de colț 2420).',
      'Datele oficiale LEGO (394 de piese) dau masa reală și conectori pentru 118 piese pentru care LDraw nu are niciunul (de exemplu știfturile și locașurile plăcii de colț 2420); conectorii LDraw au în continuare prioritate.',
      'Indexul de piese se reface automat la pornire și când se adaugă fișiere .dat în public/ldraw (npm run index:parts); indexul Technic include acum și piesele neoficiale (1537 de piese).',
    ],
  },
  {
    version: '0.19.0',
    date: '2026-12-03',
    branch: 'feat/pdf-assisted-build',
    title: 'Export .mpd, învățare din pașii PDF salvați, sugestii de așezare la hover, închiderea îmbinărilor aproape aliniate',
    changes: [
      'Proiect → „Export LDraw .mpd”: modelul se salvează ca fișier LDraw cu câte un 0 STEP pe pas de construcție, culori LDraw și piesele personalizate (arcuri, furtunuri generate) incluse în fișier; se redeschide cu importul existent.',
      'Pașii PDF terminați învață recunoașterea pieselor: pozele confirmate devin exemple pentru potrivirea vizuală (top-1 de la 57% la 71% pe proiectele salvate).',
      'Sugestiile de așezare se antrenează și pe modelele construite efectiv din pașii salvați.',
      'Sugestiile de așezare arată doar marcaje numerotate; piesa fantomă apare numai la hover pe marcaj (sau pe butonul din panoul PDF) și dispare după ce piesa a fost așezată.',
      'Îmbinările aproape aliniate (sub 0,1 stud) se închid automat la reconstruirea din pașii PDF; butonul „Aliniază toți” din Probleme le închide pe toate. La 42233 roata dințată pivotează din nou roțile din spate.',
    ],
  },
  {
    version: '0.18.1',
    date: '2026-12-03',
    branch: 'feat/pdf-assisted-build',
    title: 'Pini cu frecare în simulare, piese puse manual recunoscute ca prinse, anvelope pe jante fără suprapuneri',
    changes: [
      'Un pin cu frecare legat în serie cu un ax liber pe aceeași axă rămâne fix: la 42233 Road Roller roata dințată rotește pinul-ax și pivotează roțile din spate, nu doar axul în gaură.',
      'Piesele mutate manual pe poziție (fără snap) nu mai apar „Neconectate” dacă stau efectiv în piesa parteneră; pașii PDF salvați includ și aceste îmbinări.',
      'Anvelopa pe jantă și cărămida pe știfturi nu mai apar ca suprapuneri: piesele ale căror puncte de snap compatibile coincid sunt considerate îmbinate.',
    ],
  },
  {
    version: '0.18.0',
    date: '2026-12-03',
    branch: 'feat/pdf-assisted-build',
    title: 'Piese neoficiale LDraw, snap pentru plăci/pante/pini Type 2, reconstruire model din pașii PDF',
    changes: [
      'Piesele care nu au încă variantă oficială se încarcă din biblioteca neoficială LDraw (public/ldraw/unofficial) în loc de un cub; piesele imprimate lipsă folosesc piesa simplă de bază.',
      'Snap știft–locaș pentru plăci, țigle și cărămizi: știfturile de sus și locașurile de dedesubt se potrivesc (placa 2x2, farul 1x1 rotund); vârful unui pin Technic primește și el un far.',
      'Locașurile de dedesubt se calculează din forma piesei: pante, pante curbe (și cu decupaj), panouri, cărămizi și plăci Technic.',
      'Pinii noi „Type 2” (61332, 42924, 39888) au puncte de snap ca pinii clasici; anvelopele se montează pe jante, iar barele intră cu capetele în locașuri.',
      'Pistonul cu știft 4369 nu mai primește o cupă de bilă falsă; `npm run audit:snap` listează piesele din seturi fără niciun punct de snap.',
      'PDF: pasul 11 din 30735 (cifre suprapuse în PDF) este detectat; inventarul arată câte piese mai sunt în set, iar piesele epuizate sunt gri și nu se mai pot adăuga.',
      'PDF: butonul „Reconstruiește” reface modelul din pașii terminați salvați și leagă fiecare piesă de pasul ei din manual.',
    ],
  },
  {
    version: '0.17.0',
    date: '2026-12-03',
    branch: 'feat/pdf-assisted-build',
    title: 'Mecanismele lui 8466 complete, fără săritură la antrenare, pași de construcție ca în manual',
    changes: [
      '8466 4x4 Off Roader: diferențialele vechi (6573) au sateliții, iar toate cele 4 roți sunt antrenate prin fuzete și cupele CV.',
      'Direcția lui 8466 merge de la volan prin cele două cardane, pinioane și cremalieră până la fuzetele din față; un cardan ușor dezaxat în model nu mai blochează lanțul.',
      'Cele 3 selectoare ale cutiei de viteze din 8466 sunt detectate (butucii lipsă din model se deduc din ax): în neutru motorul se învârte liber, cu treapta cuplată antrenează roțile.',
      'La antrenarea roților modelul nu mai „topăie” pe sol: contactul cu solul se calculează din punctul cel mai de jos real al piesei, nu din cutia ei rotită.',
      'Bara „Pași construcție” avansează pe pași întregi (marcaje STEP sau subansamble din fișierul LDraw), cu numele subansamblului și lista pieselor adăugate în pas; butonul „Pași / Piese” comută la avans câte o piesă.',
    ],
  },
  {
    version: '0.16.0',
    date: '2026-12-01',
    branch: 'feat/pdf-assisted-build',
    title: 'Actualizare automată a bibliotecii de piese LDraw',
    changes: [
      'La `npm run dev`, biblioteca LDraw se verifică cel mult o dată pe zi pe library.ldraw.org și actualizările lunare oficiale se aplică automat (fără internet, aplicația pornește oricum).',
      'Comandă manuală `npm run ldraw:sync` cu opțiunile --check, --dry-run și --rebuild-derived.',
      'După actualizare se regenerează lista de primitive, indexul pieselor Technic (piese noi și renumerotate) și conectorii.',
      'Fișierele suprascrise se păstrează în .ldraw-backup/ pentru revenire, iar scripts/data/ldraw-last-sync.txt listează fișierele de urcat pe server.',
      'Biblioteca a fost adusă la versiunea oficială 2026-11 (piese noi: 5794 Axle Pin Hard Snap, 7791 Axle 1 with Oval Panel).',
    ],
  },
  {
    version: '0.15.0',
    date: '2026-12-01',
    branch: 'feat/pdf-assisted-build',
    title: 'Furtunuri și cabluri editabile, piese lipsă reparate, ecran de încărcare și cache pentru miniaturi',
    changes: [
      'Furtunurile, axele flexibile și lanțurile din modelele LDCad devin „elemente flexibile”: se selectează dintr-un click, iar punctele de control se mută (Mută) sau își schimbă direcția (Rotește) direct în scenă; segmentele urmează curba.',
      'Inspectorul arată lungimea elementului flexibil (și cât s-a întins față de model) și are butoane „+ Punct”, „− Punct” și „Reset” la forma originală.',
      'Importul MPD păstrează geometria desenată direct în submodele: arcurile amortizoarelor, furtunurile striate și cablurile Power Functions nu mai lipsesc din modele.',
      'Submodelele referite cu spații diferite față de numele fișierului (ex. 8840 Model B) nu mai sunt pierdute la import.',
      'La pornire apare imediat un ecran de încărcare cu bară de progres și etape, în locul ecranului alb.',
      'Miniaturile modelelor se păstrează în IndexedDB (fără limita de ~5 MB a localStorage) și nu se mai regenerează la fiecare rulare; cele vechi sunt mutate automat.',
    ],
  },
  {
    version: '0.14.0',
    date: '2026-12-01',
    branch: 'feat/pdf-assisted-build',
    title: 'Editare pe telefon, meniul „Proiect” și procesarea în lot a manualelor Technic',
    changes: [
      'Pe telefon, în modul Editare: bară de unelte în stânga (Selectează, Mută, Rotește, Conectează, Măsoară, Undo / Redo) și buton pentru reafișarea pieselor ascunse.',
      'Pe telefon, la selecția unei piese apare jos o bară cu numele ei și acțiunile Rotire 90° pe Y / X / Z, Ansamblu, Încadrează, Duplică, Ascunde și Șterge — fără tastatură.',
      'Pe ecrane tactile săgețile gizmo-ului sunt mai mari, sertarele Bibliotecă / Inspector se închid glisând spre margine, iar câmpurile de text nu mai fac zoom pe iPhone.',
      'Pe desktop, acțiunile de proiect (nou, deschide, Modelele mele, salvează, salvează ca, istoric versiuni, import, export) sunt grupate în meniul „Proiect ▾”, cu indicator de modificări nesalvate.',
      'Ghidul rapid are pași noi: „Proiect: salvare, import & export” și „Pe telefon & tabletă” (deschis direct pe telefon); meniul ⋮ de pe telefon are și Istoric versiuni.',
      'Serviciul PDF: scriptul pdf_service/batch_technic.py procesează în lot un folder întreg de manuale Technic (ingest, inventar, analiză AI, reconstrucție); tab-ul PDF arată poza cutiei, numele modelului și progresul AI.',
      'run_pdf_service.bat oprește mai întâi o copie veche a serviciului care ține portul ocupat.',
    ],
  },
  {
    version: '0.13.2',
    date: '2026-12-01',
    branch: 'feat/pdf-assisted-build',
    title: 'Construire din PDF: mai multe poziții corecte printre sugestiile de plasare',
    changes: [
      'O cărămidă Technic apăsată pe stud-urile unei plăci nu mai e respinsă ca o coliziune: sugestiile recunosc prinderea pe stud-uri, ca simularea.',
      'Imaginea pasului reordonează primii 150 de candidați (în loc de 60); pe cele 6 modele de referință poziția corectă e printre sugestii în 92% din cazuri (față de 87%), pe primul loc cu imaginea în 67% (față de 64%), 1,64 click-uri pe piesă.',
      'Scriptul nou scripts/diagPlacement.spec.ts explică de ce lipsește fiecare poziție corectă (generată prea târziu, buget, coliziune, slot ocupat, negenerată).',
    ],
  },
  {
    version: '0.13.1',
    date: '2026-12-01',
    branch: 'feat/pdf-assisted-build',
    title: 'Serviciul PDF: comparație între modelele de recunoaștere a pieselor',
    changes: [
      'Scriptul nou pdf_service/compare_vlm.py compară modelele de recunoaștere (gemma4:12b, qwen3-vl:8b) pe pașii confirmați cu „Pas terminat”: pași cu lista de piese exactă, precizie, recall și secunde pe pas, fără să atingă proiectele reale.',
      'Rezultat pe 18 pași confirmați: gemma4:12b nimerește 16 pași (precizie 0,85, 5,2 s/pas), qwen3-vl:8b 11 pași (precizie 0,71, 62,5 s/pas, raționează înainte de răspuns); gemma rămâne modelul implicit.',
    ],
  },
  {
    version: '0.13.0',
    date: '2026-11-30',
    branch: 'feat/pdf-assisted-build',
    title: 'Construire din PDF: sugestii de plasare învățate, unghiul manualului ghicit automat și măsurarea preciziei',
    changes: [
      'Sugestiile de plasare sunt ordonate după 13 criterii (conexiuni, piesele adăugate recent, pasul curent, tipul îmbinării, cât de aproape e de ultima piesă etc.) cu ponderi învățate din 115 modele de referință; pe modelele de test, poziția corectă e pe primul loc în 22% din cazuri (față de 18%) și în 56% cu imaginea pasului.',
      'Nu mai trebuie să rotești modelul ca în manual: aplicația încearcă unghiurile obișnuite din instrucțiuni și îl alege pe cel care se potrivește cu poza; butonul „↻ Reordonează” folosește în continuare vederea ta. Se reordonează după imagine primele 60 de variante (în loc de 20).',
      'Serviciul PDF întoarce și conturul modelului fără piesele desenate separat („în zbor”), iar liniile separatoare nu mai intră în conturul modelului.',
      'Înregistrarea pasului păstrează acum variantele oferite și respinse, apăsările Tab/Esc, timpul până la acceptare și timpul pe pas, ca date de învățare și pentru măsurarea click-urilor pe piesă.',
      'Comenzi noi: npm run eval:placement (măsoară precizia pe modelele de referință, pas cu pas) și npm run train:placement (reînvață ponderile, inclusiv din pașii confirmați în aplicație).',
      'run.bat pornește și serviciul PDF într-o fereastră separată (NO_PDF=1 îl sare).',
    ],
  },
  {
    version: '0.12.0',
    date: '2026-11-30',
    branch: 'feat/pdf-assisted-build',
    title: 'Simulare: îmbinări pe studuri, diferențial, roți cu 4 nuci, direcție cu bile și așezare pe sol',
    changes: [
      'Cărămizile și plăcile Technic prinse pe studuri formează acum corpuri rigide, nu se mai rotesc fiecare pe pinul ei (8855 Combinație cu 8700).',
      'Diferențialul învârte ambele roți spate împreună: ca motoare se aleg rotirea carcasei și rotirea sateliților, nu fiecare roată separat (8081 Extreme Cruiser).',
      'Roțile galbene cu 4 nuci (32072) angrenează la 90°.',
      'Bielele de direcție 32005 sunt recunoscute ca bile; cremaliera cu bile alunecă în canalul ei, așa că direcția întoarce ambele fuzete.',
      'În Preview, modelul cade pe sol: când miști suspensia, caroseria se ridică sau se înclină și se sprijină pe roți, în loc să intre roata prin podea (42101 Buggy).',
      'Pe telecomandă apare un buton Play/Pauză pentru mecanismele fără opritoare, care le rotește continuu.',
    ],
  },
  {
    version: '0.11.0',
    date: '2026-11-30',
    branch: 'feat/pdf-assisted-build',
    title: 'Construire din PDF: ordonarea sugestiilor după imaginea pasului (M3)',
    changes: [
      'Serviciul PDF întoarce pentru fiecare pas unde sunt desenate piesele noi (contururile verzi/roșii) față de model, fără AI și fără să includă numărul pasului, ramele sau panourile de subansamblu (GET /projects/{id}/steps/{key}/layout).',
      'Sugestiile de plasare primesc un bonus când, din vederea 3D curentă, poziția lor față de model se potrivește cu piesa conturată în imagine (src/pdf/imageRanking.ts); sunt marcate cu 🖼.',
      'Buton „↻ Reordonează după vederea curentă”: rotești modelul ca în manual și sugestiile se reordonează.',
      'Înregistrarea pasului notează dacă ordonarea a folosit imaginea (image_ranked), ca să putem compara precizia cu și fără.',
    ],
  },
  {
    version: '0.10.0',
    date: '2026-11-29',
    branch: 'feat/pdf-assisted-build',
    title: 'Construire din PDF: sugestii de plasare (M2) cu fantome în scenă',
    changes: [
      'Pentru fiecare piesă adăugată dintr-un pas, aplicația caută pozițiile posibile pe model (fiecare pereche de conectori × 4 rotiri, plus întoarcere la găurile pass-through), păstrează doar pozițiile cu conexiune reală, fără coliziuni și fără loc deja ocupat, și le ordonează după numărul de conexiuni și piesele pasului curent/anterior (src/pdf/placementSuggestions.ts).',
      'Top 5 apar ca fantome numerotate în scenă (verde = selectată); tastele 1–5 plasează, Tab schimbă, Enter acceptă, Esc ascunde. Buton nou „Sugerează plasarea piesei selectate” în tabul PDF.',
      'Logica de conexiuni/coliziuni pentru candidați a fost mutată în src/simulation/candidateMates.ts și e folosită atât în aplicație, cât și de scripts/cadServer.ts.',
      'Înregistrarea pasului conține acum suggestion_log (câte sugestii au fost oferite și a câta a fost acceptată), pentru măsurarea preciziei top-1/top-3.',
      'Punctele de jumătate de stud apar acum și pe pini și găuri (liftarm-uri subțiri, pini 1/2), nu doar pe axe; piese în afara inventarului setului pot fi atribuite unui pas din biblioteca completă.',
    ],
  },
  {
    version: '0.9.0',
    date: '2026-11-29',
    branch: 'feat/pdf-assisted-build',
    title: 'Tab PDF în bara din stânga, înregistrare pentru învățare, rotire relativă la vedere și puncte de 1/2 stud',
    changes: [
      'Construirea din PDF este un tab („PDF”) în bara din stânga, cu poze pentru piesele pasului, grilă cu poze pentru inventarul setului, buton „Adaugă toate piesele pasului” și ștergerea sugestiilor AI greșite.',
      'Fiecare „Pas terminat” salvează local un exemplu de învățare: imaginea pasului, modelul dinainte, piesele adăugate cu poziția exactă, conexiunile, camera și sugestiile respinse (pdf_service/workspace/.../training/step_records.jsonl).',
      'Unealta Rotire: axe fixe ale lumii, tragere sus-jos / stânga-dreapta în jurul axei care are sens din unghiul de vedere, săgeți de 90°; axa îmbinării se folosește doar când se aliniază cu direcția tragerii.',
      'Corectat hover-ul: conturul piesei selectate nu mai „prinde” mouse-ul la 1 stud distanță; piesa de sub mouse își arată toate punctele de conexiune (cele incompatibile în gri).',
      'Puncte de snap la jumătate de stud pe axe, oferite doar pieselor subțiri (bucșe 1/2), ca să poți pune două bucșe 1/2 pe același ax.',
    ],
  },
  {
    version: '0.8.0',
    date: '2026-11-29',
    branch: 'feat/pdf-assisted-build',
    title: 'Construire asistată din manual PDF (M1)',
    changes: [
      'Serviciu local pdf_service (FastAPI, port 4790) care citește manualul PDF, detectează pașii, aduce inventarul setului de pe Rebrickable și identifică piesele fiecărui pas cu un model AI local (Ollama).',
      'Panou de construire pas cu pas: imaginea pasului, lista pieselor pasului, adăugare în scenă cu culoarea LDraw corectă, „Pas terminat”.',
      'Export LDraw .mpd cu câte un 0 STEP pentru fiecare pas din PDF (src/pdf/mpdExport.ts), testat dus-întors cu importatorul existent.',
      'Plan și analiză: docs/PDF_ASSISTED_BUILD.md.',
    ],
  },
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
