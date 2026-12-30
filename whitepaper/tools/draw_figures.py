#!/usr/bin/env python3
"""
Generate all 8 human-readable publication vector figures (SVG + pure vector PDF)
for the Cardano Vault Standard (CVS-3) technical whitepaper.
Zero third-party Python dependencies required.
"""

from __future__ import annotations
import argparse
import html
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SVG_DIR = ROOT / "figures" / "svg"
PDF_DIR = ROOT / "figures" / "pdf"
RENDER_SWIFT = ROOT / "tools" / "render_pdf.swift"

INK = "#0F2233"
MUTED = "#4B6175"
RULE = "#CBD7E2"

# theme -> (grad_top, grad_bot, border, accent_ink, badge_bg)
PALETTE = {
    "navy":   ("#EDF4FC", "#FAFDFE", "#6B93BA", "#164878", "#DCEAF8"),
    "teal":   ("#E9F6F2", "#FAFEFD", "#60A391", "#146654", "#D2EFE7"),
    "violet": ("#F2EDFA", "#FDFBFF", "#937BBE", "#54358A", "#E5DBF6"),
    "amber":  ("#FCF5E6", "#FFFDF8", "#C8A052", "#875D11", "#F7E6BF"),
    "rose":   ("#FBEFEF", "#FFFBFB", "#C47B84", "#8D2B38", "#F5D7DB"),
    "slate":  ("#F2F5F8", "#FFFFFF", "#91A4B7", "#364C61", "#E3EAF1"),
}

FONT_MAP_SVG = {
    "sans": ("Helvetica Neue, Helvetica, Arial, sans-serif", "400"),
    "sans-medium": ("Helvetica Neue, Helvetica, Arial, sans-serif", "500"),
    "sans-bold": ("Helvetica Neue, Helvetica, Arial, sans-serif", "700"),
    "serif": ("Charter, Georgia, serif", "400"),
    "serif-bold": ("Charter, Georgia, serif", "700"),
    "mono": ("Menlo, Monaco, monospace", "400"),
    "mono-bold": ("Menlo, Monaco, monospace", "700"),
}


def compile_renderer(work_dir: Path) -> Path:
    render_bin = work_dir / "cvs_render_pdf"
    swift_cache = work_dir / "swift-cache"
    swift_cache.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            "swiftc", "-O",
            "-module-cache-path", str(swift_cache),
            str(RENDER_SWIFT),
            "-o", str(render_bin),
        ],
        check=True,
    )
    return render_bin


def est_width(text: str, size: float, font: str = "sans", tracking: float = 0.0) -> float:
    if font.startswith("mono"):
        return len(text) * size * 0.63 + max(0, len(text) - 1) * tracking
    mult = 0.60 if "bold" in font else 0.54
    w = 0.0
    for ch in text:
        if ch in "ilI1.,:;'|!()[] ":
            w += size * 0.34
        elif ch in "mwMW@":
            w += size * 0.84
        elif ch.isupper():
            w += size * (mult + 0.11)
        else:
            w += size * mult
    return w + max(0, len(text) - 1) * tracking


def _rects_overlap(a: tuple[float, float, float, float], b: tuple[float, float, float, float], margin: float = 0.0) -> bool:
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    return (ax1 < bx2 + margin) and (ax2 > bx1 - margin) and (ay1 < by2 + margin) and (ay2 > by1 - margin)


def _segment_intersects_rect_interior(
    p1: tuple[float, float],
    p2: tuple[float, float],
    rect: tuple[float, float, float, float],
    inset: float = 0.5,
) -> bool:
    """Liang-Barsky segment vs strictly-inset rectangle intersection."""
    rx1, ry1, rx2, ry2 = rect[0] + inset, rect[1] + inset, rect[2] - inset, rect[3] - inset
    if rx1 >= rx2 or ry1 >= ry2:
        return False
    x1, y1 = p1
    x2, y2 = p2
    dx = x2 - x1
    dy = y2 - y1
    t0, t1 = 0.0, 1.0
    for p, q in ((-dx, x1 - rx1), (dx, rx2 - x1), (-dy, y1 - ry1), (dy, ry2 - y1)):
        if abs(p) < 1e-9:
            if q < 0:
                return False
        else:
            t = q / p
            if p < 0:
                if t > t1:
                    return False
                if t > t0:
                    t0 = t
            else:
                if t < t0:
                    return False
                if t < t1:
                    t1 = t
    return t0 < t1 - 1e-6


def _point_near_segment(px: float, py: float, p1: tuple[float, float], p2: tuple[float, float], tol: float = 2.0) -> bool:
    x1, y1 = p1
    x2, y2 = p2
    dx, dy = x2 - x1, y2 - y1
    seg_len_sq = dx * dx + dy * dy
    if seg_len_sq < 1e-9:
        return False
    t = ((px - x1) * dx + (py - y1) * dy) / seg_len_sq
    if t < 0.0 or t > 1.0:
        return False
    cx = x1 + t * dx
    cy = y1 + t * dy
    return ((px - cx) ** 2 + (py - cy) ** 2) <= tol * tol


