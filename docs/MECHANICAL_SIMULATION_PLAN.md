# Plan: Simulare mecanică realistă — descoperirea automată a conexiunilor și a gradelor de libertate

Data: 2026-11-14 · Stare: etapele 0–3 implementate (vezi secțiunile 8–10); etapele 4–6 neîncepute

## 1. Obiectiv

Aplicația trebuie să afle **singură, din geometrie**, cum sunt legate piesele și ce se poate mișca, fără reguli scrise pentru un model anume:

1. **Conexiuni**: ce conector al piesei A intră în ce conector al piesei B și ce tip de articulație rezultă.
2. **Grade de libertate (DOF)**: câte mișcări independente are ansamblul, ce piese participă la fiecare și cu ce raport.
3. **Mișcare**: când utilizatorul acționează un DOF, toate piesele legate se mișcă corect, inclusiv în lanțuri închise (trapez de direcție, suspensie, patrulater), cu limite date de coliziunile reale.

## 2. Ce există acum și de ce nu ajunge

Analiza se face în `src/simulation/mechanismGraph.ts` (`analyzeMechanisms`), iar mișcarea în `src/simulation/kinematicSolver.ts`. Abordarea este euristică:

| Problemă | Unde | Efect |
|---|---|---|
| Modelele importate nu au nicio conexiune (`connections: []`) | `src/ldraw/mpdImporter.ts:230` | Graful de conexiuni e gol pentru orice `.mpd` |
| Piesele LDraw primesc un singur conector fictiv `center-0` în centrul piesei | `src/parts/library.ts:268` | Snap-ul și pivotul nu cunosc găurile reale |
| Rolul piesei se deduce din regex pe ID/nume | `mechanismGraph.ts:73` | Piese necunoscute devin `static`; unele ID-uri sunt greșite: `40490` este „Technic Beam 9” (tratat drept cremalieră), `65489` este „Cross Block 1 x 3” (tratat drept butuc) |
| Axa de rotație = dimensiunea cea mai mică/mare a bounding box-ului | `mechanismGraph.ts:160` | Greșit pentru piese în L, conectori, panouri |
| Angrenare = distanța dintre centre comparată cu raze din bounding box, fără verificarea axelor | `mechanismGraph.ts:221` | Angrenări false; semnul raportului mereu negativ (greșit la conice) |
| Număr de dinți din tabel de ID-uri, implicit 16 | `mechanismGraph.ts:59` | Rapoarte greșite la piese nelistate |
| Direcția e codată pentru un singur model: roata HOG = cel mai sus angrenaj, roți față = `minZ`, raport `0.35`, limite `±0.52 rad` | `mechanismGraph.ts:406` | Nu funcționează pe alt model |
| Articulație = „exact un pin în apropiere” | `mechanismGraph.ts:554` | Nu vede lanțuri închise, nici piese ținute de 2 pini coliniari |
| Tot ce nu e recunoscut este „ancorat” | `mechanismGraph.ts:584` | Nu există noțiunea de bază (șasiu) aleasă explicit |
| Coliziuni = cutii aliniate la axe micșorate la 72%, fără rotație | `mechanismGraph.ts:601` | Limite de mișcare nerealiste |

Concluzie: clasificarea pe nume trebuie înlocuită cu un lanț **geometrie → conectori → îmbinări → constrângeri → rang numeric**.

## 3. Ce am măsurat pe biblioteca LDraw locală

Piesele LDraw sunt construite din primitive standard (`public/ldraw/p/`), iar o mare parte din acestea sunt chiar conectorii fizici. Am parcurs recursiv fișierele și am numărat:

- **1.033 din 1.310** piese din `technicPartsIndex.json` (79%) conțin cel puțin o primitivă de conector.
- Cele 277 fără conectori sunt în majoritate piese flexibile sau nemecanice: tuburi pneumatice (70), furtunuri Flex (36), figurine (28), furtunuri riflate (21). Relevante mecanic și neacoperite: amortizoare (15), cardane (3), motoare (3), zale de lanț/șenilă, bielete de direcție (2).
- Modelul demo `42122-1.mpd`: 83 din 94 de tipuri de piese au conectori, adică 638 din 667 de instanțe de piese (restul de 177 de referințe sunt primitiva `4-4cyli` folosită direct).
- Neacoperite în model: piesele neoficiale încorporate în `.mpd` (jante `42135`, butuci `65487`, anvelope `70695`, `44874`), centrul de cardan `62519`, arcul `22977`, mosorul `61510`.

Familiile de primitive găsite (număr de piese care le conțin): `axlehol*` 574, `npeghol*` 415, `peghole` 364, `connhole` 343, `stud*` 272, `beamhole` 94, `axleend*` 83, `bush*` 38, `connect*` ~50, `confric*` ~23, `tooth*` ~60, `steerend` 7.

Excepții observate, care impun un mecanism de rezervă:

- `3648b` (roată 24T): are 24 × `tooth24`, dar alezajul nu e o primitivă standard.
- `6589` (conică 12T): are alezajele, dar dinții nu sunt primitive. Numărul de dinți se ia din descriere („Gear 12 Tooth”).
- `4716` (melc): doar alezaje; pasul trebuie adnotat.
- `99009`/`99010` (turntable): articulația dintre cele două jumătăți nu apare ca primitivă.

## 4. Soluția propusă

Cinci straturi, fiecare cu intrare și ieșire clare:

