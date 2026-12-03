"""MVP-01: segment rendered instruction pages into steps, callouts and parts inventories.

All coordinates are PDF points unless suffixed _px.

1. Step anchors: numbers from the PDF text layer (or OCR for scanned PDFs). Sizes are
   clustered; the size cluster whose numbers form the longest 1..N run is the
   step-number font (sub-step numbers, page numbers and "2x" labels differ).
2. Step regions: every page point is owned by the nearest anchor above-left of it,
   never across a full-height column separator line. The region is the content bbox
   of what an anchor owns.
3. Callouts: rectangular panels/outlined boxes (OpenCV). A callout with "Nx" quantity
   labels is a parts inventory; one with "1:1" is a scale ruler; others are
   sub-assembly / reference callouts. Callouts are assigned to the step whose number
   sits directly below them (older manuals) or that owns their centre.
4. Inventory items: every quantity label is paired with the graphic above it.
Always review pages/page_XXX_overlay.png and contact_sheet.png.
"""
from collections import defaultdict
from pathlib import Path
import numpy as np
import cv2
from PIL import Image, ImageDraw

from .pdf_processor import QTY_RE

BOTTOM_MARGIN_FRACTION = 0.06   # page numbers live here
SIZE_TOLERANCE = 0.09           # relative font-size tolerance for one cluster


# --------------------------------------------------------------------------- anchors
def _is_step_number(text: str) -> bool:
    return text.isascii() and text.isdigit() and 1 <= int(text) <= 999


def _sequence_score(numbers: set[int]) -> int:
    k = 0
    while (k + 1) in numbers:
        k += 1
    return k


def _cluster_sizes(sizes: list[float]) -> list[list[float]]:
    clusters: list[list[float]] = []
    for s in sorted(sizes):
        if clusters and s <= clusters[-1][0] * (1 + 2 * SIZE_TOLERANCE):
            clusters[-1].append(s)
        else:
            clusters.append([s])
    return clusters


def choose_step_size_range(pages: list[dict]) -> tuple[float, float] | None:
    numbers = []
    for page in pages:
        limit = page["height"] * (1 - BOTTOM_MARGIN_FRACTION)
        numbers += [(s["size"], int(s["text"])) for s in page["spans"]
                    if _is_step_number(s["text"]) and s["cy"] < limit]
    if not numbers:
        return None
    best, best_key = None, None
    for cl in _cluster_sizes([n[0] for n in numbers]):
        lo, hi = min(cl), max(cl)
        found = {n for sz, n in numbers if lo <= sz <= hi}
        key = (_sequence_score(found), len(found), hi)
        if best_key is None or key > best_key:
            best, best_key = (lo, hi), key
    # step numbers start at 1; a run that never does (e.g. page numbers 4..59) is not steps
    return best if best_key and best_key[0] >= 3 else None


def _longest_increasing_chain(cands: list[dict]) -> list[dict]:
    """cands ordered by (page, step); keep the longest chain with strictly increasing
    step numbers across the document (O(n^2), n is small)."""
    n = len(cands)
    if n == 0:
        return []
    length, prev = [1] * n, [-1] * n
    for i in range(n):
        for j in range(i):
            if cands[j]["step"] < cands[i]["step"] and length[j] + 1 > length[i]:
                length[i], prev[i] = length[j] + 1, j
    i = max(range(n), key=lambda k: (length[k], -cands[k]["step"]))
    chain = []
    while i >= 0:
        chain.append(cands[i]); i = prev[i]
    return chain[::-1]


def _page_candidates(page: dict, lo: float, hi: float) -> list[dict]:
    limit = page["height"] * (1 - BOTTOM_MARGIN_FRACTION)
    out = []
    for s in page["spans"]:
        if _is_step_number(s["text"]) and s["cy"] < limit and lo <= s["size"] <= hi:
            out.append({"step": int(s["text"]), "size": s["size"], "x0": s["x0"], "y0": s["y0"],
                        "x1": s["x1"], "y1": s["y1"], "cx": s["cx"], "cy": s["cy"],
                        "source": s.get("source", "text-layer"), "page_index": page["page_index"]})
    return out


def _reading_key(c: dict, page_h: float):
    return (c["page_index"], round(c["cy"] / (0.25 * page_h)), c["cx"])


