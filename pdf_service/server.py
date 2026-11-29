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
            out.append({"id": pid, "title": meta.get("title") or pid, "pdf_name": meta.get("pdf_name"),
                        "steps": len(steps), "set_num": meta.get("set_num")})
    return out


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
    return {"ok": True, "records": _count_records(project_id)}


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