```
fișiere LDraw ──▶ [A] Conectori per piesă ──▶ [B] Îmbinări în scenă ──▶ [C] Corpuri rigide + articulații
                                                                              │
              [E] Coliziuni și limite ◀── [D] Rezolvitor de constrângeri (DOF + poziții) ◀┘
```

### 4.A. Extragerea conectorilor din primitivele LDraw

Un parser parcurge recursiv fișierul piesei, cumulează matricile de transformare și, la fiecare primitivă cunoscută, emite un conector în reperul piesei.

| Primitive | Conector | Informație extrasă |
|---|---|---|
| `peghole`, `npeghol*`, `beamhole`, `connhole`, `connhol2/3` | `pin_hole` | axă, centru, lungime (din scara pe axa primitivei) |
| `axlehole`, `axlehol*`, `axl2hol*`, `axl3hol*`, `daxlehole` | `axle_bore` | axă, lungime, orientarea crucii |
| `connect*`, `confric*`, `wpin*` | `pin_male` | axă, lungime, **frecare** (`confric*` = cu frecare, `connect*` = fără), guler |
| `axle`, `axles`, `axleend*`, `daxle` | `axle_shaft` | axă, lungime, opritor (`axleend`) |
| `tooth*`, `toothb*`, `toothr/l` | `gear` | număr dinți (numărul de instanțe pe cerc), tip (drept/conic/cremalieră), axă |
| `joint8ball`, `steerend`, `joint8socket*` | `ball_stud` / `ball_socket` | centru |
| `stud*` | `stud` / `anti_stud` | axă, centru |
| `bush*` | `axle_bore` + opritor | axă |

Reguli:

- Conectorii coliniari și adiacenți se unesc într-un singur segment (o gaură prin 2 pereți = un `pin_hole` de lungime 1M).
- Rezultatul se salvează în reperul LDraw al piesei, convertit în unități Studio (`× 0.05`, Y inversat). La folosire se scade `getLDrawCenterOffset`, pentru că geometria e recentrată pe bounding box în `ldrawLoader.ts`. Variantele `__mirror_x` primesc conectorii oglindiți.
- Metadatele semantice vin din antetul LDraw (prima linie și `!KEYWORDS`): „Gear 24 Tooth”, „Friction”, „Universal Joint”. Acestea înlocuiesc regex-urile pe ID.

Mecanisme de rezervă, în ordine:

1. **Recunoaștere geometrică**: pe mesh-ul triangulat se caută suprafețe cilindrice de rază 0,3M (gaură de pin/alezaj) și profile în cruce. Acoperă piesele neoficiale încorporate în `.mpd` și alezajele modelate manual.
2. **Fișier de corecții** `src/ldraw/connectorOverrides.json`, întreținut manual pentru piesele compuse sau speciale (~30): turntable, cardan, diferențial, amortizoare, actuatoare liniare, melc, motoare.
3. Piesele rămase fără conectori sunt raportate explicit în interfață („piesă fără conectori cunoscuți”), nu ancorate în tăcere.

Schema propusă:

```ts
interface Connector {
  id: string;
  kind: 'pin_hole' | 'axle_bore' | 'pin_male' | 'axle_shaft' | 'ball_stud' | 'ball_socket'
      | 'stud' | 'anti_stud' | 'gear';
  origin: Vec3;        // centrul segmentului, reper piesă
  axis: Vec3;          // versor
  length: number;      // în M; 0 pentru sferice
  friction?: boolean;  // pin cu frecare
  stops?: { neg: boolean; pos: boolean };          // guler / capăt închis
  gear?: { teeth: number; type: 'spur' | 'bevel' | 'double_bevel' | 'worm' | 'rack';
           pitchRadius: number };                  // drept: teeth / 16 (în M)
  source: 'primitive' | 'geometry' | 'override';
}
```

Extragerea rulează ca script Node (`scripts/extractConnectors.ts`) care produce `src/ldraw/connectors.json` pentru cele 1.310 piese. Același modul rulează și în browser, la cerere, pentru piese necunoscute sau încorporate în `.mpd`.

### 4.B. Detectarea îmbinărilor în scenă

Pentru fiecare pereche de conectori compatibili aflați aproape (grilă spațială cu celula de 1M):

- **Coaxialitate**: unghi între axe sub ~2°, distanță între drepte sub ~0,05M.
- **Suprapunere axială**: intervalele celor două segmente se suprapun pe cel puțin ~0,2M.
- Pentru sferice: centre coincidente. Pentru angrenaje: vezi mai jos.

Tipul articulației rezultă din perechea de conectori, nu din numele piesei:

| Pereche | Articulație | DOF relative | Observații |
|---|---|---|---|
| `pin_male` în `pin_hole` | rotație | 1 | cu frecare dacă `friction`; alunecarea e blocată de guler |
| `axle_shaft` în `pin_hole` | cilindrică | 2 (rotație + alunecare) | alunecarea e oprită de bucșe/piese vecine |
| `axle_shaft` în `axle_bore` | prismatică | 1 (alunecare) | se stochează ca prismatică; analiza DOF (etapa 3) o tratează implicit ca **fixă** (ține prin frecare), cu avertisment dacă nu există opritor |
| `pin_male` în `axle_bore` | rotație | 1 | un pin rotund se învârte liber într-o gaură în cruce |
| `ball_stud` în `ball_socket` | sferică | 3 | |
| `stud` în `anti_stud` | fixă | 0 | |

