#!/usr/bin/env python3
"""
Build whitepaper/output/CVS-Whitepaper.pdf from CVS-Whitepaper.md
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
OUT_DIR = ROOT / "output"
OUT_PDF = OUT_DIR / "CVS-Whitepaper.pdf"


def run(cmd: list[str], cwd: Path | None = None, env: dict[str, str] | None = None):
    print("+", " ".join(cmd))
    subprocess.run(cmd, cwd=str(cwd) if cwd else None, env=env, check=True)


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
        tmp_dir = Path(tmp)
        tex_path = tmp_dir / "CVS-Whitepaper.tex"
        graphics_root = f"{ROOT.as_posix().rstrip('/')}/"
        run(
            [
                "pandoc",
                str(MD_PATH),
                "--from=markdown+tex_math_dollars+pipe_tables+yaml_metadata_block+implicit_figures",
                "--to=latex",
                "--standalone",
                f"--template={TEMPLATE_PATH}",
                f"--lua-filter={LUA_FILTER}",
                f"--variable=graphicspath:{graphics_root}",
                "--wrap=none",
                "--output", str(tex_path),
            ],
            cwd=ROOT,
        )

        # Keep transient .tex strictly inside TemporaryDirectory; resolve figures via graphicspath + TEXINPUTS
        tex_env = os.environ.copy()
        existing_texinputs = tex_env.get("TEXINPUTS", "")
        tex_env["TEXINPUTS"] = f"{ROOT}{os.pathsep}{existing_texinputs}"

        tectonic_cmd = ["tectonic"]
        if not args.allow_network:
            tectonic_cmd.append("--only-cached")
        tectonic_cmd += ["--outdir", str(OUT_DIR), str(tex_path)]
        run(tectonic_cmd, cwd=ROOT, env=tex_env)

        if not OUT_PDF.exists():
            raise SystemExit(f"Expected output PDF not produced: {OUT_PDF}")
        size_kb = OUT_PDF.stat().st_size / 1024.0
        print(f"Built {OUT_PDF} ({size_kb:.1f} KiB)")

        if args.qa_dir:
            render_bin = tmp_dir / "cvs_render_pdf"
            swift_cache = tmp_dir / "swift-cache"
            swift_cache.mkdir(parents=True, exist_ok=True)
            run([
                "swiftc", "-O",
                "-module-cache-path", str(swift_cache),
                str(RENDER_SWIFT),
                "-o", str(render_bin),
            ])
            pages_dir = args.qa_dir / "pages"
            run([str(render_bin), "--pdf-to-png", str(OUT_PDF), str(pages_dir), "144"])


if __name__ == "__main__":
    main()
