"""OCR fallback for scanned instruction PDFs (e.g. 9392, which has no text layer).

Uses RapidOCR (pip install rapidocr-onnxruntime; CPU, works on Windows).
The stock detector misses isolated single digits, so in addition we:
  * find dark glyph groups by connected components (big = step / sub-step numbers,
    small = "2x" quantity labels) and
  * run the recognizer directly on those crops with a lower acceptance score.
Returned spans use the same dict format as the PDF text layer (PDF points);
"size" is the glyph height in points.
"""
from __future__ import annotations
import re
import threading
import numpy as np
import cv2

from .pdf_processor import QTY_RE

_TLS = threading.local()


def get_engine():
    engine = getattr(_TLS, "engine", None)
    if engine is None:
        try:
            from rapidocr_onnxruntime import RapidOCR
        except ImportError:
            try:
                from rapidocr import RapidOCR          # newer package name (2.x / 3.x)
            except ImportError as exc:  # pragma: no cover
                raise RuntimeError("This PDF needs OCR: pip install rapidocr-onnxruntime") from exc
        try:
            engine = RapidOCR(intra_op_num_threads=2, inter_op_num_threads=1)
        except TypeError:
            engine = RapidOCR()
        _TLS.engine = engine
    return engine


# ---- version adapters: RapidOCR changed its Python API between releases ----
def _run_detect(engine, img) -> list[tuple]:
    """[(box, text, score)] from a full det+rec pass, for any RapidOCR version."""
    out = engine(img)
    if hasattr(out, "txts"):                                    # rapidocr 2.x / 3.x
        boxes = out.boxes if out.boxes is not None else []
        return [(b, t, float(sc)) for b, t, sc in zip(boxes, out.txts or [], out.scores or [])]
    res = out[0] if isinstance(out, tuple) else out             # rapidocr_onnxruntime 1.x
    return [(r[0], r[1], float(r[2])) for r in (res or [])]


def _run_recognize(engine, crops: list) -> list[tuple[str, float]]:
    """Recognition only (no detector) with raw scores - single digits score low but are right."""
    rec = getattr(engine, "text_recognizer", None) or getattr(engine, "text_rec", None)
    if rec is not None and callable(rec):
        try:
            out = rec(crops)
        except TypeError:
            out = rec(crops, False)                             # 1.4: (img_list, return_word_box)
        except Exception:
            out = None
        if out is not None:
            res = out[0] if isinstance(out, tuple) else out
            if hasattr(res, "txts"):
                return [(t, float(sc)) for t, sc in zip(res.txts, res.scores)]
            try:
                return [(str(r[0]), float(r[1])) for r in res]
            except (TypeError, IndexError, ValueError):
                pass
    # last resort: public call without detection (scores below the engine threshold are dropped)
    results = []
    for c in crops:
        try:
            out = engine(c, use_det=False, use_cls=False, use_rec=True)
        except TypeError:
            out = engine(c)
        if hasattr(out, "txts"):
            results.append((out.txts[0], float(out.scores[0])) if out.txts else ("", 0.0))
        else:
            res = out[0] if isinstance(out, tuple) else out
            results.append((str(res[0][0]), float(res[0][1])) if res else ("", 0.0))
    return results


def dark_glyph_groups(img: np.ndarray, min_h: float, max_h: float,
                      dark_threshold: int = 110) -> list[list[int]]:
    """Group dark connected components of glyph-like size into words (px boxes)."""
    dark = (img.max(axis=2) < dark_threshold).astype(np.uint8)
    _, _, stats, _ = cv2.connectedComponentsWithStats(dark)
    comps = []
    for x, y, w, h, area in stats[1:]:
        if not (min_h <= h <= max_h) or w > 1.6 * h or w < 0.12 * h:
            continue
        fill = area / float(w * h)
        if 0.18 <= fill <= 0.85:
            comps.append((int(x), int(y), int(w), int(h)))
    groups: list[list[int]] = []
    for x, y, w, h in sorted(comps):
        for g in groups:
            gh = g[3] - g[1]
            if abs(y - g[1]) < 0.4 * max(h, gh) and 0 <= x - g[2] < 0.6 * max(h, gh) \
                    and 0.6 < h / max(gh, 1) < 1.6:
                g[2] = x + w; g[1] = min(g[1], y); g[3] = max(g[3], y + h)
                break
        else:
            groups.append([x, y, x + w, y + h])
    return groups


