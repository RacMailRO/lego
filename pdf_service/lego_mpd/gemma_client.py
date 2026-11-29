"""MVP-02: Ollama (Gemma vision) client producing ai_analysis.json per step."""
from pathlib import Path
import base64
import copy
import hashlib
import io
import json
import time
import requests
from pydantic import ValidationError

from .schemas import StepAnalysisAI

PROMPT_VERSION = "12"
MIN_CALLOUT_FRACTION = 0.03
_ORIG_REQUESTS_POST = requests.post

SYSTEM_PROMPT = """You are a careful visual analyst of LEGO (mostly Technic) building instructions.
Analyze ONLY what is visible in the supplied images. The images are described in the user message.
Rules:
- Parts in a parts box are exactly the NEW parts of this step. List each of them once,
  in reading order, with the printed quantity ('2x').
- Modern manuals outline the parts added in a step with a coloured line (lime green in Technic,
  red in recent City manuals). Without a parts box, the new parts are those outlined parts and
  parts drawn with arrows. Never list parts that were already on the model.
- Some manuals show the step's parts laid out on their own (e.g. held in hands) before the
  building picture: that picture is the parts box of the step - count the parts in it.
- A framed box (callout) with normal colours inside a step is a sub-assembly built first:
  the parts drawn inside it ARE new parts of this step, then it is attached where the arrow
  points. A 'Nx' in its corner means build it N times. A framed box showing a faded / greyed
  picture is only a reminder of an earlier assembly: it adds no parts.
- A rotating-arrows icon means the model is turned around.
- When the set's parts list is given, every new part MUST be one of its rows: put its ref
  (e.g. "P07") in set_part_ref. Prefer rows that still have quantity left; match colour and
  size (axle/beam length, number of holes or teeth).
- Describe colours as printed (shading makes greys ambiguous: say so).
- Keep every text field short. If anything is unclear, add it to ambiguities and set
  needs_human_review true.
Return JSON only, matching the schema."""


def _extract_json(text: str) -> str:
    """Strip markdown fences / chatter around a JSON object."""
    t = text.strip()
    if t.startswith("```"):
        t = t.strip("`")
        t = t[t.find("\n") + 1:] if "\n" in t else t
    a, b = t.find("{"), t.rfind("}")
    return t[a:b + 1] if a >= 0 and b > a else t


def _b64(path: Path) -> str:
    return base64.b64encode(Path(path).read_bytes()).decode("ascii")


def _is_large_diagram_role(path: Path, role: str | None) -> bool:
    r = (role or "").lower()
    if "whole step" in r or "continuation" in r:
        return True
    name = path.name.lower()
    return name.startswith("diagram") or name.startswith("continuation")


def _encode_image(path: Path, role: str | None = None, max_diagram_px: int = 1280) -> str:
    """Encode crisp boxes/reference sheets as lossless PNG, and large diagrams/continuations as capped JPEG."""
    p = Path(path)
    if max_diagram_px <= 0 or not _is_large_diagram_role(p, role):
        return _b64(p)
    try:
        from PIL import Image
        file_bytes = p.stat().st_size
        with Image.open(p) as im:
            w, h = im.size
            if max(w, h) <= max_diagram_px and file_bytes <= 120 * 1024:
                return _b64(p)
            rgb = im.convert("RGB")
            if max(w, h) > max_diagram_px:
                rgb.thumbnail((max_diagram_px, max_diagram_px), Image.Resampling.LANCZOS)
            buf = io.BytesIO()
            rgb.save(buf, format="JPEG", quality=90)
            return base64.b64encode(buf.getvalue()).decode("ascii")
    except Exception:
        return _b64(p)


def _cap_schema_max_length(field_schema: dict, limit: int) -> None:
    if "maxLength" in field_schema:
        field_schema["maxLength"] = min(int(field_schema["maxLength"]), limit)
    for branch in field_schema.get("anyOf", []):
        if isinstance(branch, dict) and "maxLength" in branch:
            branch["maxLength"] = min(int(branch["maxLength"]), limit)


