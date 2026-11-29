from pathlib import Path
import yaml

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_CONFIG = ROOT / "config.yaml"


def load_config(path: str | Path | None = None) -> dict:
    config_path = Path(path) if path else DEFAULT_CONFIG
    with config_path.open("r", encoding="utf-8") as f:
        cfg = yaml.safe_load(f) or {}
    # Backward compatibility with the original single-project layout.
    if "project" in cfg and "projects" not in cfg:
        p = dict(cfg.pop("project"))
        name = str(p.pop("name"))
        cfg["projects"] = {name: p}
        cfg["active_project"] = name
    cfg.setdefault("workspace", "workspace")
    cfg.setdefault("projects", {})
    defaults = {
        "pdf": {"dpi": 250, "crop_padding_fraction": 0.035, "anchor_cluster_gap_fraction": 0.075},
        "inventory": {"min_box_area_fraction": 0.004, "max_box_area_fraction": 0.6,
                      "fallback_margin_pt": 28},
        "ollama": {"base_url": "http://localhost:11434", "model": "gemma4:12b",
                   "timeout_seconds": 300, "temperature": 0.1, "num_ctx": 16384, "num_predict": 4096,
                   "max_retries": 2, "previous_steps_context": 6},
        "ldraw": {"library_path": None, "ldview_exe": None, "author": "lego-pdf-to-mpd"},
        "rebrickable": {"api_key_env": "REBRICKABLE_API_KEY", "key_file": ".rebrickable_key"},
    }
    for section, values in defaults.items():
        cfg.setdefault(section, {})
        for key, value in values.items():
            cfg[section].setdefault(key, value)
    return cfg


def project_settings(cfg: dict, name: str | None = None) -> tuple[str, dict]:
    name = str(name or cfg.get("active_project") or "")
    if not name:
        raise ValueError("No project name given and no active_project in config.yaml")
    return name, dict(cfg["projects"].get(name, {}))


def project_dir_for(cfg: dict, name: str, workspace: str | Path | None = None) -> Path:
    """workspace/project_<name>/ as described in the architecture plan."""
    return Path(workspace or cfg["workspace"]) / f"project_{name}"
