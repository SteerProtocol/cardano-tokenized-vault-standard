#!/usr/bin/env python3
"""
Build greenfield/whitepaper/output/CVS-Whitepaper.pdf from CVS-Whitepaper.md
using Pandoc + Tectonic (and optionally regenerate vector figures & QA page PNGs).
"""

from __future__ import annotations
import argparse
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MD_PATH = ROOT / "CVS-Whitepaper.md"
TEMPLATE_PATH = ROOT / "tools" / "template.tex"
LUA_FILTER = ROOT / "tools" / "breakcode.lua"
DRAW_SCRIPT = ROOT / "tools" / "draw_figures.py"
RENDER_SWIFT = ROOT / "tools" / "render_pdf.swift"
RENDER_BIN = Path("/tmp/cvs_render_pdf")
SWIFT_CACHE = Path("/tmp/swift-cache")
OUT_DIR = ROOT / "output"
OUT_PDF = OUT_DIR / "CVS-Whitepaper.pdf"


def run(cmd: list[str], cwd: Path | None = None):
    print("+", " ".join(cmd))
    subprocess.run(cmd, cwd=str(cwd) if cwd else None, check=True)


def main():
    parser = argparse.ArgumentParser(description="Build CVS Whitepaper PDF")
    parser.add_argument("--with-figures", action="store_true", help="Regenerate SVG + PDF figures first")
    parser.add_argument("--qa-dir", type=Path, default=None, help="Render every PDF page to PNG in this directory")
    parser.add_argument("--allow-network", action="store_true", help="Allow Tectonic to fetch uncached TeX packages")
    args = parser.parse_args()

    if args.with_figures:
        cmd = [sys.executable, str(DRAW_SCRIPT)]
        if args.qa_dir:
            cmd.append(str(args.qa_dir / "figures"))
        run(cmd)

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="cvs-wp-") as tmp:
        tex_path = Path(tmp) / "CVS-Whitepaper.tex"
        run(
            [
                "pandoc",
                str(MD_PATH),
                "--from=markdown+tex_math_dollars+pipe_tables+yaml_metadata_block+implicit_figures",
                "--to=latex",
                "--standalone",
                f"--template={TEMPLATE_PATH}",
                f"--lua-filter={LUA_FILTER}",
                "--wrap=none",
                "--output", str(tex_path),
            ],
            cwd=ROOT,
        )

        # Place transient .tex inside ROOT so Tectonic resolves figures/pdf/*.pdf cleanly
        local_tex = ROOT / "CVS-Whitepaper.tex"
        local_tex.write_text(tex_path.read_text(encoding="utf-8"), encoding="utf-8")
        try:
            tectonic_cmd = ["tectonic"]
            if not args.allow_network:
                tectonic_cmd.append("--only-cached")
            tectonic_cmd += ["--outdir", str(OUT_DIR), str(local_tex)]
            run(tectonic_cmd, cwd=ROOT)
        finally:
            if local_tex.exists():
                local_tex.unlink()

    if not OUT_PDF.exists():
        raise SystemExit(f"Expected output PDF not produced: {OUT_PDF}")
    size_kb = OUT_PDF.stat().st_size / 1024.0
    print(f"Built {OUT_PDF} ({size_kb:.1f} KiB)")

    if args.qa_dir:
        if not RENDER_BIN.exists() or RENDER_BIN.stat().st_mtime < RENDER_SWIFT.stat().st_mtime:
            SWIFT_CACHE.mkdir(parents=True, exist_ok=True)
            run(["swiftc", "-O", "-module-cache-path", str(SWIFT_CACHE), str(RENDER_SWIFT), "-o", str(RENDER_BIN)])
        pages_dir = args.qa_dir / "pages"
        run([str(RENDER_BIN), "--pdf-to-png", str(OUT_PDF), str(pages_dir), "144"])


if __name__ == "__main__":
    main()
