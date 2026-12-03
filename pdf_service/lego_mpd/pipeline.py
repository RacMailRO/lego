"""Stage orchestration. Every stage reads/writes files under workspace/project_<id>/,
so later stages (prompt tuning, part resolution, export) never re-render PDFs."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
import json
import os
import shutil
import threading
import time

from .settings import load_config, project_settings, project_dir_for
from .workspace import ProjectLayout, file_sha256, read_json, write_json
from .pdf_processor import download_pdf, render_pdf, extract_text_spans
import re
from .step_detector import (find_step_anchors, check_sequence, segment_page, save_step_outputs,
                            draw_overlay, create_contact_sheet, page_has_content, save_page_content,
                            promote_inventories, detect_highlight_color, outlined_regions,
                            background_color)
import numpy as np
from PIL import Image

INGEST_VERSION = "10"  # bump when step/inventory extraction changes, so batch re-ingests

ELEMENT_ID_RE = re.compile(r"^\d{6,7}$")


def open_project(project: str | Path | None = None, config_path=None, workspace=None):
    """Accept a project name ("6658271") or a project folder path."""
    cfg = load_config(config_path)
    if project and Path(project).is_dir() and (Path(project) / "source").exists():
        root = Path(project)
        name = root.name.removeprefix("project_")
    else:
        name, _ = project_settings(cfg, str(project) if project else None)
        root = project_dir_for(cfg, name, workspace)
    _, settings = project_settings(cfg, name)
    return cfg, name, settings, ProjectLayout(root)


# --------------------------------------------------------------------------- MVP-01
def survey_pages(rendered: list[Path], thumb: int = 300) -> dict:
    """Background colour and content per page. Instruction pages share the manual's dominant
    background; covers, ads and parts lists usually do not."""
    from .step_detector import background_color, ink_mask, find_footer
    info = []
    for path in rendered:
        im = Image.open(path).convert("RGB")
        im.thumbnail((thumb, thumb))
        a = np.array(im)
        bg = background_color(a)
        ink = ink_mask(a, bg)
        footer = find_footer(a, bg)
        if footer is not None:
            ink[footer:, :] = False
        ink[int(a.shape[0] * 0.94):, :] = False
        info.append({"bg": [int(v) for v in bg], "content": float(ink.mean())})
    keys = [tuple(v // 16 for v in i["bg"]) for i in info]
    dominant = max(set(keys), key=keys.count) if keys else None
    pages = [n + 1 for n, (i, k) in enumerate(zip(info, keys))
             if k == dominant and i["content"] >= 0.015]
    return {"background": [v * 16 + 8 for v in dominant] if dominant else None,
            "instruction_pages": pages, "pages": info}


def page_steps(anchor_pages: list[dict], instruction_pages: list[int]) -> list[dict]:
    """One synthetic step anchor (top-left corner) per instruction page."""
    out, n = [], 0
    for p in anchor_pages:
        anchors = []
        if p["page_index"] + 1 in instruction_pages:
            n += 1
            anchors = [{"step": n, "key": f"step_{n:03d}", "level": "main", "submodel": None,
                        "x0": 0.0, "y0": 0.0, "x1": 1.0, "y1": 1.0, "cx": 0.5, "cy": 0.5, "size": 0,
                        "source": "page", "page_index": p["page_index"]}]
        out.append({**p, "anchors": anchors, "sub_steps": []})
    return out


def guess_set_number(pages: list[dict]) -> str | None:
    """Set numbers are printed on the cover (e.g. 60484): first 4-6 digit number on page 1-2."""
    for page in pages[:2]:
        for s in sorted(page["spans"], key=lambda s: -s["size"]):
            if re.fullmatch(r"\d{4,6}", s["text"]):
                return f"{s['text']}-1"
    return None


def element_id_spans(page: dict) -> list[dict]:
    return [s for s in page["spans"] if ELEMENT_ID_RE.match(s["text"])]


def page_letters(page: dict) -> int:
    return sum(len(re.findall(r"[^\W\d_]", s["text"])) for s in page["spans"])


def pair_quantities(page: dict, element_ids: list[dict]) -> list[dict]:
    """Printed parts lists show 'Nx' right above (or left of) each element ID."""
    from .pdf_processor import QTY_RE
    qtys = [s for s in page["spans"] if QTY_RE.match(s["text"].replace(" ", ""))]
    out = []
    for e in element_ids:
        near = [q for q in qtys if q["cy"] <= e["cy"] + 2 and abs(q["x0"] - e["x0"]) < 3 * (e["y1"] - e["y0"]) + 6
                and e["cy"] - q["cy"] < 4 * (e["y1"] - e["y0"]) + 8]
        q = min(near, key=lambda q: (e["cy"] - q["cy"]) + abs(q["x0"] - e["x0"])) if near else None
        out.append({"element_id": e["text"], "bbox_pt": [e["x0"], e["y0"], e["x1"], e["y1"]],
                    "quantity": int(QTY_RE.match(q["text"].replace(" ", "")).group(1)) if q else None})
    return out


def ingest_is_current(project, pdf_path, config_path=None, workspace=None) -> bool:
    cfg, name, settings, layout = open_project(project, config_path, workspace)
    rep = read_json(layout.ingest_report)
    return bool(rep) and layout.steps_index.exists() and rep.get("ingest_version") == INGEST_VERSION \
        and rep.get("dpi") == cfg["pdf"]["dpi"] and rep.get("pdf_sha256") == file_sha256(pdf_path)


@contextmanager
def _single_thread_cv():
    """Avoid OpenCV spawning N*workers threads inside parallel CPU thread pools."""
    import cv2
    prev = cv2.getNumThreads()
    cv2.setNumThreads(1)
    try:
        yield
    finally:
        cv2.setNumThreads(prev)


def ingest(project: str | None = None, pdf_path: Path | None = None, url: str | None = None,
           workspace=None, config_path=None, force: bool = False, log=print):
    from .timing import Timer
    cfg, name, settings, layout = open_project(project, config_path, workspace)
    layout.ensure()
    timer = Timer("ingest", name, log=log, live_min_s=1.0)

    if pdf_path:
        src = Path(pdf_path)
        if not src.exists():
            raise FileNotFoundError(src)
        if not layout.source_pdf.exists() or file_sha256(src) != file_sha256(layout.source_pdf):
            shutil.copyfile(src, layout.source_pdf)
            force = True
    elif not layout.source_pdf.exists():
        source_url = url or settings.get("pdf_url")
        if not source_url:
            raise ValueError("No --pdf, --url or pdf_url in config for this project")
        with timer.section("download"):
            download_pdf(source_url, layout.source_pdf)
        force = True

    pdf_hash = file_sha256(layout.source_pdf)
    previous = read_json(layout.ingest_report, {}) or {}
    if previous.get("pdf_sha256") != pdf_hash or previous.get("dpi") != cfg["pdf"]["dpi"]:
        force = True

    dpi = int(cfg["pdf"]["dpi"])
    with timer.section("render_pages", dpi=dpi, cached=not force) as sec:
        rendered = render_pdf(layout.source_pdf, layout.pages_dir, dpi=dpi, force=force)
        sec.meta["pages"] = len(rendered)

    with timer.section("text_layer"):
        pages = extract_text_spans(layout.source_pdf)
    ocr_pages = []
    ocr_mode = cfg.get("ocr", {}).get("mode", "auto")
    if ocr_mode != "never":
        from .ocr import page_needs_ocr, ocr_page_spans
        cache = layout.root / "ocr_spans.json"
        cached = read_json(cache, {}) if not force else {}
        if cached.get("pdf_sha256") != pdf_hash or cached.get("dpi") != dpi:
            cached = {"pdf_sha256": pdf_hash, "dpi": dpi, "pages": {}}
        pt_per_px = 72.0 / dpi
        ocr_needed = [
            (page, image_path)
            for page, image_path in zip(pages, rendered)
            if ocr_mode == "always" or page_needs_ocr(page)
        ]
        ocr_jobs = [
            (str(page["page_index"]), page["page_index"] + 1, image_path)
            for page, image_path in ocr_needed
            if str(page["page_index"]) not in cached["pages"]
        ]
        if len(ocr_jobs) > 1:
            def _ocr_worker(job):
                key, page_num, image_path = job
                t0 = time.perf_counter()
                img = np.array(Image.open(image_path).convert("RGB"))
                spans = ocr_page_spans(img, pt_per_px=pt_per_px)
                return key, page_num, spans, time.perf_counter() - t0

            max_ocr_workers = min(len(ocr_jobs), max(2, min(6, (os.cpu_count() or 4) // 2)))
            with _single_thread_cv(), ThreadPoolExecutor(max_workers=max_ocr_workers) as pool:
                for key, page_num, spans, dt in pool.map(_ocr_worker, ocr_jobs):
                    cached["pages"][key] = spans
                    timer.add("ocr", dt, page=page_num)
        elif len(ocr_jobs) == 1:
            key, page_num, image_path = ocr_jobs[0]
            with timer.section("ocr", page=page_num):
                img = np.array(Image.open(image_path).convert("RGB"))
                cached["pages"][key] = ocr_page_spans(img, pt_per_px=pt_per_px)
        for page, _ in ocr_needed:
            key = str(page["page_index"])
            page["spans"] = page["spans"] + cached["pages"][key]
            ocr_pages.append(page["page_index"] + 1)
        if ocr_pages:
            write_json(cache, cached)

    with timer.section("step_anchors"):
        anchor_pages = find_step_anchors(pages, settings.get("expected_steps_by_page"))
    with timer.section("page_survey"):
        survey = survey_pages(rendered)
        parts_list_idx = {p["page_index"] for p in pages if len(element_id_spans(p)) >= 5}
        # number-less manuals: instruction pages have (almost) no words; title pages, ads and the
        # printed parts list are excluded
        survey["instruction_pages"] = [n for n in survey["instruction_pages"]
                                       if n - 1 not in parts_list_idx and page_letters(pages[n - 1]) <= 20]
    step_mode = settings.get("step_mode", "auto")
    n_main = sum(1 for p in anchor_pages for a in p["anchors"] if a["level"] == "main")
    preview_for: dict[int, int] = {}     # build page -> page that only presents its parts
    highlight, highlight_scores = None, {}
    if step_mode == "pages" or (step_mode == "auto" and n_main < 0.3 * len(survey["instruction_pages"])):
        # Number-less manuals (recent City / 4+ sets): every instruction page is one step,
        # except "parts preview" pages (parts shown on their own, e.g. in hands) that precede
        # a page where the same parts appear outlined on the model.
        with timer.section("highlight_survey"):
            imgs = {n: np.array(Image.open(rendered[n - 1]).convert("RGB")) for n in survey["instruction_pages"]}
            highlight, highlight_scores = detect_highlight_color(list(imgs.values()))
            outlined = {n: len(outlined_regions(im, highlight)) if highlight else 0 for n, im in imgs.items()}
            del imgs
        pages_list = survey["instruction_pages"]
        for a, b in zip(pages_list, pages_list[1:]):
            if b == a + 1 and outlined[a] == 0 and outlined[b] > 0 and a != pages_list[0]:
                preview_for[b] = a
        anchor_pages = page_steps(anchor_pages, [n for n in pages_list if n not in preview_for.values()])
        step_mode = "pages"
    else:
        step_mode = "numbers"
    sequence = check_sequence(anchor_pages, settings.get("expected_step_count"))

    records, page_summaries, parts_list_pages, unassigned_pages = [], [], [], []
    last_main_page = max((p["page_index"] for p in anchor_pages for a in p["anchors"]
                          if a["level"] == "main"), default=-1)
    segs = []
    if len(rendered) > 1:
        def _seg_worker(item):
            page, anchors, image_path = item
            t0 = time.perf_counter()
            seg = segment_page(page, anchors, image_path, cfg)
            seg.pop("image"); seg.pop("owners", None)   # keep memory flat; reloaded below
            return page["page_index"] + 1, seg, time.perf_counter() - t0

        max_seg_workers = min(len(rendered), max(2, min(8, os.cpu_count() or 4)))
        with _single_thread_cv(), ThreadPoolExecutor(max_workers=max_seg_workers) as pool:
            for page_num, seg, dt in pool.map(_seg_worker, zip(pages, anchor_pages, rendered)):
                segs.append(seg)
                timer.add("segment", dt, page=page_num)
    else:
        for page, anchors, image_path in zip(pages, anchor_pages, rendered):
            with timer.section("segment", page=page["page_index"] + 1):
                seg = segment_page(page, anchors, image_path, cfg)
            seg.pop("image"); seg.pop("owners", None)   # keep memory flat; reloaded below
            segs.append(seg)
    promoted = promote_inventories(segs)
    overlay_futures = []
    max_ov_workers = min(max(1, len(rendered)), max(2, min(4, os.cpu_count() or 2)))
    with ThreadPoolExecutor(max_workers=max_ov_workers) as overlay_pool:
        def _overlay_worker(seg_snap, out_overlay, page_num):
            t0 = time.perf_counter()
            draw_overlay(seg_snap, out_overlay)
            return page_num, time.perf_counter() - t0

        for page, anchors, image_path, seg in zip(pages, anchor_pages, rendered, segs):
            seg["image"] = np.array(Image.open(image_path).convert("RGB"))
            overlay = layout.pages_dir / f"{image_path.stem}_overlay.png"
            if anchors["anchors"] or seg["callouts"]:
                seg_snap = {
                    "image": seg["image"],
                    "scale": seg["scale"],
                    "separators_px": list(seg["separators_px"]),
                    "callouts": [dict(c) for c in seg["callouts"]],
                    "steps": [dict(s) for s in seg["steps"]],
                }
                overlay_futures.append(overlay_pool.submit(_overlay_worker, seg_snap, overlay, page["page_index"] + 1))
            with timer.section("save_crops", page=page["page_index"] + 1):
                page_records = save_step_outputs(seg, page["page_index"] + 1, layout)
                preview = preview_for.get(page["page_index"] + 1)
                if preview and page_records and not page_records[0]["parts_inventory"]:
                    prev_img = np.array(Image.open(rendered[preview - 1]).convert("RGB"))
                    target = layout.step_dir(page_records[0]["key"]) / "parts_inventory.png"
                    save_page_content(prev_img, background_color(prev_img).tolist(), target)
                    page_records[0]["parts_inventory"] = {"bbox_px": None, "method": "parts-preview-page",
                                                          "page": preview, "image": target.as_posix()}
            role = "steps" if page_records else "other"
            if not page_records:
                element_ids = element_id_spans(page)
                if len(element_ids) >= 5:
                    role = "parts_list"
                    parts_list_pages.append({"page": page["page_index"] + 1,
                                             "element_ids": pair_quantities(page, element_ids)})
                elif page["page_index"] + 1 in preview_for.values():
                    role = "parts_preview"
                elif records and page["page_index"] <= last_main_page + 1 and \
                        page_has_content(seg["image"], seg["background"]):
                    # A page without step numbers continues the previous step (big steps
                    # and sub-step sequences often run over to the next page).
                    prev = records[-1]
                    cont = Path(prev["image"]).parent / f"continuation_{len(prev['continuation_images']) + 1:02d}.png"
                    save_page_content(seg["image"], seg["background"], cont)
                    prev["continuation_images"].append(cont.as_posix())
                    role = f"continuation_of:{prev['key']}"
                else:
                    unassigned_pages.append(page["page_index"] + 1)
            records += page_records
            seg.pop("image")
            page_summaries.append({"page": page["page_index"] + 1, "role": role,
                                   "steps": [a["key"] for a in anchors["anchors"]],
                                   "sub_steps": [a["step"] for a in anchors.get("sub_steps", [])],
                                   "callouts": [{"kind": c["kind"], "step": c.get("step")} for c in seg["callouts"]],
                                   "column_separators_px": seg["separators_px"],
                                   "ocr": page["page_index"] + 1 in ocr_pages})
        for fut in overlay_futures:
            page_num, dt = fut.result()
            timer.add("overlay", dt, page=page_num)
    for order, r in enumerate(records):   # document (build) order
        r["order"] = order
        _relativize(r, layout)
    write_json(layout.steps_index, records)
    if parts_list_pages:
        write_json(layout.parts_list, {"source": "printed parts list (element IDs)",
                                       "pages": parts_list_pages})
    for r in records:
        write_json(layout.step_dir(r["key"]) / "step_meta.json", r)
    if step_mode == "numbers" and records:
        with timer.section("highlight_survey"):
            sample = records[:: max(1, len(records) // 30)]
            highlight, highlight_scores = detect_highlight_color(
                [np.array(Image.open(layout.abs(r["image"])).convert("RGB")) for r in sample])
    with timer.section("contact_sheet"):
        create_contact_sheet(records, layout.contact_sheet, root=layout.root)

    report = {
        "project": name, "ingest_version": INGEST_VERSION, "step_mode": step_mode,
        "set_number_guess": guess_set_number(pages),
        "highlight_color": highlight, "highlight_scores": highlight_scores,
        "parts_preview_pages": sorted(preview_for.values()),
        "instruction_pages": survey["instruction_pages"], "page_background": survey["background"],
        "source_pdf": layout.source_pdf.as_posix(), "pdf_sha256": pdf_hash,
        "dpi": dpi, "page_count": len(rendered), "ocr_pages": ocr_pages,
        "detected_step_count": len(records), "sequence_check": sequence,
        "steps_with_inventory": [r["key"] for r in records if r["parts_inventory"]],
        "parts_list_pages": [p["page"] for p in parts_list_pages],
        "inventory_boxes_promoted_by_position": promoted,
        "element_ids_found": sum(len(p["element_ids"]) for p in parts_list_pages),
        "unassigned_pages": unassigned_pages,
        "pages": page_summaries,
        "review": "Check contact_sheet.png and pages/*_overlay.png (green=step, blue=inventory, "
                  "magenta=callout, cyan=column separator, red=step number).",
    }
    report["timing"] = {"total_seconds": timer.finish(layout.root)["total_seconds"]}
    write_json(layout.ingest_report, report)
    return layout.root, report


def _relativize(record: dict, layout: ProjectLayout):
    record["image"] = layout.rel(record["image"])
    record["continuation_images"] = [layout.rel(p) for p in record["continuation_images"]]
    if record.get("parts_inventory"):
        record["parts_inventory"]["image"] = layout.rel(record["parts_inventory"]["image"])
    for item in record.get("inventory_items", []):
        item["image"] = layout.rel(item["image"])
    for co in record.get("callouts", []):
        co["image"] = layout.rel(co["image"])


# --------------------------------------------------------------------------- MVP-02
def expand_steps(steps: list[str] | None) -> list[str] | None:
    """["1-5", "8", "sub02"] -> ["1", "2", "3", "4", "5", "8", "sub02"]"""
    if not steps:
        return None
    out = []
    for s in steps:
        s = s.strip()
        if re.fullmatch(r"\d+-\d+", s):
            a, b = (int(x) for x in s.split("-"))
            out += [str(i) for i in range(min(a, b), max(a, b) + 1)]
        elif s:
            out.append(s)
    return out


def select_records(records: list[dict], steps: list[str] | None) -> list[dict]:
    """steps: e.g. ["1-5", "8", "sub02_step_003", "sub02"]; None = all."""
    steps = expand_steps(steps)
    if not steps:
        return records
    wanted = set(steps)
    out = []
    for r in records:
        if r["key"] in wanted or (r["level"] == "main" and str(r["step"]) in wanted) \
                or (r.get("submodel") and r["submodel"] in wanted):
            out.append(r)
    return out


def _track(record: dict) -> str:
    return record.get("submodel") or "main"


def crosscheck(record: dict, analysis, outlined_regions: int = 0) -> dict:
    detected = [i["quantity"] for i in record.get("inventory_items", [])]
    ai_q = [i.quantity for i in analysis.inventory_items]
    ai_total = sum(q or 1 for q in ai_q) if ai_q else None
    det_total = sum(detected) if detected else None
    messages, match = [], None
    if detected and ai_q:
        match = sorted(detected) == sorted(q or 1 for q in ai_q)
        if not match:
            if len(ai_q) > len(detected):
                messages.append(f"AI lists {len(ai_q)} items, only {len(detected)} labels were OCR'd "
                                "(label detection may be incomplete)")
            else:
                messages.append(f"quantity mismatch: labels {detected} vs AI {ai_q}")
    if record.get("parts_inventory") and not ai_q:
        messages.append("parts box present but AI returned no inventory_items")
    listed = sum(i.quantity or 1 for i in (analysis.inventory_items or getattr(analysis, "visible_new_parts", [])))
    if outlined_regions and listed < outlined_regions:
        messages.append(f"{outlined_regions} outlined new parts in the diagram but AI listed {listed}")
    return {"detected_label_quantities": detected, "detected_inventory_total": det_total,
            "ai_inventory_total": ai_total, "quantities_match": match,
            "outlined_regions": outlined_regions, "messages": messages}


def _new_part_zooms(record: dict, layout: ProjectLayout, cfg: dict, report: dict | None) -> list[Path]:
    """new_part_NN.png per lime-outlined region (cached in new_parts.json).
    Vector pages are re-rendered from the PDF so the zooms are sharp."""
    from .step_detector import new_parts_zooms
    from .pdf_processor import render_clip
    step_dir = layout.step_dir(record["key"])
    meta_path = step_dir / "new_parts.json"
    meta = read_json(meta_path)
    if meta is not None and meta.get("highlight_color", "lime") == (report or {}).get("highlight_color", "lime") \
            and all(layout.abs(p).exists() for p in meta["images"]):
        return [layout.abs(p) for p in meta["images"]]
    vector = report is not None and record["page"] not in (report.get("ocr_pages") or [])
    dpi = float(cfg["pdf"]["dpi"])
    cx0, cy0 = record["crop_pixels"][:2]

    def clip(bbox, target):
        x0, y0, x1, y1 = bbox
        pt = [(cx0 + x0) * 72 / dpi, (cy0 + y0) * 72 / dpi, (cx0 + x1) * 72 / dpi, (cy0 + y1) * 72 / dpi]
        return render_clip(layout.source_pdf, record["page"], pt, target)

    color = (report or {}).get("highlight_color", "lime")   # older ingests: lime
    if not color:
        write_json(meta_path, {"regions": [], "images": [], "highlight_color": None})
        return []
    zooms = new_parts_zooms(layout.abs(record["image"]), step_dir, render_clip=clip if vector else None,
                            color=color)
    write_json(meta_path, {"regions": [z["bbox_px"] for z in zooms],
                           "images": [layout.rel(z["image"]) for z in zooms],
                           "sharp_rerender": vector, "highlight_color": color})
    return [z["image"] for z in zooms]


MIN_HINT_FRACTION = 0.25


def _visual_queries(record: dict, layout: ProjectLayout, report: dict | None) -> list[dict]:
    """Isolated part pictures for this step, each tagged with where it came from.
    'box' sources (parts box / parts preview page / callout) are clean; 'outline' ones are
    cut from the assembled model and are only weak evidence."""
    from .visual_match import extract_objects, outlined_part_crops
    queries = []
    load = lambda rel: np.array(Image.open(layout.abs(rel)).convert("RGB"))
    if record.get("inventory_items"):                         # one crop per labelled item
        for it in record["inventory_items"]:
            objs = extract_objects(load(it["image"]), cut_footer=False, min_area_fraction=0.01)
            if objs:
                big = max(objs, key=lambda o: o["area"])
                queries.append({"source": "box", "crop": big["crop"], "label_qty": it["quantity"]})
    elif record.get("parts_inventory"):
        for o in extract_objects(load(record["parts_inventory"]["image"])):
            queries.append({"source": "box", "crop": o["crop"]})
    from .gemma_client import MIN_CALLOUT_FRACTION
    crop_box = record.get("crop_pixels") or [0, 0, 1, 1]
    step_area = max(1, (crop_box[2] - crop_box[0]) * (crop_box[3] - crop_box[1]))
    for co in record.get("callouts", []):
        b = co["bbox_px"]
        if co["kind"] in ("callout", "subassembly_callout") and \
                (b[2] - b[0]) * (b[3] - b[1]) >= MIN_CALLOUT_FRACTION * step_area:
            for o in extract_objects(load(co["image"]), cut_footer=False):
                queries.append({"source": "callout", "crop": o["crop"]})
    color = (report or {}).get("highlight_color")
    diagram = load(record["image"])
    if color:
        for c in outlined_part_crops(diagram, color):
            queries.append({"source": "outline", "crop": c})
    if not queries:   # e.g. a first step: loose parts with arrows on a plain background
        for o in extract_objects(diagram, cut_footer=False)[:8]:
            queries.append({"source": "diagram", "crop": o["crop"]})
    return queries


def _visual_match(record: dict, layout: ProjectLayout, report: dict | None, index, remaining: dict,
                  top: int = 3, queries: list[dict] | None = None) -> dict | None:
    from .visual_match import match, count_by_ref
    if queries is None:
        queries = _visual_queries(record, layout, report)
    if not queries:
        return None
    allowed = {ref for ref, left in remaining.items() if left > 0} or None
    results = match([q["crop"] for q in queries], index, top=top, allowed=allowed)
    step_dir = layout.step_dir(record["key"])
    out = []
    for i, (q, res) in enumerate(zip(queries, results), 1):
        path = step_dir / f"vm_query_{i:02d}.png"
        Image.fromarray(q["crop"]).save(path)
        out.append({"source": q["source"], "image": layout.rel(path), "candidates": res,
                    **({"label_qty": q["label_qty"]} if "label_qty" in q else {})})
    box = [r for q, r in zip(queries, results) if q["source"] == "box"]
    summary = {"backend": index.embedder.name, "queries": out,
               "box_counts": count_by_ref(box) if box and "label_qty" not in queries[0] else {}}
    write_json(step_dir / "visual_match.json", summary)
    return summary


def _color_hints(record: dict, layout: ProjectLayout, inv,
                 highlight_color: str | None = None) -> list[list[str]]:
    from .step_detector import region_colors
    from .set_inventory import nearest_inventory_colors
    img = np.array(Image.open(layout.abs(record["image"])).convert("RGB"))
    hints = []
    color = highlight_color or (read_json(layout.ingest_report, {}) or {}).get("highlight_color") or "lime"
    for colors in region_colors(img, color=color):
        # only a clearly dominant colour is trusted: small new parts sitting on the existing
        # model give mixed regions, and a wrong hint is worse than none
        if colors and colors[0][1] >= MIN_HINT_FRACTION:
            hints.append(nearest_inventory_colors(colors[0][0], inv, 1))
        else:
            hints.append([])
    return hints


def _reference_sheet(record: dict, layout: ProjectLayout, inv, remaining: dict, hints: list,
                     vm: dict | None = None) -> Path | None:
    """Candidates with quantity left. With visual matching: the matched refs first and the
    sheet limited to them (fewer, clearer tiles); otherwise colour-hinted rows first."""
    from .set_inventory import reference_sheet
    hinted = {c for h in hints for c in h}
    rows = [r for r in inv.buildable_rows() if remaining.get(r.ref, r.quantity) > 0]
    if vm and vm.get("queries"):
        best: dict[str, float] = {}
        for q in vm["queries"]:
            for c in q["candidates"]:
                best[c["ref"]] = max(best.get(c["ref"], 0), c["score"])
        picked = [r for r in rows if r.ref in best]
        picked.sort(key=lambda r: -best[r.ref])
        if picked:
            rows = picked[:18]
    else:
        rows.sort(key=lambda r: (r.color_name not in hinted,))
    return reference_sheet(inv, [r.ref for r in rows[:36]], layout.rebrickable_cache,
                           layout.step_dir(record["key"]) / "candidates_sheet.png")


def _build_reference_index(inv, layout: ProjectLayout, cfg: dict, log):
    from .visual_match import get_embedder, ReferenceIndex
    vm_cfg = cfg.get("visual_match", {}) or {}
    embedder = get_embedder(vm_cfg.get("backend", "auto"), vm_cfg.get("model", "facebook/dinov2-small"))
    index = ReferenceIndex(inv, layout.rebrickable_cache, embedder, workspace=layout.workspace_root)
    log(f"visual matching: {embedder.name}, {len(index)} reference pictures "
        f"({index.exemplar_count} learned from confirmed steps)")
    return index if len(index) else None


def _vm_brief(vm: dict | None) -> list[str]:
    if not vm:
        return []
    out = [f"box: {n}x {ref}" for ref, n in vm.get("box_counts", {}).items()]
    out += [f"{q['source']} #{i}: " + ", ".join(f"{c['ref']} {c['score']}" for c in q["candidates"][:3])
            for i, q in enumerate(vm["queries"], 1)]
    return out


def quantity_problems(ai, remaining: dict) -> list[str]:
    """Refs the analysis uses more often than the set still has."""
    want: dict[str, int] = {}
    for i in ai.inventory_items:
        if i.set_part_ref:
            want[i.set_part_ref] = want.get(i.set_part_ref, 0) + (i.quantity or 1)
    return [f"{ref} used {n}x but only {max(0, remaining.get(ref, 0))} left in the set"
            for ref, n in want.items() if ref in remaining and n > remaining[ref]]


def _add_used_from_analysis(used: dict[str, int], analysis: dict | None) -> None:
    if not analysis:
        return
    for item in analysis.get("inventory_items") or analysis.get("visible_new_parts") or []:
        ref = item.get("set_part_ref")
        if ref:
            used[ref] = used.get(ref, 0) + (item.get("quantity") or 1)


def _prepare_visuals(record: dict, layout: ProjectLayout, cfg: dict, report: dict | None,
                     inv, vm_enabled: bool, has_vm_index: bool) -> tuple[list[Path], list[list[str]], list[dict]]:
    zooms = _new_part_zooms(record, layout, cfg, report)
    hl = (report or {}).get("highlight_color") or "lime"
    hints = _color_hints(record, layout, inv, highlight_color=hl) if (inv is not None and zooms) else []
    queries = _visual_queries(record, layout, report) if (inv is not None and vm_enabled and has_vm_index) else []
    return zooms, hints, queries


def _prepare_step_inputs(
    record: dict,
    previous: list[dict],
    layout: ProjectLayout,
    cfg: dict,
    report: dict | None,
    client,
    inv,
    remaining: dict[str, int],
    candidates: list[str] | None,
    vm_index,
    compact: bool,
    schema_cache: dict,
    schema_for_fn,
    zooms: list[Path],
    hints: list[list[str]],
    queries: list[dict] | None,
    log,
) -> dict:
    vm = None
    sheet = None
    if inv is not None:
        if vm_index is not None and queries:
            try:
                vm = _visual_match(record, layout, report, vm_index, remaining, queries=queries)
            except Exception as exc:          # visual matching is an aid, never a blocker
                log(f"visual matching skipped for {record['key']}: {exc}")
                vm = None
        sheet = _reference_sheet(record, layout, inv, remaining, hints, vm)
    images, roles = client.images_for(record, layout.abs, zooms, sheet)
    prompt = client.build_prompt(record, previous, candidates, roles, hints, vm, compact=compact)
    avail_tuple: tuple[str, ...] | None = None
    if inv is not None:
        avail = [r.ref for r in inv.buildable_rows() if remaining.get(r.ref, r.quantity) > 0]
        if not avail:
            avail = [r.ref for r in inv.buildable_rows()]
        avail_tuple = tuple(avail)
    has_callouts = any("framed callout" in r for r in roles)
    skey = (avail_tuple, compact, has_callouts)
    if skey not in schema_cache:
        schema_cache[skey] = schema_for_fn(
            list(avail_tuple) if avail_tuple else None,
            compact=compact,
            has_callouts=has_callouts,
        )
    step_schema = schema_cache[skey]
    h = client.input_hash(prompt, images, step_schema)
    step_dir = layout.step_dir(record["key"])
    (step_dir / "prompt.txt").write_text(prompt, encoding="utf-8")
    return {
        "record": record,
        "step_dir": step_dir,
        "out_path": step_dir / "ai_analysis.json",
        "zooms": zooms,
        "hints": hints,
        "vm": vm,
        "images": images,
        "roles": roles,
        "prompt": prompt,
        "step_schema": step_schema,
        "input_hash": h,
        "existing": read_json(step_dir / "ai_analysis.json"),
    }


def _execute_step_inference(
    prep: dict,
    worker_client,
    layout: ProjectLayout,
    inv,
    remaining: dict[str, int],
    do_correction: bool,
    step_analysis_cls,
) -> dict:
    record = prep["record"]
    step_dir = prep["step_dir"]
    out_path = prep["out_path"]
    images = prep["images"]
    roles = prep["roles"]
    prompt = prep["prompt"]
    step_schema = prep["step_schema"]
    existing = prep["existing"]
    h = prep["input_hash"]

    all_attempts: list[dict] = []
    corrections: list[str] = []
    ollama_s = 0.0
    corr_s = 0.0
    try:
        t0 = time.perf_counter()
        try:
            ai, raw = worker_client.analyze(prompt, images, record["step"], step_schema, image_roles=roles)
        finally:
            ollama_s = time.perf_counter() - t0
            all_attempts.extend(worker_client.attempt_log)
        problems = quantity_problems(ai, remaining) if inv is not None else []
        if do_correction and problems:
            # one corrective round: tell the model exactly which choice breaks the set's counts
            corrections = problems
            fix = (prompt + "\n\nCORRECTION NEEDED - your previous answer is impossible: "
                   + "; ".join(problems) + ". Look at the images again and choose parts that "
                   "still have quantity left (use the reference pictures).")
            tc0 = time.perf_counter()
            try:
                ai2, raw2 = worker_client.analyze(fix, images, record["step"], step_schema, image_roles=roles)
            finally:
                corr_s = time.perf_counter() - tc0
                all_attempts.extend(worker_client.attempt_log)
            if len(quantity_problems(ai2, remaining)) < len(problems):
                ai, raw = ai2, raw2
    except Exception as exc:
        (step_dir / "ai_error.txt").write_text(
            f"{exc}\nattempts: {json.dumps(all_attempts)}", encoding="utf-8")
        if existing and existing.get("input_hash") != h:
            # never let an outdated analysis feed reconstruct silently
            out_path.replace(step_dir / "ai_analysis.stale.json")
        return {
            "ok": False,
            "step": record["key"],
            "error": str(exc),
            "attempts": all_attempts,
            "ollama_s": ollama_s,
            "corr_s": corr_s,
        }

    (step_dir / "ai_raw.json").write_text(raw, encoding="utf-8")
    (step_dir / "ai_error.txt").unlink(missing_ok=True)
    result = step_analysis_cls(
        **ai.model_dump(),
        step_key=record["key"],
        level=record["level"],
        submodel=record.get("submodel"),
        model=worker_client.model,
        input_hash=h,
        images_sent=[layout.rel(p) for p in images],
        color_hints=prep["hints"],
        visual_suggestions=_vm_brief(prep["vm"]),
        corrections=corrections,
    )
    result.crosscheck = result.crosscheck.model_validate(crosscheck(record, ai, len(prep["zooms"])))
    left = quantity_problems(ai, remaining) if inv is not None else []
    if left:
        result.crosscheck.messages += left
    if result.crosscheck.messages:
        result.needs_human_review = True
    json_text = result.model_dump_json(indent=2)
    out_path.write_text(json_text, encoding="utf-8")
    return {
        "ok": True,
        "step": record["key"],
        "result_dict": json.loads(json_text),
        "corrections": corrections,
        "attempts": all_attempts,
        "last_meta": worker_client.last_response_meta,
        "ollama_s": ollama_s,
        "corr_s": corr_s,
    }


def analyze(project=None, model: str | None = None, steps: list[str] | None = None,
            config_path=None, workspace=None, force: bool = False, dry_run: bool = False,
            correction_pass: bool | None = None, workers: int | None = None, log=print):
    from .gemma_client import OllamaVisionClient, schema_for
    from .schemas import StepAnalysis
    from .set_inventory import candidate_lines
    from .timing import Timer
    cfg, name, settings, layout = open_project(project, config_path, workspace)
    timer = Timer("analyze", name, log=log)
    records = read_json(layout.steps_index)
    if records is None:
        raise FileNotFoundError(f"{layout.steps_index} not found - run ingest first")
    report = read_json(layout.ingest_report, {})
    o_cfg = cfg.get("ollama", {}) or {}
    client = OllamaVisionClient.from_config(cfg, model)
    if not dry_run:
        with timer.section("ollama_check"):
            status = client.check()
        if not status["model_available"]:
            raise RuntimeError(f"Model {client.model!r} is not available in Ollama "
                               f"(have: {status['models']}). Run: ollama pull {client.model}")
    n_prev = int(o_cfg.get("previous_steps_context", 3))
    do_correction = bool(o_cfg.get("correction_pass", True)) if correction_pass is None else correction_pass
    compact = bool(o_cfg.get("compact_schema", False))
    n_workers = max(1, int(o_cfg.get("workers", 1) if workers is None else workers))

    inv = load_inventory(layout)
    if inv is None:
        log("No set_inventory.json - run `python main.py inventory` for set-constrained identification")
    vm_cfg = cfg.get("visual_match", {}) or {}
    vm_enabled = inv is not None and vm_cfg.get("enabled", True)
    vm_index = None
    if vm_enabled:
        try:
            with timer.section("visual_index"):
                vm_index = _build_reference_index(inv, layout, cfg, log)
        except Exception as exc:
            log(f"visual matching skipped: {exc}")
            vm_index = None

    submodels_by_main: dict[int, list[str]] = {}
    for r in records:
        if r.get("submodel") and r.get("used_in_main_step") is not None:
            submodels_by_main.setdefault(r["used_in_main_step"], []).append(r["submodel"])

    def _with_submodels(rec: dict) -> dict:
        if rec["level"] == "main":
            subs = sorted(set(submodels_by_main.get(rec["step"], [])))
            if subs:
                return {**rec, "attaches_submodels": subs}
        return rec

    selected = {r["key"] for r in select_records(records, steps)}
    selected_indices = [i for i, r in enumerate(records) if r["key"] in selected]
    schema_cache: dict = {}
    done, skipped, failed = [], [], []

    if n_workers > 1:
        full_remaining = {r.ref: r.quantity for r in inv.buildable_rows()} if inv is not None else {}
        full_candidates = candidate_lines(inv, full_remaining, hide_exhausted=True) if inv is not None else None
        tasks = []
        for idx in selected_indices:
            rec = _with_submodels(records[idx])
            zooms, hints, queries = _prepare_visuals(rec, layout, cfg, report, inv, vm_enabled, vm_index is not None)
            prep = _prepare_step_inputs(
                rec, [], layout, cfg, report, client, inv, full_remaining, full_candidates,
                vm_index, compact, schema_cache, schema_for, zooms, hints, queries, log,
            )
            if dry_run:
                done.append(rec["key"])
                continue
            existing = prep["existing"]
            if existing and existing.get("input_hash") == prep["input_hash"] and not force:
                skipped.append(rec["key"])
                timer.add(rec["key"], 0.0, images=len(prep["images"]), cached=True)
                continue
            tasks.append((prep, dict(full_remaining)))

        if tasks:
            tls = threading.local()

            def _worker(task):
                prep, rem = task
                w_client = getattr(tls, "client", None)
                if w_client is None:
                    w_client = OllamaVisionClient.from_config(cfg, model)
                    tls.client = w_client
                t0 = time.perf_counter()
                out = _execute_step_inference(prep, w_client, layout, inv, rem, do_correction, StepAnalysis)
                out["wall_s"] = time.perf_counter() - t0
                out["images"] = len(prep["images"])
                return out

            with ThreadPoolExecutor(max_workers=n_workers) as pool:
                outcomes = list(pool.map(_worker, tasks))
            for out in outcomes:
                key = out["step"]
                if out["ollama_s"]:
                    timer.add(f"{key}/ollama", out["ollama_s"])
                if out.get("corr_s"):
                    timer.add(f"{key}/ollama_correction", out["corr_s"])
                for a in out["attempts"]:
                    for part, akey in (("load", "load_s"), ("prompt_eval", "prompt_eval_s"),
                                       ("generate", "generate_s")):
                        if a.get(akey) is not None:
                            timer.add(f"{key}/ollama.{part}", a[akey], attempt=a["attempt"])
                if out["ok"]:
                    last = out["last_meta"]
                    timer.add(key, out["wall_s"], images=out["images"],
                              corrected=bool(out["corrections"]), attempts=len(out["attempts"]),
                              prompt_tokens=last.get("prompt_tokens"), output_tokens=last.get("output_tokens"),
                              tokens_per_s=last.get("tokens_per_s"), load_s=last.get("load_s"),
                              done_reason=last.get("done_reason"))
                    done.append(key)
                else:
                    timer.add(key, out["wall_s"], images=out["images"],
                              error=out["error"][:80], attempts=len(out["attempts"]))
                    failed.append({"step": key, "error": out["error"][:300]})
    else:
        running_used: dict[str, int] = {}
        recent_by_track: dict[str, list[dict]] = {}
        selected_pos_map = {idx: pos for pos, idx in enumerate(selected_indices)}
        prefetch_pool = ThreadPoolExecutor(max_workers=1)
        prefetch_fut = None
        prefetch_for_idx = None
        try:
            for idx, raw_rec in enumerate(records):
                track = _track(raw_rec)
                if raw_rec["key"] not in selected:
                    existing_unselected = read_json(layout.step_dir(raw_rec["key"]) / "ai_analysis.json")
                    if existing_unselected:
                        _add_used_from_analysis(running_used, existing_unselected)
                        if n_prev > 0:
                            recent_by_track.setdefault(track, []).append(existing_unselected)
                    continue

                rec = _with_submodels(raw_rec)
                pos = selected_pos_map[idx]
                next_idx = selected_indices[pos + 1] if pos + 1 < len(selected_indices) else None
                with timer.section(rec["key"]) as sec:
                    with timer.section("prepare"):
                        previous = (recent_by_track.get(track, [])[-n_prev:] if n_prev > 0 else [])
                        candidates, remaining = None, {}
                        if inv is not None:
                            used = dict(running_used)
                            remaining = {r.ref: r.quantity - used.get(r.ref, 0) for r in inv.buildable_rows()}
                            candidates = candidate_lines(inv, remaining, hide_exhausted=True)
                    if prefetch_fut is not None and prefetch_for_idx == idx:
                        zooms, hints, queries = prefetch_fut.result()
                        prefetch_fut = None
                        prefetch_for_idx = None
                    else:
                        with timer.section("visual_prepare"):
                            zooms, hints, queries = _prepare_visuals(
                                rec, layout, cfg, report, inv, vm_enabled, vm_index is not None
                            )
                    prep = _prepare_step_inputs(
                        rec, previous, layout, cfg, report, client, inv, remaining, candidates,
                        vm_index, compact, schema_cache, schema_for, zooms, hints, queries, log,
                    )
                    sec.meta["images"] = len(prep["images"])
                    if dry_run:
                        done.append(rec["key"])
                        continue
                    existing = prep["existing"]
                    if existing and existing.get("input_hash") == prep["input_hash"] and not force:
                        skipped.append(rec["key"])
                        sec.meta["cached"] = True
                        _add_used_from_analysis(running_used, existing)
                        if n_prev > 0:
                            recent_by_track.setdefault(track, []).append(existing)
                        continue

                    if next_idx is not None and prefetch_fut is None:
                        next_rec = _with_submodels(records[next_idx])
                        prefetch_for_idx = next_idx
                        prefetch_fut = prefetch_pool.submit(
                            _prepare_visuals, next_rec, layout, cfg, report, inv, vm_enabled, vm_index is not None
                        )

                    out = _execute_step_inference(prep, client, layout, inv, remaining, do_correction, StepAnalysis)
                    if out["ollama_s"]:
                        timer.add("ollama", out["ollama_s"])
                    if out.get("corr_s"):
                        timer.add("ollama_correction", out["corr_s"])
                    for a in out["attempts"]:
                        for part, akey in (("load", "load_s"), ("prompt_eval", "prompt_eval_s"),
                                           ("generate", "generate_s")):
                            if a.get(akey) is not None:
                                timer.add(f"ollama.{part}", a[akey], attempt=a["attempt"])
                    if not out["ok"]:
                        sec.meta["error"] = out["error"][:80]
                        sec.meta["attempts"] = len(out["attempts"])
                        failed.append({"step": rec["key"], "error": out["error"][:300]})
                        continue
                    last = out["last_meta"]
                    sec.meta.update({
                        "corrected": bool(out["corrections"]),
                        "attempts": len(out["attempts"]),
                        "prompt_tokens": last.get("prompt_tokens"),
                        "output_tokens": last.get("output_tokens"),
                        "tokens_per_s": last.get("tokens_per_s"),
                        "load_s": last.get("load_s"),
                        "done_reason": last.get("done_reason"),
                    })
                    res_dict = out["result_dict"]
                    _add_used_from_analysis(running_used, res_dict)
                    if n_prev > 0:
                        recent_by_track.setdefault(track, []).append(res_dict)
                    done.append(rec["key"])
        finally:
            if prefetch_fut is not None:
                prefetch_fut.result()
            prefetch_pool.shutdown(wait=True)

    summary = {"model": client.model, "dry_run": dry_run, "analyzed": done,
               "cached_skipped": skipped, "failed": failed,
               "timing": timer.finish(layout.root)}
    summary["timing"] = {"total_seconds": summary["timing"]["total_seconds"]}
    write_json(layout.root / "analysis_summary.json", summary)
    return summary


# --------------------------------------------------------------------------- MVP-03/04/07
def build_ldraw_catalog(config_path=None, library_path=None, workspace=None):
    from .ldraw_catalog import build_catalog
    cfg = load_config(config_path)
    lib = library_path or cfg["ldraw"]["library_path"]
    if not lib:
        raise ValueError("Set ldraw.library_path in config.yaml or pass --library")
    return build_catalog(lib, Path(workspace or cfg["workspace"]) / "ldraw_catalog.json")


def reconstruct(project=None, config_path=None, workspace=None, log=print):
    """Resolve parts, write reconstruction/model_state.json and output/reconstructed_model.mpd."""
    from .ldraw_colors import ColorTable
    from .ldraw_catalog import PartCatalog
    from .model_state import build_state, load_overrides, inventory_balance
    from .mpd_exporter import export_mpd
    from .timing import Timer
    cfg, name, settings, layout = open_project(project, config_path, workspace)
    layout.ensure()
    timer = Timer("reconstruct", name, log=log)
    records = read_json(layout.steps_index)
    if records is None:
        raise FileNotFoundError(f"{layout.steps_index} not found - run ingest first")
    catalog_path = Path(workspace or cfg["workspace"]) / "ldraw_catalog.json"
    with timer.section("load"):
        catalog = PartCatalog(catalog_path) if catalog_path.exists() else None
        inv = load_inventory(layout)
    if catalog is None and inv is None:
        log("No set inventory and no LDraw catalog: parts stay unresolved unless given in overrides.yaml "
            "(run: python main.py inventory)")
    colors = ColorTable(cfg["ldraw"].get("library_path"))
    analyses = {r["key"]: read_json(layout.step_dir(r["key"]) / "ai_analysis.json") for r in records}
    analyses = {k: v for k, v in analyses.items() if v}
    with timer.section("resolve_parts"):
        budget_info: dict = {}
        state = build_state(
            name, records, analyses, load_overrides(layout.overrides), colors, catalog, inv, budget_out=budget_info
        )
        balance = inventory_balance(state, inv) if inv else None
    if balance:
        write_json(layout.reconstruction_dir / "inventory_balance.json", balance)
    with timer.section("part_index"):
        _record_observations(name, state, records, analyses, layout)
    layout.model_state.write_text(state.model_dump_json(indent=2), encoding="utf-8")
    title = settings.get("title") or f"LEGO {name}"
    with timer.section("export_mpd"):
        result = export_mpd(state, layout.output_mpd, title, cfg["ldraw"]["author"])
    validation = {"analyses_found": len(analyses), "steps": len(records),
                  "set_inventory": inv.set_num if inv else None,
                  "inventory_balance": {k: balance[k] for k in ("expected_total", "assigned_total",
                                                                "complete")} if balance else None,
                  "budget_reconciliation": budget_info or None,
                  "unresolved_part_entries": state.unresolved_count, "total_parts": state.total_parts,
                  "catalog": catalog_path.as_posix() if catalog else None,
                  "colors": colors.source, "mpd": result,
                  "placement": "staging layout (geometric solver MVP-05 not implemented yet)"}
    validation["timing"] = {"total_seconds": timer.finish(layout.root)["total_seconds"]}
    write_json(layout.validation, validation)
    return validation


# evaluate() and solve_3d() are not vendored: 3D placement lives in the web app.


def load_inventory(layout: ProjectLayout):
    from .set_inventory import SetInventory
    data = read_json(layout.set_inventory)
    return SetInventory.model_validate(data) if data else None


def inventory(project=None, config_path=None, workspace=None, set_num: str | None = None,
              refresh: bool = False, lookup_printed: bool | None = None, log=print):
    """Fetch the set inventory (Rebrickable), cross-check the printed parts list,
    store set_inventory.json and feed the global part index."""
    from .rebrickable import RebrickableClient, find_api_key
    from .set_inventory import from_rebrickable, check_printed_list
    from .part_index import PartIndex
    cfg, name, settings, layout = open_project(project, config_path, workspace)
    layout.ensure()
    set_num = set_num or settings.get("set_num") or (read_json(layout.ingest_report, {}) or {}).get("set_number_guess")
    if not set_num and re.fullmatch(r"\d{4,6}", name):
        set_num = f"{name}-1"          # project named after the set number: try the main variant
    if not set_num:
        raise ValueError(f"No set_num for project {name}: add `set_num` for it in config.yaml "
                         "(e.g. 42233-1) or pass --set")
    from .timing import Timer
    timer = Timer("inventory", name, log=log)
    client = RebrickableClient(find_api_key(cfg), layout.rebrickable_cache)
    with timer.section("rebrickable_set", set=set_num):
        inv = from_rebrickable(client.set_info(set_num, refresh), client.set_parts(set_num, refresh))
    printed = read_json(layout.parts_list)
    if printed:
        ids = [e["element_id"] for p in printed["pages"] for e in p["element_ids"]]
        qtys = {e["element_id"]: e.get("quantity") for p in printed["pages"] for e in p["element_ids"]}
        do_lookup = (
            bool(cfg.get("inventory", {}).get("lookup_unknown_elements", False))
            if lookup_printed is None
            else lookup_printed
        )
        with timer.section("printed_list_check", element_ids=len(ids), lookup_unknown=do_lookup):
            inv.printed_check = check_printed_list(inv, ids, client, qtys, lookup_unknown=do_lookup)
    with timer.section("part_index"):
        write_json(layout.set_inventory, inv.model_dump())
        index = PartIndex(layout.part_index)
        index.add_inventory(inv)
        stats = index.stats()
        index.close()
    timer.finish(layout.root)
    return {"set_num": inv.set_num, "name": inv.name, "rows": len(inv.rows),
            "buildable_parts": inv.total_buildable, "rebrickable_num_parts": inv.num_parts,
            "printed_check": {k: v for k, v in (inv.printed_check or {}).items()
                              if k != "inventory_rows_not_seen_in_print"} or None,
            "part_index": stats}


def used_quantities(records: list[dict], layout: ProjectLayout, upto_index: int | None = None) -> dict:
    """ref -> quantity already assigned by analyses of earlier steps (document order)."""
    used: dict[str, int] = {}
    for r in records[:upto_index]:
        a = read_json(layout.step_dir(r["key"]) / "ai_analysis.json")
        if not a:
            continue
        for item in a.get("inventory_items") or a.get("visible_new_parts") or []:
            ref = item.get("set_part_ref")
            if ref:
                used[ref] = used.get(ref, 0) + (item.get("quantity") or 1)
    return used


def _record_observations(project, state, records, analyses, layout):
    """Store every identification in the global part index (crops become future references)."""
    from .part_index import PartIndex
    index = PartIndex(layout.part_index)
    items_by_key = {r["key"]: r.get("inventory_items", []) for r in records}
    steps = list(state.main.steps) + [s for sm in state.submodels.values() for s in sm.steps]
    for st in steps:
        crops = items_by_key.get(st.key, [])
        for i, p in enumerate(st.parts):
            if not p.part:
                continue
            crop = crops[i]["image"] if i < len(crops) and len(crops) == len(st.parts) else None
            index.record_observation(project, st.key, i + 1, p.part, p.color, p.description, crop, p.source,
                                     p.confidence, p.element_id, confirmed=p.source == "override")
    index.close()