**Angrenaje** (legătură, nu contact fizic):

- Drepte: axe paralele, distanța dintre axe = `r1 + r2` (`r = dinți / 16` M), planele dinților suprapuse. Exemplu: 8T cu 24T la exact 2M.
- Conice: axe perpendiculare care se intersectează, cu razele potrivite geometriei standard.
- Cremalieră: axa pinionului perpendiculară pe direcția cremalierei, la distanța `r`.
- Melc: axe perpendiculare neintersectate; raport `1 : dinți`.

Importatorul `.mpd` va rula acest pas și va popula `scene.connections`, care azi rămâne gol. Tipul `Connection` din `src/core/types.ts` se extinde cu poziția de-a lungul axei și tipul articulației.

### 4.C. Corpuri rigide

Piesele între care îmbinările elimină toate cele 6 DOF relative formează un singur corp. Exemple: două grinzi unite prin 2 pini paraleli; un ax cu toate roțile și bucșele de pe el.

Nu se folosesc reguli de tipul „2 pini = rigid”. Rigiditatea rezultă din rangul constrângerilor (4.D): se stivuiesc constrângerile tuturor îmbinărilor dintre două piese și, dacă rangul este 6, piesele se sudează. Cazurile pe care perechile nu le văd (trei grinzi în triunghi, fiecare cu câte un pin) sunt prinse de analiza globală: corpurile care nu au mișcare relativă în niciun mod se unesc după aceea.

**Baza** (șasiul) este cel mai mare corp rigid, cu posibilitatea ca utilizatorul să aleagă altul din Inspector (`mechanical.fixed` există deja în `PartInstance`).

### 4.D. Grade de libertate prin rang numeric, apoi mișcare prin rezolvarea constrângerilor

**Analiza de mobilitate.** Fiecare corp are 6 necunoscute de viteză (liniară `v`, unghiulară `ω`). Fiecare articulație adaugă rânduri în matricea Jacobiană `J`:

- rotație în punctul `p`, axa `a`: 3 rânduri (viteza relativă în `p` este zero) + 2 rânduri (viteza unghiulară relativă perpendiculară pe `a` este zero);
- cilindrică: 4 rânduri; prismatică: 5; sferică: 3; fixă: 6;
- angrenaj: 1 rând, scris în punctul de contact `p` de pe cercurile de divizare, cu tangenta `t`: `(v_A(p) − v_B(p)) · t = 0`.

Formularea angrenajului pe viteza punctului de contact este generală: acoperă roți drepte, conice, cremalieră, iar **diferențialul și trenurile planetare rezultă fără cod special**, pentru că sateliții sunt corpuri obișnuite montate pe carcasa care se rotește.

Cu baza fixată, **DOF = dimensiunea nucleului lui `J`** (prin SVD sau QR cu pivotare). Avantaje față de formula Grübler:

- constrângerile redundante, omniprezente la LEGO (mai mulți pini paraleli), nu mai dau rezultate negative false;
- lanțurile închise sunt tratate corect;
- vectorii nucleului sunt chiar **modurile de mișcare**: pentru fiecare corp dau axa, pivotul și raportul față de piesa acționată.

Mecanismele independente = componentele conexe ale grafului de articulații după eliminarea bazei și a corpurilor imobile; DOF-ul fiecăruia = rangul nucleului restrâns la componenta respectivă.

**DOF pasive.** Un pin fără frecare sau un ax liber se poate roti în jurul propriei axe fără să miște nimic altceva. Aceste moduri sunt reale, dar neinteresante: se detectează (un singur corp cu simetrie de rotație, mișcare doar în jurul axei proprii) și se ascund din Harta Mecanisme.

**Mișcarea.** Vitezele din nucleu sunt valabile doar instantaneu. Pentru poziții exacte la unghiuri mari:

1. utilizatorul impune valoarea unui DOF (unghiul piesei acționate) ca o constrângere în plus;
2. se rezolvă `C(q) = 0` (toate constrângerile de poziție) prin Gauss–Newton amortizat, pornind din poziția cadrului anterior;
3. dacă nu converge, s-a atins o limită cinematică (lanț întins la maximum) și mișcarea se oprește acolo.

Angrenajele se impun la nivel de poziție prin unghiuri relative (`θ_B = −θ_A · T_A / T_B` față de suportul lor).

**Dimensiune.** Un model de ~800 de piese se reduce la zeci până la ~200 de corpuri după sudare (estimare, de confirmat în etapa 3). Analiza se face pe fiecare componentă conexă separat și rulează într-un Web Worker; se recalculează doar la schimbarea scenei, nu la fiecare cadru.

**Joc mecanic.** Pragul pentru valorile singulare trebuie calibrat: LEGO are joc real, iar modelele LDraw au abateri de poziție. Se raportează separat „DOF sigure” și „DOF la limită” (valoare singulară mică, dar nenulă), de exemplu structuri aproape rigide care în realitate se mișcă puțin.

### 4.E. Coliziuni reale și limite de mișcare