def find_secondary_runs(pages: list[dict], main_size: tuple, main_by_page: dict) -> list[dict]:
    """Smaller numbers restarting at 1: sub-model steps or sub-steps inside a step.

    A stack of open runs follows nesting (a sub-model step may contain its own 1,2,3).
    Top-level runs whose members are mostly on pages without main steps are sub-models;
    everything else is recorded as sub-steps of the step it sits in."""
    lo, hi = main_size[0] * 0.55, main_size[0] * (1 - SIZE_TOLERANCE)
    seq = []
    for page in pages:
        cands = _page_candidates(page, lo, hi)
        mains = main_by_page.get(page["page_index"], [])
        cands = [c for c in cands if not any(abs(c["cx"] - m["cx"]) < 3 and abs(c["cy"] - m["cy"]) < 3
                                             for m in mains)]
        seq += sorted(cands, key=lambda c: _reading_key(c, page["height"]))
    runs, stack = [], []
    for c in seq:
        placed = False
        for gap in (1, 2):  # gap 2 tolerates one number the OCR missed
            for depth in range(len(stack) - 1, -1, -1):
                if stack[depth]["members"][-1]["step"] + gap == c["step"]:
                    del stack[depth + 1:]
                    stack[depth]["members"].append(c)
                    placed = True
                    break
            if placed:
                break
        if not placed and c["step"] == 1:
            # nested (sub-steps of a sub-model step) only on the parent's page
            parent = stack[-1] if stack and stack[-1]["members"][-1]["page_index"] == c["page_index"] else None
            if parent is None:
                stack.clear()
            run = {"members": [c], "parent": parent,
                   "parent_step": parent["members"][-1]["step"] if parent else None}
            runs.append(run)
            stack.append(run)
    result = []
    for run in runs:
        on_free_pages = sum(1 for m in run["members"] if not main_by_page.get(m["page_index"]))
        is_sub = run["parent"] is None and len(run["members"]) >= 2 and \
            on_free_pages >= len(run["members"]) / 2
        run["kind"] = "submodel" if is_sub else "sub_steps"
        result.append(run)
    return result


def find_step_anchors(pages: list[dict], expected_steps_by_page: dict | None = None) -> list[dict]:
    """Return per page {"page_index", "width", "height", "anchors": [...], "sub_steps": [...]}.

    Anchor fields: step, key (directory name), level ("main"/"submodel"), submodel."""
    per_page = []
    size_range = None
    if expected_steps_by_page:
        for page in pages:
            expected = set(expected_steps_by_page.get(str(page["page_index"]), []))
            cands = [c for c in _page_candidates(page, 0, 1e9) if c["step"] in expected]
            per_page.append(cands)
    else:
        size_range = choose_step_size_range(pages)
        lo, hi = (size_range[0] * (1 - SIZE_TOLERANCE), size_range[1] * (1 + SIZE_TOLERANCE)) \
            if size_range else (1e9, 0)
        per_page = [_page_candidates(p, lo, hi) for p in pages]
    for i, cands in enumerate(per_page):
        best: dict[int, dict] = {}
        for c in sorted(cands, key=lambda c: (-c["size"], c["y0"], c["x0"])):
            best.setdefault(c["step"], c)
        per_page[i] = sorted(best.values(), key=lambda a: a["step"])
    if not expected_steps_by_page:
        keep = {id(a) for a in _longest_increasing_chain([a for p in per_page for a in p])}
        per_page = [[a for a in p if id(a) in keep] for p in per_page]
    for anchors in per_page:
        for a in anchors:
            a.update(level="main", submodel=None, key=f"step_{a['step']:03d}")

    sub_steps_by_page = defaultdict(list)
    if size_range:
        main_by_page = {p["page_index"]: a for p, a in zip(pages, per_page) if a}
        sub_index = 0
        for run in find_secondary_runs(pages, size_range, main_by_page):
            if run["kind"] == "submodel":
                sub_index += 1
                name = f"sub{sub_index:02d}"
                last = run["members"][-1]
                next_main = next((a["step"] for p in per_page for a in p if a["level"] == "main" and
                                  (a["page_index"] > last["page_index"] or
                                   (a["page_index"] == last["page_index"] and a["cx"] > last["cx"]))),
                                 None)
                for m in run["members"]:
                    m.update(level="submodel", submodel=name, key=f"{name}_step_{m['step']:03d}",
                             used_in_main_step=next_main)
                    per_page[m["page_index"]].append(m)
            else:
                for m in run["members"]:
                    sub_steps_by_page[m["page_index"]].append(m)
    return [{"page_index": page["page_index"], "width": page["width"], "height": page["height"],
             "anchors": anchors, "sub_steps": sub_steps_by_page[page["page_index"]]}
            for page, anchors in zip(pages, per_page)]


def check_sequence(anchor_pages: list[dict], expected_count: int | None = None) -> dict:
    steps = [a["step"] for p in anchor_pages for a in p["anchors"] if a.get("level", "main") == "main"]
    subs: dict[str, list] = defaultdict(list)
    for p in anchor_pages:
        for a in p["anchors"]:
            if a.get("submodel"):
                subs[a["submodel"]].append(a["step"])
    top = max(steps, default=0)
    n = expected_count or top
    missing = sorted(set(range(1, n + 1)) - set(steps))
    return {"detected": steps, "count": len(steps), "missing": missing,
            "expected_count": expected_count, "complete": not missing and bool(steps),
            "submodels": {k: {"steps": v, "missing": sorted(set(range(1, max(v) + 1)) - set(v)),
                              "used_in_main_step": next(
                (a.get("used_in_main_step") for p in anchor_pages for a in p["anchors"]
                 if a.get("submodel") == k), None)} for k, v in subs.items()}}