def schema_for(
    refs: list[str] | None = None,
    compact: bool = False,
    has_callouts: bool = True,
) -> dict:
    """JSON schema sent as Ollama `format`. With a set inventory, set_part_ref is an enum of
    the valid refs, so the model cannot invent a part outside the set."""
    schema = copy.deepcopy(StepAnalysisAI.model_json_schema())
    if refs:
        for name in ("InventoryItem", "VisiblePart"):
            if name in schema["$defs"]:
                schema["$defs"][name]["properties"]["set_part_ref"] = {
                    "anyOf": [{"enum": list(refs)}, {"type": "null"}], "default": None}
    if compact:
        props = schema.get("properties", {})
        for drop in ("existing_subassembly_description", "cumulative_model_summary", "ambiguities", "notes"):
            props.pop(drop, None)
        if not has_callouts:
            props.pop("subassembly_callouts", None)
        if "assembly_actions" in props:
            props["assembly_actions"]["maxItems"] = 2
        defs = schema.get("$defs", {})
        if "AssemblyAction" in defs:
            ap = defs["AssemblyAction"].get("properties", {})
            ap.pop("direction_or_arrow", None)
            if "action_description" in ap:
                _cap_schema_max_length(ap["action_description"], 80)
            if "involved_parts" in ap:
                ap["involved_parts"]["maxItems"] = 4
        if "InventoryItem" in defs:
            ip = defs["InventoryItem"].get("properties", {})
            if "visual_description" in ip:
                _cap_schema_max_length(ip["visual_description"], 96)
            if "size_hint" in ip:
                _cap_schema_max_length(ip["size_hint"], 32)
            req_fields = ["visual_description", "color_description"]
            if refs:
                req_fields.append("set_part_ref")
            req_fields.extend(["quantity", "confidence"])
            defs["InventoryItem"]["required"] = req_fields
        schema["required"] = ["step_number", "inventory_items"]
    return schema


