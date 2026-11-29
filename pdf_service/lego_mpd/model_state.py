"""MVP-04 part resolution, deterministic deduplication, inventory budget reconciliation, and cumulative model state."""
from pathlib import Path
import re
import yaml
from pydantic import BaseModel, Field

from .ldraw_colors import ColorTable


class PartInstance(BaseModel):
    part: str | None = None                  # e.g. "32316.dat"; None = unresolved
    color: int | None = None
    quantity: int = 1
    description: str = ""
    candidates: list[dict] = []
    color_text: str | None = None
    confidence: float = 0.0
    source: str = "ai"                       # ai-catalog | set-inventory | set-inventory-match | set-inventory-budget | override
    set_ref: str | None = None               # row of set_inventory.json (e.g. "P07")
    element_id: str | None = None
    position: list[float] = Field(default_factory=lambda: [0.0, 0.0, 0.0])   # LDU
    rotation: list[float] = Field(default_factory=lambda: [1, 0, 0, 0, 1, 0, 0, 0, 1])
    placement: str = "unsolved"              # unsolved | solved | manual


class StepState(BaseModel):
    key: str
    step: int
    page: int | None = None
    parts: list[PartInstance] = []
    adds_submodels: list[dict] = []          # [{"submodel": "sub02", "multiplier": 1}]
    needs_review: bool = False
    notes: list[str] = []


class SubmodelState(BaseModel):
    name: str
    steps: list[StepState] = []


class ModelState(BaseModel):
    project: str
    main: SubmodelState
    submodels: dict[str, SubmodelState] = {}
    unresolved_count: int = 0
    total_parts: int = 0


def load_overrides(path: Path) -> dict:
    """overrides.yaml:
    steps:
      step_001:            # replaces the AI parts of this step entirely
        - {part: 3705.dat, color: 0, quantity: 1}
        - {part: 32054.dat, color: 71, quantity: 2}
    """
    if not path.exists():
        return {}
    data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    return data.get("steps", {}) or {}


def _size_numbers(item: dict) -> list[str]:
    text = " ".join(str(item.get(k) or "") for k in ("size_hint", "visual_description"))
    return re.findall(r"\b(\d{1,2})\b", text)


def resolve_item(item: dict, colors: ColorTable, catalog=None) -> PartInstance:
    code, ccode_conf = colors.resolve(item.get("color_description"))
    inst = PartInstance(quantity=item.get("quantity") or 1, description=item.get("visual_description", ""),
                        color=code, color_text=item.get("color_description"),
                        confidence=float(item.get("confidence") or 0.0), source="ai-catalog")
    exact = item.get("exact_ldraw_part_id")
    if exact and catalog and catalog.get(exact):
        inst.part = catalog.get(exact)["id"]
        inst.candidates = [{"id": inst.part, "description": catalog.get(exact)["description"], "score": 99}]
    elif catalog:
        query = " ".join(filter(None, [item.get("likely_part_family"), item.get("visual_description")]))
        inst.candidates = catalog.search(query, _size_numbers(item), item.get("likely_part_family"))
        if inst.candidates:
            top = inst.candidates[0]
            second = inst.candidates[1]["score"] if len(inst.candidates) > 1 else -99
            if top["score"] >= 4 and top["score"] - second >= 1.0:
                inst.part = top["id"]          # confident enough to place; otherwise leave for review
    inst.confidence = round(min(inst.confidence, ccode_conf if code is not None else 0.3), 2)
    return inst


def resolve_with_inventory(item: dict, inv, colors: ColorTable, catalog=None) -> PartInstance:
    """Exact resolution through the set inventory: the AI's set_part_ref first, else the
    best-scoring inventory row; falls back to the LDraw catalog when nothing fits."""
    from .set_inventory import match_item
    rows = inv.by_ref()
    row, conf, source = None, 0.0, ""
    ref = (item.get("set_part_ref") or "").strip().upper()
    if ref in rows and rows[ref].buildable:
        row, conf, source = rows[ref], 0.9, "set-inventory"
    else:
        scored = match_item(item, inv, colors)
        if scored and scored[0][0] >= 3 and (len(scored) == 1 or scored[0][0] - scored[1][0] >= 1):
            row, conf, source = scored[0][1], 0.6, "set-inventory-match"
    if row is None:
        inst = resolve_item(item, colors, catalog)
        inst.source = "ai-catalog"
        if inv:
            inst.candidates = [{"id": r.ref, "description": f"{r.name} / {r.color_name}", "score": sc}
                               for sc, r in match_item(item, inv, colors)[:4]] + inst.candidates
        return inst
    return PartInstance(part=row.ldraw_part, color=row.ldraw_color, quantity=item.get("quantity") or 1,
                        description=f"{row.name} ({row.color_name})", color_text=row.color_name,
                        confidence=round(min(conf, float(item.get("confidence") or conf)), 2),
                        source=source, set_ref=row.ref, element_id=row.element_id)


