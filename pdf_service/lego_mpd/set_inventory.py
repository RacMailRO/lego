"""Set inventory = the closed vocabulary of parts for one model.

Sources (combined by `build_set_inventory`):
  * Rebrickable set inventory (API, cached) - part, colour, LDraw IDs, element IDs, quantities
  * the printed parts list at the end of the PDF (element IDs read by OCR / text layer),
    cross-checked against the Rebrickable rows

The inventory is used to (a) give the vision model a candidate list, (b) resolve parts
to exact LDraw part + colour, (c) balance quantities across all steps.
"""
import re
from pathlib import Path
from pydantic import BaseModel

NON_BUILD_CATEGORIES = {17, 58}       # Non-LEGO / stickers (Rebrickable part_cat_id)
NO_COLOR = 9999


class InventoryRow(BaseModel):
    ref: str                          # "P01" - short handle used in prompts and analyses
    part_num: str                     # Rebrickable part number
    name: str
    category_id: int | None = None
    ldraw_part: str | None = None     # "4519.dat"
    color_id: int | None = None       # Rebrickable colour id
    color_name: str | None = None
    rgb: str | None = None
    ldraw_color: int | None = None
    element_id: str | None = None
    quantity: int = 1
    spare_quantity: int = 0
    buildable: bool = True
    img_url: str | None = None
    printed_in_manual: bool | None = None


class SetInventory(BaseModel):
    set_num: str
    name: str | None = None
    num_parts: int | None = None
    source: str = "rebrickable"
    rows: list[InventoryRow] = []
    printed_check: dict | None = None

    def buildable_rows(self) -> list[InventoryRow]:
        return [r for r in self.rows if r.buildable]

    def by_ref(self) -> dict[str, InventoryRow]:
        return {r.ref: r for r in self.rows}

    @property
    def total_buildable(self) -> int:
        return sum(r.quantity for r in self.buildable_rows())


def _ldraw_part(part: dict) -> str | None:
    ids = (part.get("external_ids") or {}).get("LDraw") or []
    pid = ids[-1] if ids else part.get("part_num")   # last listed is usually the current file
    if part.get("part_num") in ids:
        pid = part["part_num"]
    return f"{pid}.dat" if pid else None


def _ldraw_color(color: dict) -> int | None:
    ids = ((color.get("external_ids") or {}).get("LDraw") or {}).get("ext_ids") or []
    ids = [i for i in ids if i is not None]
    return ids[0] if ids else None


def from_rebrickable(set_info: dict, parts: list[dict]) -> SetInventory:
    merged: dict[tuple, InventoryRow] = {}
    for x in parts:
        part, color = x["part"], x["color"]
        key = (part["part_num"], color["id"])
        row = merged.get(key)
        if row is None:
            row = InventoryRow(
                ref="", part_num=part["part_num"], name=part.get("name", ""),
                category_id=part.get("part_cat_id"), ldraw_part=_ldraw_part(part),
                color_id=color["id"], color_name=color.get("name"), rgb=color.get("rgb"),
                ldraw_color=_ldraw_color(color), element_id=x.get("element_id"), quantity=0,
                buildable=part.get("part_cat_id") not in NON_BUILD_CATEGORIES and color["id"] != NO_COLOR,
                img_url=part.get("part_img_url"))
            merged[key] = row
        if x.get("is_spare"):
            row.spare_quantity += x.get("quantity", 0)
        else:
            row.quantity += x.get("quantity", 0)
            row.element_id = row.element_id or x.get("element_id")
    rows = [r for r in merged.values() if r.quantity > 0 or not r.buildable]
    rows.sort(key=lambda r: (not r.buildable, r.color_name or "", r.category_id or 0, r.name))
    for i, r in enumerate(rows, 1):
        r.ref = f"P{i:02d}"
    return SetInventory(set_num=set_info.get("set_num", ""), name=set_info.get("name"),
                        num_parts=set_info.get("num_parts"), rows=rows)


