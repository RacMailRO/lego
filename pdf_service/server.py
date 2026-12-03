"""Local PDF-instructions service for Technic Studio 3D (PDF Assisted Build, M1).

Wraps the vendored perception pipeline (lego_mpd: ingest -> inventory -> analyze -> reconstruct)
behind a small HTTP API consumed by the web app through the Vite proxy `/__pdf`.

Run:  python -m uvicorn server:app --host 127.0.0.1 --port 4790
See docs/PDF_ASSISTED_BUILD.md for the data contract.
"""
from __future__ import annotations

import json
import re
import threading
import time
import traceback
import uuid
from pathlib import Path
from typing import Any

import requests
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from lego_mpd import pipeline
from lego_mpd.settings import DEFAULT_CONFIG, load_config
from lego_mpd.workspace import ProjectLayout, read_json, write_json

SERVICE_ROOT = Path(__file__).resolve().parent
WORKSPACE = SERVICE_ROOT / "workspace"
UPLOADS = WORKSPACE / "_uploads"
STAGES = ("ingest", "inventory", "analyze", "reconstruct")
PROJECT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

app = FastAPI(title="Technic Studio PDF service", version="0.1.0")


# --------------------------------------------------------------------------- jobs

class Job:
    def __init__(self, project_id: str, stages: list[str], steps: list[str] | None = None):
        self.steps = steps
        self.id = uuid.uuid4().hex[:12]
        self.project_id = project_id
        self.stages = stages
        self.current: str | None = None
        self.done: list[str] = []
        self.status = "queued"  # queued | running | done | error
        self.error: str | None = None
        self.log: list[str] = []
        self.started = time.time()
        self.finished: float | None = None

    def write(self, *args: Any, **_kw: Any) -> None:
        line = " ".join(str(a) for a in args)
        self.log.append(line)
        if len(self.log) > 400:
            del self.log[:100]

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "project_id": self.project_id,
            "stages": self.stages,
            "current": self.current,
            "done": self.done,
            "status": self.status,
            "error": self.error,
            "log_tail": self.log[-25:],
            "elapsed_s": round((self.finished or time.time()) - self.started, 1),
        }


_jobs: dict[str, Job] = {}
_jobs_lock = threading.Lock()


def _cfg() -> dict:
    return load_config(DEFAULT_CONFIG)


def _layout(project_id: str) -> ProjectLayout:
    if not PROJECT_ID_RE.match(project_id):
        raise HTTPException(400, "invalid project id")
    return ProjectLayout(WORKSPACE / f"project_{project_id}")


def _meta_path(project_id: str) -> Path:
    return _layout(project_id).root / "project.json"


def _read_meta(project_id: str) -> dict:
    return read_json(_meta_path(project_id), {}) or {}


def _run_job(job: Job, pdf_path: Path | None) -> None:
    job.status = "running"
    try:
        for stage in job.stages:
            meta = _read_meta(job.project_id)
            job.current = stage
            job.write(f"== {stage}")
            if stage == "ingest":
                pipeline.ingest(job.project_id, pdf_path=pdf_path, workspace=WORKSPACE, log=job.write)
            elif stage == "inventory":
                try:
                    pipeline.inventory(job.project_id, workspace=WORKSPACE,
                                       set_num=meta.get("set_num") or None, log=job.write)
                except Exception as exc:  # noqa: BLE001 - inventory is optional for M1
                    job.write(f"inventory skipped: {type(exc).__name__}: {exc}")
                    continue
            elif stage == "analyze":
                pipeline.analyze(job.project_id, steps=job.steps, workspace=WORKSPACE, log=job.write)
            elif stage == "reconstruct":
                pipeline.reconstruct(job.project_id, workspace=WORKSPACE, log=job.write)
            job.done.append(stage)
        job.status = "done"
    except Exception as exc:  # noqa: BLE001 - surfaced to the UI
        job.status = "error"
        job.error = f"{type(exc).__name__}: {exc}"
        job.write(traceback.format_exc())
    finally:
        job.current = None
        job.finished = time.time()


