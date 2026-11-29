"""Rebrickable API v3 client (https://rebrickable.com/api/v3/docs/) with an on-disk cache.

API key lookup order: env REBRICKABLE_API_KEY -> file .rebrickable_key in the repo root
(git-ignored) -> config rebrickable.api_key. Responses are cached under
workspace/_cache/rebrickable/ so a set is downloaded once.
"""
from pathlib import Path
import json
import os
import time
import requests

from .settings import ROOT

API = "https://rebrickable.com/api/v3/lego/"


def find_api_key(cfg: dict | None = None) -> str | None:
    rb = (cfg or {}).get("rebrickable", {}) or {}
    env = os.environ.get(rb.get("api_key_env", "REBRICKABLE_API_KEY"))
    if env:
        return env.strip()
    key_file = ROOT / rb.get("key_file", ".rebrickable_key")
    if key_file.exists():
        return key_file.read_text(encoding="utf-8").strip()
    return rb.get("api_key") or None


class RebrickableClient:
    def __init__(self, api_key: str, cache_dir: Path, timeout: int = 30, min_interval: float = 1.1):
        if not api_key:
            raise ValueError("No Rebrickable API key: set REBRICKABLE_API_KEY or create .rebrickable_key")
        self.api_key = api_key
        self.cache_dir = Path(cache_dir)
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.timeout = timeout
        self.min_interval = min_interval   # Rebrickable throttles to ~1 request/second
        self._last = 0.0

    def _get(self, url: str, params: dict | None = None) -> dict:
        wait = self.min_interval - (time.time() - self._last)
        if wait > 0:
            time.sleep(wait)
        for attempt in range(4):
            r = requests.get(url, params=params, timeout=self.timeout,
                             headers={"Authorization": f"key {self.api_key}"})
            self._last = time.time()
            if r.status_code == 429:
                time.sleep(2 + 3 * attempt)
                continue
            r.raise_for_status()
            return r.json()
        r.raise_for_status()
        return {}

    def _cached(self, name: str, fetch, refresh: bool = False):
        path = self.cache_dir / f"{name.replace('/', '_')}.json"
        if path.exists() and not refresh:
            return json.loads(path.read_text(encoding="utf-8"))
        data = fetch()
        path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        return data

    def set_info(self, set_num: str, refresh=False) -> dict:
        return self._cached(f"set_{set_num}", lambda: self._get(f"{API}sets/{set_num}/"), refresh)

    def set_parts(self, set_num: str, refresh=False) -> list[dict]:
        def fetch():
            rows, url = [], f"{API}sets/{set_num}/parts/"
            # minifigure parts (heads, torsos, ...) are only listed with inc_minifig_parts
            params = {"page_size": 1000, "inc_part_details": 1, "inc_minifig_parts": 1}
            while url:
                page = self._get(url, params)
                rows += page.get("results", [])
                url, params = page.get("next"), None
            return rows
        return self._cached(f"set_parts_v2_{set_num}", fetch, refresh)

    def element(self, element_id: str, refresh=False) -> dict | None:
        def fetch():
            try:
                return self._get(f"{API}elements/{element_id}/")
            except requests.HTTPError as exc:
                if exc.response is not None and exc.response.status_code == 404:
                    return {"not_found": True, "element_id": element_id}
                raise
        data = self._cached(f"element_{element_id}", fetch, refresh)
        return None if data.get("not_found") else data

    def search_sets(self, query: str) -> list[dict]:
        return self._get(f"{API}sets/", {"search": query, "page_size": 50}).get("results", [])
