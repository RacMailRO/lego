"""Compare vision models on part identification (PDF Assisted Build, plan M3 / §7).

Ground truth = the steps you confirmed in the app ("Pas terminat"): the parts actually placed
(workspace/project_<id>/training/step_records.jsonl). Each model analyses exactly those steps
in a temporary copy of the project, so the real projects and their cached analyses are not
touched. Reported per model: steps whose part list is exactly right, part precision / recall
(part + colour, with quantities) and seconds per step.

    python compare_vlm.py                                   # gemma4:12b vs qwen3-vl:8b
    python compare_vlm.py --models qwen3-vl:8b --projects 6658271
    python compare_vlm.py --dry-run                         # prepare inputs only, no model calls

The models run one after the other on the GPU; do not run it while a batch analysis is using
Ollama. Result: workspace/vlm_compare.json.
"""
from __future__ import annotations

import argparse
import json
import shutil
import tempfile
import time
from collections import Counter
from pathlib import Path

from lego_mpd import pipeline
from lego_mpd.settings import load_config

HERE = Path(__file__).resolve().parent


def latest_records(project_dir: Path) -> dict[str, dict]:
    """step key -> latest confirmed record (a step confirmed again replaces the earlier one)."""
    path = project_dir / "training" / "step_records.jsonl"
    out: dict[str, dict] = {}
    if not path.exists():
        return out
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        key = (rec.get("step") or {}).get("key")
        if key and (key not in out or rec.get("recorded_at", "") >= out[key].get("recorded_at", "")):
            out[key] = rec
    return out


def truth_parts(rec: dict) -> Counter:
    return Counter((str(p["ldraw_part"]), p.get("ldraw_color")) for p in rec.get("added_parts", []))


def predicted_parts(step_dir: Path, inventory: dict) -> Counter | None:
    """None when the model produced no analysis for the step (counted as an empty prediction)."""
    path = step_dir / "ai_analysis.json"
    if not path.exists():
        return None
    analysis = json.loads(path.read_text(encoding="utf-8"))
    rows = {r["ref"]: r for r in inventory.get("rows", [])}
    out: Counter = Counter()
    for item in analysis.get("inventory_items") or []:
        row = rows.get(item.get("set_part_ref"))
        if not row or not row.get("ldraw_part"):
            continue
        part = str(row["ldraw_part"]).removesuffix(".dat")
        out[(part, row.get("ldraw_color"))] += int(item.get("quantity") or 1)
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--models", default="gemma4:12b,qwen3-vl:8b")
    ap.add_argument("--projects", default="", help="comma-separated project ids (default: all with step records)")
    ap.add_argument("--num-predict", type=int, default=0,
                    help="override ollama.num_predict (thinking models such as qwen3-vl:8b need ~6000)")
    ap.add_argument("--out", default="vlm_compare.json", help="report file name in the workspace")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    cfg = load_config(HERE / "config.yaml")
    workspace = Path(cfg["workspace"])
    if not workspace.is_absolute():
        workspace = HERE / workspace
    wanted = {p.strip() for p in args.projects.split(",") if p.strip()}
    projects = [d for d in sorted(workspace.glob("project_*"))
                if latest_records(d) and (not wanted or d.name.removeprefix("project_") in wanted)]
    if not projects:
        raise SystemExit("No project has confirmed steps (training/step_records.jsonl) to compare against.")

    config_path = HERE / "config.yaml"
    if args.num_predict:
        import yaml
        raw = yaml.safe_load(config_path.read_text(encoding="utf-8"))
        raw.setdefault("ollama", {})["num_predict"] = args.num_predict
        raw["ollama"]["num_ctx"] = max(int(raw["ollama"].get("num_ctx", 8192)), args.num_predict + 8192)
        config_path = HERE / ".vlm_compare_config.yaml"   # same folder: relative paths keep working
        config_path.write_text(yaml.safe_dump(raw), encoding="utf-8")

    models = [m.strip() for m in args.models.split(",") if m.strip()]
    report: dict = {"models": {}, "projects": [p.name for p in projects]}
    with tempfile.TemporaryDirectory(prefix="vlm_compare_") as tmp:
        for model in models:
            exact = steps = tp = n_pred = n_true = failed = 0
            seconds = 0.0
            per_step = []
            for src in projects:
                records = latest_records(src)
                copy = Path(tmp) / model.replace(":", "_") / src.name
                if not copy.exists():
                    shutil.copytree(src, copy, ignore=shutil.ignore_patterns("training"))
                keys = sorted(records)
                t0 = time.perf_counter()
                pipeline.analyze(project=str(copy), model=model, steps=keys, config_path=config_path,
                                 force=True, dry_run=args.dry_run, log=lambda *a, **k: None)
                seconds += time.perf_counter() - t0
                if args.dry_run:
                    steps += len(keys)
                    continue
                inventory = json.loads((copy / "set_inventory.json").read_text(encoding="utf-8"))
                for key in keys:
                    truth = truth_parts(records[key])
                    pred = predicted_parts(copy / "steps" / key, inventory)
                    if pred is None:
                        failed += 1
                        pred = Counter()
                    hit = sum((truth & pred).values())
                    steps += 1
                    exact += int(truth == pred)
                    tp += hit
                    n_pred += sum(pred.values())
                    n_true += sum(truth.values())
                    per_step.append({"project": src.name, "step": key, "exact": truth == pred,
                                     "truth": sorted(map(list, truth.elements())),
                                     "predicted": sorted(map(list, pred.elements()))})
            report["models"][model] = {
                "steps": steps,
                "exact_steps": exact,
                "failed_steps": failed,
                "part_precision": round(tp / n_pred, 3) if n_pred else None,
                "part_recall": round(tp / n_true, 3) if n_true else None,
                "seconds_per_step": round(seconds / max(1, steps), 1),
                "per_step": per_step,
            }
            m = report["models"][model]
            print(f"{model:16s} steps {steps:3d}  exact {exact:3d}  precision {m['part_precision']}  "
                  f"recall {m['part_recall']}  failed {failed}  {m['seconds_per_step']} s/step")
    if config_path != HERE / "config.yaml":
        config_path.unlink(missing_ok=True)
    if not args.dry_run:
        out = workspace / args.out
        out.write_text(json.dumps(report, indent=1), encoding="utf-8")
        print(f"report: {out}")


if __name__ == "__main__":
    main()