class Canvas:
    def __init__(self, slug: str, eyebrow: str, title: str, subtitle: str = "", width: int = 1440, height: int = 720):
        self.slug = slug
        self.W = width
        self.H = height
        self.ops: list[dict] = []
        # Semantic geometry registries for programmatic overlap validation
        self._lanes: list[tuple[str, tuple[float, float, float, float]]] = []
        self._lane_headers: list[tuple[str, tuple[float, float, float, float]]] = []
        self._cards: list[tuple[str, tuple[float, float, float, float]]] = []
        self._edge_labels: list[tuple[str, tuple[float, float, float, float], tuple[float, float]]] = []
        self._pills: list[tuple[str, tuple[float, float, float, float]]] = []
        self._segments: list[tuple[str, tuple[float, float], tuple[float, float]]] = []
        self._card_text_checks: list[tuple[str, str, float, float]] = []

        self.rect(0, 0, width, height, fill="#FFFFFF")
        self.rect(10, 10, width - 20, height - 20, fill="#FFFFFF", stroke="#DCE5EE", stroke_width=1.2, r=12)
        self.text(44, 46, eyebrow.upper(), font="sans-bold", size=14, color=MUTED, tracking=1.6)
        self.text(44, 84, title, font="serif-bold", size=30, color=INK)
        if subtitle:
            self.text(44, 110, subtitle, font="sans", size=16.0, color=MUTED)
            self.line(44, 126, width - 44, 126, stroke=RULE, stroke_width=1.2, track_connector=False)
        else:
            self.line(44, 102, width - 44, 102, stroke=RULE, stroke_width=1.2, track_connector=False)

    def rect(self, x, y, w, h, fill=None, fill2=None, stroke=None, stroke_width=1.5, r=8, dash=None, shadow=False, opacity=1.0):
        op = {"op": "rect", "x": float(x), "y": float(y), "w": float(w), "h": float(h), "r": float(r), "opacity": float(opacity)}
        if fill: op["fill"] = fill
        if fill2: op["fill2"] = fill2
        if stroke: op["stroke"] = stroke; op["strokeWidth"] = float(stroke_width)
        if dash: op["dash"] = [float(d) for d in dash]
        if shadow: op["shadow"] = True
        self.ops.append(op)

    def line(self, x1, y1, x2, y2, stroke="#5B738A", stroke_width=2.2, dash=None, arrow_end=False, arrow_start=False, arrow_color=None, opacity=1.0, track_connector=True):
        op = {
            "op": "line", "x1": float(x1), "y1": float(y1), "x2": float(x2), "y2": float(y2),
            "stroke": stroke, "strokeWidth": float(stroke_width), "opacity": float(opacity),
        }
        if dash: op["dash"] = [float(d) for d in dash]
        if arrow_end: op["arrowEnd"] = True
        if arrow_start: op["arrowStart"] = True
        if arrow_color: op["arrowColor"] = arrow_color
        self.ops.append(op)
        if track_connector:
            self._segments.append((f"line({x1},{y1})->({x2},{y2})", (float(x1), float(y1)), (float(x2), float(y2))))

    def polyline(self, pts, stroke="#5B738A", stroke_width=2.2, dash=None, arrow_end=False, arrow_start=False, arrow_color=None, opacity=1.0):
        fpts = [[float(p[0]), float(p[1])] for p in pts]
        op = {
            "op": "polyline", "points": fpts,
            "stroke": stroke, "strokeWidth": float(stroke_width), "opacity": float(opacity),
        }
        if dash: op["dash"] = [float(d) for d in dash]
        if arrow_end: op["arrowEnd"] = True
        if arrow_start: op["arrowStart"] = True
        if arrow_color: op["arrowColor"] = arrow_color
        self.ops.append(op)
        for i in range(len(fpts) - 1):
            a = (fpts[i][0], fpts[i][1])
            b = (fpts[i + 1][0], fpts[i + 1][1])
            self._segments.append((f"poly({a[0]},{a[1]})->({b[0]},{b[1]})", a, b))

    def text(self, x, y, s, font="sans", size=16, color=INK, anchor="start", tracking=0.0, opacity=1.0):
        if not s:
            return
        op = {
            "op": "text", "x": float(x), "y": float(y), "text": s,
            "font": font, "size": float(size), "color": color,
            "anchor": anchor, "opacity": float(opacity),
        }
        if tracking: op["tracking"] = float(tracking)
        self.ops.append(op)

    def lane(self, x, y, w, h, label, theme="slate", dashed=False, label_align="left"):
        bg1, bg2, border, ink, badge_bg = PALETTE[theme]
        self.rect(
            x, y, w, h,
            fill="#F9FBFD" if theme == "slate" else bg2,
            stroke=border if dashed else "#D2DEE9",
            stroke_width=1.4 if dashed else 1.1,
            r=10,
            dash=[6, 5] if dashed else None,
        )
        pw = max(120, est_width(label, 12.0, "sans-bold", tracking=0.5) + 32)
        px = (x + w - 14 - pw) if label_align == "right" else (x + 14)
        self.rect(px, y - 12, pw, 24, fill=badge_bg, stroke=border, stroke_width=1.0, r=12)
        self.text(px + pw / 2, y + 4.5, label, font="sans-bold", size=12.0, color=ink, anchor="middle", tracking=0.5)
        self._lanes.append((label, (float(x), float(y), float(x + w), float(y + h))))
        self._lane_headers.append((label, (float(px), float(y - 12), float(px + pw), float(y + 12))))

    def card(self, x, y, w, h, title, lines=None, theme="navy", badge=None, title_size=18.0, body_size=14.8):
        bg1, bg2, border, ink, badge_bg = PALETTE[theme]
        self.rect(x, y, w, h, fill=bg1, fill2=bg2, stroke=border, stroke_width=1.6, r=10, shadow=True)
        self.rect(x, y, 5.5, h, fill=ink, r=2.5)
        self.text(x + 18, y + 30, title, font="sans-bold", size=title_size, color=ink)
        title_w = est_width(title, title_size, "sans-bold")
        if badge:
            bw = max(62, est_width(badge, 12.0, "sans-bold") + 22)
            bx = x + w - bw - 12
            self.rect(bx, y + 11, bw, 22, fill=badge_bg, stroke=border, stroke_width=0.9, r=11)
            self.text(bx + bw / 2, y + 26.0, badge, font="sans-bold", size=12.0, color=ink, anchor="middle")
            avail_title = (bx - (x + 18)) - 8.0
            self._card_text_checks.append((title, f"[title vs badge '{badge}']", title_w, avail_title))
        else:
            self._card_text_checks.append((title, "[title]", title_w, w - 30.0))

        if lines:
            cy = y + 56
            step = body_size * 1.48
            for item in lines:
                if isinstance(item, tuple):
                    txt, style = item
                else:
                    txt, style = item, "sans"
                if txt:
                    fnt = "sans-bold" if style == "bold" else ("mono" if style == "mono" else "sans")
                    clr = ink if style == "bold" else "#2B4256"
                    sz = body_size - 0.8 if style == "mono" else body_size
                    self.text(x + 18, cy, txt, font=fnt, size=sz, color=clr)
                    self._card_text_checks.append((title, txt, est_width(txt, sz, fnt), w - 28.0))
                cy += step
        self._cards.append((title, (float(x), float(y), float(x + w), float(y + h))))

    def edge_label(self, cx, cy, label, theme="slate", size=12.5):
        _, _, border, ink, _ = PALETTE[theme]
        w = est_width(label, size, "sans-bold") + 26
        h = 24
        self.rect(cx - w / 2, cy - h / 2, w, h, fill="#FFFFFF", stroke=border, stroke_width=1.1, r=12)
        self.text(cx, cy + 4.5, label, font="sans-bold", size=size, color=ink, anchor="middle")
        self._edge_labels.append((label, (float(cx - w / 2), float(cy - h / 2), float(cx + w / 2), float(cy + h / 2)), (float(cx), float(cy))))

    def pill(self, x, y, w, h, label, theme="navy", size=15.0):
        bg1, bg2, border, ink, _ = PALETTE[theme]
        self.rect(x, y, w, h, fill=bg1, fill2=bg2, stroke=border, stroke_width=1.5, r=h / 2, shadow=True)
        self.text(x + w / 2, y + h / 2 + size * 0.35, label, font="sans-bold", size=size, color=ink, anchor="middle")
        self._pills.append((label, (float(x), float(y), float(x + w), float(y + h))))

    def validate_geometry(self) -> list[str]:
        issues: list[str] = []

        # 1. Edge labels vs cards (require >= 6 px clearance)
        for el_name, el_rect, _ in self._edge_labels:
            for c_name, c_rect in self._cards:
                if _rects_overlap(el_rect, c_rect, margin=5.5):
                    issues.append(f"[{self.slug}] edge_label '{el_name}' {el_rect} overlaps/crowds card '{c_name}' {c_rect}")

        # 2. Edge labels vs lane vertical/horizontal outer borders (require >= 4 px clearance)
        for el_name, el_rect, _ in self._edge_labels:
            ex1, ey1, ex2, ey2 = el_rect
            for l_name, (lx1, ly1, lx2, ly2) in self._lanes:
                # Check if edge_label straddles any of the 4 border edges of the lane
                if ey2 > ly1 and ey1 < ly2:
                    if ex1 - 4.0 < lx1 < ex2 + 4.0:
                        issues.append(f"[{self.slug}] edge_label '{el_name}' {el_rect} crosses left border x={lx1} of lane '{l_name}'")
                    if ex1 - 4.0 < lx2 < ex2 + 4.0:
                        issues.append(f"[{self.slug}] edge_label '{el_name}' {el_rect} crosses right border x={lx2} of lane '{l_name}'")
                if ex2 > lx1 and ex1 < lx2:
                    if ey1 - 4.0 < ly1 < ey2 + 4.0:
                        issues.append(f"[{self.slug}] edge_label '{el_name}' {el_rect} crosses top border y={ly1} of lane '{l_name}'")
                    if ey1 - 4.0 < ly2 < ey2 + 4.0:
                        issues.append(f"[{self.slug}] edge_label '{el_name}' {el_rect} crosses bottom border y={ly2} of lane '{l_name}'")

        # 3. Lane headers vs ALL connector segments, cards, and edge_labels
        for lh_name, lh_rect in self._lane_headers:
            for s_name, p1, p2 in self._segments:
                if _segment_intersects_rect_interior(p1, p2, lh_rect, inset=-1.0):
                    issues.append(f"[{self.slug}] connector {s_name} intersects lane header '{lh_name}' {lh_rect}")
            for el_name, el_rect, _ in self._edge_labels:
                if _rects_overlap(lh_rect, el_rect, margin=3.0):
                    issues.append(f"[{self.slug}] edge_label '{el_name}' overlaps lane header '{lh_name}'")
            for c_name, c_rect in self._cards:
                if _rects_overlap(lh_rect, c_rect, margin=3.0):
                    issues.append(f"[{self.slug}] card '{c_name}' overlaps lane header '{lh_name}'")

        # 4. Connector segments vs edge_labels (allow ONLY the owner segment passing through the label center)
        for el_name, el_rect, (cx, cy) in self._edge_labels:
            for s_name, p1, p2 in self._segments:
                if _segment_intersects_rect_interior(p1, p2, el_rect, inset=0.5):
                    if not _point_near_segment(cx, cy, p1, p2, tol=2.5):
                        issues.append(f"[{self.slug}] non-owner connector {s_name} cuts across edge_label '{el_name}' {el_rect}")

        # 5. Connector segments vs card interiors & pill interiors (0 punctures allowed!)
        for s_name, p1, p2 in self._segments:
            for c_name, c_rect in self._cards:
                if _segment_intersects_rect_interior(p1, p2, c_rect, inset=0.6):
                    issues.append(f"[{self.slug}] connector {s_name} punctures card '{c_name}' {c_rect}")
            for p_name, p_rect in self._pills:
                if _segment_intersects_rect_interior(p1, p2, p_rect, inset=0.6):
                    issues.append(f"[{self.slug}] connector {s_name} punctures pill '{p_name}' {p_rect}")

        # 6. Card text & title-vs-badge width checks
        for c_title, txt, needed, avail in self._card_text_checks:
            if needed > avail:
                issues.append(f"[{self.slug}] card '{c_title}' text overflow ({needed:.1f}px > {avail:.1f}px): {txt}")

        # 7. Empty <text> check in generated SVG
        svg = self.to_svg()
        empty_texts = re.findall(r"<text\b[^>]*>\s*</text>", svg)
        if empty_texts:
            issues.append(f"[{self.slug}] emitted {len(empty_texts)} empty <text> element(s)")

        return issues

    def to_svg(self) -> str:
        defs, body = [], []
        grad_idx = 0
        arrow_colors = set()
        for op in self.ops:
            if op["op"] in ("line", "polyline") and (op.get("arrowEnd") or op.get("arrowStart")):
                arrow_colors.add(op.get("arrowColor") or op.get("stroke") or "#5B738A")
        for c in sorted(arrow_colors):
            cid = "arr-" + c.lstrip("#")
            defs.append(
                f'<marker id="{cid}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">'
                f'<path d="M 0 1 L 10 5 L 0 9 z" fill="{c}"/></marker>'
            )
        for op in self.ops:
            k = op["op"]
            opacity = op.get("opacity", 1.0)
            if k == "rect":
                x, y, w, h, r = op["x"], op["y"], op["w"], op["h"], op["r"]
                fill_attr = "none"
                if op.get("fill") and op.get("fill2"):
                    grad_idx += 1
                    gid = f"g{grad_idx}"
                    defs.append(
                        f'<linearGradient id="{gid}" x1="0" y1="0" x2="0" y2="1">'
                        f'<stop offset="0%" stop-color="{op["fill"]}"/>'
                        f'<stop offset="100%" stop-color="{op["fill2"]}"/></linearGradient>'
                    )
                    fill_attr = f"url(#{gid})"
                elif op.get("fill"):
                    fill_attr = op["fill"]
                attrs = [f'x="{x:.1f}"', f'y="{y:.1f}"', f'width="{w:.1f}"', f'height="{h:.1f}"', f'rx="{r:.1f}"', f'fill="{fill_attr}"']
                if op.get("stroke"):
                    attrs.append(f'stroke="{op["stroke"]}"')
                    attrs.append(f'stroke-width="{op.get("strokeWidth", 1.5):.2f}"')
                if op.get("dash"):
                    attrs.append('stroke-dasharray="' + ",".join(f"{d:.1f}" for d in op["dash"]) + '"')
                if opacity < 0.999:
                    attrs.append(f'opacity="{opacity:.3f}"')
                body.append(f'<rect {" ".join(attrs)}/>')
            elif k == "line":
                sc = op["stroke"]
                ac = op.get("arrowColor") or sc
                attrs = [
                    f'x1="{op["x1"]:.1f}"', f'y1="{op["y1"]:.1f}"',
                    f'x2="{op["x2"]:.1f}"', f'y2="{op["y2"]:.1f}"',
                    f'stroke="{sc}"', f'stroke-width="{op["strokeWidth"]:.2f}"', 'stroke-linecap="round"',
                ]
                if op.get("dash"):
                    attrs.append('stroke-dasharray="' + ",".join(f"{d:.1f}" for d in op["dash"]) + '"')
                if opacity < 0.999:
                    attrs.append(f'opacity="{opacity:.3f}"')
                if op.get("arrowEnd"): attrs.append(f'marker-end="url(#arr-{ac.lstrip("#")})"')
                if op.get("arrowStart"): attrs.append(f'marker-start="url(#arr-{ac.lstrip("#")})"')
                body.append(f'<line {" ".join(attrs)}/>')
            elif k == "polyline":
                sc = op["stroke"]
                ac = op.get("arrowColor") or sc
                pts = " ".join(f"{p[0]:.1f},{p[1]:.1f}" for p in op["points"])
                attrs = [
                    f'points="{pts}"', 'fill="none"',
                    f'stroke="{sc}"', f'stroke-width="{op["strokeWidth"]:.2f}"',
                    'stroke-linecap="round"', 'stroke-linejoin="round"',
                ]
                if op.get("dash"):
                    attrs.append('stroke-dasharray="' + ",".join(f"{d:.1f}" for d in op["dash"]) + '"')
                if opacity < 0.999:
                    attrs.append(f'opacity="{opacity:.3f}"')
                if op.get("arrowEnd"): attrs.append(f'marker-end="url(#arr-{ac.lstrip("#")})"')
                if op.get("arrowStart"): attrs.append(f'marker-start="url(#arr-{ac.lstrip("#")})"')
                body.append(f'<polyline {" ".join(attrs)}/>')
            elif k == "text":
                txt = op.get("text", "")
                if not txt:
                    continue
                fam, wt = FONT_MAP_SVG.get(op["font"], FONT_MAP_SVG["sans"])
                attrs = [
                    f'x="{op["x"]:.1f}"', f'y="{op["y"]:.1f}"',
                    f'font-family="{fam}"', f'font-size="{op["size"]:.1f}"',
                    f'font-weight="{wt}"', f'fill="{op["color"]}"',
                    f'text-anchor="{op.get("anchor", "start")}"',
                ]
                if op.get("tracking"):
                    attrs.append(f'letter-spacing="{op["tracking"]:.2f}"')
                if opacity < 0.999:
                    attrs.append(f'opacity="{opacity:.3f}"')
                body.append(f'<text {" ".join(attrs)}>{html.escape(txt)}</text>')

        return (
            f'<?xml version="1.0" encoding="UTF-8"?>\n'
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{self.W}" height="{self.H}" viewBox="0 0 {self.W} {self.H}">\n'
            f'<defs>\n' + "\n".join(defs) + '\n</defs>\n'
            + "\n".join(body) + '\n</svg>\n'
        )

    def emit(self, render_bin: Path | None = None, png_dir: Path | None = None):
        SVG_DIR.mkdir(parents=True, exist_ok=True)
        svg_path = SVG_DIR / f"{self.slug}.svg"
        svg_path.write_text(self.to_svg(), encoding="utf-8")

        if render_bin is None:
            print(f"Generated {svg_path.name} (SVG only)")
            return

        PDF_DIR.mkdir(parents=True, exist_ok=True)
        pdf_path = PDF_DIR / f"{self.slug}.pdf"
        spec = {"width": self.W, "height": self.H, "ops": self.ops}
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump(spec, tf)
            spec_path = tf.name
        try:
            cmd = [str(render_bin), "--figure", spec_path, str(pdf_path)]
            if png_dir is not None:
                png_dir.mkdir(parents=True, exist_ok=True)
                cmd.append(str(png_dir / f"{self.slug}.png"))
            subprocess.run(cmd, check=True)
        finally:
            os.unlink(spec_path)
        print(f"Generated {svg_path.name} + {pdf_path.name}")