def _start_job(project_id: str, stages: list[str], pdf_path: Path | None = None,
               steps: list[str] | None = None) -> Job:
    with _jobs_lock:
        running = _jobs.get(project_id)
        if running and running.status in ("queued", "running"):
            raise HTTPException(409, f"a job is already running for {project_id}")
        job = Job(project_id, stages, steps)
        _jobs[project_id] = job
    threading.Thread(target=_run_job, args=(job, pdf_path), daemon=True).start()
    return job


# --------------------------------------------------------------------------- project view

def _clean_part(part: str | None) -> str | None:
    if not part:
        return None
    return re.sub(r"\.dat$", "", part, flags=re.IGNORECASE)


def _inventory_rows(layout: ProjectLayout) -> list[dict]:
    inv = read_json(layout.set_inventory)
    if not inv:
        return []
    rows = []
    for r in inv.get("rows", []):
        if not r.get("buildable", True):
            continue
        rows.append({
            "ref": r.get("ref"),
            "ldraw_part": _clean_part(r.get("ldraw_part")),
            "ldraw_color": r.get("ldraw_color"),
            "rgb": r.get("rgb"),
            "name": r.get("name"),
            "color_name": r.get("color_name"),
            "quantity": r.get("quantity", 1),
            "img_url": r.get("img_url"),
        })
    return rows


def _state_steps(layout: ProjectLayout) -> dict[str, dict]:
    state = read_json(layout.model_state)
    if not state:
        return {}
    out: dict[str, dict] = {}
    groups = [state.get("main") or {}] + list((state.get("submodels") or {}).values())
    for g in groups:
        for st in g.get("steps", []):
            out[st["key"]] = st
    return out


def _step_parts(st: dict | None) -> list[dict]:
    if not st:
        return []
    parts = []
    for p in st.get("parts", []):
        parts.append({
            "ldraw_part": _clean_part(p.get("part")),
            "ldraw_color": p.get("color"),
            "quantity": int(p.get("quantity") or 1),
            "ref": p.get("set_ref"),
            "name": p.get("description") or "",
            "confidence": p.get("confidence"),
            "source": "ai",
        })
    return parts


def project_view(project_id: str) -> dict:
    layout = _layout(project_id)
    if not layout.root.exists():
        raise HTTPException(404, "project not found")
    meta = _read_meta(project_id)
    records = read_json(layout.steps_index) or []
    report = read_json(layout.ingest_report, {}) or {}
    inv = read_json(layout.set_inventory) or {}
    by_key = _state_steps(layout)
    steps = []
    for r in records:
        st = by_key.get(r["key"])
        analysis_exists = (layout.step_dir(r["key"]) / "ai_analysis.json").exists()
        steps.append({
            "key": r["key"],
            "step": r.get("step"),
            "level": r.get("level", "main"),
            "submodel": r.get("submodel"),
            "used_in_main_step": r.get("used_in_main_step"),
            "page": r.get("page"),
            "image": r.get("image"),
            "continuation_images": r.get("continuation_images", []),
            "parts_inventory_image": r.get("parts_inventory"),
            "parts": _step_parts(st) if analysis_exists else [],
            "analyzed": analysis_exists,
            "needs_review": bool(st.get("needs_review")) if st else False,
        })
    job = _jobs.get(project_id)
    return {
        "id": project_id,
        "title": meta.get("title") or inv.get("name") or project_id,
        "set_num": inv.get("set_num") or meta.get("set_num") or report.get("set_number_guess"),
        "pdf_name": meta.get("pdf_name"),
        **_set_info(meta, layout.root),
        "stages": {
            "ingest": layout.steps_index.exists(),
            "inventory": layout.set_inventory.exists(),
            "analyze": any(s["analyzed"] for s in steps),
            "reconstruct": layout.model_state.exists(),
        },
        "inventory": _inventory_rows(layout),
        "steps": steps,
        "records": _count_records(project_id),
        "job": job.to_dict() if job else None,
    }


# --------------------------------------------------------------------------- routes

