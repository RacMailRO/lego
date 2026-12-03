"""How well visual matching names the confirmed parts, with and without learned exemplars.

For every step the user confirmed, the crops that exemplars.py can label are matched against
  - the set's reference photos only, and
  - the photos plus the exemplars a real run would have had: those from other projects and
    from earlier steps of the same project (never the step itself).
Reports top-1 / top-3 accuracy over the labelled crops.

    python -m lego_mpd.eval_detection [workspace]
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

from .exemplars import _norm_part, label_queries, load_exemplars, EXEMPLAR_DIR
from .set_inventory import SetInventory
from .settings import load_config
import os

from .visual_match import ReferenceIndex, get_embedder, match
from .workspace import read_json


GAIN = float(os.environ.get("EXEMPLAR_GAIN", "1.0"))


def _step_no(key: str) -> int:
    digits = "".join(ch for ch in key if ch.isdigit())
    return int(digits) if digits else 0


def evaluate(workspace: Path) -> dict:
    cfg = (load_config(None) or {}).get("visual_match", {}) or {}
    embedder = get_embedder(cfg.get("backend", "auto"), cfg.get("model", "facebook/dinov2-small"))
    cache = workspace / "_cache" / "rebrickable"
    all_ex = load_exemplars(workspace)
    totals = {"crops": 0, "base_top1": 0, "base_top3": 0, "learned_top1": 0, "learned_top3": 0}
    per_project = {}
    for proj in sorted(workspace.iterdir()):
        rec_file = proj / "training" / "step_records.jsonl"
        inv_data = read_json(proj / "set_inventory.json", None)
        if not rec_file.exists() or not inv_data:
            continue
        inv = SetInventory(**inv_data)
        latest: dict[str, dict] = {}
        for line in rec_file.read_text(encoding="utf-8").splitlines():
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            if (r.get("step") or {}).get("key"):
                latest[r["step"]["key"]] = r
        base = ReferenceIndex(inv, cache, embedder)
        rows_by_part = {}
        for r in inv.buildable_rows():
            rows_by_part.setdefault(_norm_part(r.ldraw_part), []).append(r)
        # embeddings of every exemplar of a part in this set, with where it came from
        ex_rows, ex_crops, ex_from = [], [], []
        for e in all_ex:
            cands = rows_by_part.get(e["ldraw_part"])
            img = workspace / EXEMPLAR_DIR / e["image"]
            if not cands or not img.exists():
                continue
            ex_rows.append(next((r for r in cands if r.ldraw_color == e.get("ldraw_color")), cands[0]))
            ex_crops.append(np.array(Image.open(img).convert("RGB")))
            ex_from.append((e["project"], _step_no(e["step"])))
        ex_matrix = embedder.embed(ex_crops) if ex_crops else np.zeros((0, base.matrix.shape[1]), np.float32)
        stats = {"crops": 0, "base_top1": 0, "base_top3": 0, "learned_top1": 0, "learned_top3": 0}
        for key, rec in latest.items():
            vm = read_json(proj / "steps" / key / "visual_match.json", None)
            if not vm:
                continue
            labels = label_queries(rec, vm, [r.model_dump() for r in inv.rows])
            if not labels:
                continue
            here = _step_no(key)
            keep = [i for i, (p, s) in enumerate(ex_from) if p != proj.name or s < here]
            learned = ReferenceIndex.__new__(ReferenceIndex)
            learned.embedder = embedder
            learned.rows = base.rows + [ex_rows[i] for i in keep]
            learned.matrix = np.concatenate([base.matrix, ex_matrix[keep]]) if keep else base.matrix
            learned.is_exemplar = np.arange(len(learned.rows)) >= len(base.rows)
            for qi, part, _color in labels:
                crop = np.array(Image.open(proj / vm["queries"][qi]["image"]).convert("RGB"))
                truth = {r.ref for r in rows_by_part.get(part, [])}
                if not truth:
                    continue
                stats["crops"] += 1
                for name, idx in (("base", base), ("learned", learned)):
                    res = match([crop], idx, top=3, exemplar_gain=GAIN)[0]
                    refs = [c["ref"] for c in res]
                    stats[f"{name}_top1"] += bool(refs[:1] and refs[0] in truth)
                    stats[f"{name}_top3"] += bool(truth & set(refs))
        if stats["crops"]:
            per_project[proj.name] = stats
            for k in totals:
                totals[k] += stats[k]
    n = max(1, totals["crops"])
    summary = {k: round(v / n, 3) for k, v in totals.items() if k != "crops"}
    return {"backend": embedder.name, "crops": totals["crops"], "accuracy": summary, "projects": per_project}


if __name__ == "__main__":
    ws = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / "workspace"
    print(json.dumps(evaluate(ws), indent=1))
