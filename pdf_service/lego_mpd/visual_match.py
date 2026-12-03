"""Visual matching of parts drawn in a manual against the set's reference pictures.

Queries   isolated parts cut out of: parts-preview pages ("parts in hands"), parts boxes,
          callout boxes and the zooms of outlined new parts.
Refs      Rebrickable pictures of every row of set_inventory.json (white background).
Score     shape similarity (DINOv2 on the GPU when torch + transformers are installed,
          else a classic OpenCV descriptor) + colour agreement with the row's colour.

The result is a short ranked candidate list per detected part (and counts per ref),
given to the vision LLM as a strong hint, and used to focus the reference sheet.
"""
from __future__ import annotations
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import hashlib
import json

import cv2
import numpy as np
from PIL import Image

from .step_detector import background_color, find_footer, _highlight_strokes

# ------------------------------------------------------------------ object extraction


def _hue_dist(a, b):
    d = np.abs(a.astype(int) - int(b))
    return np.minimum(d, 180 - d)


def _thin_colored_lines(hsv: np.ndarray, width: int = 7) -> np.ndarray:
    """Saturated red/lime pixels that vanish under a small opening: arrow shafts and outline
    strokes. Faces of small red/lime bricks are wider and are kept."""
    h, s, v = hsv[..., 0], hsv[..., 1], hsv[..., 2]
    col = (((h <= 7) | (h >= 172) | ((h >= 30) & (h <= 45))) & (s > 90) & (v > 90)).astype(np.uint8)
    wide = cv2.morphologyEx(col, cv2.MORPH_OPEN, np.ones((width, width), np.uint8))
    return (col & (1 - wide)) > 0


