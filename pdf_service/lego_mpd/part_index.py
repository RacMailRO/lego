"""Global part index shared by all projects: workspace/part_index.sqlite

elements      element ID -> Rebrickable part/colour -> LDraw part/colour (+ image URL)
set_parts     which set contains which element/quantity
observations  every part identification made in a step (AI, inventory match or manual
              override), with the crop of the part from the manual when available.
              Confirmed observations become reference images for future manuals.
"""
from pathlib import Path
import sqlite3
import time

SCHEMA = """
CREATE TABLE IF NOT EXISTS elements (
  element_id TEXT PRIMARY KEY, part_num TEXT, name TEXT, color_id INTEGER, color_name TEXT,
  rgb TEXT, ldraw_part TEXT, ldraw_color INTEGER, img_url TEXT, updated REAL);
CREATE TABLE IF NOT EXISTS set_parts (
  set_num TEXT, ref TEXT, part_num TEXT, color_id INTEGER, element_id TEXT, ldraw_part TEXT,
  ldraw_color INTEGER, quantity INTEGER, name TEXT, PRIMARY KEY (set_num, part_num, color_id));
CREATE TABLE IF NOT EXISTS observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, step_key TEXT, item_index INTEGER,
  ldraw_part TEXT, ldraw_color INTEGER, element_id TEXT, description TEXT, image_path TEXT,
  source TEXT, confidence REAL, confirmed INTEGER, created REAL,
  UNIQUE (project, step_key, item_index));
CREATE INDEX IF NOT EXISTS obs_part ON observations (ldraw_part, ldraw_color);
"""


class PartIndex:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.path)
        self.db.executescript(SCHEMA)

    def close(self):
        self.db.commit()
        self.db.close()

    def add_inventory(self, inv) -> int:
        now = time.time()
        n = 0
        for r in inv.rows:
            if r.element_id:
                self.db.execute("INSERT OR REPLACE INTO elements VALUES (?,?,?,?,?,?,?,?,?,?)",
                                (r.element_id, r.part_num, r.name, r.color_id, r.color_name, r.rgb,
                                 r.ldraw_part, r.ldraw_color, r.img_url, now))
            self.db.execute("INSERT OR REPLACE INTO set_parts VALUES (?,?,?,?,?,?,?,?,?)",
                            (inv.set_num, r.ref, r.part_num, r.color_id, r.element_id, r.ldraw_part,
                             r.ldraw_color, r.quantity, r.name))
            n += 1
        self.db.commit()
        return n

    def element(self, element_id: str) -> dict | None:
        cur = self.db.execute("SELECT * FROM elements WHERE element_id=?", (element_id,))
        row = cur.fetchone()
        return dict(zip([c[0] for c in cur.description], row)) if row else None

    def record_observation(self, project: str, step_key: str, item_index: int, ldraw_part: str | None,
                           ldraw_color: int | None, description: str, image_path: str | None,
                           source: str, confidence: float, element_id: str | None = None,
                           confirmed: bool = False):
        self.db.execute(
            "INSERT OR REPLACE INTO observations (project, step_key, item_index, ldraw_part, ldraw_color,"
            " element_id, description, image_path, source, confidence, confirmed, created)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (project, step_key, item_index, ldraw_part, ldraw_color, element_id, description, image_path,
             source, confidence, int(confirmed), time.time()))

    def examples(self, ldraw_part: str, ldraw_color: int | None = None, confirmed_only=True) -> list[dict]:
        q = "SELECT project, step_key, image_path, source FROM observations WHERE ldraw_part=?"
        args: list = [ldraw_part]
        if ldraw_color is not None:
            q += " AND ldraw_color=?"; args.append(ldraw_color)
        if confirmed_only:
            q += " AND confirmed=1"
        return [dict(zip(("project", "step_key", "image_path", "source"), r)) for r in self.db.execute(q, args)]

    def stats(self) -> dict:
        one = lambda q: self.db.execute(q).fetchone()[0]
        return {"elements": one("SELECT COUNT(*) FROM elements"),
                "sets": one("SELECT COUNT(DISTINCT set_num) FROM set_parts"),
                "observations": one("SELECT COUNT(*) FROM observations"),
                "confirmed_observations": one("SELECT COUNT(*) FROM observations WHERE confirmed=1")}