def clean_step_items(items: list[dict], analysis: dict | None) -> tuple[list[dict], list[str]]:
    """Collapse VLM repetition loops and duplicate entries within a single step."""
    if not items:
        return [], []

    copied = [dict(i) for i in items]
    notes: list[str] = []
    cc = (analysis or {}).get("crosscheck") or {}
    det_tot = cc.get("detected_inventory_total")
    det_qtys = cc.get("detected_label_quantities") or []
    has_det = isinstance(det_tot, int) and det_tot >= 1

    # 1. VLM repetition loop guard (>=4 identical entries)
    if len(copied) >= 4:
        keys = {
            (
                str(i.get("set_part_ref") or "").strip().upper(),
                str(i.get("visual_description") or "").strip().lower(),
            )
            for i in copied
        }
        if len(keys) == 1:
            best = max(copied, key=lambda i: float(i.get("confidence") or 0.0))
            total_qty = sum(max(1, int(i.get("quantity") or 1)) for i in copied)
            collapsed_qty = min(det_tot, total_qty) if has_det else 1
            best["quantity"] = max(1, collapsed_qty)
            notes.append(f"dedup: collapsed {len(copied)}x repetition loop to qty {best['quantity']}")
            return [best], notes

    # 2. Deduplicate identical unreferenced (null-ref) items in the same step
    deduped: list[dict] = []
    null_seen: dict[tuple[str, str], int] = {}
    for it in copied:
        ref = (it.get("set_part_ref") or "").strip().upper()
        desc = (it.get("visual_description") or "").strip().lower()
        col = (it.get("color_description") or "").strip().lower()
        if not ref:
            k = (desc, col)
            if k in null_seen:
                prev_idx = null_seen[k]
                if float(it.get("confidence") or 0.0) > float(deduped[prev_idx].get("confidence") or 0.0):
                    deduped[prev_idx] = it
                notes.append(f"dedup: dropped duplicate unreferenced '{it.get('visual_description', '')[:40]}'")
                continue
            null_seen[k] = len(deduped)
        deduped.append(it)

    # 3. Collapse identical (ref, desc) duplicates if total quantity exceeds detected parts box total
    sum_qty = sum(max(1, int(i.get("quantity") or 1)) for i in deduped)
    if has_det and sum_qty > det_tot:
        ref_seen: dict[tuple[str, str], int] = {}
        collapsed: list[dict] = []
        for it in deduped:
            ref = (it.get("set_part_ref") or "").strip().upper()
            desc = (it.get("visual_description") or "").strip().lower()
            if ref:
                rk = (ref, desc)
                if rk in ref_seen:
                    prev_idx = ref_seen[rk]
                    if float(it.get("confidence") or 0.0) > float(collapsed[prev_idx].get("confidence") or 0.0):
                        collapsed[prev_idx] = it
                    notes.append(f"dedup: dropped duplicate {ref} in step (ai>{det_tot})")
                    continue
                ref_seen[rk] = len(collapsed)
            collapsed.append(it)
        deduped = collapsed

    # Clamp single oversized null-ref item if it exceeds det_tot
    if has_det and len(deduped) == 1 and not (deduped[0].get("set_part_ref") or "").strip():
        q = max(1, int(deduped[0].get("quantity") or 1))
        if q > det_tot:
            deduped[0]["quantity"] = det_tot
            notes.append(f"dedup: clamped unreferenced qty {q}->{det_tot}")

    # 4. Excess trimming when detected parts box clearly has fewer slots and fewer parts
    sum_qty = sum(max(1, int(i.get("quantity") or 1)) for i in deduped)
    if has_det and sum_qty > det_tot and det_qtys and len(deduped) > len(det_qtys):
        indexed = list(enumerate(deduped))
        ranked = sorted(
            indexed,
            key=lambda pair: (
                bool((pair[1].get("set_part_ref") or "").strip()),
                float(pair[1].get("confidence") or 0.0),
                -pair[0],
            ),
            reverse=True,
        )
        selected_indices: list[int] = []
        running_sum = 0
        for idx, it in ranked:
            q = max(1, int(it.get("quantity") or 1))
            if len(selected_indices) >= len(det_qtys) or running_sum >= det_tot:
                continue
            if running_sum + q <= det_tot:
                selected_indices.append(idx)
                running_sum += q
            elif len(selected_indices) == 0:
                it["quantity"] = det_tot
                selected_indices.append(idx)
                running_sum = det_tot
        if selected_indices and len(selected_indices) < len(deduped):
            dropped = len(deduped) - len(selected_indices)
            keep_set = set(selected_indices)
            deduped = [it for idx, it in indexed if idx in keep_set]
            notes.append(f"dedup: trimmed {dropped} excess item(s) to fit box total {det_tot}")

    return deduped, notes


