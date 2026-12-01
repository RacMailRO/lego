"""Batch AI processing of a folder of LEGO instruction PDFs (e.g. technic_2025_instructions).

For every set it creates a PDF-service project (same workspace as server.py, so the web app's
"Construire din PDF" tab lists it with the box photo and the model name) and runs
ingest -> inventory -> analyze (Gemma/Ollama) -> reconstruct.

PDF choice per set: when a set has several booklets and a unified PDF (`<set>_combined.pdf`),
only the unified one is processed - the largest candidate wins. Sets that share a folder but are
different models (42233-1..8, one leaflet each) stay separate projects.

The folder's manifest.json (written by lego_mpd.technic_batch in the pdf2mpd repo) gives the set
name, year, piece count and box photo. Without a manifest, every sub-folder is one set named after
the folder, and the largest PDF in it is processed.

Examples (from pdf_service/):
  python batch_technic.py                                   # all sets, all stages
  python batch_technic.py --list                            # only show what would be processed
  python batch_technic.py --only 42211 42233-1 --steps 1-5
  python batch_technic.py --stages ingest,inventory         # no Ollama needed
  python batch_technic.py --max-parts 300 --limit 10
  python batch_technic.py --dir "D:/other/folder" --force
"""
from __future__ import annotations

import argparse
import gc
import shutil
import sys
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import requests

SERVICE_ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(SERVICE_ROOT))

from lego_mpd import pipeline  # noqa: E402
from lego_mpd.settings import DEFAULT_CONFIG, load_config  # noqa: E402
from lego_mpd.workspace import ProjectLayout, read_json, write_json  # noqa: E402

WORKSPACE = SERVICE_ROOT / "workspace"
DEFAULT_DIR = Path(r"C:\temp\ai\lego pdf2mpd\technic_2025_instructions")
STATUS_FILE = WORKSPACE / "technic_batch_status.json"
STAGES = ("ingest", "inventory", "analyze", "reconstruct")
BOX_THUMB_PX = 360


# --------------------------------------------------------------------------- set discovery

def _pdf_size(p: Path) -> int:
    try:
        return p.stat().st_size
    except OSError:
        return -1


def pick_pdf(candidates: list[Path]) -> Path | None:
    """The unified PDF is the largest file among the set's booklets + combined PDF."""
    existing = sorted({p.resolve() for p in candidates if p.is_file() and p.suffix.lower() == ".pdf"},
                      key=lambda p: (_pdf_size(p), "combined" in p.name.lower()), reverse=True)
    return existing[0] if existing else None


def sets_from_manifest(root: Path, manifest: dict) -> list[dict[str, Any]]:
    out = []
    for s in manifest.get("sets") or []:
        set_num = str(s.get("set_num") or "").strip()
        if not set_num:
            continue
        base = str(s.get("base_num") or set_num.split("-")[0])
        folder = root / base
        cands: list[Path] = []
        if s.get("primary_pdf"):
            cands.append(Path(s["primary_pdf"]))
        cands += [Path(b["local_path"]) for b in s.get("booklets") or [] if b.get("local_path")]
        # a unified PDF belongs to this set only when its name says so (42233-1..8 share a folder)
        if folder.is_dir():
            cands += list(folder.glob(f"{set_num}*combined*.pdf"))
        # manifest paths may point to an old location: re-anchor them on the folder given
        cands += [folder / p.name for p in list(cands) if not p.is_file()]
        box = Path(s["box_image"]) if s.get("box_image") else None
        if box and not box.is_file():
            box = root / "box_images" / box.name
        if not box or not box.is_file():
            box = root / "box_images" / f"{set_num}.jpg"
        out.append({
            "set_num": set_num,
            "base_num": base,
            "name": s.get("name") or set_num,
            "year": s.get("year"),
            "num_parts": int(s.get("num_parts") or 0),
            "booklets": len(s.get("booklets") or []),
            "pdf": pick_pdf(cands),
            "box_image": box if box.is_file() else None,
        })
    return out


def sets_from_folders(root: Path) -> list[dict[str, Any]]:
    out = []
    for folder in sorted(p for p in root.iterdir() if p.is_dir() and p.name != "box_images"):
        pdfs = list(folder.glob("*.pdf"))
        if not pdfs:
            continue
        set_num = folder.name if "-" in folder.name else f"{folder.name}-1"
        box = root / "box_images" / f"{set_num}.jpg"
        out.append({
            "set_num": set_num, "base_num": folder.name, "name": set_num, "year": None,
            "num_parts": 0, "booklets": len(pdfs), "pdf": pick_pdf(pdfs),
            "box_image": box if box.is_file() else None,
        })
    return out


def discover(root: Path) -> list[dict[str, Any]]:
    manifest = read_json(root / "manifest.json")
    sets = sets_from_manifest(root, manifest) if manifest else sets_from_folders(root)
    sets.sort(key=lambda s: (s["num_parts"] or 10**9, s["set_num"]))
    return sets


