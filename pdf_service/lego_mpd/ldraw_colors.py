"""LDraw colour codes. Built-in table of common LEGO colours; when the LDraw library is
available its LDConfig.ldr is parsed instead (authoritative names + RGB values)."""
from pathlib import Path
import re

# code: (canonical LDraw name, RGB hex) - common solid/trans colours
BUILTIN = {
    0: ("Black", "1B2A34"), 1: ("Blue", "1E5AA8"), 2: ("Green", "00852B"),
    3: ("Dark_Turquoise", "069D9F"), 4: ("Red", "B40000"), 5: ("Dark_Pink", "D3359D"),
    6: ("Brown", "543324"), 7: ("Light_Grey", "8A928D"), 8: ("Dark_Grey", "545955"),
    9: ("Light_Blue", "97CBD9"), 10: ("Bright_Green", "58AB41"), 11: ("Light_Turquoise", "00AAA4"),
    12: ("Salmon", "F06D61"), 13: ("Pink", "F6A9BB"), 14: ("Yellow", "FAC80A"),
    15: ("White", "F4F4F4"), 17: ("Light_Green", "ADD9A8"), 18: ("Light_Yellow", "FFD67F"),
    19: ("Tan", "D7BA8C"), 22: ("Purple", "671F81"), 25: ("Orange", "D67923"),
    26: ("Magenta", "901F76"), 27: ("Lime", "A5CA18"), 28: ("Dark_Tan", "897D62"),
    29: ("Bright_Pink", "FF9ECD"), 70: ("Reddish_Brown", "5F3109"),
    71: ("Light_Bluish_Grey", "969696"), 72: ("Dark_Bluish_Grey", "646464"),
    73: ("Medium_Blue", "7396C8"), 74: ("Medium_Green", "7FC475"), 84: ("Medium_Nougat", "AA7D55"),
    191: ("Bright_Light_Orange", "FCAC00"), 212: ("Bright_Light_Blue", "9DC3F7"),
    226: ("Bright_Light_Yellow", "FFEC6C"), 272: ("Dark_Blue", "19325A"), 288: ("Dark_Green", "00451A"),
    297: ("Pearl_Gold", "AA7F2E"), 308: ("Dark_Brown", "352100"), 320: ("Dark_Red", "720012"),
    321: ("Dark_Azure", "469BC3"), 322: ("Medium_Azure", "68C3E2"), 326: ("Yellowish_Green", "E2F99A"),
    378: ("Sand_Green", "708E7C"), 379: ("Sand_Blue", "70819A"), 484: ("Dark_Orange", "91501C"),
    33: ("Trans_Dark_Blue", "0020A0"), 34: ("Trans_Green", "237841"), 36: ("Trans_Red", "C91A09"),
    42: ("Trans_Neon_Green", "C0F500"), 43: ("Trans_Light_Blue", "AEE9EF"),
    46: ("Trans_Yellow", "F5CD2F"), 47: ("Trans_Clear", "FCFCFC"), 182: ("Trans_Orange", "F08F1C"),
}

# Free-text names a vision model tends to use -> LDraw code (modern LEGO palette).
SYNONYMS = {
    "black": 0, "blue": 1, "green": 2, "red": 4, "yellow": 14, "white": 15, "orange": 25,
    "lime": 27, "lime green": 27, "tan": 19, "beige": 19, "sand": 19, "dark tan": 28,
    "brown": 70, "reddish brown": 70, "dark brown": 308, "dark red": 320,
    "grey": 71, "gray": 71, "light grey": 71, "light gray": 71, "light bluish grey": 71,
    "light bluish gray": 71, "silver": 71, "medium stone grey": 71, "medium stone gray": 71,
    "dark grey": 72, "dark gray": 72, "dark bluish grey": 72, "dark bluish gray": 72,
    "dark stone grey": 72, "dark stone gray": 72, "medium blue": 73, "azure": 322,
    "medium azure": 322, "dark azure": 321, "light blue": 212, "dark blue": 272, "navy": 272,
    "dark green": 288, "bright green": 10, "purple": 22, "magenta": 26, "pink": 29,
    "gold": 297, "pearl gold": 297, "transparent": 47, "trans clear": 47, "clear": 47,
    "trans red": 36, "trans blue": 33, "trans yellow": 46, "trans orange": 182,
    "trans green": 34, "dark orange": 484, "bright light orange": 191, "light orange": 191,
    "sand green": 378, "sand blue": 379, "olive": 330, "nougat": 84, "medium nougat": 84,
}

_COLOUR_LINE = re.compile(r"^0\s+!COLOUR\s+(\S+)\s+CODE\s+(\d+)\s+VALUE\s+#([0-9A-Fa-f]{6})")


class ColorTable:
    def __init__(self, library_path: str | Path | None = None):
        self.by_code = dict(BUILTIN)
        self.source = "builtin"
        if library_path:
            ldconfig = Path(library_path) / "LDConfig.ldr"
            if ldconfig.exists():
                for line in ldconfig.read_text(encoding="utf-8", errors="replace").splitlines():
                    m = _COLOUR_LINE.match(line.strip())
                    if m:
                        self.by_code[int(m.group(2))] = (m.group(1), m.group(3).upper())
                self.source = ldconfig.as_posix()
        self.by_name = {name.lower().replace("_", " "): code for code, (name, _) in self.by_code.items()}

    def name(self, code: int) -> str:
        return self.by_code.get(code, (f"Code_{code}", ""))[0]

    def resolve(self, text: str | None) -> tuple[int | None, float]:
        """Map a free-text colour to (code, confidence)."""
        if not text:
            return None, 0.0
        t = re.sub(r"[^a-z ]", " ", text.lower()).replace("colour", "").replace("color", "")
        t = re.sub(r"\s+", " ", t).strip()
        if t in SYNONYMS:
            return SYNONYMS[t], 0.85
        if t in self.by_name:
            return self.by_name[t], 0.9
        # longest synonym contained in the text ("light bluish grey (shaded)")
        hits = sorted((k for k in SYNONYMS if re.search(rf"\b{re.escape(k)}\b", t)), key=len, reverse=True)
        if hits:
            return SYNONYMS[hits[0]], 0.6
        return None, 0.0

    def nearest_rgb(self, rgb: tuple[int, int, int], solid_only: bool = True) -> int:
        best, best_d = 0, 1e9
        for code, (name, hexv) in self.by_code.items():
            if not hexv or (solid_only and name.lower().startswith(("trans", "chrome", "metal", "glitter",
                                                                        "speckle", "rubber", "opal"))):
                continue
            r, g, b = (int(hexv[i:i + 2], 16) for i in (0, 2, 4))
            d = (r - rgb[0]) ** 2 + (g - rgb[1]) ** 2 + (b - rgb[2]) ** 2
            if d < best_d:
                best, best_d = code, d
        return best