# --------------------------------------------------------------------------- page geometry
def background_color(img: np.ndarray) -> np.ndarray:
    q = (img[::4, ::4] // 8).reshape(-1, 3)
    vals, counts = np.unique(q, axis=0, return_counts=True)
    return vals[counts.argmax()].astype(int) * 8 + 4


def ink_mask(img: np.ndarray, bg: np.ndarray, threshold: int = 45) -> np.ndarray:
    return np.abs(img.astype(int) - bg).sum(axis=2) > threshold


def find_column_separators(img: np.ndarray, min_fraction: float = 0.6, bg=None) -> list[int]:
    """x positions (px) of thin vertical lines (any colour contrasting with the page
    background) spanning most of the page height."""
    H, W = img.shape[:2]
    bg = background_color(img) if bg is None else np.asarray(bg)
    dark = ink_mask(img, bg, 90)
    need = int(H * min_fraction)
    candidates = []
    for x in np.nonzero(dark.sum(axis=0) >= need)[0]:
        col = np.concatenate(([0], dark[:, x].astype(np.int8), [0]))
        edges = np.diff(col)
        starts, ends = np.nonzero(edges == 1)[0], np.nonzero(edges == -1)[0]
        if len(starts) and (ends - starts).max() >= need:
            k = int(np.argmax(ends - starts))
            y0, y1 = starts[k], ends[k]
            side = max(8, W // 400)
            left = dark[y0:y1, max(0, x - side)]
            right = dark[y0:y1, min(W - 1, x + side)]
            # a separator is an isolated line: background on both sides
            if (~left).mean() >= 0.8 and (~right).mean() >= 0.8:
                candidates.append(int(x))
    # group adjacent columns; a separator is a thin line, not a dark block
    xs, run = [], []
    for x in candidates + [10 ** 9]:
        if run and x - run[-1] > 1:
            if run[-1] - run[0] + 1 <= max(10, W // 300):
                xs.append((run[0] + run[-1]) // 2)
            run = []
        run.append(x)
    return [x for x in xs if 0.02 * W < x < 0.98 * W]


def find_footer(img: np.ndarray, bg, search_fraction: float = 0.2) -> int | None:
    """Top y (px) of a page footer: a horizontal rule / progress bar spanning most of the
    width in the bottom part of the page (page numbers and progress indicators sit there)."""
    H, W = img.shape[:2]
    ink = ink_mask(img, np.asarray(bg), 30)
    y0 = int(H * (1 - search_fraction))
    rows = ink[y0:].mean(axis=1)
    hits = np.nonzero(rows >= 0.5)[0]
    if len(hits) == 0:
        return None
    # the first band of full-width rows from the top of the search area is the rule/bar
    # (a 1-px page edge further down must not count towards its thickness)
    run_end = hits[0]
    while run_end + 1 < len(rows) and rows[run_end + 1] >= 0.5:
        run_end += 1
    thickness = int(run_end - hits[0]) + 1
    top = y0 + int(hits[0])
    if top >= H - 3:          # just the page edge
        return None
    return top if thickness <= 0.04 * H else None


def owner_map(anchors: list[dict], shape_px: tuple, scale: tuple, separators_px: list[int],
              grid_px: int = 8, dx_weight: float = 0.35, tolerance_pt: float = 12.0) -> np.ndarray:
    """Pixel-resolution map of the owning anchor index (-1 = none)."""
    H, W = shape_px
    sx, sy = scale
    xs = np.arange(0, W, grid_px) + grid_px / 2
    ys = np.arange(0, H, grid_px) + grid_px / 2
    gx, gy = np.meshgrid(xs, ys)
    band = np.searchsorted(np.array(separators_px), gx) if separators_px else np.zeros_like(gx)
    best = np.full(gx.shape, np.inf)
    owner = np.full(gx.shape, -1, dtype=np.int32)
    for i, a in enumerate(anchors):
        ax = (a["x0"] - tolerance_pt) * sx
        ay = (a["y0"] - tolerance_pt) * sy
        a_band = np.searchsorted(np.array(separators_px), a["cx"] * sx) if separators_px else 0
        dx, dy = gx - ax, gy - ay
        valid = (dx >= 0) & (dy >= 0) & (band == a_band)
        cost = np.where(valid, dy + dx_weight * dx, np.inf)
        better = cost < best
        best[better] = cost[better]
        owner[better] = i
    return cv2.resize(owner.astype(np.float32), (W, H), interpolation=cv2.INTER_NEAREST).astype(np.int32)


def _bbox(mask: np.ndarray):
    ys, xs = np.nonzero(mask)
    if len(xs) == 0:
        return None
    return [int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1]


# --------------------------------------------------------------------------- callouts
def find_callout_boxes(img: np.ndarray, bg: np.ndarray, min_area_px: float,
                       max_area_px: float) -> list[list[int]]:
    """Rectangular callouts: filled panels differing from the page background, or
    outlined rectangles. Nested boxes are dropped (outermost kept)."""
    gray = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY)
    panel = (ink_mask(img, bg, 30) & (gray > 150)).astype(np.uint8) * 255
    panel = cv2.morphologyEx(panel, cv2.MORPH_CLOSE, np.ones((7, 7), np.uint8))
    edges = cv2.dilate(cv2.Canny(gray, 40, 120), np.ones((3, 3), np.uint8))
    found = []
    for mask, mode in ((panel, cv2.RETR_EXTERNAL), (edges, cv2.RETR_LIST)):
        contours, _ = cv2.findContours(mask, mode, cv2.CHAIN_APPROX_SIMPLE)
        for c in contours:
            x, y, w, h = cv2.boundingRect(c)
            area = w * h
            if not (min_area_px <= area <= max_area_px) or min(w, h) < 25:
                continue
            if cv2.contourArea(c) / area < 0.9 and cv2.contourArea(cv2.convexHull(c)) / area < 0.93:
                continue
            approx = cv2.approxPolyDP(cv2.convexHull(c), 0.02 * cv2.arcLength(c, True), True)
            if len(approx) > 10:
                continue
            found.append([x, y, x + w, y + h])
    found.sort(key=lambda b: -(b[2] - b[0]) * (b[3] - b[1]))
    kept: list[list[int]] = []
    for b in found:
        if any(k[0] - 4 <= b[0] and k[1] - 4 <= b[1] and b[2] <= k[2] + 4 and b[3] <= k[3] + 4
               for k in kept):
            continue
        kept.append(b)
    return kept


def _inside(box, x, y, margin=0) -> bool:
    return box[0] - margin <= x <= box[2] + margin and box[1] - margin <= y <= box[3] + margin


def build_callouts(boxes_px: list, labels_px: list, spans_px: list, anchors_px: list,
                   fallback_margin_px: float) -> list[dict]:
    callouts = []
    used = set()
    anchor_heights = [a["y1"] - a["y0"] for a in anchors_px]
    for b in boxes_px:
        if any(_inside(b, a["cx"], a["cy"]) for a in anchors_px):
            continue  # a box holding a step number is a page frame, not a callout
        labs = [l for i, l in enumerate(labels_px) if _inside(b, l["cx"], l["cy"]) and not used.add(i)]
        texts = [s["text"] for s in spans_px if _inside(b, s["cx"], s["cy"])]
        kind = ("parts_inventory" if labs else
                "scale_ruler" if any("1:1" in t for t in texts) else "callout")
        multiplier = None
        if len(labs) == 1:
            # A lone "Nx" in the bottom-right corner multiplies a sub-assembly
            # ("build this N times"); inventory labels sit under each part.
            l = labs[0]
            big_label = bool(anchor_heights) and \
                (l["y1"] - l["y0"]) >= 0.45 * float(np.median(anchor_heights))
            if big_label and l["cx"] > b[0] + 0.72 * (b[2] - b[0]) and l["cy"] > b[1] + 0.65 * (b[3] - b[1]):
                kind, multiplier = "subassembly_callout", l["quantity"]
        callouts.append({"bbox_px": list(b), "labels": labs, "kind": kind, "multiplier": multiplier,
                         "method": "opencv-box"})
    loose = [l for i, l in enumerate(labels_px) if i not in used]
    clusters: list[list[dict]] = []
    for lab in sorted(loose, key=lambda l: (l["cy"], l["cx"])):
        for cl in clusters:
            if any(abs(lab["cx"] - o["cx"]) < 4 * fallback_margin_px and
                   abs(lab["cy"] - o["cy"]) < 3 * fallback_margin_px for o in cl):
                cl.append(lab)
                break
        else:
            clusters.append([lab])
    for cl in clusters:
        m = fallback_margin_px
        callouts.append({"bbox_px": [int(min(l["x0"] for l in cl) - m), int(min(l["y0"] for l in cl) - 2.5 * m),
                                     int(max(l["x1"] for l in cl) + m), int(max(l["y1"] for l in cl) + 0.3 * m)],
                         "labels": cl, "kind": "parts_inventory", "multiplier": None,
                         "method": "label-cluster-fallback"})
    return callouts


def split_inventory_items(img: np.ndarray, callout: dict, bg_threshold: int = 40) -> list[dict]:
    """Pair every quantity label with the graphic directly above/around it."""
    H, W = img.shape[:2]
    x0, y0, x1, y1 = [max(0, v) for v in callout["bbox_px"]]
    x1, y1 = min(W, x1), min(H, y1)
    crop = img[y0:y1, x0:x1]
    if crop.size == 0 or not callout["labels"]:
        return []
    bg = np.median(crop.reshape(-1, 3), axis=0)
    mask = (np.abs(crop.astype(int) - bg).sum(axis=2) > bg_threshold).astype(np.uint8)
    for lab in callout["labels"]:
        mask[max(0, int(lab["y0"]) - y0 - 2):max(0, int(lab["y1"]) - y0 + 2),
             max(0, int(lab["x0"]) - x0 - 2):max(0, int(lab["x1"]) - x0 + 2)] = 0
    border = max(3, int(0.04 * min(crop.shape[:2])))
    mask[:border, :] = 0; mask[-border:, :] = 0; mask[:, :border] = 0; mask[:, -border:] = 0
    mask = cv2.dilate(mask, np.ones((5, 5), np.uint8))
    n, _, stats, cents = cv2.connectedComponentsWithStats(mask)
    labels = sorted(callout["labels"], key=lambda l: (round(l["cy"] / 25), l["cx"]))
    owned = defaultdict(list)
    for i in range(1, n):
        if stats[i][4] <= 60:
            continue
        cx, cy = cents[i][0] + x0, cents[i][1] + y0
        cands = [(abs(l["cx"] - cx) + 2.0 * max(0.0, l["cy"] - cy), k)
                 for k, l in enumerate(labels) if cy <= l["y1"] + 10]
        if cands:
            owned[min(cands)[1]].append(stats[i])
    items = []
    for k, lab in enumerate(labels):
        rects = [(s[0] + x0, s[1] + y0, s[0] + s[2] + x0, s[1] + s[3] + y0) for s in owned[k]]
        rects.append((int(lab["x0"]), int(lab["y0"]), int(lab["x1"]), int(lab["y1"])))
        bx0, by0 = min(r[0] for r in rects), min(r[1] for r in rects)
        bx1, by1 = max(r[2] for r in rects), max(r[3] for r in rects)
        items.append({"quantity": lab["quantity"],
                      "label_bbox_px": [int(lab["x0"]), int(lab["y0"]), int(lab["x1"]), int(lab["y1"])],
                      "bbox_px": [max(x0, bx0 - 4), max(y0, by0 - 4), min(x1, bx1 + 4), min(y1, by1 + 4)],
                      "has_graphic": bool(owned[k])})
    return items


# --------------------------------------------------------------------------- driver
def segment_page(page_spans: dict, page_anchor_info: dict, page_image: Path, cfg: dict) -> dict:
    img = np.array(Image.open(page_image).convert("RGB"))
    H, W = img.shape[:2]
    sx, sy = W / page_anchor_info["width"], H / page_anchor_info["height"]
    to_px = lambda s: {**s, "x0": s["x0"] * sx, "y0": s["y0"] * sy, "x1": s["x1"] * sx,
                       "y1": s["y1"] * sy, "cx": s["cx"] * sx, "cy": s["cy"] * sy}
    anchors = page_anchor_info["anchors"]
    anchors_px = [to_px(a) for a in anchors]
    spans_px = [to_px(s) for s in page_spans["spans"]]
    labels_px = []
    for s in spans_px:
        m = QTY_RE.match(s["text"].replace(" ", ""))
        if m:
            labels_px.append({**s, "quantity": int(m.group(1))})

    inv_cfg = cfg["inventory"]
    bg = background_color(img)
    seps = find_column_separators(img, bg=bg)
    boxes = find_callout_boxes(img, bg, inv_cfg["min_box_area_fraction"] * H * W / 12,
                               inv_cfg["max_box_area_fraction"] * H * W / 4)
    callouts = build_callouts(boxes, labels_px, spans_px, anchors_px, inv_cfg["fallback_margin_pt"] * sx)
    result = {"anchors": anchors, "steps": [], "callouts": callouts, "boxes": boxes,
              "separators_px": seps, "scale": (sx, sy), "image": img, "background": bg.tolist()}
    if not anchors:
        return result

    owners = owner_map(anchors, (H, W), (sx, sy), seps)
    result["owners"] = owners
    by_anchor = defaultdict(list)
    by_anchor_sub = defaultdict(list)
    for co in callouts:
        bx0, by0, bx1, by1 = co["bbox_px"]
        below = [i for i, a in enumerate(anchors_px)
                 if bx0 - 30 * sx <= a["x0"] <= bx0 + 0.5 * (bx1 - bx0) and 0 <= a["y0"] - by1 <= 45 * sy]
        co["above_step_number"] = bool(below)
        if below:
            idx = below[0]
        else:
            idx = int(owners[min(H - 1, max(0, (by0 + by1) // 2)), min(W - 1, max(0, (bx0 + bx1) // 2))])
        co["anchor_index"] = idx
        co["step"] = anchors[idx].get("key", anchors[idx]["step"]) if idx >= 0 else None
        if idx >= 0:
            by_anchor[idx].append(co)

    for sub in page_anchor_info.get("sub_steps", []):
        cx = int(min(W - 1, max(0, sub["cx"] * sx))); cy = int(min(H - 1, max(0, sub["cy"] * sy)))
        idx = int(owners[cy, cx])
        if idx >= 0:
            by_anchor_sub[idx].append(sub["step"])
    ink = ink_mask(img, bg)
    footer = find_footer(img, bg)
    result["footer_y"] = footer
    if footer is not None:
        ink[max(0, footer - int(0.03 * H)):, :] = False   # progress bar, page number, mascot
    for sep in seps:
        ink[:, max(0, sep - 4):sep + 5] = False
    pad = int(cfg["pdf"]["crop_padding_fraction"] * min(W, H) * 0.25)
    for i, a in enumerate(anchors_px):
        region = (owners == i) & ink
        for co in callouts:  # callouts of other steps never belong to this one
            if co.get("anchor_index", -1) not in (-1, i):
                cx0, cy0, cx1, cy1 = [max(0, v) for v in co["bbox_px"]]
                region[cy0:cy1, cx0:cx1] = False
        bb = _bbox(region) or [int(a["x0"]), int(a["y0"]), int(a["x1"]), int(a["y1"])]
        for co in by_anchor[i]:
            bb = [min(bb[0], co["bbox_px"][0]), min(bb[1], co["bbox_px"][1]),
                  max(bb[2], co["bbox_px"][2]), max(bb[3], co["bbox_px"][3])]
        bb = [max(0, bb[0] - pad), max(0, bb[1] - pad), min(W, bb[2] + pad), min(H, bb[3] + pad)]
        result["steps"].append({"anchor": anchors[i], "bbox_px": bb, "callouts": by_anchor[i],
                                "sub_steps": sorted(by_anchor_sub[i])})
    return result


def _save_crop(img, box, path: Path) -> str:
    H, W = img.shape[:2]
    x0, y0 = min(max(0, int(box[0])), W - 1), min(max(0, int(box[1])), H - 1)
    # a box lying off the page (or collapsed) still gives a 1-pixel crop: an empty image cannot be saved
    x1, y1 = max(x0 + 1, min(W, int(box[2]))), max(y0 + 1, min(H, int(box[3])))
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(img[y0:y1, x0:x1]).save(path)
    return path.as_posix()


def promote_inventories(segs: list[dict]) -> bool:
    """Old-style manuals put the parts box directly above the step number. If most
    labelled boxes sit there, every plain box in that position is a parts box too
    (covers boxes whose tiny 'Nx' labels the OCR could not read)."""
    labelled = [c for seg in segs for c in seg["callouts"]
                if c["kind"] == "parts_inventory" and c["method"] == "opencv-box"]
    if len(labelled) < 3 or sum(c.get("above_step_number", False) for c in labelled) < 0.6 * len(labelled):
        return False
    for seg in segs:
        for c in seg["callouts"]:
            if c["kind"] == "callout" and c.get("above_step_number"):
                c["kind"], c["method"] = "parts_inventory", "box-above-step-number"
    return True


def save_step_outputs(seg: dict, page_number: int, layout) -> list[dict]:
    img = seg["image"]
    records = []
    for st in seg["steps"]:
        a = st["anchor"]
        step = a["step"]
        step_dir = layout.step_dir(a.get("key") or step)
        step_dir.mkdir(parents=True, exist_ok=True)
        diagram = _save_crop(img, st["bbox_px"], step_dir / "diagram.png")
        inventories = [c for c in st["callouts"] if c["kind"] == "parts_inventory"]
        inventories.sort(key=lambda c: -len(c["labels"]))
        inv_record, items_out, callouts_out = None, [], []
        if inventories:
            main = inventories[0]
            inv_record = {"bbox_px": main["bbox_px"], "method": main["method"],
                          "image": _save_crop(img, main["bbox_px"], step_dir / "parts_inventory.png")}
            for ci, co in enumerate(inventories):
                for item in split_inventory_items(img, co):
                    name = step_dir / "items" / f"item_{len(items_out) + 1:02d}.png"
                    items_out.append({**item, "index": len(items_out) + 1, "inventory": ci,
                                      "image": _save_crop(img, item["bbox_px"], name)})
        for k, co in enumerate([c for c in st["callouts"] if c["kind"] != "parts_inventory"]):
            callouts_out.append({"kind": co["kind"], "bbox_px": co["bbox_px"],
                                 "multiplier": co.get("multiplier"),
                                 "image": _save_crop(img, co["bbox_px"], step_dir / f"callout_{k + 1:02d}.png")})
        qtys = [i["quantity"] for i in items_out]
        records.append({
            "key": a.get("key") or f"step_{step:03d}", "step": step,
            "level": a.get("level", "main"), "submodel": a.get("submodel"),
            "used_in_main_step": a.get("used_in_main_step"), "sub_steps": st.get("sub_steps", []),
            "page": page_number, "image": diagram, "continuation_images": [],
            "crop_pixels": st["bbox_px"],
            "anchor_pdf_bbox": [st["anchor"][k] for k in ("x0", "y0", "x1", "y1")],
            "anchor_source": a.get("source", "text-layer"),
            "crop_method": "directional-voronoi+column-separators",
            "parts_inventory": inv_record,
            "inventory_items": items_out,
            "inventory_total": sum(qtys) if qtys else None,
            "callouts": callouts_out,
        })
    return records


def page_has_content(img: np.ndarray, bg, min_fraction: float = 0.01) -> bool:
    H, W = img.shape[:2]
    m = ink_mask(img, np.array(bg))
    m[int(H * (1 - BOTTOM_MARGIN_FRACTION)):, :] = False   # ignore page number
    return m.mean() > min_fraction


def save_page_content(img: np.ndarray, bg, path: Path) -> str:
    H, W = img.shape[:2]
    m = ink_mask(img, np.array(bg))
    m[int(H * (1 - BOTTOM_MARGIN_FRACTION)):, :] = False
    footer = find_footer(img, np.array(bg))
    if footer is not None:                       # progress bar / page number / mascot
        m[max(0, footer - int(0.06 * H)):, :] = False
    bb = _bbox(m) or [0, 0, W, H]
    pad = int(0.01 * min(W, H))
    return _save_crop(img, [bb[0] - pad, bb[1] - pad, bb[2] + pad, bb[3] + pad], path)


def draw_overlay(seg: dict, output: Path):
    im = Image.fromarray(seg["image"]).copy()
    d = ImageDraw.Draw(im)
    sx, sy = seg["scale"]
    colors = {"parts_inventory": (0, 90, 255), "callout": (200, 0, 200), "scale_ruler": (120, 120, 120),
              "subassembly_callout": (255, 120, 0)}
    for x in seg["separators_px"]:
        d.line([(x, 0), (x, im.height)], fill=(0, 200, 200), width=3)
    for co in seg["callouts"]:
        d.rectangle(co["bbox_px"], outline=colors.get(co["kind"], (0, 0, 0)), width=4)
        d.text((co["bbox_px"][0] + 4, co["bbox_px"][1] + 2), f"{co['kind']}->{co.get('step')}",
               fill=colors.get(co["kind"], (0, 0, 0)))
        for lab in co["labels"]:
            d.rectangle([lab["x0"], lab["y0"], lab["x1"], lab["y1"]], outline=(255, 140, 0), width=2)
    for st in seg["steps"]:
        d.rectangle(st["bbox_px"], outline=(0, 170, 0), width=5)
        a = st["anchor"]
        d.rectangle([a["x0"] * sx, a["y0"] * sy, a["x1"] * sx, a["y1"] * sy], outline=(230, 0, 0), width=4)
    im.thumbnail((2400, 2400))
    im.save(output)


def create_contact_sheet(records: list[dict], output_path: Path, root: Path | None = None,
                         cell: tuple = (420, 380), columns: int = 4):
    if not records:
        return
    cw, ch = cell
    rows = (len(records) + columns - 1) // columns
    sheet = Image.new("RGB", (columns * cw, rows * (ch + 30)), "#d8d8d8")
    for i, record in enumerate(records):
        path = Path(record["image"]) if root is None else Path(root) / record["image"]
        image = Image.open(path).convert("RGB")
        image.thumbnail((cw - 8, ch - 8))
        tile = Image.new("RGB", (cw - 4, ch + 26), "white")
        tile.paste(image, ((cw - 4 - image.width) // 2, 28))
        qty = record.get("inventory_total")
        label = f"{record.get('key', record['step'])} | p{record['page']}"
        if qty:
            label += f" | inv {qty} pcs"
        if record.get("continuation_images"):
            label += f" | +{len(record['continuation_images'])} page(s)"
        ImageDraw.Draw(tile).text((8, 8), label, fill="black")
        sheet.paste(tile, ((i % columns) * cw + 2, (i // columns) * (ch + 30) + 2))
    output_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(output_path)


# Colours LEGO uses to outline the parts added in a step (OpenCV hue 0..180).
HIGHLIGHT_COLORS = {
    "lime": [(30, 45)],            # Technic / 2010s+ manuals (~60-90 deg; LEGO yellow is ~48 deg)
    "red": [(0, 7), (172, 180)],   # recent City / System manuals
}
# Minimum convex-hull / stroke-pixel ratio: lime halos are soft partial arcs, red outlines are
# crisp closed lines but red arrows must be rejected.
MIN_HULL_RATIO = {"lime": 2.0, "red": 3.0}


def _highlight_strokes(img: np.ndarray, color: str, with_filled: bool = False):
    """Thin strokes of a highlight colour. Filled areas of the same colour (lime or red
    bricks) are removed by a morphological opening, so only outline-like strokes remain."""
    hsv = cv2.cvtColor(img, cv2.COLOR_RGB2HSV)
    h, s, v = hsv[..., 0], hsv[..., 1], hsv[..., 2]
    mask = np.zeros(h.shape, bool)
    for lo, hi in HIGHLIGHT_COLORS[color]:
        mask |= (h >= lo) & (h <= hi)
    sat = 90 if color == "lime" else 120
    mask = (mask & (s > sat) & (v > 90)).astype(np.uint8)
    # anything that survives an opening this size is a filled area (a brick), not a stroke;
    # outlines are drawn as thin lines (City, ~3 px) or soft halos (Technic, ~6 px)
    k = max(11, int(0.02 * max(img.shape[:2]))) | 1     # odd kernel: no 1-px shift
    filled = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((k, k), np.uint8))
    strokes = mask & (1 - filled)
    return (strokes, filled) if with_filled else strokes


def outlined_regions(img: np.ndarray, color: str = "lime", max_regions: int = 6,
                     min_hull_ratio: float | None = None) -> list[list[int]]:
    """Regions outlined in the highlight colour = parts added in this step.
    Each separately outlined region is one new part (or one outlined sub-assembly).
    An outline surrounds an area (convex hull >> stroke pixels); arrows and the edges of
    same-coloured bricks do not, so they are rejected. Returns px boxes, left-to-right."""
    min_hull_ratio = MIN_HULL_RATIO.get(color, 3.0) if min_hull_ratio is None else min_hull_ratio
    strokes, filled = _highlight_strokes(img, color, with_filled=True)
    H, W = strokes.shape
    if strokes.sum() < 40:
        return []
    k = max(3, int(0.012 * max(H, W)))
    closed = cv2.morphologyEx(strokes, cv2.MORPH_CLOSE, np.ones((k, k), np.uint8))
    n, labels, st, _ = cv2.connectedComponentsWithStats(closed)
    boxes = []
    for i in range(1, n):
        x, y, w, hh, area = st[i]
        if area <= 40 or max(w, hh) < 0.03 * max(H, W):
            continue
        ys, xs = np.nonzero(labels[y:y + hh, x:x + w] == i)
        hull = cv2.convexHull(np.stack([xs, ys], 1).astype(np.int32))
        hull_area = cv2.contourArea(hull)
        if hull_area / max(area, 1) < min_hull_ratio:
            continue                      # a line/arrow or a brick edge, not an outline
        if filled[y:y + hh, x:x + w].sum() > 0.4 * hull_area:
            continue                      # the rim of a filled brick of that colour
        boxes.append([int(x), int(y), int(x + w), int(y + hh)])
    boxes.sort(key=lambda b: -(b[2] - b[0]) * (b[3] - b[1]))
    merged: list[list[int]] = []
    for b in boxes:   # fragments mostly inside a bigger outlined region belong to it
        area = (b[2] - b[0]) * (b[3] - b[1])
        for m in merged:
            ix = max(0, min(b[2], m[2]) - max(b[0], m[0]))
            iy = max(0, min(b[3], m[3]) - max(b[1], m[1]))
            if ix * iy >= 0.5 * area:
                m[:] = [min(m[0], b[0]), min(m[1], b[1]), max(m[2], b[2]), max(m[3], b[3])]
                break
        else:
            merged.append(list(b))
    return sorted(merged[:max_regions], key=lambda b: (b[0], b[1]))


def detect_highlight_color(images: list[np.ndarray]) -> tuple[str | None, dict]:
    """Which colour this manual uses to outline new parts. Score = steps with outline
    regions x share of that colour drawn as thin strokes: a colour that mostly appears as
    filled bricks (e.g. lime parts of a City car) is a part colour, not the highlight."""
    scores = {}
    for c in HIGHLIGHT_COLORS:
        steps, stroke_px, filled_px = 0, 0, 0
        for im in images:
            strokes, filled = _highlight_strokes(im, c, with_filled=True)
            stroke_px += int(strokes.sum()); filled_px += int(filled.sum())
            steps += bool(outlined_regions(im, c, min_hull_ratio=3.0))   # same strict bar for all colours
        share = stroke_px / max(1, stroke_px + filled_px)
        scores[c] = {"steps_with_outlines": steps, "stroke_share": round(share, 2),
                     "score": round(steps * share, 2)}
    best = max(scores, key=lambda c: scores[c]["score"])
    ok = scores[best]["steps_with_outlines"] >= max(1, 0.15 * len(images))
    return (best if ok else None), scores


def new_parts_zooms(diagram_path: Path, out_dir: Path, target: int = 512, render_clip=None,
                    color: str = "lime") -> list[dict]:
    """One enlarged image per lime-outlined region (new_part_01.png, ...). render_clip(bbox_px,
    target) may return a sharp re-render of that region (vector PDFs)."""
    img = np.array(Image.open(diagram_path).convert("RGB"))
    H, W = img.shape[:2]
    out = []
    for i, (x0, y0, x1, y1) in enumerate(outlined_regions(img, color), 1):
        m = int(0.25 * max(x1 - x0, y1 - y0)) + 6
        bx = [max(0, x0 - m), max(0, y0 - m), min(W, x1 + m), min(H, y1 + m)]
        crop = render_clip(tuple(bx), target) if render_clip else None
        crop = crop or Image.fromarray(img[bx[1]:bx[3], bx[0]:bx[2]])
        scale = target / max(crop.size)
        if scale > 1:
            crop = crop.resize((int(crop.width * scale), int(crop.height * scale)), Image.LANCZOS)
        path = Path(out_dir) / f"new_part_{i:02d}.png"
        path.parent.mkdir(parents=True, exist_ok=True)
        crop.save(path)
        out.append({"index": i, "bbox_px": [x0, y0, x1, y1], "image": path})
    return out


def region_colors(img: np.ndarray, top: int = 3, color: str = "lime") -> list[list[tuple]]:
    """Dominant colours inside each lime-outlined region (convex hull of the outline),
    as [(rgb, fraction), ...] per region, in outlined_regions() order. Approximate: the
    hull can include pieces of the existing model behind small new parts."""
    H, W = img.shape[:2]
    bg = background_color(img)
    lime = _highlight_strokes(img, color)
    k = max(3, int(0.012 * max(H, W)))
    closed = cv2.morphologyEx(lime, cv2.MORPH_CLOSE, np.ones((k, k), np.uint8))
    contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    hulls = []
    for c in contours:
        x, y, w, h = cv2.boundingRect(c)
        if max(w, h) >= 0.04 * max(H, W):
            hulls.append(((x, y, x + w, y + h), cv2.convexHull(c)))
    out = []
    for region in outlined_regions(img, color):
        mask = np.zeros((H, W), np.uint8)
        for (x0, y0, x1, y1), hull in hulls:   # hulls whose box lies within this (merged) region
            if x0 >= region[0] - 2 and y0 >= region[1] - 2 and x1 <= region[2] + 2 and y1 <= region[3] + 2:
                cv2.drawContours(mask, [hull], -1, 1, -1)
        inner = cv2.erode(mask, np.ones((k, k), np.uint8)) > 0
        keep = inner & (lime == 0) & (np.abs(img.astype(int) - bg).sum(axis=2) > 40) & (img.max(axis=2) > 45)
        px = img[keep].astype(int)
        if len(px) < 20:
            out.append([])
            continue
        q = (px // 24) * 24 + 12
        vals, counts = np.unique(q, axis=0, return_counts=True)
        order = np.argsort(-counts)[:top]
        out.append([(tuple(int(v) for v in vals[i]), round(float(counts[i] / counts.sum()), 2)) for i in order])
    return out
