# Plan Detaliat: API CAD pentru Generare Modele Technic prin LLM (Prompt & Referință Foto)

## Obiectiv
Expunerea unui **API semantic, determinist și validat fizic** prin care un LLM (sau un pipeline multimodal foto → 3D) poate construi modele LEGO Technic complexe, fără coliziuni și cu mecanisme funcționale, fără a ghici manual coordonate floating-point sau matrici de rotație 3x3.

---

## De ce eșuează LLM-urile când generează direct `.mpd` / coordonate 3D
1. **Erori de geometrie**: Un LLM nu poate calcula exact matrici de rotație + poziții în LDU fără erori de 1–5 mm, ceea ce duce la piese plutitoare sau suprapuse.
2. **Lipsa semanticii conectorilor**: Un LLM nu știe din memorie unde sunt găurile (`pin_hole`, `axle_bore`) pe o piesă LDraw `32524` sau `65489`.
3. **Lipsa validării cinematice**: Poate pune un pin greșit care blochează o roată sau un angrenaj care nu se atinge la distanța corectă între axe.

**Soluția**: LLM-ul NU emite coordonate brute, ci emite **operații topologice pe un graf de conectori** (ex: *"conectează gaura #3 a grinzii A cu pinul B, aliniază axul la 90°"*), iar **motorul nostru CAD** rezolvă poziția exactă, rotația, validarea de coliziuni și gradele de libertate (DOF).

---

## Arhitectura în 5 Faze

### Faza 1: Registru Semantic de Piese & Conectori (`PartPortRegistry`)
- **Scop**: Fiecare piesă Technic utilizată de LLM are definiți porturile ei fizice (`ConnectionPoint[]`) în unități modulare `1M = 8mm`:
  - `pin_hole(index, axis, bidirectional)`
  - `axle_bore(index, axis)`
  - `pin_male(endA, endB, friction: boolean)`
  - `axle_shaft(lengthM, axis)`
  - `gear_pitch(teeth, radiusM, axis, type: 'spur' | 'bevel' | 'worm' | 'rack')`
  - `hinge_port` / `ball_joint`
- **Implementare**:
  - Pornim de la cele ~80–120 de piese fundamentale Technic (grinzi 2M–15M, grinzi L/T, conectori perpendiculari, pini cu/fără frecare, axe 2M–12M, roți dințate 8T/12T/16T/20T/24T/36T/40T, cardan, fuzete, jante, cauciucuri, panouri).
  - Putem auto-extrage automat o mare parte din porturi direct din primitivele LDraw (`peghole.dat`, `axlehol*.dat`, `connhole.dat`, `stud*.dat`)!

### Faza 2: Limbaj DSL / JSON Declarativ pentru LLM (`TechnicAssemblyDSL`)
- **Scop**: Un format compact pe care LLM-ul îl poate genera ușor și sigur prin *Structured Outputs / Tool Calling*.
- **Exemplu de structură**:
  ```json
  {
    "subassemblies": [
      {
        "id": "front_axle",
        "anchor": { "part": "32524", "color": 72, "pose": "origin" },
        "ops": [
          { "op": "place", "id": "pin_L", "part": "2780", "color": 0, "mate": "front_axle.anchor.hole[1] -> pin_L.endA" },
          { "op": "place", "id": "gear_12", "part": "32270", "color": 0, "mate": "axle_main.at(2M) -> gear_12.bore" },
          { "op": "mesh", "driver": "gear_12", "drivenPart": "32498", "angleDeg": 90 }
        ]
      }
    ]
  }
  ```
- **Avantaj**: Zero calcule trigonometrice în LLM. Motorul calculează cuaternionii și pozițiile exacte.

### Faza 3: Motorul de Asamblare, Constrângeri și Validare (`AssemblySolverAPI`)
Expus atât ca **SDK TypeScript intern** cât și ca **endpoint HTTP / MCP Server** (`POST /api/cad/build`, `POST /api/cad/validate`, `POST /api/cad/simulate`):
1. **Constraint Solver**: Rezolvă `mate(portA, portB, rollDeg)` folosind `snapEngine` + aliniere exactă la grila modulară `0.5M` / `1M`.
2. **Gear Meshing Solver**: Calculează automat distanța exactă dintre centre (`(T1 + T2) / 2 * module`) și faza dinților pentru ca roțile dințate să se angreneze fără interferență.
3. **Collision Checker (Voxel / OBB)**: Verifică dacă noua piesă intersectează o piesă existentă (excepție: pini în găuri și axe în alezaje). Dacă există coliziune, API-ul returnează eroarea precisă (`COLLISION: beam_3 overlaps gear_20 at [2, 1, -4]`) ca LLM-ul să corecteze pasul!
4. **DOF & Mechanism Verifier**: Rulează `analyzeMechanisms` după fiecare subansamblu și verifică dacă mecanismul cerut (ex. direcție, suspensie, transmisie) are într-adevăr `1 DOF` și nu a fost blocat accidental de un pin suplimentar (`0 DOF`).

### Faza 4: Bucla Iterativă cu LLM + Visual Critic (Text → 3D)
1. **Arhitect (LLM)**: Descompune promptul (ex. *"Construiește un excavator Technic cu braț articulat și șenile"*) în subansamble: `șasiu`, `direcție`, `transmisie`, `braț`, `caroserie`.
2. **Builder (LLM + Tool Calls)**: Construiește pas cu pas fiecare subansamblu apelând API-ul CAD. La fiecare pas primește feedback determinist (`OK`, `COLLISION`, `DOF_LOCKED`).
3. **Visual Critic (VLM)**: Aplicația randează automat 4 unghiuri izometrice/ortografice (față, lateral, sus, izometric) headless sau offscreen și le trimite LLM-ului multimodal pentru verificare vizuală și rafinare estetică.

### Faza 5: Pipeline Foto → Model 3D (`Image-to-Technic`)
Pentru reconstrucția dintr-o **referință foto** (sau pagină de manual):
1. **Analiză Vizuală (VLM)**:
   - Extrage dimensiunile de gabarit în unități `M` (ampatament, ecartament, înălțime, raportul roților față de șasiu).
   - Identifică piesele vizibile (culoare, lungime grinzi prin numărarea găurilor, tip roți, panouri, elemente mecanice vizibile).
2. **Blueprint Parametric**:
   - Generează scheletul structural în `TechnicAssemblyDSL` (șasiu + punți + poziție roți + puncte de prindere caroserie).
3. **Rafinare Multi-View (Render-and-Compare)**:
   - Randează modelul 3D generat din același unghi estimat al camerei cu fotografia de referință.
   - Compară silueta și proporțiile (IoU / VLM diff) și ajustează lungimile grinzilor, unghiurile panourilor și pozițiile subansamblelor până când modelul 3D se aliniază cu fotografia.

---

## Pași imediați recomandați (Roadmap)
1. **Corectarea regulilor LEGO în `mechanismGraph.ts`**:
   - Separarea conectorilor-suport cu gaură rotundă (`6536`, `32034`, `32184`, `42003`) de axe (sunt lagăre fixe, nu se rotesc cu axul).
   - Separarea carcasei fixe a turntable-ului (`99010`) de rotor (`99009`).
   - Identificarea roților directoare exclusiv prin proximitatea față de cremalieră (`steer.ldr` / `40490`), nu prin `minZ`.
2. **Adnotarea porturilor (`PartPortRegistry`)** pentru primele 50 de piese Technic esențiale (auto-generate din primitivele LDraw `p/` + `parts/`).
3. **Server MCP / REST local** care expune `build_subassembly`, `validate_collisions`, `check_dof`, `render_snapshot` către orice agent LLM.