def project_id_for(set_num: str) -> str:
    return "set_" + set_num.replace("-", "_")


# --------------------------------------------------------------------------- helpers

def ollama_ok() -> bool:
    cfg = load_config(DEFAULT_CONFIG)
    base = cfg["ollama"]["base_url"].rstrip("/")
    try:
        return requests.get(f"{base}/api/tags", timeout=3).ok
    except requests.RequestException:
        return False


def write_box_thumb(src: Path, dest: Path) -> None:
    """Small JPEG for the sidebar list (the originals are up to ~7 MB)."""
    if dest.is_file() and dest.stat().st_mtime >= src.stat().st_mtime:
        return
    try:
        from PIL import Image
        with Image.open(src) as im:
            im = im.convert("RGB")
            im.thumbnail((BOX_THUMB_PX, BOX_THUMB_PX))
            im.save(dest, "JPEG", quality=85)
    except Exception:  # noqa: BLE001 - fall back to the original photo
        shutil.copyfile(src, dest)


def write_meta(layout: ProjectLayout, entry: dict[str, Any]) -> dict:
    layout.root.mkdir(parents=True, exist_ok=True)
    meta_path = layout.root / "project.json"
    meta = read_json(meta_path, {}) or {}
    meta.update({
        "title": f"{entry['set_num']} {entry['name']}",
        "model_name": entry["name"],
        "set_num": entry["set_num"],
        "year": entry["year"],
        "num_parts": entry["num_parts"],
        "pdf_name": entry["pdf"].name,
        "source_pdf": entry["pdf"].as_posix(),
        "source": "batch_technic",
        "created": meta.get("created") or time.time(),
    })
    if entry["box_image"]:
        write_box_thumb(entry["box_image"], layout.root / "box.jpg")
        meta["box_image"] = "box.jpg"
    write_json(meta_path, meta)
    return meta


def set_batch_state(layout: ProjectLayout, **state: Any) -> None:
    meta_path = layout.root / "project.json"
    meta = read_json(meta_path, {}) or {}
    meta["batch"] = {**(meta.get("batch") or {}), **state, "updated": time.time()}
    write_json(meta_path, meta)


def analyzed_count(layout: ProjectLayout) -> tuple[int, int]:
    records = read_json(layout.steps_index) or []
    done = sum(1 for r in records if (layout.step_dir(r["key"]) / "ai_analysis.json").exists())
    return done, len(records)


# --------------------------------------------------------------------------- run

