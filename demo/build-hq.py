"""Build the 1.5x stylesheet/HTML used for the publish-quality render.

The screencast bitmap follows CSS pixels, so a genuinely sharp 1920x1290 render
needs every length in the deck scaled 1.5x (fonts, gaps, paddings, radii) and
the viewport widened to match. This keeps the layout identical to the 1280x860
deck instead of shrinking the page into a bigger viewport.

Usage: python build-hq.py
"""
import base64
import re
from pathlib import Path

ROOT = Path(r"D:\jet\code\js\dsh-subagent-atomcode\demo")
SCALE = 1.5

src = (ROOT / "presentation.template.html").read_text(encoding="utf-8")


def scale_px(match: re.Match) -> str:
    value = float(match.group(1)) * SCALE
    out = f"{value:.1f}".rstrip("0").rstrip(".")
    return f"{out}px"


# Only CSS lengths carry "px"; the markup has none to scale.
hq = re.sub(r"([0-9]+(?:\.[0-9]+)?)px", scale_px, src)

png = base64.b64encode((ROOT / "webui-sessions.png").read_bytes()).decode("ascii")
if "__SCREENSHOT__" not in hq:
    raise SystemExit("placeholder missing")
hq = hq.replace("__SCREENSHOT__", png)
(ROOT / "presentation-hq.html").write_text(hq, encoding="utf-8")

size = (ROOT / "presentation-hq.html").stat().st_size
print(f"presentation-hq.html written ({size} bytes, {SCALE}x)")