@app.get("/health")
def health() -> dict:
    cfg = _cfg()
    base = cfg["ollama"]["base_url"].rstrip("/")
    models: list[str] = []
    ollama_ok = False
    try:
        resp = requests.get(f"{base}/api/tags", timeout=2)
        ollama_ok = resp.ok
        models = [m.get("name") for m in resp.json().get("models", [])] if resp.ok else []
    except requests.RequestException:
        pass
    from lego_mpd.rebrickable import find_api_key
    try:
        has_key = bool(find_api_key(cfg))
    except Exception:  # noqa: BLE001
        has_key = False
    return {
        "ok": True,
        "version": app.version,
        "ollama": {"ok": ollama_ok, "model": cfg["ollama"]["model"], "available": models},
        "rebrickable_key": has_key,
    }


@app.get("/projects")
def list_projects() -> list[dict]:
    out = []
    if WORKSPACE.exists():
        for d in sorted(WORKSPACE.glob("project_*"), key=lambda p: p.stat().st_mtime, reverse=True):
            pid = d.name.removeprefix("project_")
            meta = read_json(d / "project.json", {}) or {}
            steps = read_json(d / "steps_index.json") or []
            batch = meta.get("batch") or {}
            analyzed = sum(1 for _ in (d / "steps").glob("*/ai_analysis.json")) if (d / "steps").exists() else 0
            out.append({"id": pid, "title": meta.get("title") or pid, "pdf_name": meta.get("pdf_name"),
                        "steps": len(steps), "set_num": meta.get("set_num"),
                        **_set_info(meta, d),
                        "analyzed_steps": analyzed,
                        "batch_status": batch.get("status"), "batch_stage": batch.get("current")})
    # batch-processed sets (with a known set number) first, ordered by set number
    out.sort(key=lambda p: (p["set_num"] is None, p["set_num"] or ""))
    return out


def _set_info(meta: dict, root: Path) -> dict:
    """Model name, box photo and piece count written by batch_technic.py (absent for uploads)."""
    box = meta.get("box_image")
    return {
        "model_name": meta.get("model_name"),
        "box_image": box if box and (root / box).is_file() else None,
        "num_parts": meta.get("num_parts"),
        "year": meta.get("year"),
    }


def _project_id_for(filename: str) -> str:
    stem = Path(filename).stem
    m = re.search(r"\d{4,7}", stem)
    base = m.group(0) if m else (re.sub(r"[^A-Za-z0-9]+", "_", stem).strip("_")[:24] or "pdf")
    pid = base
    n = 2
    while (WORKSPACE / f"project_{pid}").exists():
        if _read_meta(pid).get("pdf_name") == filename:
            return pid  # re-upload of the same manual reuses its cache
        pid = f"{base}_{n}"
        n += 1
    return pid


def _normalize_set_num(raw: str | None) -> str | None:
    sn = (raw or "").strip()
    if not sn:
        return None
    return sn if "-" in sn else f"{sn}-1"


@app.post("/projects")
async def create_project(
    file: UploadFile = File(...),
    set_num: str = Form(""),
    title: str = Form(""),
) -> dict:
    name = Path(file.filename or "manual.pdf").name
    if not name.lower().endswith(".pdf"):
        raise HTTPException(400, "only .pdf files are accepted")
    UPLOADS.mkdir(parents=True, exist_ok=True)
    pid = _project_id_for(name)
    upload = UPLOADS / f"{pid}.pdf"
    upload.write_bytes(await file.read())
    layout = _layout(pid)
    layout.root.mkdir(parents=True, exist_ok=True)
    meta = _read_meta(pid)
    meta.update({"pdf_name": name, "set_num": _normalize_set_num(set_num) or meta.get("set_num"),
                 "title": title.strip() or meta.get("title"), "created": meta.get("created") or time.time()})
    write_json(_meta_path(pid), meta)
    job = _start_job(pid, ["ingest", "inventory"], pdf_path=upload)
    return {"id": pid, "job": job.to_dict()}


