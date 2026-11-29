# Vendored code

`lego_mpd/` is a copy of the perception subset of the experimental repo
`C:\temp\ai\lego pdf2mpd` at commit `a8100fc2e088cc883c98b4a14d5abd2a3c9692d9`.

Copied modules: `__init__ settings workspace pdf_processor step_detector ocr rebrickable
set_inventory ldraw_colors ldraw_catalog model_state mpd_exporter gemma_client schemas
visual_match part_index timing quiet pipeline`.

Local changes:
- `pipeline.py`: `evaluate()` and `solve_3d()` removed (3D placement lives in the web app; see
  `docs/PDF_ASSISTED_BUILD.md`).

Not copied: the 3D solvers (`solver_3d`, `v2/*`, `neural_assembly`, training/eval scripts).
