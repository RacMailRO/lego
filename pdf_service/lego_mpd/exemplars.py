"""Part pictures learned from confirmed steps (the app's "Pas terminat" training records).

Visual matching compares the new-part crops of a step picture with reference photos of the
set's parts. Photos and instruction art look different; a crop the user has already confirmed
(the step's added parts) shows the part exactly as the manuals draw it. Every confirmed step
turns its query crops into labelled exemplars, stored once for the whole workspace:

    workspace/_exemplars/exemplars.jsonl   {"ldraw_part", "ldraw_color", "image", "project", "step"}
    workspace/_exemplars/<project>/<step>_<n>.png

A crop is labelled only when it can be tied to one added part: the step added a single part
type, or one of the added parts' inventory rows is among the crop's visual candidates (the
best-scored one wins). The reference index then adds the exemplars of the parts in the current
set, so later steps and other sets recognise them by their drawn look.

Backfill existing records:  python -m lego_mpd.exemplars [workspace]
"""
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

from .workspace import read_json

EXEMPLAR_DIR = "_exemplars"
INDEX_FILE = "exemplars.jsonl"


def _norm_part(p: str | None) -> str | None:
    if not p:
        return None
    return p[:-4] if p.lower().endswith(".dat") else p


def _index_path(workspace: Path) -> Path:
    return Path(workspace) / EXEMPLAR_DIR / INDEX_FILE


def load_exemplars(workspace: Path) -> list[dict]:
    path = _index_path(workspace)
    if not path.exists():
        return []
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return out


def label_queries(record: dict, vm: dict, inventory_rows: list[dict]) -> list[tuple[int, str, int | None]]:
    """(query index, ldraw part, ldraw colour) for the queries that can be tied to an added part."""
    added: dict[tuple[str, int | None], int] = {}
    for p in record.get("added_parts") or []:
        key = (_norm_part(p.get("ldraw_part")), p.get("ldraw_color"))
        if key[0]:
            added[key] = added.get(key, 0) + 1
    if not added:
        return []
    # inventory ref -> (part, colour) of the added part it stands for
    ref_to_added: dict[str, tuple[str, int | None]] = {}
    for r in inventory_rows:
        part = _norm_part(r.get("ldraw_part"))
        exact = (part, r.get("ldraw_color"))
        if exact in added:
            ref_to_added[r["ref"]] = exact
        else:
            same_part = [k for k in added if k[0] == part]
            if len(same_part) == 1:
                ref_to_added[r["ref"]] = same_part[0]
    single = next(iter(added)) if len(added) == 1 else None
    out = []
    for i, q in enumerate(vm.get("queries") or []):
        if q.get("source") not in ("outline", "box", "callout", "diagram"):
            continue
        hit = next((ref_to_added[c["ref"]] for c in q.get("candidates") or [] if c.get("ref") in ref_to_added), None)
        label = hit or single
        if label:
            out.append((i, label[0], label[1]))
    return out


def add_from_record(project_root: Path, record: dict) -> int:
    """Stores the exemplars of one confirmed step; returns how many were added."""
    project_root = Path(project_root)
    workspace = project_root.parent
    step = (record.get("step") or {}).get("key")
    if not step:
        return 0
    vm = read_json(project_root / "steps" / step / "visual_match.json", None)
    inv = read_json(project_root / "set_inventory.json", None) or {}
    if not vm:
        return 0
    labels = label_queries(record, vm, inv.get("rows") or [])
    if not labels:
        return 0
    project = project_root.name
    out_dir = workspace / EXEMPLAR_DIR / project
    out_dir.mkdir(parents=True, exist_ok=True)
    # a step confirmed again replaces its earlier exemplars
    existing = [e for e in load_exemplars(workspace) if not (e.get("project") == project and e.get("step") == step)]
    for old in out_dir.glob(f"{step}_*.png"):
        old.unlink()
    added = []
    queries = vm.get("queries") or []
    for n, (i, part, color) in enumerate(labels, 1):
        src = project_root / queries[i]["image"]
        if not src.exists():
            continue
        dst = out_dir / f"{step}_{n:02d}.png"
        shutil.copyfile(src, dst)
        added.append({"ldraw_part": part, "ldraw_color": color, "image": f"{project}/{dst.name}",
                      "project": project, "step": step, "source": queries[i].get("source")})
    path = _index_path(workspace)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        for e in existing + added:
            f.write(json.dumps(e, ensure_ascii=False) + "\n")
    return len(added)


def exemplars_for_inventory(workspace: Path, rows) -> list[tuple[object, Path]]:
    """(inventory row, exemplar picture) for every exemplar of a part in this set.

    An exemplar of another colour still shows the shape; colour is judged separately."""
    by_part: dict[str, list] = {}
    for r in rows:
        part = _norm_part(getattr(r, "ldraw_part", None))
        if part:
            by_part.setdefault(part, []).append(r)
    root = Path(workspace) / EXEMPLAR_DIR
    out = []
    for e in load_exemplars(workspace):
        cands = by_part.get(e.get("ldraw_part") or "")
        if not cands:
            continue
        row = next((r for r in cands if r.ldraw_color == e.get("ldraw_color")), cands[0])
        img = root / e["image"]
        if img.exists():
            out.append((row, img))
    return out


def backfill(workspace: Path) -> dict[str, int]:
    """Rebuilds the exemplars from every project's records (latest record per step)."""
    counts: dict[str, int] = {}
    for proj in sorted(Path(workspace).iterdir()):
        rec_file = proj / "training" / "step_records.jsonl"
        if not rec_file.exists():
            continue
        latest: dict[str, dict] = {}
        for line in rec_file.read_text(encoding="utf-8").splitlines():
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            key = (r.get("step") or {}).get("key")
            if key:
                latest[key] = r
        counts[proj.name] = sum(add_from_record(proj, r) for r in latest.values())
    return counts


if __name__ == "__main__":
    ws = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / "workspace"
    print(json.dumps(backfill(ws), indent=1))