class OllamaVisionClient:
    def __init__(
        self,
        base_url="http://localhost:11434",
        model="gemma4:12b",
        timeout=300,
        temperature=0.1,
        num_ctx=16384,
        max_retries=2,
        num_predict=2048,
        keep_alive: str = "30m",
        max_diagram_px: int = 1280,
        compact_schema: bool = False,
    ):
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.timeout = timeout
        self.temperature = temperature
        self.num_ctx = num_ctx
        self.max_retries = max_retries
        self.num_predict = num_predict
        self.keep_alive = keep_alive
        self.max_diagram_px = max_diagram_px
        self.compact_schema = compact_schema
        self._session = requests.Session()
        self.last_response_meta: dict = {}
        self.attempt_log: list[dict] = []

    @classmethod
    def from_config(cls, cfg: dict, model: str | None = None):
        o = cfg["ollama"]
        return cls(
            base_url=o["base_url"],
            model=model or o["model"],
            timeout=int(o["timeout_seconds"]),
            temperature=float(o["temperature"]),
            num_ctx=int(o["num_ctx"]),
            max_retries=int(o.get("max_retries", 2)),
            num_predict=int(o.get("num_predict", 2048)),
            keep_alive=str(o.get("keep_alive", "30m")),
            max_diagram_px=int(o.get("max_diagram_px", 1280)),
            compact_schema=bool(o.get("compact_schema", False)),
        )

    def check(self):
        response = requests.get(f"{self.base_url}/api/tags", timeout=10)
        response.raise_for_status()
        names = [m.get("name", "") for m in response.json().get("models", [])]
        return {"reachable": True, "models": names, "requested_model": self.model,
                "model_available": any(n == self.model or n.startswith(self.model + ":") for n in names)}

    # ------------------------------------------------------------------ prompt
    @staticmethod
    def build_prompt(record: dict, previous: list[dict], candidates: list[str] | None = None,
                     image_roles: list[str] | None = None, color_hints: list[list[str]] | None = None,
                     visual: dict | None = None, compact: bool = False) -> str:
        level = record.get("level", "main")
        where = (f"step {record['step']} of sub-model {record['submodel']} "
                 f"(built separately, later attached in main step {record.get('used_in_main_step')})"
                 if level == "submodel" else f"main step {record['step']}")
        lines = [f"Analyze {where}."]
        if image_roles:
            lines.append("Images: " + "; ".join(f"image {i + 1} = {r}" for i, r in enumerate(image_roles)) + ".")
        n_out = sum(1 for r in (image_roles or []) if "outlined new part" in r)
        if n_out:
            lines.append(f"{n_out} separately outlined region(s) (coloured outline = added in this step) were "
                         "detected: each one is a NEW part "
                         "added in this step (identical parts each get their own outline, so 2 outlines of the "
                         f"same part = quantity 2). Your parts must account for all {n_out} of them.")
            for k, hint in enumerate(color_hints or [], 1):
                if hint:
                    lines.append(f"  outlined part #{k}: measured colour is closest to {' or '.join(hint)} "
                                 "(approximate - it can include the model behind it)")
        if any("reference pictures" in r for r in (image_roles or [])):
            lines.append("Compare the new parts with the reference pictures (labelled with their ref) "
                         "and pick the ref whose SHAPE matches; the colour must match too.")
        if record.get("attaches_submodels"):
            subs = ", ".join(record["attaches_submodels"])
            lines.append(f"In this step the finished sub-model(s) {subs} - built in their own earlier steps - "
                         "is attached to the model. That sub-model is NOT new loose parts: list only parts "
                         "that are new in addition to it (often none).")
        if record.get("sub_steps"):
            lines.append(f"This step contains numbered sub-steps {record['sub_steps']}; "
                         "treat them as parts of this one step.")
        qty = [i["quantity"] for i in record.get("inventory_items", [])]
        if record.get("parts_inventory"):
            preview = record["parts_inventory"].get("method") == "parts-preview-page"
            lines.append(("The parts for this step are shown laid out on the previous page (given as the "
                          "parts box image) - every part in it is new in this step." if preview else
                          "This step has a parts box.")
                         + (f" Quantity labels detected automatically (may be incomplete): {qty}, "
                            f"total {sum(qty)}." if qty else ""))
        else:
            lines.append("No parts box was detected for this step.")
        n_callouts = sum(1 for r in (image_roles or []) if "framed callout" in r)
        if n_callouts:
            lines.append(f"This step has {n_callouts} framed callout box(es), shown enlarged. If a box has "
                         "normal colours, the parts inside it are NEW parts of this step. The outlined parts on "
                         "the model are usually those same parts after attaching: count each physical part once.")
        if previous:
            lines.append("Context - what earlier steps added (for continuity, do NOT repeat these parts):")
            for p in previous:
                parts = ", ".join(
                    (f"[{i['set_part_ref']}] " if i.get("set_part_ref") else "")
                    + f"{i.get('quantity') or 1}x {i.get('color_description') or ''} {i.get('visual_description')}".strip()
                    for i in (p.get("inventory_items") or p.get("visible_new_parts") or []))
                lines.append(f"- {p.get('step_key') or p.get('step_number')}: {parts or 'n/a'}")
            last = previous[-1].get("cumulative_model_summary")
            if last:
                lines.append(f"Model before this step: {last}")
        if visual and visual.get("queries"):
            lines.append("Automatic visual matching (shape + colour of each separately drawn part compared "
                         "with the set's pictures; score 0..1, higher = more similar):")
            if visual.get("box_counts"):
                lines.append("  parts shown on their own for this step, counted: " + ", ".join(
                    f"{n}x {ref}" for ref, n in visual["box_counts"].items())
                    + " - this is usually right; follow it unless the images clearly disagree.")
            names = {"box": "part in the parts box", "callout": "part in a callout box",
                     "outline": "outlined part on the model (weak evidence)",
                     "diagram": "part drawn in the step"}
            for i, q in enumerate(visual["queries"][:10], 1):
                cands = ", ".join(f"{c['ref']} {c['name'][:30]} / {c['color']} ({c['score']:.2f})"
                                  for c in q["candidates"][:3])
                qty = f" [printed {q['label_qty']}x]" if q.get("label_qty") else ""
                lines.append(f"  {names.get(q['source'], q['source'])} #{i}{qty}: {cands}")
        if candidates:
            lines.append("The set contains exactly these parts (ref | name | colour | quantity). "
                         "Choose every new part from this list:")
            lines += candidates
        if compact:
            callout_clause = " subassembly_callouts;" if n_callouts else ""
            lines.append(
                "Fill inventory_items (one entry per distinct new part: index, quantity, "
                "set_part_ref, visual_description, likely_part_family, size_hint, color_description, "
                f"confidence 0..1) - list each part once only; concise assembly_actions (<=2) from arrows;"
                f"{callout_clause} model_rotated_or_flipped; needs_human_review."
            )
        else:
            lines.append("Fill inventory_items (one entry per distinct new part: index, quantity, "
                         "set_part_ref, visual_description, likely_part_family, size_hint, color_description, "
                         "confidence 0..1) - list each part once only; assembly_actions from the arrows; "
                         "subassembly_callouts; model_rotated_or_flipped; cumulative_model_summary (the whole "
                         "model after this step, max 2 sentences); ambiguities; needs_human_review.")
        return "\n".join(lines)

    @staticmethod
    def images_for(record: dict, resolve, zooms: list[Path] | None = None,
                   sheet: Path | None = None) -> tuple[list[Path], list[str]]:
        images, roles = [resolve(record["image"])], ["the whole step"]
        for k, z in enumerate(zooms or [], 1):
            images.append(Path(z))
            roles.append(f"enlarged view of outlined new part #{k}")
        if record.get("parts_inventory"):
            images.append(resolve(record["parts_inventory"]["image"]))
            roles.append("the parts box of this step")
        for p in record.get("continuation_images", [])[:2]:
            images.append(resolve(p))
            roles.append("continuation of this step on the next page")
        # only boxes big enough to hold a drawing (skips e.g. the small length markers next to beams)
        crop = record.get("crop_pixels") or [0, 0, 1, 1]
        step_area = max(1, (crop[2] - crop[0]) * (crop[3] - crop[1]))
        callouts = [c for c in record.get("callouts", []) if c["kind"] in ("callout", "subassembly_callout")
                    and (c["bbox_px"][2] - c["bbox_px"][0]) * (c["bbox_px"][3] - c["bbox_px"][1])
                    >= MIN_CALLOUT_FRACTION * step_area]
        for c in callouts[:2]:
            images.append(resolve(c["image"]))
            roles.append("a framed callout box of this step (sub-assembly built first, or a faded reminder)"
                         + (f", marked {c['multiplier']}x" if c.get("multiplier") else ""))
        if sheet:
            images.append(Path(sheet))
            roles.append("reference pictures of the candidate set parts, each labelled with its ref")
        return images, roles

    def input_hash(self, prompt: str, images: list[Path], schema: dict) -> str:
        header = (
            f"{PROMPT_VERSION}|{self.model}|compact={int(self.compact_schema)}"
            f"|px={self.max_diagram_px}|{prompt}|{json.dumps(schema, sort_keys=True)}"
        )
        h = hashlib.sha256(header.encode())
        for p in images:
            h.update(Path(p).read_bytes())
        return h.hexdigest()[:16]

    # ------------------------------------------------------------------ call
    def _post(self, payload: dict) -> dict:
        post_fn = self._session.post if requests.post is _ORIG_REQUESTS_POST else requests.post
        response = post_fn(f"{self.base_url}/api/chat", json=payload, timeout=self.timeout)
        if response.status_code == 400 and "think" in response.text:
            payload.pop("think", None)   # runtime/model without a thinking switch
            response = post_fn(f"{self.base_url}/api/chat", json=payload, timeout=self.timeout)
        response.raise_for_status()
        return response.json()

    def analyze(self, prompt: str, images: list[Path], step_number: int,
                schema: dict | None = None, image_roles: list[str] | None = None) -> tuple[StepAnalysisAI, str]:
        schema = schema or schema_for(compact=self.compact_schema)
        roles = list(image_roles) if image_roles is not None else [None] * len(images)
        if len(roles) < len(images):
            roles.extend([None] * (len(images) - len(roles)))
        encoded_images = [_encode_image(p, r, self.max_diagram_px) for p, r in zip(images, roles)]
        messages = [{"role": "system", "content": SYSTEM_PROMPT},
                    {"role": "user", "content": prompt, "images": encoded_images}]
        self.attempt_log = []
        last_error, content = None, ""
        for attempt in range(self.max_retries + 1):
            # retries after a runaway/invalid answer: a bit more temperature + repetition penalty,
            # and the broken answer is NOT fed back (it can be thousands of tokens of garbage)
            options = {"temperature": self.temperature + 0.25 * attempt, "num_ctx": self.num_ctx,
                       "num_predict": self.num_predict, "repeat_penalty": 1.0 + 0.1 * attempt,
                       "seed": 1234 + attempt}
            payload = {"model": self.model, "stream": False, "format": schema, "think": False,
                       "keep_alive": self.keep_alive, "messages": messages, "options": options}
            t0 = time.perf_counter()
            body = self._post(payload)
            meta = ollama_metrics(body, time.perf_counter() - t0)
            meta["attempt"] = attempt + 1
            self.attempt_log.append(meta)
            self.last_response_meta = meta
            msg = body.get("message", {})
            content = (msg.get("content") or "").strip()
            if not content and msg.get("thinking"):
                content = msg["thinking"]          # answer ended up in the thinking channel
            if not content:
                last_error = RuntimeError(f"empty response ({meta.get('done_reason')})")
                if (body.get("prompt_eval_count") or 0) >= self.num_ctx - 64:
                    last_error = RuntimeError(f"prompt filled the context window ({self.num_ctx}); "
                                              "raise ollama.num_ctx in config.yaml")
                continue
            if body.get("done_reason") == "length":
                last_error = RuntimeError(f"output hit num_predict={self.num_predict} (repetition loop?)")
                continue
            try:
                data = json.loads(_extract_json(content))
                data["step_number"] = step_number
                return StepAnalysisAI.model_validate(data), content
            except (json.JSONDecodeError, ValidationError) as exc:
                last_error = exc
        raise RuntimeError(f"No valid JSON after {self.max_retries + 1} attempts: {last_error}\n"
                           f"{content[:300]}")


def ollama_metrics(body: dict, wall_s: float) -> dict:
    """Ollama returns durations in nanoseconds; convert to seconds and tokens/s."""
    ns = 1e9
    m = {"wall_s": round(wall_s, 3), "done_reason": body.get("done_reason"),
         "prompt_tokens": body.get("prompt_eval_count"), "output_tokens": body.get("eval_count")}
    for key, out in (("total_duration", "total_s"), ("load_duration", "load_s"),
                     ("prompt_eval_duration", "prompt_eval_s"), ("eval_duration", "generate_s")):
        if body.get(key) is not None:
            m[out] = round(body[key] / ns, 3)
    if m.get("generate_s") and m.get("output_tokens"):
        m["tokens_per_s"] = round(m["output_tokens"] / m["generate_s"], 1)
    if m.get("prompt_eval_s") and m.get("prompt_tokens"):
        m["prompt_tokens_per_s"] = round(m["prompt_tokens"] / m["prompt_eval_s"], 1)
    return m