# ============================================================================
# FIGURE 1: Modular Guard + Shared Logic Architecture & Vault Launch
# ============================================================================
def build_fig01() -> Canvas:
    c = Canvas(
        "fig01-topology-genesis",
        "Figure 1 · CVS-3 System Architecture",
        "How CVS-3 Stays Under 16 KiB: UTxO Guards and Shared Logic",
        "Vault UTxOs carry lightweight locks that delegate heavy accounting to shared global modules published once on Cardano",
        width=1440, height=700,
    )

    # Top Section: UTxO Guards -> Shared Global Logic Modules -> Per-Vault Templates
    c.lane(40, 154, 1360, 290, "SHARED MODULAR ARCHITECTURE (ALL 18 CORE SCRIPTS < 15.5 KB · 16 KiB TX LIMIT)", theme="slate")

    c.card(60, 192, 326, 224, "1. UTxO Guards (6)", [
        "Hold vault state, metadata, requests,",
        "and payout claims directly on-chain.",
        "Verify authentic vault beacons and",
        "delegate to approved logic modules.",
        ("2.1 KB to 13.7 KB", "bold"),
        "(3 thin spend + 3 multi-purpose)",
    ], theme="teal", badge="Locks", title_size=17.0, body_size=13.8)

    c.card(488, 192, 444, 224, "2. Shared Global Logic Modules (8)", [
        "Published once as reference scripts; reused by all vaults.",
        "· Sync: Instant atomic swaps (sync_logic)",
        "· Async: Full-fill batches & pro-rata epochs",
        "· Managed: Strategies & Vault-of-Vaults pricer",
        "· Governance: Admin, timelock upgrades & closure",
        ("Delegation & deregistration permanently disabled", "bold"),
    ], theme="violet", badge="Rulebooks", title_size=16.5, body_size=13.8)

    c.card(1062, 192, 318, 224, "3. Vault Templates (4)", [
        "Compact parameterized scripts",
        "tailored per vault or curator:",
        "· Unique Vault ID mint (2.5 KB)",
        "· CIP-113 share issuance (1.1 KB)",
        "· Pull-oracle committee (2.7 KB)",
        "· Optional curated factory (4.4 KB)",
    ], theme="amber", badge="Identity", title_size=16.0, body_size=13.8)

    # Inter-card gaps: 386..488 (102px) and 932..1062 (130px) -> generous >=10px pill clearance
    c.line(386, 304, 488, 304, stroke="#54358A", stroke_width=2.6, arrow_end=True)
    c.edge_label(437, 274, "Delegates", theme="violet", size=11.5)
    c.line(932, 304, 1062, 304, stroke="#875D11", stroke_width=2.4, dash=[5, 4], arrow_end=True)
    c.edge_label(997, 274, "Mints / Prices", theme="amber", size=11.5)

    # Bottom Section: One-Shot Vault Launch Flow
    c.lane(40, 478, 1360, 192, "ONE-SHOT ATOMIC VAULT GENESIS (NON-CIRCULAR SCRIPT HASHES)", theme="navy")

    c.card(60, 514, 246, 132, "1. One-Shot Seed", [
        "Spend one normal UTxO",
        "to guarantee a globally",
        "unique 28-byte Vault ID.",
    ], theme="slate", title_size=16.5, body_size=14.0)

    c.card(354, 514, 270, 132, "2. Mint Beacons", [
        "Mint 1 Config Beacon,",
        "1 State Beacon, and",
        "1 CIP-68 Metadata NFT.",
    ], theme="amber", title_size=16.5, body_size=14.0)

    c.card(672, 514, 290, 132, "3. Verify Rules", [
        "Configuration guard checks",
        "fee caps, virtual offsets,",
        "and locked token decimals.",
    ], theme="navy", title_size=16.5, body_size=14.0)

    c.card(1010, 514, 370, 132, "4. Live Vault Ready", [
        "Zero shares minted initially (S = 0).",
        "Optional Factory stamps an authentic",
        "curator badge with zero contention.",
    ], theme="teal", badge="Verified", title_size=16.5, body_size=14.0)

    c.line(306, 580, 354, 580, stroke="#364C61", stroke_width=2.4, arrow_end=True)
    c.line(624, 580, 672, 580, stroke="#875D11", stroke_width=2.4, arrow_end=True)
    c.line(962, 580, 1010, 580, stroke="#164878", stroke_width=2.4, arrow_end=True)

    return c


