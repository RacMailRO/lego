from pathlib import Path
import re
import requests
import pymupdf as fitz  # the old "fitz" import name is deprecated

USER_AGENT = "Mozilla/5.0 (LEGO-PDF-to-MPD local research tool)"


def download_pdf(url: str, destination: Path, timeout: int = 120) -> Path:
    destination.parent.mkdir(parents=True, exist_ok=True)
    response = requests.get(url, timeout=timeout, headers={"User-Agent": USER_AGENT})
    response.raise_for_status()
    if not response.content.startswith(b"%PDF"):
        ctype = response.headers.get("content-type", "")
        raise ValueError(f"URL did not return a PDF (content-type={ctype!r})")
    destination.write_bytes(response.content)
    return destination


def render_pdf(pdf_path: Path, output_dir: Path, dpi: int = 250, force: bool = False) -> list[Path]:
    """Render every page to PNG. Existing renders are reused unless force=True."""
    output_dir.mkdir(parents=True, exist_ok=True)
    doc = fitz.open(pdf_path)
    matrix = fitz.Matrix(dpi / 72.0, dpi / 72.0)
    outputs = []
    for page_index, page in enumerate(doc):
        output = output_dir / f"page_{page_index + 1:03d}.png"
        if force or not output.exists():
            page.get_pixmap(matrix=matrix, alpha=False).save(output)
        outputs.append(output)
    doc.close()
    return outputs


QTY_RE = re.compile(r"^(\d{1,3})\s*[xX×]$")


def extract_text_spans(pdf_path: Path) -> list[dict]:
    """Per page: all text spans with bbox, font size and text (PDF points)."""
    doc = fitz.open(pdf_path)
    pages = []
    for page_index, page in enumerate(doc):
        spans = []
        for block in page.get_text("dict").get("blocks", []):
            for line in block.get("lines", []):
                for span in line.get("spans", []):
                    text = span.get("text", "").strip()
                    if not text:
                        continue
                    x0, y0, x1, y1 = span["bbox"]
                    spans.append({"text": text, "size": round(span.get("size", 0), 1),
                                  "font": span.get("font", ""), "bold": bool(span.get("flags", 0) & 16),
                                  "x0": x0, "y0": y0, "x1": x1, "y1": y1,
                                  "cx": (x0 + x1) / 2, "cy": (y0 + y1) / 2})
        images = []
        try:
            for info in page.get_image_info(xrefs=True):
                x0, y0, x1, y1 = info["bbox"]
                images.append({"xref": info.get("xref", 0), "x0": x0, "y0": y0, "x1": x1, "y1": y1})
        except Exception:
            pass
        pages.append({"page_index": page_index, "width": page.rect.width,
                      "height": page.rect.height, "spans": spans, "images": images})
    doc.close()
    return pages


def render_clip(pdf_path: Path, page_number: int, rect_pt: tuple, target_px: int = 640,
                max_dpi: int = 900):
    """Render one rectangle of a page (PDF points) so its longest side is ~target_px."""
    from PIL import Image
    doc = fitz.open(pdf_path)
    try:
        page = doc[page_number - 1]
        rect = fitz.Rect(*rect_pt) & page.rect
        if rect.is_empty:
            return None
        dpi = min(max_dpi, max(72, int(72 * target_px / max(rect.width, rect.height))))
        pix = page.get_pixmap(clip=rect, dpi=dpi, alpha=False)
        return Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    finally:
        doc.close()
