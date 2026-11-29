"""MVP-03 (first part): index the LDraw parts library into a searchable catalog.

Get the library: https://library.ldraw.org/library/updates/complete.zip -> unzip so that
<library_path>/parts/*.dat and <library_path>/LDConfig.ldr exist.

Multi-angle reference renders (for visual matching) are produced with LDView when
configured; see render_reference_views().
"""
from pathlib import Path
import json
import re
import subprocess

TOKEN_RE = re.compile(r"[a-z]+|\d+(?:\.\d+)?")
STOP = {"with", "and", "the", "of", "x", "type", "lego", "piece", "part"}


def tokens(text: str) -> list[str]:
    return [t for t in TOKEN_RE.findall(text.lower()) if t not in STOP]


def read_header(path: Path) -> dict | None:
    desc, category, keywords, name = None, None, [], path.name
    try:
        with path.open("r", encoding="utf-8", errors="replace") as f:
            for i, line in enumerate(f):
                line = line.strip()
                if i > 40 or (line and not line.startswith("0")):
                    break
                if desc is None and line.startswith("0 "):
                    desc = line[2:].strip()
                elif line.startswith("0 Name:"):
                    name = line[7:].strip()
                elif line.startswith("0 !CATEGORY"):
                    category = line[len("0 !CATEGORY"):].strip()
                elif line.startswith("0 !KEYWORDS"):
                    keywords += [k.strip() for k in line[len("0 !KEYWORDS"):].split(",") if k.strip()]
    except OSError:
        return None
    if not desc:
        return None
    if category is None:
        category = desc.lstrip("~=_|").split(" ")[0]
    return {"id": path.name, "name": name, "description": desc, "category": category,
            "keywords": keywords, "moved_or_alias": desc.startswith(("~Moved", "=", "_")),
            "hidden": desc.startswith("~")}


def build_catalog(library_path: str | Path, output: Path) -> dict:
    lib = Path(library_path)
    parts_dir = lib / "parts"
    if not parts_dir.is_dir():
        raise FileNotFoundError(f"{parts_dir} not found. Download and unzip the LDraw complete.zip "
                                "and set ldraw.library_path in config.yaml")
    entries = []
    for p in sorted(parts_dir.glob("*.dat")):
        h = read_header(p)
        if h:
            entries.append(h)
    catalog = {"library_path": lib.as_posix(), "count": len(entries), "parts": entries}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(catalog, ensure_ascii=False), encoding="utf-8")
    return {"library_path": lib.as_posix(), "count": len(entries), "output": output.as_posix()}


class PartCatalog:
    def __init__(self, catalog_path: Path):
        data = json.loads(Path(catalog_path).read_text(encoding="utf-8"))
        self.parts = [p for p in data["parts"] if not p["moved_or_alias"] and not p["hidden"]]
        self.by_id = {p["id"].lower(): p for p in data["parts"]}
        for p in self.parts:
            p["_tokens"] = set(tokens(p["description"] + " " + " ".join(p["keywords"])))
            p["_numbers"] = set(re.findall(r"\d+", p["description"]))

    def get(self, part_id: str) -> dict | None:
        pid = part_id.lower()
        return self.by_id.get(pid if pid.endswith(".dat") else pid + ".dat")

    def search(self, query: str, size_numbers: list[str] | None = None, family: str | None = None,
               limit: int = 8) -> list[dict]:
        q = set(tokens(query))
        fam = set(tokens(family or ""))
        nums = set(size_numbers or [])
        scored = []
        for p in self.parts:
            overlap = len(q & p["_tokens"])
            if not overlap:
                continue
            score = overlap + 2.0 * len(fam & p["_tokens"]) + 3.0 * len(nums & p["_numbers"])
            if nums and not (nums & p["_numbers"]):
                score -= 1.5
            score -= 0.02 * len(p["_tokens"])   # prefer plain parts over decorated variants
            if "technic" in q and "technic" not in p["_tokens"]:
                score -= 1.0
            scored.append((score, p))
        scored.sort(key=lambda sp: -sp[0])
        return [{"id": p["id"], "description": p["description"], "score": round(s, 2)}
                for s, p in scored[:limit]]


def render_reference_views(ldview_exe: str, library_path: str, part_id: str, output_dir: Path,
                           views=((30, 45), (30, 225), (-30, 135), (0, 0)), size: int = 256) -> list[Path]:
    """Render a part from several latitude/longitude angles with LDView (Windows).
    LDView command-line flags vary slightly between versions; adjust here if needed."""
    output_dir.mkdir(parents=True, exist_ok=True)
    part_path = Path(library_path) / "parts" / part_id
    outputs = []
    for lat, lon in views:
        out = output_dir / f"{Path(part_id).stem}_{lat}_{lon}.png"
        cmd = [ldview_exe, str(part_path), f"-SaveSnapshot={out}", f"-SaveWidth={size}",
               f"-SaveHeight={size}", "-SaveActualSize=0", "-AutoCrop=1",
               f"-DefaultLatLong={lat},{lon}", f"-LDrawDir={library_path}"]
        subprocess.run(cmd, check=False, timeout=60)
        if out.exists():
            outputs.append(out)
    return outputs