_VIS_SUGGEST_RE = re.compile(r"\b(P\d{1,3})\s+([0-9]+(?:\.[0-9]+)?)\b", re.IGNORECASE)


def parse_visual_suggestions(analysis: dict | None) -> list[list[tuple[str, float]]]:
    """Parse 'box #1: P22 0.504, P21 0.412' strings into lists of (ref, score) tuples."""
    groups: list[list[tuple[str, float]]] = []
    for line in (analysis or {}).get("visual_suggestions") or []:
        text = str(line)
        if ":" in text:
            text = text.split(":", 1)[1]
        pairs = [(m.group(1).upper(), float(m.group(2))) for m in _VIS_SUGGEST_RE.finditer(text)]
        if pairs:
            groups.append(pairs)
    return groups


def reconcile_inventory_budget(state: "ModelState", inv, analyses: dict, colors: ColorTable) -> dict:
    """Enforce set_inventory quantities globally, reallocating exhausted refs to visually/lexically matching stock."""
    from .set_inventory import _FAMILY_WORDS, _tokens, match_item

    multipliers: dict[str, int] = {}
    for st in state.main.steps:
        for att in st.adds_submodels:
            sm_name = str(att.get("submodel") or "")
            if sm_name:
                multipliers[sm_name] = multipliers.get(sm_name, 0) + max(1, int(att.get("multiplier", 1)))

    remaining: dict[str, int] = {r.ref: r.quantity for r in inv.buildable_rows()}
    rows = inv.by_ref()

    groups: list[tuple[str, int, SubmodelState]] = [("main", 1, state.main)] + [
        (name, max(1, multipliers.get(name, 1)), sm) for name, sm in state.submodels.items()
    ]

    # Pass 1: overrides reserve stock unconditionally
    for _, mult, sm in groups:
        for st in sm.steps:
            for p in st.parts:
                if p.source == "override" and p.set_ref and p.set_ref in remaining:
                    remaining[p.set_ref] = max(0, remaining[p.set_ref] - max(1, int(p.quantity)) * mult)

    # Pass 2: collect non-override inventory-linked parts and process by confidence tier
    resolved_entries: list[tuple[int, int, int, int, str, int, StepState, int, PartInstance]] = []
    for g_idx, (sm_name, mult, sm) in enumerate(groups):
        for st_idx, st in enumerate(sm.steps):
            for p_idx, p in enumerate(st.parts):
                if p.source == "override" or not p.set_ref or p.set_ref not in rows:
                    continue
                if p.source == "set-inventory" and p.confidence >= 0.75:
                    tier = 0
                elif p.source == "set-inventory":
                    tier = 1
                else:
                    tier = 2
                resolved_entries.append((tier, g_idx, st_idx, p_idx, sm_name, mult, st, p_idx, p))

    resolved_entries.sort(key=lambda e: (e[0], e[1], e[2], e[3]))
    replacements: dict[tuple[str, int, int], list[PartInstance]] = {}
    reassigned_units = 0
    dropped_units = 0

    for _, _, st_idx, p_idx, sm_name, mult, st, _, p in resolved_entries:
        ref = p.set_ref or ""
        qty = max(1, int(p.quantity))
        avail = max(0, remaining.get(ref, 0) // mult)
        keep = min(qty, avail)
        remaining[ref] = max(0, remaining.get(ref, 0) - keep * mult)

        new_items: list[PartInstance] = []
        if keep > 0:
            new_items.append(p.model_copy(update={"quantity": keep}) if keep != qty else p)

        over = qty - keep
        if over > 0:
            src_row = rows[ref]
            src_family = _tokens(src_row.name) & _FAMILY_WORDS

            vis_scores: dict[str, float] = {}
            for grp in parse_visual_suggestions(analyses.get(st.key)):
                refs_in_grp = {r for r, _ in grp}
                if ref in refs_in_grp:
                    for alt_r, sc in grp:
                        if alt_r != ref and sc >= 0.35 and sc > vis_scores.get(alt_r, 0.0):
                            vis_scores[alt_r] = sc

            match_scores: dict[str, float] = {}
            for sc, r in match_item(
                {"visual_description": p.description, "color_description": p.color_text},
                inv,
                colors,
                top=None,
            ):
                if r.ref != ref and sc >= 2.5:
                    match_scores[r.ref] = sc

            candidate_refs = sorted(
                {r for r in (*vis_scores.keys(), *match_scores.keys()) if remaining.get(r, 0) >= mult},
                key=lambda r: -(vis_scores.get(r, 0.0) * 4.0 + match_scores.get(r, 0.0)),
            )

            for alt_ref in candidate_refs:
                if over <= 0:
                    break
                alt_row = rows.get(alt_ref)
                if not alt_row or not alt_row.buildable:
                    continue
                alt_avail = max(0, remaining.get(alt_ref, 0) // mult)
                if alt_avail <= 0:
                    continue

                alt_family = _tokens(alt_row.name) & _FAMILY_WORDS
                same_family = bool(src_family & alt_family) if (src_family and alt_family) else True
                color_ok = (
                    alt_row.ldraw_color == p.color
                    or {alt_row.ldraw_color, p.color} <= {71, 72}
                    or alt_ref in vis_scores
                )
                if not (same_family or color_ok):
                    continue

                take = min(over, alt_avail)
                remaining[alt_ref] -= take * mult
                over -= take
                reassigned_units += take * mult
                new_items.append(
                    PartInstance(
                        part=alt_row.ldraw_part,
                        color=alt_row.ldraw_color,
                        quantity=take,
                        description=f"{alt_row.name} ({alt_row.color_name})",
                        color_text=alt_row.color_name,
                        confidence=round(min(p.confidence, 0.7), 2),
                        source="set-inventory-budget",
                        set_ref=alt_row.ref,
                        element_id=alt_row.element_id,
                    )
                )
                st.notes.append(f"budget: reassigned {take}x {ref}->{alt_ref}")

        if over > 0:
            dropped_units += over * mult
            st.notes.append(f"budget: dropped {over}x {ref}")

        replacements[(sm_name, st_idx, p_idx)] = new_items

    for sm_name, _, sm in groups:
        for st_idx, st in enumerate(sm.steps):
            updated_parts: list[PartInstance] = []
            for p_idx, p in enumerate(st.parts):
                key = (sm_name, st_idx, p_idx)
                if key in replacements:
                    updated_parts.extend(replacements[key])
                else:
                    updated_parts.append(p)
            st.parts = updated_parts

    all_parts = [p for _, _, sm in groups for s in sm.steps for p in s.parts]
    state.unresolved_count = sum(1 for p in all_parts if not p.part)
    state.total_parts = sum(p.quantity for p in all_parts)
    return {
        "reassigned_units": reassigned_units,
        "dropped_units": dropped_units,
        "remaining_total": sum(remaining.values()),
    }


def inventory_balance(state: "ModelState", inv) -> dict:
    """Compare quantities assigned over all steps with the set inventory."""
    multipliers = {}
    for st in state.main.steps:
        for att in st.adds_submodels:
            multipliers[att["submodel"]] = multipliers.get(att["submodel"], 0) + att.get("multiplier", 1)
    assigned: dict[str, int] = {}
    unmatched = 0
    groups = [(state.main, 1)] + [(sm, multipliers.get(n, 1)) for n, sm in state.submodels.items()]
    for sm, mult in groups:
        for st in sm.steps:
            for p in st.parts:
                if p.set_ref:
                    assigned[p.set_ref] = assigned.get(p.set_ref, 0) + p.quantity * mult
                else:
                    unmatched += p.quantity * mult
    rows = []
    for r in inv.buildable_rows():
        got = assigned.get(r.ref, 0)
        if got != r.quantity:
            rows.append({"ref": r.ref, "part": r.ldraw_part, "name": r.name, "color": r.color_name,
                         "expected": r.quantity, "assigned": got, "diff": got - r.quantity})
    return {"set_num": inv.set_num, "expected_total": inv.total_buildable,
            "assigned_total": sum(assigned.values()), "unmatched_ai_parts": unmatched,
            "complete": not rows and unmatched == 0,
            "missing": [x for x in rows if x["diff"] < 0], "excess": [x for x in rows if x["diff"] > 0]}


def build_state(project: str, records: list[dict], analyses: dict, overrides: dict,
                colors: ColorTable, catalog=None, inv=None, budget_out: dict | None = None) -> ModelState:
    main = SubmodelState(name="main")
    subs: dict[str, SubmodelState] = {}
    dedup_notes_count = 0
    for r in records:
        st = StepState(key=r["key"], step=r["step"], page=r.get("page"))
        if r["key"] in overrides:
            for o in overrides[r["key"]]:
                if inv and "ref" in o and "part" not in o:   # {ref: P07, quantity: 2}
                    row = inv.by_ref()[str(o["ref"]).upper()]
                    o = {**o, "part": row.ldraw_part, "color": row.ldraw_color,
                         "description": f"{row.name} ({row.color_name})"}
                elif inv and "part" in o and "ref" not in o:   # link a plain override to its set row
                    pid = str(o["part"]).lower()
                    pid = pid if pid.endswith(".dat") else pid + ".dat"
                    row = next((x for x in inv.buildable_rows() if (x.ldraw_part or "").lower() == pid
                                and x.ldraw_color == int(o.get("color", -1))), None)
                    if row:
                        o = {**o, "ref": row.ref}
                st.parts.append(PartInstance(part=str(o["part"]), color=int(o.get("color", 16)),
                                             quantity=int(o.get("quantity", 1)), source="override",
                                             description=o.get("description", ""), confidence=1.0,
                                             position=o.get("position", [0, 0, 0]),
                                             rotation=o.get("rotation", [1, 0, 0, 0, 1, 0, 0, 0, 1]),
                                             placement="manual" if "position" in o else "unsolved",
                                             set_ref=str(o["ref"]).upper() if o.get("ref") else None))
        else:
            a = analyses.get(r["key"])
            if a is None:
                st.notes.append("no ai_analysis.json")
                st.needs_review = True
            else:
                raw_items = a.get("inventory_items") or a.get("visible_new_parts") or []
                items, clean_notes = clean_step_items(raw_items, a)
                dedup_notes_count += len(clean_notes)
                st.parts = [resolve_with_inventory(i, inv, colors, catalog) if inv else
                            resolve_item(i, colors, catalog) for i in items]
                st.needs_review = bool(a.get("needs_human_review"))
                st.notes += a.get("crosscheck", {}).get("messages", []) + clean_notes
        target = main if r["level"] == "main" else subs.setdefault(r["submodel"], SubmodelState(name=r["submodel"]))
        target.steps.append(st)
    # attach each sub-model in the main step that uses it
    for name, sm in subs.items():
        used = next((r.get("used_in_main_step") for r in records if r.get("submodel") == name), None)
        step = next((s for s in main.steps if s.step == used), None) or (main.steps[-1] if main.steps else None)
        if step:
            step.adds_submodels.append({"submodel": name, "multiplier": 1})
    all_parts = [p for s in main.steps for p in s.parts] + \
                [p for sm in subs.values() for s in sm.steps for p in s.parts]
    state = ModelState(project=project, main=main, submodels=subs,
                       unresolved_count=sum(1 for p in all_parts if not p.part),
                       total_parts=sum(p.quantity for p in all_parts))
    if inv is not None:
        budget_info = reconcile_inventory_budget(state, inv, analyses, colors)
        budget_info["step_dedup_notes"] = dedup_notes_count
        if budget_out is not None:
            budget_out.update(budget_info)
    elif budget_out is not None:
        budget_out.update({"step_dedup_notes": dedup_notes_count})
    return state