# ============================================================================
# FIGURE 2: Regulated CIP-113 Custody and Dual Escrow
# ============================================================================
def build_fig02() -> Canvas:
    c = Canvas(
        "fig02-cip113-custody",
        "Figure 2 · Regulated Tokens (CIP-113)",
        "Companion Custody and Dual Escrow for Programmable Assets",
        "Keeps vault accounting clean while honoring transfer allowlists, freeze controls, and zero head-of-line blocking",
        width=1440, height=690,
    )

    # Lane 1: 40..404 (w=364), Gap: 404..490 (86px, center 447), Lane 2: 490..944 (w=454), Lane 3: 998..1400 (w=402)
    c.lane(40, 154, 364, 504, "CORE VAULT ACCOUNTING", theme="navy")
    c.card(60, 192, 324, 126, "Vault State & Beacons", [
        "Holds the Vault State record and",
        "tracks exact cash & share balances.",
        "Never locks CIP-113 tokens directly.",
    ], theme="navy", badge="Accounting", title_size=14.8, body_size=13.8)

    c.card(60, 348, 324, 126, "Pending Request Record", [
        "Holds user instructions, deadline,",
        "and min-ADA carry budget.",
        "Paired 1-to-1 with Request Escrow.",
    ], theme="violet", badge="Queue", title_size=16.0, body_size=13.8)

    c.card(60, 504, 324, 126, "Settled Claim Ticket", [
        "Records exact settled payout owed",
        "to the user after batch clearing.",
        "Paired 1-to-1 with Claim Escrow.",
    ], theme="violet", badge="Payout", title_size=16.0, body_size=13.8)

    c.lane(490, 154, 454, 504, "CIP-113 PROGRAMMABLE CUSTODY ZONE", theme="teal")
    c.card(510, 192, 414, 126, "Companion Cash Custody", [
        "Holds regulated underlying cash staked to",
        "the vault's identity. Every state update",
        "proves exact token conservation.",
    ], theme="teal", badge="Vault Cash", title_size=16.0, body_size=13.8)

    c.card(510, 348, 414, 126, "Request Escrow", [
        "Holds regulated deposits or redeemed shares",
        "while queued. Can always be recovered by",
        "the user even if the request fails.",
    ], theme="teal", badge="Escrow", title_size=16.0, body_size=13.8)

    c.card(510, 504, 414, 126, "Claim Escrow", [
        "Isolates settled user payouts until claimed.",
        "If one user's wallet is frozen, other users'",
        "batch settlements continue uninterrupted.",
    ], theme="teal", badge="Isolated", title_size=16.0, body_size=13.8)

    c.lane(998, 154, 402, 504, "USERS & COMPLIANCE POLICIES", theme="amber")
    c.card(1020, 192, 358, 126, "Separate Share Policy", [
        "Regulated shares mint under their own",
        "CIP-113 policy linked to the vault.",
        "Secondary transfers never stall the vault.",
    ], theme="amber", badge="Policy Split", title_size=16.0, body_size=13.8)

    c.card(1020, 348, 358, 126, "User Programmable Wallet", [
        "Must carry a valid user stake credential",
        "and can never alias the vault's own",
        "companion custody address.",
    ], theme="slate", badge="Anti-Alias", title_size=15.0, body_size=13.8)

    c.card(1020, 504, 358, 126, "Issuer Compliance Rules", [
        "Allowlists, KYC gates, and freeze checks",
        "run automatically on every programmable",
        "token spend on Cardano.",
    ], theme="rose", badge="On-Chain", title_size=16.0, body_size=13.8)

    # Edge labels sit cleanly in the 86px inter-lane gap (404..490, center 447)
    c.line(384, 255, 510, 255, stroke="#146654", stroke_width=2.4, arrow_end=True, arrow_start=True)
    c.edge_label(447, 228, "1-to-1", theme="teal", size=11.0)
    c.line(384, 411, 510, 411, stroke="#54358A", stroke_width=2.4, arrow_end=True, arrow_start=True)
    c.edge_label(447, 384, "Paired", theme="violet", size=11.0)
    c.line(384, 567, 510, 567, stroke="#54358A", stroke_width=2.4, arrow_end=True, arrow_start=True)
    c.edge_label(447, 540, "Paired", theme="violet", size=11.0)

    c.line(924, 255, 1020, 255, stroke="#875D11", stroke_width=2.2, dash=[5, 4], arrow_end=True)
    c.line(924, 411, 1020, 411, stroke="#364C61", stroke_width=2.4, arrow_end=True, arrow_start=True)
    c.line(924, 567, 1020, 442, stroke="#146654", stroke_width=2.4, arrow_end=True)
    c.line(1199, 474, 1199, 504, stroke="#8D2B38", stroke_width=2.2, dash=[4, 3], arrow_end=True)

    return c