- Fază largă: cutii orientate per corp. Fază fină: triunghi–triunghi pe BVH (`three-mesh-bvh`, dependență nouă) pe geometria LDraw reală.
- Se ignoră doar zona îmbinării declarate (cilindru de ~0,4M în jurul segmentului comun), nu întreaga pereche de piese. Astfel o grindă pe un pin se oprește corect când lovește grinda vecină.
- Pentru fiecare DOF se baleiază intervalul și se memorează **limitele `[min, max]`** la prima coliziune sau la blocajul cinematic. Acestea înlocuiesc valorile fixe `±0.52 rad`.
- Avertismente de construcție: ax care poate aluneca afară (fără opritor), angrenaje la distanță greșită, îmbinări forțate (conectori aproape, dar nu coaxiali).

### 4.F. Dinamică (opțional, după A–E)

Pentru gravitație, suspensie pe arcuri, rulare pe sol și motoare: Rapier3D (prevăzut deja în comentariul din `simulationInterface.ts`).

- Corpuri = corpurile rigide din 4.C, cu coliziune compusă din învelitori convexe per piesă; roțile ca cilindri.
- Masă și inerție din volumul mesh-ului × densitatea ABS (~1,05 g/cm³), în loc de `massGrams: 0.5` fix.
- Articulațiile din 4.B se traduc în articulații Rapier; pinii cu frecare = articulație de rotație cu motor de viteză zero și cuplu maxim limitat; amortizoarele = prismatică cu arc.
- **Risc de verificat**: din câte știu, Rapier nu are o constrângere nativă de angrenaj. Variante: trenurile de angrenaje rămân rezolvate de stratul cinematic și se impun ca ținte de motor, sau se folosesc articulații multibody. De decis printr-un prototip înainte de a porni faza.

Stratul cinematic (4.D) rămâne sursa de adevăr pentru Harta Mecanisme și pentru verificarea DOF din API-ul LLM; dinamica este un mod de vizualizare în plus.

## 5. Etape de implementare

| Etapă | Livrabil | Fișiere | Criteriu de acceptare |
|---|---|---|---|
| **0. Teste** ✅ | `vitest` + scene mici de referință | `package.json`, `src/simulation/__fixtures__/` | Testele rulează local; scenele de la pct. 6 sunt definite |
| **1. Conectori** ✅ | Parser de primitive + `connectors.json` + corecții manuale | `scripts/extractConnectors.ts`, `src/ldraw/connectorExtractor.ts`, `src/ldraw/connectorOverrides.json`, `src/parts/library.ts` | ≥ 79% din index acoperit automat; grinda `32524` are 7 găuri la pas de 1M; `2780` are 2 capete cu frecare; conectorii se suprapun vizual peste găuri într-un overlay de depanare |
| **2. Îmbinări** ✅ | Detector de îmbinări; importul populează `connections` | `src/simulation/mateDetector.ts`, `src/ldraw/mpdImporter.ts`, `src/core/types.ts` | Pe `42122-1.mpd`: sub 5% piese fără nicio îmbinare, listate explicit |
| **3. DOF** ✅ | Jacobian, rang, corpuri rigide, moduri; înlocuiește `analyzeMechanisms` păstrând tipul `MechanismAnalysis` | `src/simulation/constraints.ts`, `src/simulation/mobility.ts`, `src/simulation/linalg.ts` | Toate scenele de referință dau DOF-ul așteptat; nicio regex pe ID de piesă în analiză |
| **4. Mișcare** | Rezolvitor de poziții pentru lanțuri închise; înlocuiește `createAssemblyDrivePlan` | `src/simulation/positionSolver.ts`, `kinematicSolver.ts`, Web Worker | Patrulaterul și direcția cu cremalieră se mișcă fără desprinderi (reziduu sub 0,01M) |
| **5. Limite** | Coliziuni BVH, limite automate, avertismente | `src/simulation/collision.ts`, `MechanismMapPanel.tsx` | Limitele direcției rezultă din coliziune, nu din constante |
| **6. Dinamică** | Prototip Rapier, apoi integrare | `src/simulation/dynamics/` | Modelul stă pe roți sub gravitație; decizia pentru angrenaje e documentată |

Etapele 1–3 dau deja răspunsul la cerința principală (conexiuni și DOF descoperite automat). Etapa 1 este totodată „Faza 1: PartPortRegistry” din `LLM_CAD_API_PLAN.md`, iar etapa 3 este `check_dof` din același plan.

Stratul vechi rămâne activ până când etapa 3 trece testele; comutarea se face printr-un flag, ca să se poată compara cele două rezultate pe același model.

## 6. Scene de referință pentru teste

| Scenă | Rezultat așteptat |
|---|---|
| 2 grinzi, 1 pin | 1 DOF (rotație în jurul pinului) |
| 2 grinzi, 2 pini paraleli | 0 DOF, un singur corp |
| 2 grinzi, 2 pini coliniari (prin conector) | 1 DOF |
| 3 grinzi în triunghi, câte 1 pin | 0 DOF |
| Patrulater articulat (4 grinzi, 4 pini) | 1 DOF, lanț închis |
| Ax prin 2 grinzi + roată 8T + bucșe | 1 DOF; fără bucșe: avertisment de alunecare |
| 8T cu 24T la 2M | 1 DOF, raport −1/3 |
| 8T cu 24T la 2,5M | 2 DOF independente + avertisment „nu angrenează” |
| Pereche conică 12T/20T | 1 DOF, raport 12/20, axe la 90° |
| Pinion + cremalieră | 1 DOF, translație = `r · θ` |
| Diferențial cu 3 conice | 2 DOF; carcasă blocată ⇒ roțile se rotesc în sens opus |
| Pin fără frecare singur într-o gaură | 1 DOF pasiv, ascuns |
| `42122-1.mpd` | Funcțiile setului (direcție, articulația punților, uși, capotă) apar ca mecanisme separate; lista exactă se confirmă manual pe model înainte de a deveni test |

