"""One HTML file: the page, its styles and scripts, and for the public demo its data.

    python -m evalkit.page --out site/index.html

The scripts are allowed by hash, so nothing that slips into the data can run. The service serves the same
file without data and the page loads it from the API."""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import sys
from pathlib import Path
from typing import List, Optional, Tuple

WEB = Path(__file__).resolve().parent / "web"


def _hash(text: str) -> str:
    return "'sha256-" + base64.b64encode(hashlib.sha256(text.encode()).digest()).decode() + "'"


def styles() -> str:
    """The style sheet with its font inside, so a page stays one file."""
    font = base64.b64encode((WEB / "fonts" / "geist.woff2").read_bytes()).decode()
    return (WEB / "app.css").read_text(encoding="utf-8").replace("{{font}}", font)


def render_page(payload: Optional[dict] = None) -> Tuple[str, str]:
    """The page and its Content-Security-Policy."""
    engine, icons, app = ((WEB / n).read_text(encoding="utf-8") for n in ("engine.js", "icons.js", "app.js"))
    css, app = styles(), icons + app
    csp = (f"default-src 'none'; script-src {_hash(engine)} {_hash(app)}; style-src {_hash(css)}; img-src data:; font-src data:; "
           "connect-src 'self'; base-uri 'none'; form-action 'none'")
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    page = (WEB / "index.html").read_text(encoding="utf-8")
    for name, value in (("csp", csp), ("css", css), ("engine", engine), ("app", app), ("data", data)):
        head, mark, tail = page.partition("{{" + name + "}}")
        assert mark, name
        page = head + value + tail
    return page, csp + "; frame-ancestors 'none'"


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Build the public demo as one HTML file.")
    ap.add_argument("--out", type=Path, default=Path("site") / "index.html")
    args = ap.parse_args(argv)
    from .payload import demo_payload
    page, _ = render_page(demo_payload())
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(page, encoding="utf-8")
    print(f"{args.out} ({len(page) // 1024} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