# ============================================================================
# FIGURE 3: CVS-3 Full-Fill Asynchronous Lifecycle & Guaranteed Recovery
# ============================================================================
def build_fig03() -> Canvas:
    c = Canvas(
        "fig03-tier1-async",
        "Figure 3 · CVS-3 Full-Fill Async Profile",
        "Request, Single-Price Batch Settlement, Delivery, and Recovery",
        "Users submit in parallel with zero contention, clear at one fair price, and always retain an unconditional refund escape",
        width=1440, height=700,
    )

    c.lane(40, 154, 1360, 306, "NORMAL FLOW · PARALLEL SUBMISSION -> FAIR BATCH CLEARING -> PAYOUT", theme="navy")

    c.card(66, 192, 276, 244, "1. Submit Request", [
        "User locks deposit or shares",
        "in an independent Request",
        "UTxO with a deadline.",
        "",
        ("Zero vault contention", "bold"),
        "Hundreds can submit per block.",
    ], theme="slate", badge="Zero Lock", title_size=14.6, body_size=13.8)

    c.card(404, 192, 352, 244, "2. Single-Price Batch", [
        "Settler clears 1 to N requests in",
        "one transaction against Vault State.",
        "· One fixed exchange rate (no order MEV)",
        "· Deposits net against redemptions",
        "· Fees accrue once per batch",
        ("Valid strictly before deadline (< d)", "bold"),
    ], theme="violet", badge="Single Price", title_size=16.0, body_size=13.8)

    c.card(836, 190, 536, 112, "Option A · Direct Delivery", [
        "Sends shares or cash straight to the user's wallet inside the",
        "settlement transaction with unique anti-double-satisfaction tagging.",
    ], theme="teal", badge="1 Hop", title_size=16.0, body_size=13.8)

    c.card(836, 322, 256, 114, "Option B · Claim", [
        "Insulated payout ticket",
        "immune to any future",
        "vault pause or loss.",
    ], theme="navy", badge="Insulated", title_size=14.6, body_size=13.6)

    c.card(1136, 322, 236, 114, "Batch Delivery", [
        "Any relayer delivers up to",
        "32 claims (16–20 CIP-68)",
        "across vaults in one tx.",
    ], theme="teal", badge="32 / tx", title_size=15.0, body_size=13.6)

    c.line(342, 314, 404, 314, stroke="#54358A", stroke_width=2.6, arrow_end=True)
    c.polyline([(756, 246), (836, 246)], stroke="#146654", stroke_width=2.4, arrow_end=True)
    c.polyline([(756, 380), (836, 380)], stroke="#164878", stroke_width=2.4, arrow_end=True)
    c.line(1092, 380, 1136, 380, stroke="#146654", stroke_width=2.4, arrow_end=True)

    # Bottom Escape Lane: right-align rose header pill cleanly above Card 3 so recovery connectors (x=196..728) never intersect it!
    c.lane(
        40, 514, 1360, 158,
        "UNCONDITIONAL USER RECOVERY (NEVER READS VAULT STATE, CONFIG, OR BODY)",
        theme="rose", dashed=True, label_align="right",
    )

    c.card(66, 548, 420, 102, "Cancel Anytime (User)", [
        "The request controller cancels before settlement;",
        "100% of funds return to the immutable refund address.",
    ], theme="rose", badge="Owner", title_size=15.8, body_size=13.8)

    c.card(518, 548, 420, 102, "Expiry Refund (Anyone)", [
        "Once the deadline passes, anyone can trigger a full",
        "refund, even if the vault is paused or body is corrupt.",
    ], theme="rose", badge="Permissionless", title_size=15.8, body_size=13.8)

    c.card(970, 548, 402, 102, "Zero Overlap at Deadline", [
        "Settlement runs strictly before deadline (< d);",
        "expiry refund runs at or after deadline (>= d).",
    ], theme="slate", badge="Clean Cut", title_size=15.8, body_size=13.8)

    # Horizontal recovery bus runs cleanly in the corridor y=486 (between top lane bottom y=460 and rose lane top y=514)
    c.polyline([(204, 436), (204, 486), (276, 486), (276, 548)], stroke="#8D2B38", stroke_width=2.2, dash=[6, 4], arrow_end=True)
    c.polyline([(276, 486), (728, 486), (728, 548)], stroke="#8D2B38", stroke_width=2.2, dash=[6, 4], arrow_end=True)

    return c


# ============================================================================
# FIGURE 4: CVS-3 Pro-Rata Epoch Async & Fair Partial-Fill Splitting
# ============================================================================
def build_fig04() -> Canvas:
    c = Canvas(
        "fig04-tier2-epochs",
        "Figure 4 · CVS-3 Pro-Rata Epoch Async",
        "Pro-Rata Epoch Cycle and Sybil-Proof Partial-Fill Splitting",
        "Gives illiquid strategies time to raise cash and distributes liquidity fairly without letting small orders starve large holders",
        width=1440, height=710,
    )

    c.lane(40, 154, 1360, 294, "FOUR-STAGE EPOCH CYCLE (WITH ANTI-DEADLOCK TIMEOUTS)", theme="violet")

    # Card X ranges: [60..288], gap 86, [374..602], gap 96, [698..932], gap 114, [1046..1380]
    c.card(60, 208, 228, 118, "1. Open", [
        "Normal operation.",
        "Users queue deposits",
        "and redemptions freely.",
    ], theme="teal", title_size=16.5, body_size=13.8)

    c.card(374, 208, 228, 118, "2. Sealed", [
        "Commit queued totals.",
        "Instant swaps pause",
        "until epoch completes.",
    ], theme="navy", title_size=16.5, body_size=13.8)

    c.card(698, 208, 234, 118, "3. Realizing", [
        "Optional step: manager",
        "unwinds positions to",
        "raise redemption cash.",
    ], theme="amber", badge="Optional", title_size=16.5, body_size=13.8)

    c.card(1046, 208, 334, 118, "4. Ready (Draining)", [
        "Exchange rate & fill ratio locked.",
        "Cash covers fees + all redemptions.",
        "Settlers drain queued requests.",
    ], theme="violet", title_size=16.5, body_size=13.8)

    c.line(288, 267, 374, 267, stroke="#164878", stroke_width=2.4, arrow_end=True)
    c.edge_label(331, 240, "Seal", theme="navy", size=11.5)
    c.line(602, 267, 698, 267, stroke="#875D11", stroke_width=2.4, arrow_end=True)
    c.edge_label(650, 240, "Realize", theme="amber", size=11.5)
    c.line(932, 267, 1046, 267, stroke="#54358A", stroke_width=2.4, arrow_end=True)
    c.edge_label(989, 240, "Lock Rate", theme="violet", size=11.5)

    # Direct shortcut over top (Card 2 center 488 -> Card 4 center 1213, y=182 cleanly below lane header y=166)
    c.polyline([(488, 208), (488, 182), (1213, 182), (1213, 208)], stroke="#54358A", stroke_width=2.0, dash=[5, 4], arrow_end=True)
    c.edge_label(850, 182, "Liquid vaults skip straight from Sealed to Ready", theme="violet", size=11.8)

    # Complete loop along bottom
    c.polyline([(1213, 326), (1213, 420), (144, 420), (144, 326)], stroke="#146654", stroke_width=2.4, arrow_end=True)
    c.edge_label(678, 420, "Complete Epoch (once drained, or after timeout so an epoch can never stall)", theme="teal", size=11.8)

    # Abort escape from Sealed (x=392) & Realizing (x=838) -> Open (x=218); pill centered cleanly between drops!
    c.polyline([(838, 326), (838, 374), (218, 374), (218, 326)], stroke="#8D2B38", stroke_width=2.0, dash=[5, 4], arrow_end=True)
    c.line(392, 326, 392, 374, stroke="#8D2B38", stroke_width=2.0, dash=[5, 4])
    c.edge_label(615, 374, "Abort Epoch (authorized, or permissionless on insolvency / expiry)", theme="rose", size=11.0)

    # Bottom half: Concrete Partial-Fill Example
    c.lane(40, 476, 1360, 204, "CONCRETE EXAMPLE · 60% PRO-RATA FILL (1.00 SHARE DUST FLOOR)", theme="slate")

    c.card(60, 512, 324, 144, "Queued Redemption", [
        ("Alice redeems 10.00 shares", "bold"),
        "Deposits always fill 100%.",
        "Redemptions fill proportionally",
        "based on available exit cash.",
    ], theme="navy", badge="Input", title_size=16.0, body_size=13.8)

    c.card(446, 512, 364, 144, "Pro-Rata Split Rule", [
        "1. Calculate 60% of 10.00 = 6.00 shares.",
        "2. Remainder (4.00) >= 1.00 dust floor.",
        "3. Tiny remainders floor DOWN:",
        ("   splitting orders never wins extra cash.", "bold"),
    ], theme="violet", badge="Sybil-Proof", title_size=16.0, body_size=13.8)

    c.card(872, 504, 508, 70, "Output 1 · Payout (6.00 shares)", [
        "Paid at locked epoch rate (plus CIP-113 claim escrow if regulated).",
    ], theme="teal", badge="60% Filled", title_size=15.5, body_size=13.6)

    c.card(872, 592, 508, 70, "Output 2 · Rollover (4.00 shares)", [
        "Rolls to epoch_id + 1 with original refund header & scaled floor.",
    ], theme="amber", badge="40% Rolled", title_size=15.5, body_size=13.6)

    c.line(384, 584, 446, 584, stroke="#54358A", stroke_width=2.4, arrow_end=True)
    c.line(810, 560, 872, 539, stroke="#146654", stroke_width=2.4, arrow_end=True)
    c.line(810, 608, 872, 627, stroke="#875D11", stroke_width=2.4, arrow_end=True)

    return c


