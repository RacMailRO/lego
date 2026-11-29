"""Stage timer: nested sections with wall-clock durations and optional metrics.

    timer = Timer("analyze", project="6658271")
    with timer.section("step_003") as s:
        ...
        s.meta.update(prompt_tokens=..., tokens_per_s=...)
    timer.finish(project_dir)   # prints a table, writes timings/<command>_<stamp>.json + timings.csv

Every run appends one row per section to <project>/timings/timings.csv, so runs can be
compared over time (model change, DPI change, prompt change ...).
"""
from __future__ import annotations
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
import csv
import json
import time


@dataclass
class Section:
    name: str
    path: str
    depth: int
    start: float
    seconds: float = 0.0
    meta: dict = field(default_factory=dict)


class Timer:
    def __init__(self, command: str, project: str = "", log=print, live: bool = True, live_depth: int = 0,
                 live_min_s: float = 0.0):
        self.command = command
        self.project = project
        self.log = log
        self.live = live
        self.live_depth = live_depth
        self.live_min_s = live_min_s      # only echo sections at least this long (summary has all)
        self.sections: list[Section] = []
        self._stack: list[Section] = []
        self.t0 = time.perf_counter()
        self.started = datetime.now()

    @contextmanager
    def section(self, name: str, **meta):
        path = "/".join([s.name for s in self._stack] + [name])
        sec = Section(name=name, path=path, depth=len(self._stack), start=time.perf_counter(), meta=dict(meta))
        self.sections.append(sec)
        self._stack.append(sec)
        try:
            yield sec
        except BaseException as exc:
            sec.meta["error"] = type(exc).__name__
            raise
        finally:
            sec.seconds = time.perf_counter() - sec.start
            self._stack.pop()
            if self.live and sec.depth <= self.live_depth and sec.seconds >= self.live_min_s:
                self.log(f"{'  ' * sec.depth}[{sec.seconds:7.2f}s] {sec.path}{_fmt_meta(sec.meta)}")

    def add(self, name: str, seconds: float, **meta):
        """Record an externally measured duration (e.g. Ollama's own timings)."""
        path = "/".join([s.name for s in self._stack] + [name])
        self.sections.append(Section(name, path, len(self._stack), time.perf_counter(), seconds, meta))

    @property
    def total(self) -> float:
        return time.perf_counter() - self.t0

    def summary(self) -> dict:
        totals: dict[str, float] = {}
        counts: dict[str, int] = {}
        for s in self.sections:
            # top-level sections by name; nested ones aggregated across parents (e.g. all "*/ollama")
            key = s.name if s.depth == 0 else f"*/{s.name}"
            totals[key] = totals.get(key, 0.0) + s.seconds
            counts[key] = counts.get(key, 0) + 1
        return {"command": self.command, "project": self.project, "started": self.started.isoformat(timespec="seconds"),
                "total_seconds": round(self.total, 3),
                "by_section": {k: {"seconds": round(v, 3), "count": counts[k]} for k, v in
                               sorted(totals.items(), key=lambda kv: -kv[1])}}

    def report(self, top: int = 10) -> str:
        """Top-level sections (they add up to the total), then nested sections aggregated
        by name across all parents (where the time inside the steps went)."""
        s = self.summary()
        total = max(s["total_seconds"], 1e-9)
        tops = {k: v for k, v in s["by_section"].items() if not k.startswith("*/")}
        nested = {k[2:]: v for k, v in s["by_section"].items() if k.startswith("*/")}
        lines = [f"--- timing: {self.command} {self.project}   total {s['total_seconds']:.2f}s"]
        for name, v in list(tops.items())[:top]:
            lines.append(f"  {v['seconds']:8.2f}s {100 * v['seconds'] / total:5.1f}%  {name}")
        if len(tops) > top:
            rest = sum(v["seconds"] for v in list(tops.values())[top:])
            lines.append(f"  {rest:8.2f}s {100 * rest / total:5.1f}%  ({len(tops) - top} more)")
        if nested:
            lines.append("  breakdown (summed over all of the above):")
            for name, v in nested.items():
                avg = v["seconds"] / v["count"]
                lines.append(f"  {v['seconds']:8.2f}s {100 * v['seconds'] / total:5.1f}%  {name:<22s}"
                             f" x{v['count']:<4d} avg {avg:6.2f}s")
        return "\n".join(lines)

    def finish(self, project_dir: Path | None = None) -> dict:
        summary = self.summary()
        self.log(self.report())
        if project_dir:
            out = Path(project_dir) / "timings"
            out.mkdir(parents=True, exist_ok=True)
            stamp = self.started.strftime("%Y%m%d_%H%M%S")
            payload = {**summary, "sections": [
                {"path": x.path, "seconds": round(x.seconds, 4), **x.meta} for x in self.sections]}
            (out / f"{self.command}_{stamp}.json").write_text(json.dumps(payload, indent=2, default=str),
                                                             encoding="utf-8")
            csv_path = out / "timings.csv"
            new = not csv_path.exists()
            with csv_path.open("a", newline="", encoding="utf-8") as f:
                w = csv.writer(f)
                if new:
                    w.writerow(["run_started", "command", "project", "section", "seconds", "meta"])
                for x in self.sections:
                    w.writerow([summary["started"], self.command, self.project, x.path, f"{x.seconds:.4f}",
                                json.dumps(x.meta, default=str) if x.meta else ""])
                w.writerow([summary["started"], self.command, self.project, "TOTAL", f"{self.total:.4f}", ""])
        return summary


def _fmt_meta(meta: dict) -> str:
    keep = {k: v for k, v in meta.items() if k in ("images", "prompt_tokens", "output_tokens", "tokens_per_s",
                                                    "load_s", "cached", "error", "pages", "attempts",
                                                    "done_reason", "result", "page", "set")}
    return ("  " + " ".join(f"{k}={v}" for k, v in keep.items())) if keep else ""