## 7. Riscuri și decizii deschise

1. **Calibrarea toleranțelor** (coaxialitate, prag de rang): se stabilește pe modele reale; prea strâns = îmbinări ratate, prea larg = îmbinări false.
2. **Piese neacoperite**: recunoașterea geometrică a găurilor e partea cu cea mai mare incertitudine; fișierul de corecții este plasa de siguranță.
3. **Ax în alezaj în cruce tratat ca fix**: corect în practică, dar ascunde alunecarea axială; rămâne un comutator pentru analiză strictă.
4. **Piese flexibile** (furtunuri, elastice, șenile, lanțuri): în afara acestui plan; se tratează ca decor fără constrângeri.
5. **Performanță SVD** în browser pe modele foarte mari: se rezolvă prin descompunere pe componente și, la nevoie, QR rar.
6. **Angrenaje în Rapier**: vezi 4.F.

## 8. Stare implementare: etapele 0–1 (2026-11-14)

### Ce există

| Fișier | Rol |
|---|---|
| `src/ldraw/connectorExtractor.ts` | Extractorul: parcurge recursiv fișierele LDraw și produce conectorii unei piese. Fără dependențe, rulează în Node și în browser |
| `scripts/extractConnectors.ts` | Generează `src/ldraw/connectors.json` pentru toate piesele din index (`npm run extract:connectors`; cu un ID ca argument afișează doar piesa respectivă) |
| `src/ldraw/connectors.json` | Datele generate: 1.032 piese, 840 kB, o piesă pe rând |
| `src/ldraw/connectorRegistry.ts` | Acces la rulare: conectori în reperul geometriei centrate, variante oglindite, extragere la cerere pentru piese din afara indexului sau încorporate în `.mpd` |
| `src/components/viewport/ConnectorOverlay.tsx` | Overlay de depanare: butonul „Conectori” din bara de sus desenează conectorii pieselor selectate |
| `src/ldraw/connectorExtractor.test.ts` | 14 teste (`npm test`): 8 pe piese sintetice, 6 pe biblioteca LDraw locală (sărite dacă `public/ldraw` lipsește) |

Integrare în codul existent:

- `snapEngine.getWorldConnectionPoints` folosește conectorii reali pentru piesele LDraw (prin `resolveConnectionPoints`); punctul fictiv `center-0` rămâne doar pentru piesele fără conectori cunoscuți. Conexiunile salvate anterior care trimit la `center-0` vor fi eliminate de `pruneBrokenConnections`.
- `importMPDToProject` extrage la import conectorii pieselor care nu sunt în `connectors.json`.

### Rezultate măsurate

- Index: **1.032 din 1.310** piese au conectori (78,8%). Total: 4.215 găuri de pin, 739 alezaje, 141 arbori, 136 capete de pin, 69 roți dințate, 49 bile, 15 cupe, 1.776 știfturi.
- Model `42122-1.mpd`, verificare cap-coadă în aplicație: **523 din 531** capete de pin (98,5%) și **154 din 158** arbori (97,5%) stau coaxial într-o gaură a altei piese. Asta confirmă că reperele (decalaj de centrare, oglindire, inversarea axelor) sunt corecte.
- 642 din 667 de piese reale au cel puțin o îmbinare pin/ax detectabilă. Fără conectori: anvelopele `70695`, plăcile `3069b`/`6636`, arcul `22977`, cardanul `62519`, mosorul `61510`, `15535`.
- Importul nu mai produce nicio cerere 404.

### Abateri față de secțiunea 4.A

1. **`npeghol*` nu sunt găuri.** Sunt umplutura dintre două găuri vecine, deci nu au axa pe gaură. Găurile vin din `peghole` (capete, împerecheate față în față), `beamhole`, `connhole` și din cilindrii inversați de rază 6 LDU.
2. **Gaură sau arbore se decide prin inversarea BFC.** `axlehol8` („Axle Perimeter”) este arbore când e desenat normal și alezaj când e precedat de `BFC INVERTNEXT`. Variantele `axl2hol8`/`axl3hol8`/`axl5hol8` sunt mereu alezaje.
3. **Recunoașterea geometrică** acoperă deocamdată doar cilindrii inversați de rază 6 LDU (găuri rotunde) și sferele de rază 8 LDU (bile). Profilele în cruce modelate din poligoane brute nu sunt recunoscute.
4. **Roți dințate fără alezaj detectat** (butuc din poligoane brute, ex. `3648b`): alezajul se presupune pe axa roții, marcat `source: "description"`.
5. **Știfturile (`stud`)** sunt extrase, dar locașurile lor de pe fața inferioară nu; îmbinările știft–locaș rămân pentru mai târziu.
6. **`connectorOverrides.json` nu există încă.** Piesele compuse (turntable, cardan, diferențial, amortizoare) nu au articulațiile interne descrise; e primul lucru de făcut în etapa 2.

### Limitări cunoscute

- Orientarea crucii la axe și alezaje nu e păstrată (contează doar pentru unghiul de montaj, nu pentru DOF).
- `connectors.json` este importat static în pachetul aplicației (840 kB necomprimat).
- Importatorul tratează 177 de referințe directe la primitiva `4-4cyli` din `42122-1.mpd` drept piese; e o problemă existentă a importului, nu a extractorului.
- `npm run build` eșuează din cauza unor erori TypeScript existente în `partGeometry.ts`, `ldrawLoader.ts` și `mechanismGraph.ts`; fișierele noi nu adaugă erori.