# ============================================================================
# FIGURE 5: CVS-3 Managed Custody, Strategy Nonce & Guardrails
# ============================================================================
def build_fig05() -> Canvas:
    c = Canvas(
        "fig05-managed-custody",
        "Figure 5 · CVS-3 Managed Profile",
        "Managed Strategy Custody, Strategy Nonce, and On-Chain Guardrails",
        "Curators deploy capital into allowlisted DeFi protocols while nonce invalidation and circuit breakers protect shareholders",
        width=1440, height=700,
    )

    # Left lane: 40..404 (w=364), Center lane: 446..818 (w=372), Gap: 818..914 (96px, center 866), Right lane: 914..1400 (w=486)
    c.lane(40, 154, 364, 514, "USER PRICING (NONCE UNCHANGED)", theme="teal")
    c.card(60, 192, 324, 134, "Concurrent User Flows", [
        "Unlimited deposits, redemptions,",
        "and NAV checkpoints share one",
        "fresh external valuation until",
        "it expires.",
    ], theme="teal", badge="nonce + 0", title_size=15.0, body_size=13.8)

    c.card(60, 354, 324, 134, "NAV Circuit Breaker", [
        "Compares live share price to a",
        "stored anchor. Abnormal jumps",
        "block swaps & allow permissionless",
        "Impaired downgrade.",
    ], theme="rose", badge="Safety Gate", title_size=15.8, body_size=13.8)

    c.card(60, 516, 324, 128, "Live Valuation Check", [
        "Verifies Valuation v1 freshness",
        "and fails closed if any feed is",
        "missing or stale.",
    ], theme="violet", badge="Fail-Closed", title_size=15.8, body_size=13.8)

    c.lane(446, 154, 372, 514, "MANAGED VAULT CORE", theme="navy")
    c.card(466, 192, 332, 182, "Vault State Accounting", [
        "Tracks two distinct numbers:",
        ("· On-Vault Cash", "bold"),
        "  Immediately available for exits.",
        ("· Signed Net Equity", "bold"),
        "  Cash + deployed - liabilities",
        "  (detects insolvency explicitly).",
    ], theme="navy", badge="Dual Track", title_size=14.8, body_size=13.6)

    c.card(466, 404, 332, 130, "Five Curator Actions", [
        "Allocate, Unwind, Harvest, Rebalance,",
        "and Checkpoint NAV.",
        "Allocations & unwinds are strictly",
        "book-neutral (no fake profit knob).",
    ], theme="violet", badge="Allowlisted", title_size=15.8, body_size=13.5)

    c.card(466, 556, 332, 88, "Permissionless Safety", [
        "Anyone can unwind overdue slots",
        "or trip Impaired / Insolvent checks.",
    ], theme="rose", badge="Liveness", title_size=15.2, body_size=13.5)

    c.lane(914, 154, 486, 514, "EXTERNAL CUSTODY (NONCE + 1 ON MOVES)", theme="amber")
    c.card(934, 192, 446, 114, "Two-Way Adapter Security", [
        "Vault allowlists approved adapter scripts; each",
        "adapter pins managed_logic hash at compile time.",
    ], theme="slate", badge="2-Way Bind", title_size=15.8, body_size=13.8)

    c.card(934, 334, 446, 140, "Receipt Custody (Fungible)", [
        "Lending or LP receipts (e.g., Liqwid V2 qTokens)",
        "sit directly on the vault UTxO and are conserved",
        "automatically on every non-strategy transaction.",
    ], theme="amber", badge="Liqwid V2", title_size=15.8, body_size=13.8)

    c.card(934, 502, 446, 142, "Position-Slot Custody", [
        "Async orders (e.g., SundaeSwap V4) live in",
        "Slot-Beacon-authenticated external UTxOs",
        "with a deadline for permissionless unwind.",
    ], theme="teal", badge="SundaeSwap V4", title_size=15.8, body_size=13.8)

    # Left -> Center connectors
    c.line(384, 258, 466, 258, stroke="#146654", stroke_width=2.4, arrow_end=True)
    c.line(384, 420, 466, 452, stroke="#8D2B38", stroke_width=2.2, dash=[5, 4], arrow_end=True)
    c.line(384, 578, 466, 504, stroke="#54358A", stroke_width=2.4, arrow_end=True)

    # Clean vertical double-headed arrow touching Card 4 bottom (y=374) and Card 5 top (y=404) with zero puncture
    c.line(632, 374, 632, 404, stroke="#164878", stroke_width=2.4, arrow_end=True, arrow_start=True)

    # Center -> Right connectors with "nonce + 1" pills centered cleanly in the 96px inter-lane gap (818..914, cx=866)
    c.line(798, 444, 934, 412, stroke="#875D11", stroke_width=2.4, arrow_end=True)
    c.edge_label(866, 428, "nonce + 1", theme="amber", size=10.5)
    c.line(798, 496, 934, 550, stroke="#146654", stroke_width=2.4, arrow_end=True)
    c.edge_label(866, 523, "nonce + 1", theme="teal", size=10.5)
    c.line(798, 600, 934, 600, stroke="#8D2B38", stroke_width=2.0, dash=[5, 4], arrow_end=True)

    return c