def tight_ink_box(img: np.ndarray, x0: int, y0: int, x1: int, y1: int, dark_threshold: int = 110):
    """Shrink a (padded) detector box to the dark glyph pixels so that glyph heights
    from the detector and from the blob path are comparable."""
    H, W = img.shape[:2]
    x0, y0, x1, y1 = max(0, x0), max(0, y0), min(W, x1), min(H, y1)
    crop = img[y0:y1, x0:x1]
    if crop.size == 0:
        return x0, y0, x1, y1
    ys, xs = np.nonzero(crop.max(axis=2) < dark_threshold)
    if len(xs) < 4:
        return x0, y0, x1, y1
    return x0 + int(xs.min()), y0 + int(ys.min()), x0 + int(xs.max()) + 1, y0 + int(ys.max()) + 1


def _recognize(engine, img: np.ndarray, boxes: list[list[int]], upscale: float = 1.0):
    crops = []
    for x0, y0, x1, y1 in boxes:
        m = int(0.25 * (y1 - y0)) + 2
        c = img[max(0, y0 - m):y1 + m, max(0, x0 - m):x1 + m]
        if upscale != 1.0:
            c = cv2.resize(c, None, fx=upscale, fy=upscale, interpolation=cv2.INTER_CUBIC)
        crops.append(np.ascontiguousarray(c))
    if not crops:
        return []
    return [(t.strip(), float(sc)) for t, sc in _run_recognize(engine, crops)]


def _span(text, x0, y0, x1, y1, pt_per_px, score, method):
    x0, y0, x1, y1 = (v * pt_per_px for v in (x0, y0, x1, y1))
    return {"text": text, "size": round(y1 - y0, 1), "font": "ocr", "bold": True,
            "x0": x0, "y0": y0, "x1": x1, "y1": y1, "cx": (x0 + x1) / 2, "cy": (y0 + y1) / 2,
            "source": method, "score": round(score, 3)}


def _overlaps(a, b) -> bool:
    return not (a["x1"] < b["x0"] or b["x1"] < a["x0"] or a["y1"] < b["y0"] or b["y1"] < a["y0"])


def ocr_page_spans(img: np.ndarray, pt_per_px: float, min_digit_score: float = 0.3,
                   min_label_score: float = 0.25) -> list[dict]:
    engine = get_engine()
    H = img.shape[0]
    spans: list[dict] = []
    for box, text, score in _run_detect(engine, img):
        xs = [p[0] for p in box]; ys = [p[1] for p in box]
        x0, y0, x1, y1 = tight_ink_box(img, int(min(xs)), int(min(ys)), int(max(xs)), int(max(ys)))
        spans.append(_span(str(text).strip(), x0, y0, x1, y1, pt_per_px, float(score), "ocr-det"))
    # Large isolated digits: step and sub-step numbers.
    big = dark_glyph_groups(img, 0.03 * H, 0.16 * H)
    for box, (text, score) in zip(big, _recognize(engine, img, big)):
        t = text.replace("O", "0").replace("o", "0")
        if t.isascii() and t.isdigit() and score >= min_digit_score:
            sp = _span(t, *box, pt_per_px, score, "ocr-digit-blob")
            if not any(_overlaps(sp, o) for o in spans):
                spans.append(sp)
    # Small labels: "2x" quantities.
    small = dark_glyph_groups(img, 0.011 * H, 0.03 * H)
    for box, (text, score) in zip(small, _recognize(engine, img, small, upscale=2.0)):
        t = text.replace(" ", "").replace("×", "x").replace("X", "x")
        if QTY_RE.match(t) and score >= min_label_score:
            sp = _span(t, *box, pt_per_px, score, "ocr-label-blob")
            if not any(_overlaps(sp, o) for o in spans):
                spans.append(sp)
    return spans


def page_needs_ocr(page_info: dict) -> bool:
    """Text-poor page whose area is (mostly) covered by raster images."""
    if len([s for s in page_info["spans"] if re.search(r"\w", s["text"])]) >= 3:
        return False
    area = page_info["width"] * page_info["height"]
    img_area = sum(max(0, i["x1"] - i["x0"]) * max(0, i["y1"] - i["y0"]) for i in page_info["images"])
    return img_area >= 0.5 * area or not page_info["spans"]