def process_set(entry: dict[str, Any], stages: list[str], steps: list[str] | None,
                force: bool, log) -> dict[str, Any]:
    pid = project_id_for(entry["set_num"])
    layout = ProjectLayout(WORKSPACE / f"project_{pid}")
    write_meta(layout, entry)
    result: dict[str, Any] = {"set_num": entry["set_num"], "name": entry["name"], "project": pid,
                              "pdf": entry["pdf"].as_posix(), "stages": {}}
    t0 = time.perf_counter()
    for stage in stages:
        ts = time.perf_counter()
        set_batch_state(layout, status="running", current=stage)
        try:
            if stage == "ingest":
                if not force and pipeline.ingest_is_current(pid, entry["pdf"], workspace=WORKSPACE):
                    log("  ingest: cached")
                else:
                    rep = pipeline.ingest(pid, pdf_path=entry["pdf"], workspace=WORKSPACE, force=force, log=log)
                    rep = rep[1] if isinstance(rep, tuple) else rep
                    log(f"  ingest: {rep.get('page_count')} pages, {rep.get('detected_step_count')} steps")
            elif stage == "inventory":
                if layout.set_inventory.exists() and not force:
                    log("  inventory: cached")
                else:
                    pipeline.inventory(pid, workspace=WORKSPACE, set_num=entry["set_num"], log=log)
            elif stage == "analyze":
                pipeline.analyze(pid, steps=steps, workspace=WORKSPACE, force=force, log=log)
            elif stage == "reconstruct":
                pipeline.reconstruct(pid, workspace=WORKSPACE, log=log)
            result["stages"][stage] = {"status": "ok", "seconds": round(time.perf_counter() - ts, 1)}
        except Exception as exc:  # noqa: BLE001 - one bad manual must not stop the batch
            msg = f"{type(exc).__name__}: {exc}"
            log(f"  !! {stage} failed: {msg}")
            result["stages"][stage] = {"status": "error", "error": msg,
                                       "seconds": round(time.perf_counter() - ts, 1)}
            with (WORKSPACE / "technic_batch_errors.log").open("a", encoding="utf-8") as f:
                f.write(f"\n=== {datetime.now().isoformat()} {entry['set_num']} {stage}\n{traceback.format_exc()}")
            if stage in ("ingest", "analyze"):
                break  # later stages need this one
    done, total = analyzed_count(layout)
    ok = all(s["status"] == "ok" for s in result["stages"].values())
    result.update(status="ok" if ok else "error", seconds=round(time.perf_counter() - t0, 1),
                  analyzed_steps=done, steps=total)
    set_batch_state(layout, status=result["status"], current=None, analyzed_steps=done, steps=total,
                    error=next((s.get("error") for s in result["stages"].values() if s.get("error")), None))
    return result


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dir", type=Path, default=DEFAULT_DIR, help="folder with <set>/ PDFs, box_images/, manifest.json")
    ap.add_argument("--stages", default=",".join(STAGES), help="comma list among " + ",".join(STAGES))
    ap.add_argument("--only", nargs="*", help="set numbers (42211, 42233-1) to process")
    ap.add_argument("--steps", default=None, help="analyze only these steps, e.g. 1-5 or 2,3")
    ap.add_argument("--max-parts", type=int, default=0, help="skip sets with more pieces")
    ap.add_argument("--limit", type=int, default=0, help="process at most N sets")
    ap.add_argument("--force", action="store_true", help="redo stages even when cached")
    ap.add_argument("--list", action="store_true", help="print the plan and exit")
    args = ap.parse_args(argv)

    root: Path = args.dir
    if not root.is_dir():
        print(f"Folder not found: {root}")
        return 2
    stages = [s.strip() for s in args.stages.split(",") if s.strip()]
    bad = [s for s in stages if s not in STAGES]
    if bad:
        print(f"Unknown stages: {bad}")
        return 2
    steps = pipeline.expand_steps(args.steps.split(",")) if args.steps else None

    sets = discover(root)
    if args.only:
        wanted = {x.strip().lower() for x in args.only}
        sets = [s for s in sets if s["set_num"].lower() in wanted or s["base_num"].lower() in wanted]
    if args.max_parts > 0:
        sets = [s for s in sets if s["num_parts"] <= args.max_parts]
    missing = [s for s in sets if not s["pdf"]]
    sets = [s for s in sets if s["pdf"]]
    if args.limit > 0:
        sets = sets[: args.limit]

    print(f"{len(sets)} sets to process from {root}")
    for s in sets:
        mb = _pdf_size(s["pdf"]) / 1e6
        note = f" (unified from {s['booklets']} booklets)" if s["booklets"] > 1 else ""
        print(f"  {s['set_num']:<9} {s['num_parts']:>5} pcs  {s['name'][:44]:<44} {s['pdf'].name} {mb:.0f} MB{note}"
              f"{'' if s['box_image'] else '  [no box photo]'}")
    for s in missing:
        print(f"  {s['set_num']:<9} -- no PDF found, skipped")
    if args.list or not sets:
        return 0

    if "analyze" in stages and not ollama_ok():
        print("\n!! Ollama is not reachable: the AI analysis needs `ollama serve` with the model from config.yaml.")
        print("   Running without analyze/reconstruct (use --stages ingest,inventory to silence this).")
        stages = [s for s in stages if s not in ("analyze", "reconstruct")]

    WORKSPACE.mkdir(parents=True, exist_ok=True)
    prior = read_json(STATUS_FILE, {}) or {}
    results: dict[str, dict] = {r["set_num"]: r for r in prior.get("results", [])}
    status = {"started_at": datetime.now(timezone.utc).isoformat(), "source_dir": root.as_posix(),
              "stages": stages, "planned": [s["set_num"] for s in sets]}
    t_all = time.perf_counter()
    for i, entry in enumerate(sets, 1):
        print(f"\n=== [{i}/{len(sets)}] {entry['set_num']} {entry['name']} ({entry['num_parts']} pcs) ===")
        results[entry["set_num"]] = process_set(entry, stages, steps, args.force, log=lambda *a, **_k: print(*a))
        r = results[entry["set_num"]]
        print(f"  -> {r['status']}, {r['analyzed_steps']}/{r['steps']} steps analyzed, {r['seconds']}s")
        status.update(updated_at=datetime.now(timezone.utc).isoformat(), results=list(results.values()))
        write_json(STATUS_FILE, status)
        gc.collect()

    planned = [results[s["set_num"]] for s in sets]
    ok = sum(1 for r in planned if r["status"] == "ok")
    print(f"\nDone in {time.perf_counter() - t_all:.0f}s: {ok} ok, {len(planned) - ok} with errors.")
    print(f"Status: {STATUS_FILE}")
    for r in planned:
        if r["status"] != "ok":
            err = next((v.get("error") for v in r["stages"].values() if v.get("error")), "")
            print(f"  {r['set_num']}: {err}")
    return 0 if ok == len(planned) else 1


if __name__ == "__main__":
    raise SystemExit(main())