# ============================================================================
# FIGURE 6: Unified Valuation v1 & Single-Transaction Vault-of-Vaults
# ============================================================================
def build_fig06() -> Canvas:
    c = Canvas(
        "fig06-valuation-vov",
        "Figure 6 · CVS-3 Valuation v1 & Vault-of-Vaults",
        "Three Pricing Modes and Single-Transaction Vault-of-Vaults",
        "Pluggable on-chain or oracle-signed pricing with zero child vault contention when composing funds of funds",
        width=1440, height=700,
    )

    c.lane(40, 154, 1360, 238, "THREE PLUGGABLE VALUATION MODES -> ONE UNIFIED ENVELOPE", theme="violet")

    c.card(62, 190, 304, 174, "Mode 1 · On-Chain", [
        "Reads live Cardano pool or",
        "lending market UTxOs.",
        ("Zero off-chain trust.", "bold"),
        "Used by Liqwid, SundaeSwap,",
        "and Vault-of-Vaults.",
    ], theme="teal", badge="Deterministic", title_size=15.5, body_size=13.6)

    c.card(392, 190, 304, 174, "Mode 2 · Pull Oracle", [
        "M-of-N Ed25519 committee",
        "signs external equity.",
        ("Bound to network & nonce.", "bold"),
        "Ideal for off-chain treasuries",
        "and multi-venue strategies.",
    ], theme="amber", badge="Signed", title_size=15.5, body_size=13.6)

    c.card(722, 190, 304, 174, "Mode 3 · Epoch NAV", [
        "Extends Mode 2 by binding",
        "the signature to the active",
        ("pro-rata epoch & sequence.", "bold"),
        "Locks fair pro-rata prices",
        "for illiquid redemptions.",
    ], theme="navy", badge="Epoch", title_size=15.5, body_size=13.6)

    c.card(1074, 190, 304, 174, "Valuation Envelope", [
        "Single-pass verification.",
        "Skips opaque proof bytes.",
        "Strict dual freshness checks.",
        ("Never substitutes 0 on", "bold"),
        ("missing or stale feeds.", "bold"),
    ], theme="violet", badge="Fail-Closed", title_size=15.5, body_size=13.6)

    c.line(1026, 277, 1074, 277, stroke="#54358A", stroke_width=2.4, arrow_end=True)
    c.polyline([(214, 364), (214, 378), (1226, 378), (1226, 364)], stroke="#54358A", stroke_width=1.8, dash=[4, 3], arrow_end=True)
    c.line(544, 364, 544, 378, stroke="#54358A", stroke_width=1.8, dash=[4, 3])

    c.lane(40, 424, 1360, 244, "SINGLE-TRANSACTION VAULT-OF-VAULTS (ZERO ORACLE COMMITTEE · ZERO CHILD CONTENTION)", theme="teal")

    c.card(62, 460, 294, 86, "Child Vault A", [
        "Direct custody vault read strictly",
        "as a read-only reference input.",
    ], theme="slate", badge="Read-Only", title_size=15.5, body_size=13.6)

    c.card(62, 562, 294, 86, "Child Vault B", [
        "Managed child vault (supports",
        "2 to 3 nested levels in 1 tx).",
    ], theme="slate", badge="Read-Only", title_size=15.5, body_size=13.6)

    c.card(464, 460, 452, 188, "On-Chain Vault-of-Vaults Pricer", [
        "Computes exact child redemption value across all states:",
        "· Healthy / Impaired: accrues child fees + exit fee",
        "· Closing: applies automatic 0% exit-fee waiver",
        "· Insolvent: oracle-free pro-rata cash share",
        ("Intersects nested validity windows automatically.", "bold"),
    ], theme="teal", badge="No Oracle", title_size=16.0, body_size=13.8)

    c.card(1024, 460, 354, 188, "Parent CVS-3 Vault", [
        "Holds child shares as receipt tokens",
        "and prices deposits or checkpoints in",
        "a single Conway transaction.",
        "",
        ("Measured: 22.3% to 25.0% of 14M mem", "bold"),
    ], theme="navy", badge="1-Tx Atomic", title_size=16.0, body_size=13.8)

    # Generous 108px gaps (356..464, cx=410 and 916..1024, cx=970)
    c.line(356, 503, 464, 528, stroke="#146654", stroke_width=2.2, dash=[5, 4], arrow_end=True)
    c.line(356, 605, 464, 580, stroke="#146654", stroke_width=2.2, dash=[5, 4], arrow_end=True)
    c.edge_label(410, 554, "Ref Only", theme="teal", size=11.2)
    c.line(916, 554, 1024, 554, stroke="#164878", stroke_width=2.6, arrow_end=True)
    c.edge_label(970, 524, "Live NAV", theme="navy", size=11.2)

    return c


# ============================================================================
# FIGURE 7: Governance, Emergencies, and Safe Wind-Down
# ============================================================================
def build_fig07() -> Canvas:
    c = Canvas(
        "fig07-health-governance",
        "Figure 7 · Governance & Risk Controls",
        "Vault Health States, Bounded Pauses, and Safe Wind-Down",
        "Emergency controls isolate anomalies quickly while preventing indefinite freezes or unannounced rule changes",
        width=1440, height=706,
    )

    c.lane(40, 154, 1360, 312, "FOUR-STATE HEALTH LIFECYCLE & AUTO-EXPIRING PAUSES", theme="slate")

    # 4 cards: [58..310], gap 174 (fits "CB / Admin or Manager" cleanly), [484..748], gap 72, [820..1076], gap 72, [1148..1382]
    c.card(58, 214, 252, 130, "Healthy", [
        "All configured paths open.",
        "Temporary pauses auto-expire",
        "without needing an admin tx.",
    ], theme="teal", badge="Normal", title_size=16.5, body_size=13.5)

    c.card(484, 214, 264, 130, "Impaired", [
        "Blocks new deposits & allocs.",
        "Unwinds open; exits CB-gated.",
        "Recovery proves equity > 0.",
    ], theme="amber", badge="Exit-Only", title_size=16.5, body_size=13.5)

    c.card(820, 214, 256, 130, "Insolvent", [
        "Triggered ONLY by NAV check.",
        "Fees zero out; oracle-free",
        "pro-rata cash wipeout opens.",
    ], theme="rose", badge="Wipeout", title_size=16.5, body_size=13.5)

    c.card(1148, 214, 234, 130, "Closing", [
        "Irreversible wind-down.",
        "Mandatory request buffer.",
        "Exit fees drop to 0%.",
    ], theme="navy", badge="Terminal", title_size=16.5, body_size=13.5)

    # Healthy <-> Impaired (gap 310..484 = 174px, center 397)
    c.line(310, 262, 484, 262, stroke="#875D11", stroke_width=2.2, arrow_end=True)
    c.edge_label(397, 236, "CB / Admin or Manager", theme="amber", size=10.8)
    c.line(484, 302, 310, 302, stroke="#146654", stroke_width=2.2, arrow_end=True)
    c.edge_label(397, 328, "Restore", theme="teal", size=11.0)
    c.line(748, 279, 820, 279, stroke="#8D2B38", stroke_width=2.2, arrow_end=True)
    c.line(1076, 279, 1148, 279, stroke="#164878", stroke_width=2.2, arrow_end=True)

    # Top arc: Healthy -> Insolvent at y=186 (cleanly 8px below lane header bottom y=166 and 16px above cards y=214)
    c.polyline([(184, 214), (184, 186), (948, 186), (948, 214)], stroke="#8D2B38", stroke_width=2.0, dash=[5, 4], arrow_end=True)
    c.edge_label(592, 186, "Permissionless NAV checkpoint when equity <= 0 (admins cannot force insolvency)", theme="rose", size=11.2)

    # Bottom arcs:
    # 1. Closing bus at y=440: Healthy (x=136) -> Closing (x=1265), plus Impaired drop at x=712 (clear of BOTH pills!)
    c.polyline([(136, 344), (136, 440), (1265, 440), (1265, 344)], stroke="#164878", stroke_width=2.0, dash=[5, 4], arrow_end=True)
    c.line(712, 344, 712, 440, stroke="#164878", stroke_width=1.8, dash=[5, 4])
    c.edge_label(988, 440, "Admin initiates irreversible wind-down (Closing) from any active state", theme="navy", size=11.5)

    # 2. Recapitalize bus at y=390: Insolvent (x=948) -> Healthy (x=226), pill centered at cx=460 (ends well left of x=712!)
    c.polyline([(948, 344), (948, 390), (226, 390), (226, 344)], stroke="#146654", stroke_width=2.2, arrow_end=True)
    c.edge_label(460, 390, "Recapitalize with fresh cash -> Admin restores to Healthy", theme="teal", size=11.5)

    # Bottom half: Timelocked Upgrades & Full Reclamation
    c.lane(40, 498, 1360, 180, "TIMELOCKED UPGRADES & CLEAN TERMINAL CLOSURE", theme="navy")

    c.card(60, 532, 366, 122, "1. Public Proposal & Timelock", [
        "Admin posts proposed config changes on-chain.",
        "Mandatory delay gives shareholders time to",
        "review or exit before new rules activate.",
    ], theme="navy", badge="Notice", title_size=15.8, body_size=13.6)

    c.card(490, 532, 420, 122, "2. 12 Locked Trust Anchors", [
        "Upgrades can adjust fees, pauses, or adapters,",
        "but NEVER vault ID, genesis seed, underlying,",
        "share profile, virtual offsets, or core guards.",
    ], theme="violet", badge="Immutable", title_size=15.8, body_size=13.6)

    c.card(974, 532, 404, 122, "3. Clean Terminal Closure", [
        "Once supply is zero and all positions close:",
        "burns all beacons and returns 100% of",
        "locked min-ADA and stake deposits.",
    ], theme="rose", badge="100% Reclaim", title_size=15.8, body_size=13.6)

    c.line(426, 593, 490, 593, stroke="#54358A", stroke_width=2.4, arrow_end=True)
    c.line(910, 593, 974, 593, stroke="#8D2B38", stroke_width=2.2, dash=[5, 4], arrow_end=True)

    return c