def _base_part(part_num: str) -> str:
    return re.sub(r"(?<=\d)[a-z]$", "", part_num)


def check_printed_list(inv: SetInventory, printed_element_ids: list[str], client=None,
                       printed_quantities: dict[str, int] | None = None,
                       lookup_unknown: bool = True) -> dict:
    """Match element IDs read from the manual's parts list against the inventory.
    Unknown IDs are looked up via the API when lookup_unknown=True."""
    by_element = {r.element_id: r for r in inv.rows if r.element_id}
    by_part_color = {(r.part_num, r.color_id): r for r in inv.rows}
    matched, via_lookup, unknown = [], [], []
    for eid in dict.fromkeys(printed_element_ids):
        if eid in by_element:
            by_element[eid].printed_in_manual = True
            matched.append(eid)
            continue
        el = client.element(eid) if (client and lookup_unknown) else None
        row = by_part_color.get((el["part"]["part_num"], el["color"]["id"])) if el else None
        if el and row is None:   # mould variants: 3711a (old print) vs 3711b (current inventory)
            base = _base_part(el["part"]["part_num"])
            row = next((r for r in inv.rows if _base_part(r.part_num) == base
                        and r.color_id == el["color"]["id"]), None)
        if row:
            row.printed_in_manual = True
            via_lookup.append({"element_id": eid, "ref": row.ref, "part": row.name})
        else:
            note = (
                f"{el['part']['name']} / {el['color']['name']}"
                if el else ("skipped (lookup_unknown=False)" if not lookup_unknown else "not found (OCR error?)")
            )
            unknown.append({"element_id": eid, "lookup": note})
    not_printed = [r.ref for r in inv.buildable_rows() if not r.printed_in_manual]
    qty_mismatch = []
    if printed_quantities:
        for eid, q in printed_quantities.items():
            row = by_element.get(eid)
            if row and q and q != row.quantity:
                qty_mismatch.append({"element_id": eid, "ref": row.ref, "printed": q, "rebrickable": row.quantity})
    return {"printed_ids": len(set(printed_element_ids)), "matched": len(matched),
            "matched_via_lookup": via_lookup, "unknown": unknown,
            "inventory_rows_not_seen_in_print": not_printed, "quantity_mismatch": qty_mismatch}


def candidate_lines(inv: SetInventory, remaining: dict[str, int] | None = None,
                    hide_exhausted: bool = False) -> list[str]:
    """Compact candidate list for the prompt: ref | name | colour | qty (remaining)."""
    rows = inv.buildable_rows()
    if hide_exhausted and remaining is not None:
        filtered = [r for r in rows if remaining.get(r.ref, r.quantity) > 0]
        if filtered:
            rows = filtered
    out = []
    for r in rows:
        rem = remaining.get(r.ref, r.quantity) if remaining is not None else None
        qty = f"{r.quantity}" + (f", {rem} left" if rem is not None and rem != r.quantity else "")
        out.append(f"{r.ref} | {r.name} | {r.color_name} | qty {qty}")
    return out


# ------------------------------------------------------------------ offline matching
_TOK = re.compile(r"[a-z]+|\d+")
_STOP = {"technic", "with", "and", "the", "a", "of", "lego", "part", "piece", "small", "large"}
_FAMILY_WORDS = {"axle", "pin", "beam", "liftarm", "bush", "gear", "connector", "wheel", "tyre", "tire",
                 "panel", "plate", "brick", "link", "shock", "absorber", "steering", "crankshaft", "piston"}


def _tokens(text: str) -> set[str]:
    t = set(_TOK.findall((text or "").lower())) - _STOP
    if "liftarm" in t:
        t.add("beam")
    if "tire" in t:
        t.add("tyre")
    return t