## 9. Stare implementare: etapa 2 (2026-11-14)

### Ce există

| Fișier | Rol |
|---|---|
| `src/simulation/mateDetector.ts` | Detectorul: primește piese cu poziție, rotație și conectori și întoarce îmbinările. Modul pur, fără three.js sau store |
| `src/simulation/sceneMates.ts` | Legătura cu scena: adună conectorii pieselor, rulează detectorul, transformă îmbinările în `Connection` și le revalidează după mutări |
| `src/ldraw/connectorOverrides.json` | Conectori scriși de mână pentru piese ale căror articulații nu sunt primitive. Deocamdată: cardanul 3L (`62519` centru, `62520` furcă) |
| `src/simulation/mateDetector.test.ts` | 16 teste: pini, axe, bile, rotații, roți drepte, conice la 90°, cremalieră, melc |

Integrare:

- `Connection` (`src/core/types.ts`) are câmpuri opționale `joint`, `connectorAId`, `connectorBId`, `friction`, `gear`. Conexiunile făcute manual cu snap nu le au.
- `importMPDToProject` populează `scene.connections` cu îmbinările detectate.
- `pruneBrokenConnections` validează îmbinările detectate pe conectori (coaxialitate + suprapunere), nu pe coincidența a două puncte, pentru că un ax poate sta oriunde de-a lungul unei găuri.
- `analyzeMechanisms` (analiza veche) ignoră îmbinările detectate, ca să se comporte la fel ca înainte până la înlocuirea ei în etapa 3.

### Toleranțe folosite (`MATE_TOLERANCE`)

Unghi între axe sub 2°, distanță între axe sub 0,05M, lungime angajată minimă 0,2M, bilă–cupă sub 0,1M, eroare de distanță la angrenaje sub 0,08M (între 0,08M și 0,3M se emite avertisment „aproape angrenează”).

Angrenajele se detectează în patru configurații: paralele (`r = dinți/16`), conice la 90° (rază efectivă `(dinți − 4)/16`: 12T → 0,5M, 20T → 1M), melc (rază 0,5M) și pinion–cremalieră. Fiecare îmbinare de angrenaj păstrează punctul de contact de pe cercurile de divizare, din care etapa 3 scrie constrângerea.

### Rezultate pe `42122-1.mpd`

- **863 de îmbinări** detectate în 11 ms: 548 de rotație (pin în gaură), 257 prismatice (ax în alezaj în cruce), 58 cilindrice (ax în gaură rotundă). Revalidarea tuturor durează ~1 ms.
- Cardanul este legat corect: centrul are câte două îmbinări de rotație cu fiecare furcă, pe axe perpendiculare.
- Criteriul de acceptare este îndeplinit: 25 din 667 de piese reale (3,7%) nu au nicio îmbinare. 17 nu au conectori (anvelope `70695`, plăci `3069b`/`6636`, arc `22977`, mosor `61510`, `15535`), iar 8 au conectori dar nu prind nimic (tija amortizorului `4254`, plăci rotunde `6141`, `2654`, `30395`, un `32016`).
- **Zero angrenaje**, corect pentru acest model: are doar două roți dințate (12T butonul de direcție, 16T), departe una de alta. Detecția de angrenaje este deci verificată doar prin teste unitare, nu pe un model real.

### Ce rămâne pentru etapele următoare

1. Corecții pentru celelalte piese compuse: turntable (`99009`/`99010`), amortizoare (tijă + cilindru + arc), diferențial, actuatoare liniare. Nu le-am adăugat pentru că nu am un model pe care să le verific.
2. Razele efective pentru conice la 90° și pentru melc sunt deduse din regulile de montaj LEGO, nu măsurate pe un model; de confirmat pe un set cu transmisie.
3. Îmbinările știft–locaș (cărămizi și plăci clasice) nu sunt detectate.
4. Îmbinările se detectează doar la import. La editare manuală se elimină cele rupte, dar nu se adaugă altele noi; e nevoie de o redetectare după mutări.
5. Bara de stare afișează acum „201 piese nu sunt conectate”: 177 sunt referințele `4-4cyli` pe care importatorul le tratează drept piese.

## 10. Stare implementare: etapa 3 (2026-11-14)

### Ce există

| Fișier | Rol |
|---|---|
| `src/simulation/mobility.ts` | Analiza de mobilitate: corpuri rigide, constrângeri, nucleu, moduri de mișcare. Modul pur |
| `src/simulation/linalg.ts` | Valori proprii pentru matrici simetrice (Jacobi pentru sisteme mici, tridiagonalizare + QL pentru rest), nucleu cu prag, formă eșalon redusă |
| `src/simulation/sceneMobility.ts` | Legătura cu scena: detectează îmbinările, descrie piesele, rulează analiza și o prezintă ca `MechanismAnalysis` |
| `src/simulation/mobility.test.ts`, `linalg.test.ts` | 17 + 6 teste |

`analyzeMechanisms` din `mechanismGraph.ts` folosește acum analiza nouă. Cea veche a rămas ca `analyzeMechanismsLegacy` și se poate reactiva pentru comparație cu `localStorage.setItem('technic.mechanismAnalysis', 'legacy')`. Analiza nouă nu consultă niciun ID sau nume de piesă.