# ============================================================================
# FIGURE 8: Off-Chain Stack and Pre-Signing Verification Shield
# ============================================================================
def build_fig08() -> Canvas:
    c = Canvas(
        "fig08-offchain-architecture",
        "Figure 8 · Off-Chain Ecosystem & Wallet Safety",
        "Zero-Trust Indexing, Autonomous Keepers, and Pre-Signing Shield",
        "Treats web APIs and transaction builders as untrusted by inspecting raw Conway CBOR bytes before any key signs",
        width=1440, height=690,
    )

    # Lanes: Left [40..386], Gap1 [386..456] (70px, cx=421), Center [456..868], Gap2 [868..954] (86px, cx=911), Right [954..1400]
    c.lane(40, 154, 346, 504, "UNTRUSTED READ LAYER", theme="slate")
    c.card(58, 192, 310, 102, "Cardano ChainSync", [
        "Streams live blocks and",
        "chain reorganizations.",
    ], theme="slate", badge="Ogmios v6", title_size=15.5, body_size=13.8)

    c.card(58, 322, 310, 176, "Rollback-Safe Indexer", [
        "Standard OpenAPI 3.1 API:",
        "· Instant O(1) share discovery",
        "· 6-field snapshot (409 on drift)",
        "· 2,160-block rollback undo log",
        "· Invalidates NAV on UTxO spends",
    ], theme="navy", badge="OpenAPI 3.1", title_size=14.2, body_size=13.2)

    c.card(58, 524, 310, 108, "Signed NAV Ingestion", [
        "Authenticated internal endpoint",
        "verifying oracle envelopes and",
        "external UTxO dependencies.",
    ], theme="amber", badge="Auth", title_size=15.5, body_size=13.4)

    c.line(213, 294, 213, 322, stroke="#364C61", stroke_width=2.2, arrow_end=True)
    c.line(213, 524, 213, 498, stroke="#875D11", stroke_width=2.2, arrow_end=True)

    c.lane(456, 154, 412, 274, "AUTONOMOUS KEEPER (6 WORKERS)", theme="violet")
    workers = [
        ("Batch Settler", "Full-fill & epochs"),
        ("Claim Relayer", "Up to 32 claims/tx"),
        ("Expiry Recovery", "Expired & escrows"),
        ("Oracle Publisher", "Mode 2/3 NAV"),
        ("Fee & Safety Bot", "Fees & CB trips"),
        ("Epoch Driver", "4-stage lifecycle"),
    ]
    for idx, (wname, wdesc) in enumerate(workers):
        col = idx % 2
        row = idx // 2
        wx = 474 + col * 194
        wy = 190 + row * 74
        c.rect(wx, wy, 182, 62, fill="#FAF8FE", stroke="#937BBE", stroke_width=1.2, r=8)
        c.text(wx + 12, wy + 26, wname, font="sans-bold", size=13.8, color="#54358A")
        c.text(wx + 12, wy + 47, wdesc, font="sans", size=12.4, color=MUTED)

    c.lane(456, 458, 412, 200, "WALLET / THIRD-PARTY dAPP", theme="teal")
    c.card(474, 492, 376, 142, "Client SDK & Tx Builders", [
        "Cross-checks every API quote with local",
        "128-bit math and assembles unsigned",
        "transactions, passing raw CBOR bytes",
        "straight to the pre-signing verifier.",
    ], theme="teal", badge="Browser / Edge", title_size=15.5, body_size=13.4)

    c.lane(954, 154, 446, 504, "MANDATORY PRE-SIGNING SECURITY SHIELD", theme="rose", dashed=True)
    c.card(974, 192, 406, 232, "13-Check Conway CBOR Verifier", [
        "Decodes ONLY raw transaction bytes (never",
        "trusts builder summaries). Automatically blocks:",
        "· Hidden governance votes or donations",
        "· Stake hijacks or unsafe collateral drains",
        "· Unexpected mints, signers, or ref scripts",
        "· Misaligned batch, managed, oracle, or",
        "  epoch redeemers",
    ], theme="rose", badge="Zero-Trust", title_size=15.5, body_size=13.4)

    c.card(974, 452, 406, 100, "Wallet / Keeper Signer", [
        "Signs only after all 13 checks pass; verifies",
        "post-signing witness binding to the tx hash.",
    ], theme="navy", badge="Ed25519", title_size=15.5, body_size=13.4)

    c.pill(1021, 582, 312, 52, "Submit to Cardano Network", theme="teal", size=15.0)

    # Left <-> Center connectors (NAV pill sits cleanly in 70px gap 386..456 at cx=421, y=438 clear of diagonal arrows)
    c.line(368, 376, 456, 292, stroke="#164878", stroke_width=2.2, arrow_end=True)
    c.line(368, 434, 456, 548, stroke="#146654", stroke_width=2.2, arrow_end=True)
    c.polyline([(456, 394), (421, 394), (421, 578), (368, 578)], stroke="#875D11", stroke_width=1.8, dash=[5, 4], arrow_end=True)
    c.edge_label(421, 438, "NAV", theme="amber", size=10.5)

    # Center -> Right connectors (raw tx pill sits cleanly in 86px gap 868..954 at cx=911 on the Wallet->Verifier line)
    c.line(868, 290, 974, 290, stroke="#8D2B38", stroke_width=2.4, arrow_end=True)
    c.line(868, 560, 974, 360, stroke="#8D2B38", stroke_width=2.4, arrow_end=True)
    c.edge_label(911, 479, "raw tx", theme="rose", size=10.8)

    c.line(1177, 424, 1177, 452, stroke="#164878", stroke_width=2.4, arrow_end=True)
    c.line(1177, 552, 1177, 582, stroke="#146654", stroke_width=2.4, arrow_end=True)

    return c


def main():
    parser = argparse.ArgumentParser(description="Generate CVS-3 Whitepaper vector figures")
    parser.add_argument("png_dir", nargs="?", type=Path, default=None, help="Optional directory for 1x PNG previews")
    parser.add_argument("--svg-only", action="store_true", help="Emit SVGs and run geometry validation without compiling Swift PDF renderer")
    args = parser.parse_args()

    builders = [
        build_fig01, build_fig02, build_fig03, build_fig04,
        build_fig05, build_fig06, build_fig07, build_fig08,
    ]
    canvases = [fn() for fn in builders]

    # Validate geometry on every figure BEFORE emitting files
    all_issues: list[str] = []
    for canvas in canvases:
        all_issues.extend(canvas.validate_geometry())
    if all_issues:
        for msg in all_issues:
            print("GEOMETRY ERROR:", msg, file=sys.stderr)
        raise SystemExit(f"Geometry validation failed with {len(all_issues)} issue(s).")
    print(f"Geometry validation PASSED across all {len(canvases)} figures (0 overlaps, 0 punctures, 0 overflows, 0 empty <text>).")

    if args.svg_only:
        for canvas in canvases:
            canvas.emit(render_bin=None, png_dir=None)
        print(f"Done: {len(canvases)} vector SVG figures emitted.")
        return

    with tempfile.TemporaryDirectory(prefix="cvs-fig-render-") as tmp:
        render_bin = compile_renderer(Path(tmp))
        for canvas in canvases:
            canvas.emit(render_bin=render_bin, png_dir=args.png_dir)
    print(f"Done: {len(canvases)} vector SVG + PDF figures emitted.")


if __name__ == "__main__":
    main()