class RunRequest(BaseModel):
    stages: list[str]
    set_num: str | None = None
    steps: list[str] | None = None  # step keys for analyze, e.g. ["step_001", "step_002"]; None = all


@app.post("/projects/{project_id}/run")
def run_stages(project_id: str, body: RunRequest) -> dict:
    layout = _layout(project_id)
    if not layout.root.exists():
        raise HTTPException(404, "project not found")
    bad = [s for s in body.stages if s not in STAGES or s == "ingest"]
    if bad or not body.stages:
        raise HTTPException(400, f"stages must be among inventory, analyze, reconstruct (got {body.stages})")
    if body.set_num is not None:
        meta = _read_meta(project_id)
        meta["set_num"] = _normalize_set_num(body.set_num)
        write_json(_meta_path(project_id), meta)
    stages = list(body.stages)
    if "analyze" in stages and "reconstruct" not in stages:
        stages.append("reconstruct")
    return _start_job(project_id, stages, steps=body.steps).to_dict()


@app.get("/projects/{project_id}")
def get_project(project_id: str) -> dict:
    return project_view(project_id)


@app.get("/projects/{project_id}/job")
def get_job(project_id: str) -> dict:
    job = _jobs.get(project_id)
    if not job:
        return {"status": "idle"}
    return job.to_dict()


# --------------------------------------------------------------------------- step layout hint (M3)

def _model_bbox(image_path: Path, number_box: tuple[float, float, float, float] | None = None,
                regions: list[list[int]] | None = None
                ) -> tuple[list[int] | None, list[int], list[int] | None]:
    """Bounding box of the drawn model in a step picture: pixels that differ from the panel
    background and are not white margin, minus small specks and the step number.

    Also returns the box of the model *body*: the same, without drawn pieces that lie mostly
    inside an outlined new-part region. A new part drawn apart from the model ("in flight",
    with an arrow to where it goes) is its own piece, so it is left out of the body box, and
    the app can read its outline as "goes on that side of the model"."""
    import cv2
    import numpy as np
    from PIL import Image
    from lego_mpd.step_detector import background_color

    img = np.asarray(Image.open(image_path).convert("RGB"))
    h, w = img.shape[:2]
    bg = background_color(img)
    diff = np.abs(img.astype(int) - np.asarray(bg, dtype=int)).sum(axis=2)
    near_white = img.min(axis=2) > 225
    mask = ((diff > 45) & ~near_white).astype(np.uint8)
    n, labels, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    min_area = 0.002 * w * h
    comps = [(i, *(int(v) for v in stats[i])) for i in range(1, n) if stats[i][4] >= min_area]

    def flat_panel(i: int, x: int, y: int, bw: int, bh: int, area: int) -> bool:
        """A filled callout panel: large, fills its box and is mostly one colour."""
        if bw < 0.3 * w or area < 0.6 * bw * bh:
            return False
        px = img[y:y + bh, x:x + bw][labels[y:y + bh, x:x + bw] == i].astype(int)
        med = np.median(px, axis=0)
        return float((np.abs(px - med).sum(axis=1) < 30).mean()) > 0.55

    # callout / sub-step frames (thin outlines) and filled panels: they and everything inside
    # them are not the model being built
    frames = [(x, y, x + bw, y + bh) for i, x, y, bw, bh, area in comps
              if (bw > 0.35 * w and area < 0.08 * bw * bh) or flat_panel(i, x, y, bw, bh, area)]

    def inside_frame(x0: int, y0: int, x1: int, y1: int) -> bool:
        return any(fx0 <= x0 and fy0 <= y0 and x1 <= fx1 and y1 <= fy1 and (x0, y0, x1, y1) != (fx0, fy0, fx1, fy1)
                   for fx0, fy0, fx1, fy1 in frames)

    boxes = []
    for _i, x, y, bw, bh, area in comps:
        box = (x, y, x + bw, y + bh)
        if box in frames or inside_frame(*box):
            continue
        # separator rules between panels: very long and thin
        if max(bw, bh) > 12 * max(1, min(bw, bh)):
            continue
        # the step number (its position is known from the PDF), else small glyphs top-left
        if number_box is not None:
            nx0, ny0, nx1, ny1 = number_box
            if x < nx1 and x + bw > nx0 and y < ny1 and y + bh > ny0 and area < 0.03 * w * h:
                continue
        elif x + bw < 0.35 * w and y + bh < 0.4 * h and area < 0.03 * w * h:
            continue
        boxes.append(box)
    if not boxes:
        return None, [w, h], None

    def union(bs: list[tuple[int, int, int, int]]) -> list[int]:
        return [int(min(b[0] for b in bs)), int(min(b[1] for b in bs)),
                int(max(b[2] for b in bs)), int(max(b[3] for b in bs))]

    def in_region(b: tuple[int, int, int, int]) -> bool:
        area = max(1, (b[2] - b[0]) * (b[3] - b[1]))
        for r in regions or []:
            ix = max(0, min(b[2], r[2]) - max(b[0], r[0]))
            iy = max(0, min(b[3], r[3]) - max(b[1], r[1]))
            if ix * iy > 0.6 * area:
                return True
        return False

    model = union(boxes)
    body = [b for b in boxes if not in_region(b)]
    body_box = union(body) if body else None
    # only a real model body counts (not a leftover speck when the new part is most of the picture)
    if body_box is not None:
        area = lambda b: max(1, (b[2] - b[0]) * (b[3] - b[1]))  # noqa: E731
        if area(body_box) < 0.2 * area(model):
            body_box = None
    return model, [w, h], body_box