### Cum funcționează

1. **Pinii simpli dispar ca piese.** O piesă formată doar din capete de pin coliniare nu transmite cuplu. Se lipește de una dintre piesele în care stă, iar între gazdele ei se pune direct o articulație de rotație. Astfel nu apar sute de grade de libertate fără sens (pinul care se învârte în gaură).
2. **Corpuri rigide.** Două corpuri se unesc când îmbinările dintre ele nu lasă nicio mișcare relativă (rang 6), repetat până nu se mai schimbă nimic.
3. **Baza.** Pentru fiecare ansamblu legat, baza este corpul cu o piesă marcată `fixed`, altfel cel mai mare.
4. **Nucleul.** Pentru fiecare grup de corpuri legate între ele fără a trece prin bază se construiește matricea de constrângeri și se iau direcțiile cu valoare singulară sub prag. Viteza fiecărui corp este exprimată în centrul propriu, ca brațele de pârghie să rămână scurte.
5. **Moduri.** Baza nucleului se aduce la formă eșalon redusă, cu corpurile mari primele. Fiecare vector devine un mecanism cu 1 DOF: pentru fiecare piesă rezultă axa, pivotul și raportul față de piesa conducătoare.
6. **Mișcări pasive.** Un mecanism în care se mișcă doar piese mici, simetrice față de axa lor (axe, bucșe), este numărat separat și ascuns.

Politici implicite, ambele configurabile: axul într-un alezaj în cruce este tratat ca fix; alunecarea unui ax într-o gaură rotundă este ignorată.

Piesele fără nicio îmbinare (de exemplu anvelopele) sunt lipite de piesa cu centrul la mai puțin de 0,75M. Este o euristică de proximitate, singura din lanț.

### Scenele de referință

Toate scenele din secțiunea 6 dau rezultatul așteptat, în `mobility.test.ts`: 1 pin, 2 pini paraleli, 2 pini coliniari (inclusiv cu o abatere de 0,001 rad), triunghi, patrulater, pin simplu, ax pasiv, ax cu roată, 8T–24T (raport −1/3), roți care nu angrenează (2 DOF), conice 12T/20T (raport 12/20), pinion–cremalieră (0,5M pe radian), melc cu 24T (24:1) și diferențial (2 DOF, carcasa la media ieșirilor, fără cod special). Îmbinările din aceste teste sunt scrise de mână, nu detectate din piese LDraw.

### Rezultate pe `42122-1.mpd`

| Măsură | Valoare |
|---|---|
| Piese reale → corpuri rigide | 667 → 151 (73 sunt piese singure) |
| Grade de libertate active | 33 |
| Mișcări pasive ascunse | 46 |
| Piese mobile / ancorate | 258 / 586 |
| Timp | 9 ms îmbinări + ~0,5 s rezolvare |
| Cel mai mare sistem | 102 corpuri (612 necunoscute) |

**Pragul numeric.** În sistemul mare, valorile singulare tratate drept zero sunt cel mult 0,0006, iar cea mai mică păstrată este 0,030. Pragul implicit 0,01 stă în acest gol. Prima încercare, cu viteze exprimate față de un centru global, nu avea niciun gol clar (0,028 față de 0,032) și dădea 57 DOF; exprimarea în centrul fiecărui corp a rezolvat asta.

**Viteză.** Rezolvarea cu Jacobi dura 11 s; cu tridiagonalizare + QL durează 0,5 s. Rezultatul se memorează per stare a scenei.

### Ce nu este validat

1. **Cele 33 de DOF nu sunt comparate cu setul real.** Unele sunt plauzibile: roțile, două uși (câte ~16 piese pe o balama), volanul, troliul, puntea față cu mai multe moduri. Altele arată a constrângeri lipsă, nu a mecanisme: un subansamblu de ~45 de piese apare cu 4 moduri care includ translații. Cauza probabilă sunt îmbinări nedetectate (știfturi, cupe de bilă, piese compuse).
2. **Mișcarea la unghiuri mari** rămâne aproximativă: fiecare piesă se rotește în jurul axei ei instantanee. Pentru lanțuri închise e nevoie de etapa 4.
3. **Limitele și coliziunile** sunt cele vechi (cutii aliniate la axe) până la etapa 5.
4. **Mecanismele cuplate** (mai multe DOF în același grup) apar ca intrări separate în Harta Mecanisme, marcate „cuplat”; baza aleasă de forma eșalon nu este neapărat cea mai intuitivă.
5. **Sisteme peste 720 de necunoscute** (120 de corpuri într-un grup) sunt sărite cu avertisment.
6. Analiza rulează pe firul principal; mutarea într-un Web Worker a rămas pentru etapa 4.

## 11. Rafinare după testarea în aplicație (2026-11-14)

Testarea pe 42122 a arătat două probleme: subansamble incomplete și duplicate în Harta Mecanisme, și roata dințată de direcție care, trasă, mișca axul în loc să-l rotească în lagărele lui. Cauzele și remediile:

| Cauză | Remediu |
|---|---|
| Fișierele încorporate într-un `.mpd` oficial poartă prefixul setului (`42122 - confric11.dat`), deci primitivele din piesele neoficiale nu erau recunoscute. Piesa roșie care ține coloana de direcție (`44874`) își pierdea cele două capete de pin | `connectorExtractor.ts` ignoră prefixul `<set> - ` la recunoașterea primitivelor |
| Articulația dintre jumătățile turntable-ului (`99009`/`99010`) lipsea, deci punțile nu erau prinse de șasiu prin pivotul lor | Adăugată în `connectorOverrides.json`, verificată pe cele două turntable-uri din model |
| Mișcările unui grup cuplat erau combinații arbitrare ale vectorilor din nucleu | Fiecare mișcare este acum condusă de o articulație reală, cu celelalte articulații conducătoare ținute pe loc. Articulațiile se aleg de la bază spre exterior, deci umărul duce antebrațul rigid, iar cotul mișcă doar antebrațul |
| Fiecare mișcare apărea ca intrare separată în hartă | Harta afișează un subansamblu per grup cuplat, cu toate piesele lui și numărul de DOF; mișcările se aleg dintr-o listă |
| Corpuri care nu se mișcă apăreau ca membri, cu raport practic zero, și lipeau subansamble independente între ele | Mișcările sub 0,5% din cea mai mare a modului sunt tratate ca zgomot numeric (pe 42122 scurgerea este de ordinul 2% din raportul dintre abaterea modelului și cea mai slabă constrângere reală) |
| Fiecare tragere reanaliza modelul din poziția deja deplasată, iar Preview modifica permanent modelul | Sesiune de Preview: analiza și poziția de repaus se iau la intrare, toate mișcările se compun din repaus (de la cea mai locală la cea mai largă), iar la ieșire modelul revine exact cum era |
| Tragerea unei piese alegea un subansamblu întreg | Se alege mișcarea care deplasează piesa apucată și cât mai puține altele |

### Rezultat pe `42122-1.mpd`

- 18 subansamble, 29 DOF active, 272 de piese mobile.
- **Puntea față** (56 de piese, 5 DOF): pivotare pe turntable, direcție, rotirea fiecărei roți, un pin liber.
- **Direcția**, descoperită integral: roata dințată și coloana (raport 0,86 din cauza unghiului cardanului), cardanul, axul inferior (1,00), bara de direcție care translatează lateral (2M pe radian), butucii și roțile care virează în jurul verticalei (1,00). Piesa roșie rămâne ancorată.
- **Puntea spate** (43 de piese, 3 DOF): pivotare și cele două roți.
- Două uși (17 și 16 piese), volanul, troliul, o roată de rezervă.

### Ce rămâne nevalidat

1. Un subansamblu de 46 de piese cu 5 DOF și unul de 30 de piese cu 1 DOF nu sunt identificate; pot fi capota și plafonul, sau constrângeri încă lipsă.
2. Cinci intrări de câte 2 piese sunt piese mici pe un singur pin; reale, dar puțin interesante.
3. Mișcarea vizuală la unghi mare rămâne de ordinul întâi pentru lanțurile închise (bara de direcție se desprinde treptat de butuci). Etapa 4 o corectează.
4. Tragerea cu mouse-ul a fost verificată prin apelarea acelorași funcții din consolă, nu prin gesturi reale de mouse.

## 12. Bielă-manivelă: pistonul ghidat de cilindru (2026-11-15)

Modelul „507 #82: Bielă-Manivelă” trecea testele, dar pistonul nu se mișca. Cauze și remedii:

| Cauză | Remediu |
|---|---|
| Bila bielei era la 0,25 stud de cupa pistonului, iar alezajul era decalat cu 0,5 față de axul vibrochenului | Pozițiile din `movements507Demo.ts` sunt recalculate din geometrie: alezaj deasupra axului, bielă înclinată cu `asin(0,5 / 2)`, piston cu cupa exact pe bilă |
| Pistonul `2851` lipsea din `connectors.json` (date vechi), deci nu avea nicio cupă | Fișierul a fost regenerat cu `npm run extract:connectors` |
| Nimic nu lega pistonul de cilindru | Tipuri noi de conector, `slider` și `slider_bore`, declarate în `connectorOverrides.json` pentru `2851` și `2850`/`2850a`/`2850b`. Perechea dă o articulație prismatică marcată `freeSlide`, pe care analiza nu o blochează prin frecare |
| Solverul iterativ trata punctul de repaus al unui culisor ca ancoră și îl trăgea înapoi | `positionSolver.ts` ignoră îmbinările `freeSlide` și piesele rezolvate exact în altă parte |
| Poziția exactă a bielei pornea de la poziția ei aproximativă de ordinul întâi | Manetonul se ia din poziția vibrochenului (`SliderCrank.crankPartId`), care se rotește în jurul unei axe fixe; biela și pistonul rezultă analitic |

Rezultat, identic în teste și în aplicație: 6 îmbinări, o singură mișcare care antrenează axul, vibrochenul, volanta, biela și pistonul. La o rotație completă pistonul urcă de la 1,5 la 2,5 studuri deasupra axului (cursă de 1 stud = de două ori raza manivelei), rămâne pe axa alezajului, iar distanțele maneton–ochi și bilă–cupă rămân sub 1e-15. Nu apar suprapuneri în repaus și nici coliziuni la cele opt unghiuri verificate.

Ce rămâne: recunoașterea perechii bielă–piston pentru poziționarea exactă se face încă după ID-urile `2851`/`2852`. Descoperirea mișcării nu mai depinde de ele, dar un solver de poziții care să trateze ghidajele ca linii, nu ca puncte, ar elimina și acest caz special.