def match_item(item: dict, inv: SetInventory, colors, top: int | None = 5) -> list[tuple[float, InventoryRow]]:
    """Score inventory rows against an AI item description (no AI reference given)."""
    text = " ".join(str(item.get(k) or "") for k in ("likely_part_family", "visual_description", "size_hint"))
    toks = _tokens(text)
    nums = set(re.findall(r"\b\d+\b", text))
    code, _ = colors.resolve(item.get("color_description"))
    scored = []
    for r in inv.buildable_rows():
        rt = _tokens(r.name)
        score = len(toks & rt) + 2.0 * len(toks & rt & _FAMILY_WORDS)
        if (toks & _FAMILY_WORDS) and not (toks & rt & _FAMILY_WORDS):
            score -= 3
        rnums = set(re.findall(r"\b\d+\b", r.name))
        score += 1.5 * len(nums & rnums)
        if code is not None and r.ldraw_color is not None:
            score += 2.5 if code == r.ldraw_color else (-1.0 if {code, r.ldraw_color} != {71, 72} else 0.5)
        scored.append((round(score, 2), r))
    scored.sort(key=lambda sr: -sr[0])
    return scored if top is None else scored[:top]


# ------------------------------------------------------------------ visual reference sheet
def nearest_inventory_colors(rgb: tuple, inv: SetInventory, n: int = 2) -> list[str]:
    """Inventory colour names closest to a rendered pixel colour (instruction renders are
    flat-shaded, so this is a hint, not a measurement)."""
    seen, scored = set(), []
    for r in inv.buildable_rows():
        if not r.rgb or r.color_name in seen:
            continue
        seen.add(r.color_name)
        cr, cg, cb = (int(r.rgb[i:i + 2], 16) for i in (0, 2, 4))
        scored.append(((cr - rgb[0]) ** 2 + (cg - rgb[1]) ** 2 + (cb - rgb[2]) ** 2, r.color_name))
    return [name for _, name in sorted(scored)[:n]]


def part_image(row: InventoryRow, cache_dir: Path, timeout: int = 20):
    """Rebrickable reference image of a part (cached). None when unavailable/offline."""
    from PIL import Image
    import requests
    if not row.img_url:
        return None
    path = Path(cache_dir) / "img" / (re.sub(r"[^\w.-]", "_", row.img_url.rsplit("/", 1)[-1]) or row.ref)
    if not path.exists():
        try:
            r = requests.get(row.img_url, timeout=timeout)
            r.raise_for_status()
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(r.content)
        except Exception:
            return None
    try:
        return Image.open(path).convert("RGB")
    except Exception:
        return None


def reference_sheet(inv: SetInventory, refs: list[str], cache_dir: Path, out_path: Path,
                    tile: int = 150, columns: int = 6):
    """Grid of reference images for the candidate parts, each labelled with its ref, so the
    vision model can compare shapes instead of guessing from names."""
    from PIL import Image, ImageDraw, ImageFont
    rows = [r for r in inv.buildable_rows() if r.ref in set(refs)]
    if not rows:
        return None
    try:
        font = ImageFont.load_default(size=15)
        small = ImageFont.load_default(size=11)
    except TypeError:   # Pillow < 10.1
        font = small = ImageFont.load_default()
    n_rows = (len(rows) + columns - 1) // columns
    sheet = Image.new("RGB", (columns * tile, n_rows * (tile + 30)), "white")
    draw = ImageDraw.Draw(sheet)
    images = 0
    for i, r in enumerate(rows):
        x, y = (i % columns) * tile, (i // columns) * (tile + 30)
        im = part_image(r, cache_dir)
        if im is not None:
            im.thumbnail((tile - 10, tile - 10))
            sheet.paste(im, (x + (tile - im.width) // 2, y + 26 + (tile - 10 - im.height) // 2))
            images += 1
        else:
            draw.text((x + 8, y + 60), r.name[:22], fill="gray", font=small)
        draw.text((x + 6, y + 4), r.ref, fill="black", font=font)
        draw.text((x + 46, y + 7), (r.color_name or "")[:18], fill="dimgray", font=small)
        draw.rectangle([x, y, x + tile - 1, y + tile + 29], outline="#cccccc")
    if images == 0:
        return None   # no pictures available: a text-only sheet adds nothing to the prompt
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path)
    return out_path