@app.get("/projects/{project_id}/steps/{step_key}/layout")
def get_step_layout(project_id: str, step_key: str) -> dict:
    """Where the new parts are drawn in a step picture, relative to the model (cached).

    `regions` are the boxes of the parts outlined as new (lime/red outline), `model_bbox` the box
    of everything drawn, `body_bbox` the same without new parts drawn apart from the model; all
    in diagram pixels. Used to rank placement suggestions by where the
    part appears from the current 3D view (docs/PDF_ASSISTED_BUILD.md, M3).
    """
    layout = _layout(project_id)
    if not re.match(r"^[A-Za-z0-9_]{1,64}$", step_key):
        raise HTTPException(400, "invalid step key")
    records = read_json(layout.steps_index) or []
    record = next((r for r in records if r["key"] == step_key), None)
    if not record or not record.get("image"):
        raise HTTPException(404, "step not found")
    step_dir = layout.step_dir(step_key)
    cache = step_dir / "layout_hint.json"
    cached = read_json(cache)
    if cached and cached.get("version") == 3:
        return cached
    report = read_json(layout.ingest_report, {}) or {}
    try:
        pipeline._new_part_zooms(record, layout, _cfg(), report)
    except Exception as exc:  # noqa: BLE001 - regions are an optional hint
        print(f"new-part regions failed for {step_key}: {exc}")
    regions = (read_json(step_dir / "new_parts.json") or {}).get("regions") or []
    number_box = None
    anchor = record.get("anchor_pdf_bbox")
    if anchor and record.get("crop_pixels"):
        k = float(_cfg()["pdf"]["dpi"]) / 72.0
        cx0, cy0 = record["crop_pixels"][:2]
        pad = 6
        number_box = (anchor[0] * k - cx0 - pad, anchor[1] * k - cy0 - pad,
                      anchor[2] * k - cx0 + pad, anchor[3] * k - cy0 + pad)
    bbox, size, body = _model_bbox(layout.abs(record["image"]), number_box, regions)
    result = {"version": 3, "step_key": step_key, "diagram_size": size, "model_bbox": bbox,
              "body_bbox": body, "regions": regions}
    write_json(cache, result)
    return result


# --------------------------------------------------------------------------- training records (M4)

MAX_RECORD_BYTES = 5_000_000


def _records_path(project_id: str) -> Path:
    return _layout(project_id).root / "training" / "step_records.jsonl"


