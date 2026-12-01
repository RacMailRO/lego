# PDF Assisted Build — scope, architecture and plan

Branch: `feat/pdf-assisted-build` · Status: M1 done; M2 done (learned ranking); M3 picture ranking + automatic view done, VLM compared (gemma4:12b kept); M4 recording + ranker trained on reference models done; §7 benchmark in place · Owner: Technic Studio 3D

## 1. Goal

Give the app a LEGO building-instructions PDF and end up with a **working, simulatable 3D model**
(the app's normal scene, exportable as LDraw `.mpd` with one `0 STEP` per instruction step),
using only local software and open-weight models.

## 2. Why "assisted" and not "fully automatic"

The experimental pipeline in `C:\temp\ai\lego pdf2mpd` (≈23k lines of Python, ~25 iterations) was
analysed before starting this branch. Its own evaluation data shows:

| Measurement (source file in `pdf2mpd/workspace`) | Value |
|---|---|
| Autoregressive rebuild from *perfect synthetic* diagrams, parts within 1.5 studs (`omr_v7_dev_v3_eval.json`) | **1–4 %** |
| Single-part placement when all previous parts are correct — top-1 / top-3 / top-24 (`omr_v7_v3_step_acc.json`) | **42 % / 52 % / 63 %** |
| Candidate generator recall (`v2/cad_recall_rung1.json`) | ~85 % |
| Real-PDF rollout 42000-1, accuracy after step 1 → 2 → 9 (`v2/rung2_p4/rung2_rollout_report.json`) | 73 % → 67 % → **22 %** |
| Time for those 9 steps | 736 s |

Conclusions:

1. **Perception is not the bottleneck.** Even with diagrams rendered from the ground-truth model the
   3D rebuild fails, so better PDF reading alone cannot fix it.
2. **Errors compound.** A ~42 % top-1 rate per part means a 3-part step is fully right ≈7 % of the
   time, and every wrong part drags its dependents with it.
3. **The image doesn't contain the answer at the resolution used.** Render-and-compare at 192–224 px
   cannot tell "pin in hole 3" from "pin in hole 4" of a beam; silhouette IoU is ~0.3 even on good
   rollouts. More search does not add missing information.

The fix for (2) is to **stop errors from propagating**: a person confirms each step, so every next
step starts from a correct model. In that regime the measured numbers are the *teacher-forced* ones
(52 % top-3, 63 % top-24) at every step — and when the suggestion is wrong, the existing snap engine
lets the user place the part with one or two clicks. The result is guaranteed to be a correct,
simulatable model; automation only decides how many clicks it costs.

## 3. Scope

### In scope
- Upload a PDF in the app → steps are detected, cropped and listed next to the 3D viewport.
- Set inventory (Rebrickable, closed list of LDraw part + colour + quantity).
- Per-step part list (vision model + visual match), editable by the user.
- Per-step "parts tray": the step's parts are spawned ready to be placed with the normal tools.
- Placement suggestions (ghost previews, top-k, accept with a key) — M2.
- Step boundaries recorded so the export is a stepped `.mpd`; project saved like any other.
- Local-only: Python sidecar + Ollama on the user's PC (RTX 4070 Ti SUPER 16 GB, 32 GB RAM).
- Collect accepted placements as labelled data for later model training — M4.

### Out of scope (for now)
- Fully automatic, unattended PDF → model.
- Cloud APIs, hosted deployment of the Python service (cPanel deploy stays front-end only).
- Non-Technic System sets are allowed but not optimised for.
- Flexible parts (hoses, chains) beyond what the app already supports.

## 4. Architecture

```
┌─────────────────────────── browser (Vite / React) ───────────────────────────┐
│  PdfBuildPanel ── step list, step image, parts tray, step done                │
│       │                         │                                             │
│       │ fetch /__pdf/*          │ existing store: addPart, snap engine,       │
│       ▼                         ▼ collision, mate detector, MPD export        │
│  pdfBuildStore (zustand)   useStudioStore                                     │
└───────┬───────────────────────────────────────────────────────────────────────┘
        │ HTTP (Vite dev proxy /__pdf → 127.0.0.1:4790)
┌───────▼──────────────── pdf_service (Python, FastAPI) ───────────────────────┐
│  POST /projects (upload PDF)   → ingest (PyMuPDF, OCR, step detection)        │
│  POST /projects/{id}/inventory → Rebrickable set inventory                    │
│  POST /projects/{id}/analyze   → Ollama VLM per step (optional, slow)         │
│  GET  /projects/{id}           → steps + per-step part lists (merged)         │
│  GET  /projects/{id}/files/... → step images                                  │
│  vendored package: pdf_service/lego_mpd  (perception subset of pdf2mpd)       │
└───────┬──────────────────────────────────────────────────────────────────────┘
        │ http://localhost:11434
     Ollama (gemma4:12b today; Qwen2.5-VL-7B / Qwen3-VL-8B candidate in M3)
```

Decisions:
- **Python stays a sidecar**, not ported to TS: PyMuPDF, RapidOCR, OpenCV, DINOv2 and Ollama
  clients already work there. The service is stateless apart from its `workspace/` folder.
- **3D placement logic lives in the browser** (TS), reusing `src/snap`, `src/simulation`. The
  Python 3D solver (`solver_3d.py`, `v2/*`) is *not* vendored.
- **Vendored copy, not a live link** to `C:\temp\ai\lego pdf2mpd`: only the perception modules are
  copied into `pdf_service/lego_mpd/`, so this repo is self-contained. The experimental repo is left
  untouched and remains the research sandbox.
- The front end works without the service running (the panel shows how to start it).

## 5. Data contract (service → app)

`GET /projects/{id}` returns:

```jsonc
{
  "id": "6658271",
  "title": "…", "set_num": "42233-1",
  "stages": { "ingest": true, "inventory": true, "analyze": false },
  "inventory": [ { "ref": "P01", "ldraw_part": "92907", "ldraw_color": 0, "rgb": "05131D",
                   "name": "…", "quantity": 1, "img_url": "…" } ],
  "steps": [
    { "key": "step_003", "step": 3, "level": "main", "submodel": null, "page": 1,
      "image": "steps/step_003/diagram.png",
      "parts": [ { "ldraw_part": "10928", "ldraw_color": 72, "quantity": 2,
                   "ref": "P08", "name": "…", "confidence": 0.8, "source": "ai" } ],
      "needs_review": true }
  ]
}
```

`parts[].source` is `ai` (vision model) or `manual`. Part lists are a *suggestion*; the app lets
the user edit them.

## 6. Milestones

### M1 — PDF build mode (no AI required) ← first
- `pdf_service/`: FastAPI app, vendored perception package, `config.yaml`, `requirements.txt`,
  `run_pdf_service.bat`.
- Vite proxy `/__pdf` → service.
- `PdfBuildPanel`: upload PDF, progress, step list, large step image, inventory.
- Parts tray per step: shows the step's parts with colour; "Add" spawns the part with its LDraw
  colour next to the model; the user places it with the existing tools.
- "Step done" records the step boundary (part ids per step) → Build Steps bar and export.
- **Done when:** a PDF can be uploaded, steps browsed, parts spawned per step, and the finished model
  saved and exported as a stepped `.mpd`.

### M2 — Placement suggestions
- For the selected tray part: enumerate connector-pair candidates against the current model with
  `src/snap` (TS port of the candidate idea in `pdf2mpd/lego_mpd/v2/cad_ops.py`), drop collisions,
  rank (connector count, symmetry dedup, proximity to last step's parts; later: image score).
- Show top-5 as ghost previews; keys `1–5` accept, `Tab` cycles; fallback = manual snap.
- Metric: **clicks per part** and **% parts accepted at top-1 / top-3**.
- **Status: implemented (v1).** `src/pdf/placementSuggestions.ts` tries every connector pair ×
  4 rolls (× flip for through-holes), keeps poses that form ≥1 real mate, don't collide and don't
  take an occupied slot (shared `src/simulation/candidateMates.ts`, also used by
  `scripts/cadServer.ts`), collapses symmetric variants, ranks by mates, partners and the
  current/previous step's parts, tie-break by distance to where the part was dropped.
  Suggestions appear automatically after adding a part from the step list (or via
  "Sugerează plasarea piesei selectate"); ghosts in the 3D view (`PlacementGhosts`), keys
  `1–5` / `Tab` / `Enter` / `Esc`. Offered count + accepted rank are written to each step's
  training record (`suggestion_log`), which gives the top-1/top-3 metric.
- **v2: learned ranking.** Each kept pose gets 13 features (connections, partners, how recently
  its partners were added, current/previous-step partner, joint kinds, share inside the model's
  box, closeness to the newest part, share of the part's connectors used); the score is a linear
  combination with weights from `src/pdf/placementRankerWeights.json`, learned in M4. Targets
  are tried current step → previous step → newest first, within a budget of 2 500 poses.

### M3 — Better perception and 2D localisation
- Evaluate Qwen2.5-VL-7B / Qwen3-VL-8B (Q4, 6–9 GB VRAM) against gemma4:12b for part ID and for
  grounding (bounding box / point of the new part in the step image).
- Estimate camera (reuse `pdf2mpd/lego_mpd/v2/camera_align.py` logic) and keep only candidates
  whose attachment point projects inside the new-part region → attacks the hole-3-vs-hole-4 issue.
- **Status: picture ranking v1 implemented (no new model needed).** The service returns per step
  (`GET /projects/{id}/steps/{key}/layout`, cached in `layout_hint.json`) the outlined new-part
  boxes (the existing lime/red outline detector, no AI) and the model's box in the picture
  (ignoring the step number, callout frames and filled sub-assembly panels).
  `src/pdf/imageRanking.ts` projects each M2 candidate from the **current 3D view** and adds up
  to +12 (≈ one extra connection) when its position relative to the model matches a new-part
  box. Instead of estimating the manual's camera, the user turns the model roughly like the
  picture and presses "↻ Reordonează după vederea curentă"; matching suggestions show 🖼.
  The training record notes `image_ranked`.
- **Automatic view (done).** The user no longer has to turn the model: `rankByAutoView` tries
  the 24 standard instruction views (8 azimuths × 20/35/50° elevation) and keeps the one whose
  model outline has the picture's proportions and where the best candidate scores highest. The
  first ranking uses it; "↻ Reordonează după vederea curentă" still re-ranks from the user's view.
  The 150 best candidates by connections are re-ranked by the picture (was 20, then 60).
- **Parts drawn apart from the model (done, v1).** The layout hint (cache version 3) also has
  `body_bbox`: the model without drawn pieces that lie inside an outlined new-part box. Picture
  targets are taken relative to the body and kept on its border, so a part drawn beside the model
  counts as "goes on that side". Long thin separator rules are no longer part of the model box.
  The red insertion arrows themselves are not traced.
- **Stronger VLM: compared, not adopted.** `pdf_service/compare_vlm.py` runs models on the steps
  confirmed in the app (ground truth = the parts actually placed) in temporary project copies.
  On 18 confirmed steps (42225, 6633108, 6658271): gemma4:12b 16 steps exactly right, part
  precision/recall 0.85, 5.2 s/step; qwen3-vl:8b 11 steps, precision 0.71 / recall 0.63,
  62.5 s/step, 2 steps without valid JSON. The Ollama `qwen3-vl:8b` tag is the *thinking*
  variant: `think: false` does not stop its reasoning, which needs `--num-predict 6144` and is
  what makes it slow. gemma4:12b stays the default; `qwen3-vl:8b-instruct` was not tried.
- Still open: following insertion arrows to their tip.

### M4 — Learn from the user
- **Recording: implemented.** Every "Pas terminat" stores the confirmed step as a training record
  (see *Training records* below), including the poses that were offered (the rejected candidates),
  key presses and the time spent on the step.
- **Ranker: trained.** `npm run train:placement` (`scripts/trainPlacementRanker.spec.ts`) replays
  every reference model in `modele/` with ≥ 8 steps and ≤ 700 parts (115 models, first 80 parts
  each), collects the candidates' features, and fits a pairwise logistic ranker (true pose above
  the others). Models are split by name hash: 92 train, 23 only measure. Step records that logged
  their offered poses are added to the training data (the accepted suggestion is the positive),
  so the ranker keeps learning from real use when it is re-run. Output:
  `src/pdf/placementRankerWeights.json` (weights, picture weight, metrics).

#### Training records

Stored by the service as JSON Lines, one line per confirmed step, appended (a step confirmed
again later gets a newer line; consumers keep the latest `recorded_at` per `step.key`):

`pdf_service/workspace/project_<id>/training/step_records.jsonl` (git-ignored, local only)

Built by `src/pdf/stepRecord.ts`, posted to `POST /projects/{id}/records`. Schema
`technic-studio/step-record`, version 1:

| Field | Content |
|---|---|
| `recorded_at`, `server_received_at` | ISO-8601 UTC timestamps (client / service) |
| `project_id`, `set_num`, `pdf_name` | which manual |
| `step` | `key`, `number`, `level`, `submodel`, `page`, `image` (+ `continuation_images`), paths relative to the project folder |
| `expected_parts` | the step's part list at confirmation (`ldraw_part`, `ldraw_color`, `quantity`, `ref`, `source` = `ai`/`manual`) — compare with `added_parts` to learn part identification |
| `rejected_parts` | vision-model suggestions the user deleted from the step's list as wrong (same fields) |
| `camera` | viewport camera (`position`, `quaternion`, `fov`) when the step was confirmed |
| `added_parts` | parts placed in this step: `instance_id`, `ldraw_part`, `mirrored`, `ldraw_color`, `color_hex`, `position`, `quaternion` (studs, Y-up) and `ldraw_line` (the LDraw `1 …` line, LDU) |
| `model_before` | every other part in the scene, same fields without `ldraw_line` |
| `suggestion_log` | per added part: suggestions `offered` and `accepted_rank` (1-based, `null` = placed by hand) — the M2 top-k metric; `image_ranked`; `offered_poses` (the poses shown, best first: `position`, `quaternion`, `score`, `image_score`, `features`) — with the part's final pose these are the rejected candidates; `cycles` (Tab presses), `dismissed` (Esc), `ms_to_accept` |
| `timing` | `started_at` (first part added in this step, this session) and `duration_ms` to confirmation, or `null` — the time-per-step metric |
| `connections` | connections touching an added part: `type`, `joint`, `part_a`/`point_a`, `part_b`/`point_b`, `added_side` |

Together with the step image this gives (image, model before, parts added, exact poses and which
connector went where): the supervision the automatic placement ranker was missing.

## 7. Metrics & evaluation harness

| Metric | Where | Target |
|---|---|---|
| Step detection recall | service ingest report vs. known step count | ≥ 98 % on test manuals |
| Per-step part list exact match | vs. reference MPD step contents | M1 baseline, M3 +20 pp |
| Placement top-1 / top-3 (teacher-forced) | M2 ranker on reference MPDs | ≥ 50 % / ≥ 75 % |
| Clicks per part | logged in app | < 1.5 by M3 |
| Time per step (user) | logged in app | < 20 s median |

Test manuals: 6658271 (42233, modern, outlines), 9392 Race Buggy (scanned 2012), 6606826 (City,
no step numbers); reference models in `modele/`.

### Placement benchmark (teacher-forced)

`npm run eval:placement` (`scripts/evalPlacement.spec.ts`, `src/pdf/placementEval.ts`) replays
reference models in instruction order (`0 STEP`, submodels where they are used): every earlier part
stands at its true pose, the part is dropped above the model like "Add" does, and the true pose is
looked up among the suggestions. Shares are of *attachable* parts (the true pose forms a
connection with the earlier parts). Picture rank uses the ideal outline of the true part from one
of the standard views (upper bound for M3); "auto view" ranks without knowing that view. Report:
`scripts/data/placement-eval.json`.

Held-out models (23 models, 1 424 parts, from the training run):

| Ranking | in pool | top-1 | top-3 | top-5 |
|---|---|---|---|---|
| M2 v1 hand-set weights | 81 % | 18 % | 30 % | 38 % |
| learned weights | 83 % | 22 % | 40 % | 49 % |
| learned + ideal picture (pool 60) | 83 % | **56 %** | **74 %** | 78 % |

Benchmark set (6 models, 379 attachable parts, `PLACEMENT_EVAL_POOL` / `_OUT` pick the pool and
report file):

| Version | in pool | top-1 / top-3 | picture, manual's view | picture, auto view | key presses / part |
|---|---|---|---|---|---|
| v0.13.0 (pool 60) | 87 % | 26 % / 40 % | 64 % / 78 % | 60 % / 73 % | 1.69 |
| + stud clutch is not a collision, pool 150 | **92 %** | 26 % / 40 % | **67 % / 81 %** | **61 % / 75 %** | **1.64** |

29 ms per part. Why true poses were missing (`PLACEMENT_DIAG=1 npx vitest run
scripts/diagPlacement.spec.ts`, 4 models, 230 attachable parts, report
`scripts/data/placement-diag.json`): 12 generated but ranked after 60 → fixed by the larger
pool (the picture re-ranking costs almost nothing per candidate); 3 rejected as collisions — 2 were
Technic bricks pushed onto the studs of plates (stud clutch is now recognised with the
simulation's `studLinks`), 1 a gear next to a meshing gear; 8 not generated (axles and bushes half
a stud off the connector grid); 5 only with a larger evaluated-pose budget (5 000 instead of 2 500
gained nothing in the pool and cost 25 % time).

Half-stud slides along axles were tried again, this time with their own ranker feature (learned
weight −15): in pool 92 → 95 %, but picture top-1 67 → 65 % and more key presses, so they stay
out. What is left: those half-stud poses (~2 %), and the picture numbers assume the outline
detector finds the new part. Clicks per part (< 1.5) and time per step (< 20 s) are logged in the
step records and can be measured on real use.


## 8. Risks

- **OCR / layout on old scans** — mitigated by the user editing part lists.
- **Rebrickable key** needed for inventory — key file or `REBRICKABLE_API_KEY`; without it the
  part list comes from the VLM only.
- **VLM speed** (~10–30 s/step) — analysis runs in the background, per step, cached.
- **Vendored code drift** from the experimental repo — sync manually; source commit recorded in
  `pdf_service/VENDORED.md`.

## 9. How to run (M1)

```powershell
cd pdf_service
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python -m uvicorn server:app --host 127.0.0.1 --port 4790
```
Then `npm run dev` and open the **PDF** button in the top toolbar.

### Batch: a whole folder of manuals

`pdf_service/batch_technic.py` (or `run_batch_technic.bat`) runs ingest → inventory → AI analysis →
reconstruct for every set in `C:\temp\ai\lego pdf2mpd\technic_2025_instructions` (`--dir` for another
folder). Each set becomes the project `set_<num>_<variant>` in the service workspace, with the set's model
name, piece count and a box-photo thumbnail (`box.jpg`) from the folder's `manifest.json`; the PDF tab lists
them with the photo, the name and the AI progress.

* A set with several booklets and a unified `<set>_combined.pdf`: only the largest PDF (the unified one) is processed.
* Sets sharing a folder but being different models (42233-1..8) stay separate.
* Cached stages are skipped, so the script can be re-run after an interruption; `--force` redoes them.
* Without Ollama it runs only ingest + inventory. Status: `workspace/technic_batch_status.json`, errors in
  `workspace/technic_batch_errors.log`.

```powershell
python batch_technic.py --list                      # plan only
python batch_technic.py --only 42211 --steps 1-5    # one set, first steps
python batch_technic.py                             # everything (small sets first)
```