def object_mask(img: np.ndarray, bg=None) -> np.ndarray:
    """Pixels that belong to LEGO parts on an instruction picture: not background, not
    background-tinted decorations (hands, glow rays, progress bars), not thin arrows."""
    bg = background_color(img) if bg is None else np.asarray(bg)
    hsv = cv2.cvtColor(img, cv2.COLOR_RGB2HSV)
    bg_hsv = cv2.cvtColor(np.uint8([[bg]]), cv2.COLOR_RGB2HSV)[0, 0]
    diff = np.abs(img.astype(int) - bg).sum(axis=2)
    mask = diff > 45
    if bg_hsv[1] > 20:   # tinted page (e.g. light blue): its darker/lighter tints are decoration
        tint = (_hue_dist(hsv[..., 0], bg_hsv[0]) <= 12) & (hsv[..., 1] >= 20)
        mask &= ~tint
    thin = _thin_colored_lines(hsv)          # arrows and outlines (a few px wide)
    mask &= ~thin
    # arrow heads: saturated red/lime blobs glued to those lines
    near = cv2.dilate(thin.astype(np.uint8), np.ones((11, 11), np.uint8)) > 0
    h, s, v = hsv[..., 0], hsv[..., 1], hsv[..., 2]
    strong = (((h <= 7) | (h >= 172) | ((h >= 30) & (h <= 45))) & (s > 90) & (v > 90))
    heads = cv2.dilate((near & strong).astype(np.uint8), np.ones((5, 5), np.uint8)) > 0
    mask &= ~(heads & strong)
    mask = cv2.morphologyEx(mask.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    return mask > 0


def extract_objects(img: np.ndarray, min_area_fraction: float = 0.002, max_objects: int = 24,
                    cut_footer: bool = True) -> list[dict]:
    """Separate parts on a simple background. Returns [{"bbox", "crop" (RGB, white bg)}]."""
    H, W = img.shape[:2]
    bg = background_color(img)
    mask = object_mask(img, bg)
    if cut_footer:
        f = find_footer(img, bg)
        if f is not None:
            mask[max(0, f - int(0.06 * H)):, :] = False   # progress bar, page number, mascot
    n, labels, st, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8), 8)
    out = []
    for i in range(1, n):
        x, y, w, h, area = st[i]
        if area < min_area_fraction * H * W or w * h > 0.6 * H * W:
            continue
        if min(w, h) < 6:
            continue
        m = labels[y:y + h, x:x + w] == i
        px = img[y:y + h, x:x + w][m]
        if (px.max(axis=1) < 40).mean() > 0.85:
            continue      # pure black, flat: step numbers, icons, text - parts are shaded
        crop = np.full((h, w, 3), 255, np.uint8)
        crop[m] = img[y:y + h, x:x + w][m]
        out.append({"bbox": [int(x), int(y), int(x + w), int(y + h)], "crop": crop, "area": int(area)})
    out.sort(key=lambda o: -o["area"])
    return sorted(out[:max_objects], key=lambda o: (o["bbox"][1] // 40, o["bbox"][0]))


def outlined_part_crops(img: np.ndarray, color: str) -> list[np.ndarray]:
    """Crops of the parts inside each highlight outline (hull interior, outline removed)."""
    from .step_detector import outlined_regions
    H, W = img.shape[:2]
    strokes = _highlight_strokes(img, color)
    k = max(3, int(0.012 * max(H, W)))
    closed = cv2.morphologyEx(strokes, cv2.MORPH_CLOSE, np.ones((k, k), np.uint8))
    contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    bg = background_color(img)
    crops = []
    for (x0, y0, x1, y1) in outlined_regions(img, color):
        mask = np.zeros((H, W), np.uint8)
        for c in contours:
            x, y, w, h = cv2.boundingRect(c)
            if x >= x0 - 2 and y >= y0 - 2 and x + w <= x1 + 2 and y + h <= y1 + 2:
                cv2.drawContours(mask, [cv2.convexHull(c)], -1, 1, -1)
        inner = (cv2.erode(mask, np.ones((k, k), np.uint8)) > 0) & (strokes == 0) & \
            (np.abs(img.astype(int) - bg).sum(axis=2) > 45)
        if inner.sum() < 50:
            continue
        crop = np.full((y1 - y0, x1 - x0, 3), 255, np.uint8)
        m = inner[y0:y1, x0:x1]
        crop[m] = img[y0:y1, x0:x1][m]
        crops.append(crop)
    return crops


def reference_crop(img: np.ndarray) -> np.ndarray:
    """Rebrickable pictures: part on (near) white. Crop to the part."""
    mask = np.abs(img.astype(int) - 255).sum(axis=2) > 30
    ys, xs = np.nonzero(mask)
    if len(xs) == 0:
        return img
    crop = img[ys.min():ys.max() + 1, xs.min():xs.max() + 1].copy()
    crop[~mask[ys.min():ys.max() + 1, xs.min():xs.max() + 1]] = 255
    return crop


def square(img: np.ndarray, size: int) -> np.ndarray:
    h, w = img.shape[:2]
    s = max(h, w)
    canvas = np.full((s, s, 3), 255, np.uint8)
    canvas[(s - h) // 2:(s - h) // 2 + h, (s - w) // 2:(s - w) // 2 + w] = img
    return cv2.resize(canvas, (size, size), interpolation=cv2.INTER_AREA)


def dominant_color(crop: np.ndarray) -> tuple[int, int, int] | None:
    """Most common colour of a part, ignoring the white background and the black line art."""
    px = crop.reshape(-1, 3).astype(int)
    keep = (np.abs(px - 255).sum(axis=1) > 30) & (px.max(axis=1) > 28)
    px = px[keep]
    if len(px) < 10:
        return None
    q = (px // 24) * 24 + 12
    vals, counts = np.unique(q, axis=0, return_counts=True)
    return tuple(int(v) for v in vals[counts.argmax()])


# ------------------------------------------------------------------ embedders


class ClassicEmbedder:
    """No downloads: HOG of the silhouette-normalised grey image + edge orientation."""
    name = "classic-hog"

    @staticmethod
    def hog(gray: np.ndarray, cell: int = 8, bins: int = 9) -> np.ndarray:
        """Histogram of oriented gradients (numpy; OpenCV 5 dropped HOGDescriptor)."""
        g = gray.astype(np.float32)
        gx = cv2.Sobel(g, cv2.CV_32F, 1, 0, ksize=1)
        gy = cv2.Sobel(g, cv2.CV_32F, 0, 1, ksize=1)
        mag = np.hypot(gx, gy)
        ang = (np.degrees(np.arctan2(gy, gx)) % 180.0) / (180.0 / bins)
        b0 = np.floor(ang).astype(int) % bins
        w1 = ang - np.floor(ang)
        H, W = g.shape
        ch, cw = H // cell, W // cell
        hist = np.zeros((ch, cw, bins), np.float32)
        cy = np.minimum(np.arange(H) // cell, ch - 1)[:, None].repeat(W, 1)
        cx = np.minimum(np.arange(W) // cell, cw - 1)[None, :].repeat(H, 0)
        np.add.at(hist, (cy, cx, b0), mag * (1 - w1))
        np.add.at(hist, (cy, cx, (b0 + 1) % bins), mag * w1)
        blocks = []                                   # 2x2-cell blocks, L2-normalised
        for y in range(ch - 1):
            for x in range(cw - 1):
                b = hist[y:y + 2, x:x + 2].reshape(-1)
                blocks.append(b / (np.linalg.norm(b) + 1e-6))
        return np.concatenate(blocks)

    def embed(self, crops: list[np.ndarray]) -> np.ndarray:
        feats = []
        for c in crops:
            g = cv2.cvtColor(square(c, 64), cv2.COLOR_RGB2GRAY)
            g = cv2.equalizeHist(g)
            f = self.hog(g)
            sil = (square(c, 32).min(axis=2) < 230).astype(np.float32).reshape(-1)  # silhouette
            v = np.concatenate([f / (np.linalg.norm(f) + 1e-6), 0.7 * sil / (np.linalg.norm(sil) + 1e-6)])
            feats.append(v / (np.linalg.norm(v) + 1e-6))
        return np.array(feats, np.float32)


class DinoEmbedder:
    """DINOv2 image features (facebook/dinov2-small, ~90 MB, downloaded once by
    transformers). Runs on CUDA when available."""

    def __init__(self, model_name: str = "facebook/dinov2-small"):
        import torch
        from transformers import AutoImageProcessor, AutoModel
        self.torch = torch
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        self.processor = AutoImageProcessor.from_pretrained(model_name)
        self.model = AutoModel.from_pretrained(model_name).to(self.device).eval()
        self.name = f"{model_name}@{self.device}"

    def embed(self, crops: list[np.ndarray]) -> np.ndarray:
        out = []
        with self.torch.inference_mode():
            for i in range(0, len(crops), 32):
                batch = [Image.fromarray(square(c, 224)) for c in crops[i:i + 32]]
                inputs = self.processor(images=batch, return_tensors="pt").to(self.device)
                if self.device == "cuda":
                    with self.torch.amp.autocast("cuda", dtype=self.torch.float16):
                        h = self.model(**inputs).last_hidden_state
                else:
                    h = self.model(**inputs).last_hidden_state
                v = self.torch.cat([h[:, 0], h[:, 1:].mean(dim=1)], dim=1).float()      # CLS + mean patch
                v = self.torch.nn.functional.normalize(v, dim=1)
                out.append(v.cpu().numpy())
        return np.concatenate(out).astype(np.float32) if out else np.zeros((0, 768), np.float32)


_EMBEDDER = None


def get_embedder(backend: str = "auto", model_name: str = "facebook/dinov2-small"):
    global _EMBEDDER
    if _EMBEDDER is not None:
        return _EMBEDDER
    if backend in ("auto", "dinov2"):
        try:
            _EMBEDDER = DinoEmbedder(model_name)
            return _EMBEDDER
        except Exception as exc:  # torch/transformers missing or no network for the first download
            if backend == "dinov2":
                raise RuntimeError(f"DINOv2 backend unavailable: {exc}") from exc
    _EMBEDDER = ClassicEmbedder()
    return _EMBEDDER


# ------------------------------------------------------------------ references


class ReferenceIndex:
    """Embeddings of the set's reference pictures (cached per image and backend)."""

    def __init__(self, inv, cache_dir: Path, embedder, workspace: Path | None = None):
        from .set_inventory import part_image
        self.embedder = embedder
        self.rows, crops = [], []
        buildable = inv.buildable_rows()
        if len(buildable) > 1:
            with ThreadPoolExecutor(max_workers=min(8, len(buildable))) as pool:
                imgs = list(pool.map(lambda r: part_image(r, cache_dir), buildable))
        else:
            imgs = [part_image(r, cache_dir) for r in buildable]
        for r, im in zip(buildable, imgs):
            if im is None:
                continue
            self.rows.append(r)
            crops.append(reference_crop(np.array(im.convert("RGB"))))
        # parts as the manuals draw them, learned from steps the user confirmed (exemplars.py)
        self.exemplar_count = 0
        n_photos = len(self.rows)
        if workspace is not None:
            from PIL import Image
            from .exemplars import exemplars_for_inventory
            for r, path in exemplars_for_inventory(workspace, buildable):
                try:
                    crop = np.array(Image.open(path).convert("RGB"))
                except OSError:
                    continue
                self.rows.append(r)
                crops.append(crop)
                self.exemplar_count += 1
        emb_dir = Path(cache_dir) / "emb" / embedder.name.replace("/", "_").replace("@", "_")
        emb_dir.mkdir(parents=True, exist_ok=True)
        vecs, todo = [None] * len(crops), []
        for i, (r, c) in enumerate(zip(self.rows, crops)):
            key = hashlib.sha1(c.tobytes()[:200000] + str(c.shape).encode()).hexdigest()[:16]
            f = emb_dir / f"{key}.npy"
            if f.exists():
                vecs[i] = np.load(f)
            else:
                todo.append((i, f))
        if todo:
            new = embedder.embed([crops[i] for i, _ in todo])
            for (i, f), v in zip(todo, new):
                np.save(f, v)
                vecs[i] = v
        self.matrix = np.stack(vecs) if vecs else np.zeros((0, 1), np.float32)
        self.is_exemplar = np.arange(len(self.rows)) >= n_photos

    def __len__(self):
        return len(self.rows)


def _rgb(hexv: str | None):
    if not hexv:
        return None
    return tuple(int(hexv[i:i + 2], 16) for i in (0, 2, 4))


def color_agreement(query_rgb, rows) -> np.ndarray:
    """1.0 for the row colours nearest to the drawn colour, decreasing for others.
    Relative ranking among the set's colours copes with instruction-art shading."""
    if query_rgb is None:
        return np.ones(len(rows))
    dists = {}
    for r in rows:
        c = _rgb(r.rgb)
        if r.color_name not in dists and c is not None:
            dists[r.color_name] = float(np.sqrt(sum((a - b) ** 2 for a, b in zip(c, query_rgb))))
    order = sorted(dists, key=dists.get)
    rank = {n: i for i, n in enumerate(order)}
    return np.array([1.0 if rank.get(r.color_name, 9) == 0 else 0.6 if rank.get(r.color_name, 9) == 1
                     else 0.15 for r in rows])


EXEMPLAR_GAIN = 1.0


def match(queries: list[np.ndarray], index: ReferenceIndex, top: int = 5,
          color_weight: float = 0.35, allowed: set[str] | None = None,
          exemplar_gain: float | None = None) -> list[list[dict]]:
    """Ranks the set's rows for each query crop: shape (reference photo) + colour agreement.

    Learned exemplars look like the query (same instruction art), so their raw similarity is
    high for any part. They vote as a nearest neighbour instead: the part of the closest
    exemplar gains `exemplar_gain` x (its similarity - the closest exemplar of any other part)."""
    if not queries or not len(index):
        return [[] for _ in queries]
    gain = EXEMPLAR_GAIN if exemplar_gain is None else exemplar_gain
    q = index.embedder.embed(queries)
    sims = q @ index.matrix.T
    is_ex = getattr(index, "is_exemplar", None)
    if is_ex is None or len(is_ex) != len(index.rows):
        is_ex = np.zeros(len(index.rows), bool)
    photo = np.nonzero(~is_ex)[0]
    ex = np.nonzero(is_ex)[0]
    ok_row = np.array([allowed is None or r.ref in allowed for r in index.rows])
    results = []
    for qi, crop in enumerate(queries):
        col = color_agreement(dominant_color(crop), [index.rows[j] for j in photo])
        score = (1 - color_weight) * sims[qi, photo] + color_weight * col
        score = np.where(ok_row[photo], score, -1.0)
        best: dict[str, tuple[float, int]] = {}
        for k, j in enumerate(photo):
            ref = index.rows[j].ref
            if ref not in best or score[k] > best[ref][0]:
                best[ref] = (float(score[k]), int(j))
        usable = [j for j in ex if ok_row[j]]
        if usable and gain > 0:
            per_ref: dict[str, float] = {}
            for j in usable:
                ref = index.rows[j].ref
                per_ref[ref] = max(per_ref.get(ref, -1.0), float(sims[qi, j]))
            ranked = sorted(per_ref.items(), key=lambda kv: -kv[1])
            if ranked and ranked[0][0] in best:
                margin = ranked[0][1] - (ranked[1][1] if len(ranked) > 1 else 0.0)
                ref = ranked[0][0]
                best[ref] = (best[ref][0] + gain * max(0.0, margin), best[ref][1])
        order = sorted((kv for kv in best.items() if kv[1][0] > -1), key=lambda kv: -kv[1][0])[:top]
        results.append([{"ref": ref, "name": index.rows[j].name, "color": index.rows[j].color_name,
                         "score": round(sc, 3), "shape": round(float(sims[qi, j]), 3)}
                        for ref, (sc, j) in order])
    return results


def count_by_ref(results: list[list[dict]], min_margin: float = 0.0) -> dict[str, int]:
    counts: dict[str, int] = {}
    for cands in results:
        if cands:
            counts[cands[0]["ref"]] = counts.get(cands[0]["ref"], 0) + 1
    return counts


def save_json(path: Path, data):
    Path(path).write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
