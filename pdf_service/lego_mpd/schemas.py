"""Pydantic schemas. *AI models are the JSON the vision model must return
(their JSON schema is sent to Ollama as the structured-output format);
the record models wrap them with provenance and our own cross-checks."""
from typing import Annotated
from pydantic import BaseModel, Field

# Length caps go into the JSON schema that Ollama turns into a decoding grammar, so a
# repetition loop can never run a string to the token limit.
ShortText = Annotated[str, Field(max_length=200)]


# ----------------------------------------------------------------- vision model output
class InventoryItem(BaseModel):
    index: int | None = Field(default=None, description="1-based position in the parts box, reading order")
    set_part_ref: str | None = Field(
        default=None, description="ref (e.g. 'P07') of the matching row in the set's parts list, if given")
    quantity: int | None = Field(default=None, ge=1, description="the printed 'Nx' value")
    visual_description: str = Field(max_length=160)
    likely_part_family: str | None = Field(
        default=None, max_length=60,
        description="e.g. 'Technic beam', 'Technic axle', 'Technic pin', 'bush', 'gear', 'connector'")
    size_hint: str | None = Field(
        default=None, max_length=60,
        description="length/holes/teeth if visible, e.g. 'axle length 3 (circled 3)', 'beam 5 holes'")
    color_description: str | None = Field(default=None, max_length=40)
    confidence: float = Field(ge=0.0, le=1.0)


class VisiblePart(BaseModel):
    visual_description: str = Field(max_length=160)
    set_part_ref: str | None = None
    likely_part_family: str | None = Field(default=None, max_length=60)
    color_description: str | None = Field(default=None, max_length=40)
    quantity: int | None = Field(default=None, ge=1)
    evidence: str | None = Field(default=None, max_length=160)
    confidence: float = Field(ge=0.0, le=1.0)


class AssemblyAction(BaseModel):
    action_description: str = Field(max_length=200)
    direction_or_arrow: str | None = Field(default=None, max_length=80)
    involved_parts: list[ShortText] = Field(default=[], max_length=8)


class SubassemblyCallout(BaseModel):
    description: str = Field(max_length=200)
    multiplier: int | None = Field(default=None, ge=1, description="'2x' = build it twice")
    attaches_to: str | None = Field(default=None, max_length=120)


class StepAnalysisAI(BaseModel):
    step_number: int
    inventory_items: list[InventoryItem] = Field(default=[], max_length=16)
    assembly_actions: list[AssemblyAction] = Field(default=[], max_length=10)
    subassembly_callouts: list[SubassemblyCallout] = Field(default=[], max_length=4)
    model_rotated_or_flipped: bool = False
    existing_subassembly_description: str | None = Field(default=None, max_length=300)
    cumulative_model_summary: str | None = Field(
        default=None, max_length=400, description="one or two sentences describing the whole build after this step")
    ambiguities: list[ShortText] = Field(default=[], max_length=6)
    needs_human_review: bool = True
    notes: str | None = Field(default=None, max_length=400)


# ----------------------------------------------------------------- stored records
class CrossCheck(BaseModel):
    detected_label_quantities: list[int] = []
    detected_inventory_total: int | None = None
    ai_inventory_total: int | None = None
    quantities_match: bool | None = None
    outlined_regions: int = 0
    messages: list[str] = []


class StepAnalysis(StepAnalysisAI):
    model_config = {"extra": "ignore"}
    visible_new_parts: list[VisiblePart] = []          # older analyses (prompt v<6) only
    color_hints: list[list[str]] = []
    visual_suggestions: list[str] = []
    corrections: list[str] = []
    """ai_analysis.json = model output + provenance + automatic checks."""
    step_key: str | None = None
    level: str = "main"
    submodel: str | None = None
    model: str | None = None
    input_hash: str | None = None
    images_sent: list[str] = []
    crosscheck: CrossCheck = CrossCheck()
