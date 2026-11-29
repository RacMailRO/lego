"""Canonical on-disk layout of a project (see the architecture plan, section 4).

workspace/project_<id>/
  source/original.pdf
  pages/page_001.png
  steps/step_001/diagram.png, parts_inventory.png, items/, step_meta.json, ai_analysis.json
  reconstruction/model_state.json, connections.json, validation.json
  output/reconstructed_model.mpd
"""
from dataclasses import dataclass
from pathlib import Path
import hashlib
import json


@dataclass(frozen=True)
class ProjectLayout:
    root: Path

    @property
    def source_pdf(self) -> Path: return self.root / "source" / "original.pdf"
    @property
    def pages_dir(self) -> Path: return self.root / "pages"
    @property
    def steps_dir(self) -> Path: return self.root / "steps"
    @property
    def steps_index(self) -> Path: return self.root / "steps_index.json"
    @property
    def ingest_report(self) -> Path: return self.root / "ingest_report.json"
    @property
    def contact_sheet(self) -> Path: return self.root / "contact_sheet.png"
    @property
    def reconstruction_dir(self) -> Path: return self.root / "reconstruction"
    @property
    def model_state(self) -> Path: return self.reconstruction_dir / "model_state.json"
    @property
    def connections(self) -> Path: return self.reconstruction_dir / "connections.json"
    @property
    def validation(self) -> Path: return self.reconstruction_dir / "validation.json"
    @property
    def overrides(self) -> Path: return self.root / "overrides.yaml"
    @property
    def output_dir(self) -> Path: return self.root / "output"
    @property
    def output_mpd(self) -> Path: return self.output_dir / "reconstructed_model.mpd"

    @property
    def parts_list(self) -> Path: return self.root / "parts_list.json"
    @property
    def set_inventory(self) -> Path: return self.root / "set_inventory.json"
    @property
    def workspace_root(self) -> Path: return self.root.parent
    @property
    def part_index(self) -> Path: return self.workspace_root / "part_index.sqlite"
    @property
    def rebrickable_cache(self) -> Path: return self.workspace_root / "_cache" / "rebrickable"

    def step_dir(self, step: int | str) -> Path:
        """step_017 for main steps; any string key (e.g. sub01_step_005) as given."""
        return self.steps_dir / (step if isinstance(step, str) else f"step_{step:03d}")

    def rel(self, path) -> str:
        """Path relative to the project root (stored in JSON for portability)."""
        p = Path(path)
        try:
            return p.resolve().relative_to(self.root.resolve()).as_posix()
        except ValueError:
            return p.as_posix()

    def abs(self, rel_path) -> Path:
        p = Path(rel_path)
        return p if p.is_absolute() else self.root / p

    def ensure(self) -> "ProjectLayout":
        for d in (self.source_pdf.parent, self.pages_dir, self.steps_dir,
                  self.reconstruction_dir, self.output_dir):
            d.mkdir(parents=True, exist_ok=True)
        return self


def file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def read_json(path: Path, default=None):
    path = Path(path)
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, data) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False, default=_json_default),
                    encoding="utf-8")
    return path


def _json_default(o):
    if hasattr(o, "item"):       # numpy scalars
        return o.item()
    if hasattr(o, "tolist"):     # numpy arrays
        return o.tolist()
    if isinstance(o, Path):
        return o.as_posix()
    raise TypeError(f"Object of type {type(o).__name__} is not JSON serializable")
