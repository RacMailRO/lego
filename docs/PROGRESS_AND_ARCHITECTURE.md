# Technic Studio 3D — Documentație Arhitectură și Progres

## 1. Prezentare generală
**Technic Studio 3D** este o aplicație CAD web pentru construcție modulară LEGO Technic și analiză cinematică/mecanică, construită cu:
- **React 19 + TypeScript + Vite** (port local `4720`)
- **Three.js + React Three Fiber (`@react-three/fiber`) + Drei (`@react-three/drei`)**
- **Zustand** (state management + Undo/Redo 60 pași)
- **IndexedDB** (`src/storage/projectStorage.ts` — salvare automată la 30s + istoric versiuni)
- **LDraw Parts Library** (`complete.zip` extras local în `public/ldraw/`)

---

## 2. Sistem de coordonate și scară
- **Unitate modulară (`1M`)**: `1.0 unitate Three.js = 1 stud pitch = 8 mm = 20 LDU`.
- Factor de conversie LDraw → Studio: `LDU_TO_STUD = 0.05` (`-Y` în LDraw → `+Y` în Three.js).
- La importul modelelor `.mpd`/`.ldr` (`src/ldraw/mpdImporter.ts`), modelul este centrat pe `X/Z` și așezat cu baza pe planul `Y = 0`.

---

## 3. Pipeline LDraw și Randare Performantă
### 3.1. Indexare și rezolvare căi fără 404
- `src/ldraw/technicPartsIndex.json`: 1.310 piese Technic oficiale categorisite în 18 categorii (`src/parts/ldrawCatalog.ts`).
- `src/ldraw/hires48.json`: 928 primitive hi-res (`48/`).
- `src/ldraw/pFiles.json`: 2.845 primitive din `public/ldraw/p/`.
- `src/ldraw/ldrawLoader.ts`:
  - `setURLModifier` interceptează cererile `LDrawLoader` (elimină prefixe duplicate `parts/parts/`, redirecționează primitivele direct către `p/` sau `p/48/` și rezolvă subfișierele `.dat` încorporate din arhive `.mpd` prin `Blob` URLs).
  - Separă geometria principală (culoare instanță) de geometria imprimată/multicoloră (`printedGeometries` cu `vertexColors`) și aplică `toCreasedNormals(36°)` pentru muchii netede + `DoubleSide`.

### 3.2. InstancedMesh + Contur CAD adaptiv
- `src/components/viewport/InstancedPartsGroup.tsx`:
  - Grupează piesele identice în `InstancedMesh` (randare fluidă pentru 800+ piese).
  - **Contur CAD (`InstancedBufferGeometry` + `ShaderMaterial`)**:
    - **Contrast automat per instanță (`instanceEdgeColor`)**: piesele închise (`luminanță < 0.14`, ex. cauciucuri, aripi negre) primesc contur argintiu-alb semi-transparent; piesele deschise primesc contur negru semi-transparent.
    - **Estompare la zoom out**: `smoothstep(30.0, 5.5, camDist)` reduce opacitatea liniilor la distanță mare, păstrând culorile curate fără efect de înnegrire.

### 3.3. Biblioteca de piese și Thumbnail-uri
- `src/geometry/thumbnailGenerator.ts`: generează imagini statice `.webp` contrastante cu contur/umbre și previzualizare mărită la hover în `PartsSidebar.tsx` (acordeon pe categorii + căutare).

---

## 4. Editare, Snap și Rotație ancorată pe Pin
- `src/snap/snapEngine.ts`: compatibilitate geometrică între conectori (`pin_male` ↔ `pin_hole`, `axle_shaft` ↔ `axle_bore`, `ball_stud` ↔ `ball_socket`).
- `src/snap/pivotSolver.ts`: când o piesă este conectată printr-un pin/ax, gizmo-ul de rotație se ancorează automat în centrul articulației (`auto_joint`), cu posibilitate de schimbare a pivotului din Inspector.

---

## 5. Mod Preview, Harta Mecanisme (DOF) și Izolare Ansamblu
- Comutator **Editare / Preview** în `TopToolbar.tsx`.
- În modul **Preview**:
  - Hover-ul, selecția și gizmo-ul de editare sunt dezactivate.
  - `src/simulation/mechanismGraph.ts` (`analyzeMechanisms`) clasifică piesele în **Ancorate (0 DOF)** și **Mobile (1+ DOF)** și construiește ansamblurile cinematice (axuri coaxiale, roți dințate angrenate cu raport de dinți, cardan, cremalieră de direcție, articulații cu 1 pin).
  - `src/components/viewport/MechanismMapPanel.tsx` permite:
    - Vizualizarea numărului de piese ancorate vs. mobile;
    - Lista ansamblurilor sortată descrescător după numărul de piese;
    - **Izolare ansamblu** (ascunde șasiul ancorat), slider **Testare unghi (`-180°`…`+180°`)** și verificare live a **coliziunilor** față de șasiu.

---

> **Pasul următor pentru simulare**: analiza actuală este euristică (regex pe ID-uri, bounding box). Planul de înlocuire cu descoperire automată a conexiunilor și a gradelor de libertate este în [MECHANICAL_SIMULATION_PLAN.md](MECHANICAL_SIMULATION_PLAN.md).

---

## 6. Setup local pentru `public/ldraw/`
Directorul `public/ldraw/` (~528 MB, 37.449 fișiere) nu este inclus în Git. Pentru a-l popula local:
1. Descărcați arhiva oficială LDraw `complete.zip` de pe `library.ldraw.org`.
2. Extrageți conținutul în `public/ldraw/` (`LDConfig.ldr`, `parts/`, `p/`).
3. Modelele `.mpd` demo (ex. `42122-1.mpd`) se pun în `public/ldraw/models/`.

### Actualizarea automată a bibliotecii (`scripts/syncLDrawLibrary.ts`)
- `npm run dev` verifică, cel mult o dată la 24 h, pagina oficială `https://library.ldraw.org/updates`
  și aplică automat arhivele lunare `lcadYYMM.zip` mai noi decât biblioteca locală (fără conexiune:
  doar un mesaj, serverul de dev pornește oricum).
- Manual: `npm run ldraw:sync` (aplică acum), `-- --check` (doar raportează), `-- --dry-run`
  (listează fișierele), `-- --rebuild-derived` (regenerează datele derivate pentru ultima sincronizare).
- Versiunea locală e în `public/ldraw/library-version.json`; după o actualizare se regenerează
  `src/ldraw/pFiles.json`, `hires48.json`, `technicPartsIndex.json` (piese Technic noi, piese renumerotate
  „~Moved to”) și `connectors.json`.
- Fișierele suprascrise se păstrează în `.ldraw-backup/<release>/` (rollback: copiere înapoi în `public/ldraw/`).
- Deploy: `scripts/data/ldraw-last-sync.txt` listează fișierele `ldraw/...` de urcat pe server, plus un
  `npm run build` nou (datele derivate sunt în bundle).

## PDF Assisted Build (branch feat/pdf-assisted-build)

Build a model from an official LEGO instructions PDF with a local Python sidecar (`pdf_service/`) and a
step-by-step panel in the app. Scope, analysis of the earlier fully-automatic attempt, architecture and
milestones: [PDF_ASSISTED_BUILD.md](PDF_ASSISTED_BUILD.md).