def _count_records(project_id: str) -> int:
    path = _records_path(project_id)
    if not path.exists():
        return 0
    with path.open("r", encoding="utf-8") as f:
        return sum(1 for line in f if line.strip())


@app.post("/projects/{project_id}/records")
async def add_step_record(project_id: str, request: Request) -> dict:
    """Append one confirmed step (user placements + context) as a JSON line.

    These are the labelled examples for learning placement from the instruction images;
    format: docs/PDF_ASSISTED_BUILD.md, section "Training records".
    """
    layout = _layout(project_id)
    if not layout.root.exists():
        raise HTTPException(404, "project not found")
    body = await request.body()
    if len(body) > MAX_RECORD_BYTES:
        raise HTTPException(413, "record too large")
    try:
        record = json.loads(body)
    except json.JSONDecodeError as exc:
        raise HTTPException(400, f"invalid JSON: {exc}") from exc
    step = record.get("step") if isinstance(record, dict) else None
    step_key = (step.get("key") if isinstance(step, dict) else None) or (
        record.get("step_key") if isinstance(record, dict) else None
    )
    if not step_key:
        raise HTTPException(400, "record must be an object with step.key")
    record["server_received_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    path = _records_path(project_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    with _jobs_lock, path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")
    # the confirmed parts teach visual matching how they look in the manuals
    try:
        from lego_mpd.exemplars import add_from_record
        exemplars = add_from_record(layout.root, record)
    except Exception as exc:  # never lose the record over the exemplars
        print(f"exemplars for {project_id}/{step_key} failed: {exc}")
        exemplars = 0
    return {"ok": True, "records": _count_records(project_id), "exemplars": exemplars}


REBUILD_KEYS = ("step", "added_parts", "model_before", "connections", "recorded_at", "server_received_at")


@app.get("/projects/{project_id}/records")
def list_step_records(project_id: str) -> dict:
    """The confirmed steps, oldest first, with what a rebuild needs (poses, colours, step links).

    The app rebuilds the model and its part-to-step links from these (src/pdf/rebuildFromRecords.ts).
    """
    layout = _layout(project_id)
    if not layout.root.exists():
        raise HTTPException(404, "project not found")
    path = _records_path(project_id)
    records: list[dict] = []
    if path.exists():
        with path.open("r", encoding="utf-8") as f:
            for line in f:
                if not line.strip():
                    continue
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(rec, dict) and isinstance(rec.get("step"), dict):
                    records.append({k: rec[k] for k in REBUILD_KEYS if k in rec})
    return {"records": records}


@app.get("/projects/{project_id}/part-image/{ref}")
def get_part_image(project_id: str, ref: str) -> FileResponse:
    """Reference photo of an inventory row (Rebrickable), cached under workspace/_cache."""
    from lego_mpd.set_inventory import InventoryRow
    layout = _layout(project_id)
    inv = read_json(layout.set_inventory) or {}
    row = next((r for r in inv.get("rows", []) if r.get("ref") == ref), None)
    if not row or not row.get("img_url"):
        raise HTTPException(404, "no image for this part")
    url = row["img_url"]
    path = layout.rebrickable_cache / "img" / (re.sub(r"[^\w.-]", "_", url.rsplit("/", 1)[-1]) or ref)
    if not path.exists():
        # part_image() downloads into the cache; it returns None when offline
        from lego_mpd.set_inventory import part_image
        if part_image(InventoryRow.model_validate(row), layout.rebrickable_cache) is None or not path.exists():
            raise HTTPException(404, "image unavailable")
    return FileResponse(path, headers={"Cache-Control": "max-age=86400"})


@app.get("/projects/{project_id}/files/{file_path:path}")
def get_file(project_id: str, file_path: str) -> FileResponse:
    root = _layout(project_id).root.resolve()
    target = (root / file_path).resolve()
    if root not in target.parents or not target.is_file():
        raise HTTPException(404, "file not found")
    if target.suffix.lower() not in (".png", ".jpg", ".jpeg", ".json", ".mpd"):
        raise HTTPException(403, "file type not served")
    return FileResponse(target)
