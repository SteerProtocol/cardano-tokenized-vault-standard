#!/usr/bin/env python3
"""
Generate all 8 human-readable publication vector figures (SVG + pure vector PDF)
for the Cardano Vault Standard (CVS-1, CVS-2, and CVS-3) technical whitepaper.
Zero third-party Python dependencies required.
"""

from __future__ import annotations
import html
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SVG_DIR = ROOT / "figures" / "svg"
PDF_DIR = ROOT / "figures" / "pdf"
RENDER_SWIFT = ROOT / "tools" / "render_pdf.swift"
RENDER_BIN = Path("/tmp/cvs_render_pdf")
SWIFT_CACHE = Path("/tmp/swift-cache")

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


def ensure_renderer() -> Path:
    if RENDER_BIN.exists() and RENDER_BIN.stat().st_mtime >= RENDER_SWIFT.stat().st_mtime:
        return RENDER_BIN
    SWIFT_CACHE.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            "swiftc", "-O",
            "-module-cache-path", str(SWIFT_CACHE),
            str(RENDER_SWIFT),
            "-o", str(RENDER_BIN),
        ],
        check=True,
    )
    return RENDER_BIN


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


class Canvas:
    def __init__(self, slug: str, eyebrow: str, title: str, subtitle: str = "", width: int = 1440, height: int = 720):
        self.slug = slug
        self.W = width
        self.H = height
        self.ops: list[dict] = []
        self.rect(0, 0, width, height, fill="#FFFFFF")
        self.rect(10, 10, width - 20, height - 20, fill="#FFFFFF", stroke="#DCE5EE", stroke_width=1.2, r=12)
        self.text(44, 46, eyebrow.upper(), font="sans-bold", size=14, color=MUTED, tracking=1.6)
        self.text(44, 84, title, font="serif-bold", size=30, color=INK)
        if subtitle:
            self.text(44, 110, subtitle, font="sans", size=16.0, color=MUTED)
            self.line(44, 126, width - 44, 126, stroke=RULE, stroke_width=1.2)
        else:
            self.line(44, 102, width - 44, 102, stroke=RULE, stroke_width=1.2)

    def rect(self, x, y, w, h, fill=None, fill2=None, stroke=None, stroke_width=1.5, r=8, dash=None, shadow=False, opacity=1.0):
        op = {"op": "rect", "x": float(x), "y": float(y), "w": float(w), "h": float(h), "r": float(r), "opacity": float(opacity)}
        if fill: op["fill"] = fill
        if fill2: op["fill2"] = fill2
        if stroke: op["stroke"] = stroke; op["strokeWidth"] = float(stroke_width)
        if dash: op["dash"] = [float(d) for d in dash]
        if shadow: op["shadow"] = True
        self.ops.append(op)

    def line(self, x1, y1, x2, y2, stroke="#5B738A", stroke_width=2.2, dash=None, arrow_end=False, arrow_start=False, arrow_color=None):
        op = {
            "op": "line", "x1": float(x1), "y1": float(y1), "x2": float(x2), "y2": float(y2),
            "stroke": stroke, "strokeWidth": float(stroke_width),
        }
        if dash: op["dash"] = [float(d) for d in dash]
        if arrow_end: op["arrowEnd"] = True
        if arrow_start: op["arrowStart"] = True
        if arrow_color: op["arrowColor"] = arrow_color
        self.ops.append(op)

    def polyline(self, pts, stroke="#5B738A", stroke_width=2.2, dash=None, arrow_end=False, arrow_start=False, arrow_color=None):
        op = {
            "op": "polyline", "points": [[float(p[0]), float(p[1])] for p in pts],
            "stroke": stroke, "strokeWidth": float(stroke_width),
        }
        if dash: op["dash"] = [float(d) for d in dash]
        if arrow_end: op["arrowEnd"] = True
        if arrow_start: op["arrowStart"] = True
        if arrow_color: op["arrowColor"] = arrow_color
        self.ops.append(op)

    def text(self, x, y, s, font="sans", size=16, color=INK, anchor="start", tracking=0.0):
        op = {"op": "text", "x": float(x), "y": float(y), "text": s, "font": font, "size": float(size), "color": color, "anchor": anchor}
        if tracking: op["tracking"] = float(tracking)
        self.ops.append(op)

    def lane(self, x, y, w, h, label, theme="slate", dashed=False):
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
        self.rect(x + 14, y - 12, pw, 24, fill=badge_bg, stroke=border, stroke_width=1.0, r=12)
        self.text(x + 14 + pw / 2, y + 4.5, label, font="sans-bold", size=12.0, color=ink, anchor="middle", tracking=0.5)

    def card(self, x, y, w, h, title, lines=None, theme="navy", badge=None, title_size=18.0, body_size=14.8):
        bg1, bg2, border, ink, badge_bg = PALETTE[theme]
        self.rect(x, y, w, h, fill=bg1, fill2=bg2, stroke=border, stroke_width=1.6, r=10, shadow=True)
        self.rect(x, y, 5.5, h, fill=ink, r=2.5)
        self.text(x + 18, y + 30, title, font="sans-bold", size=title_size, color=ink)
        if badge:
            bw = max(62, est_width(badge, 12.0, "sans-bold") + 22)
            bx = x + w - bw - 12
            self.rect(bx, y + 11, bw, 22, fill=badge_bg, stroke=border, stroke_width=0.9, r=11)
            self.text(bx + bw / 2, y + 26.0, badge, font="sans-bold", size=12.0, color=ink, anchor="middle")
        if lines:
            cy = y + 56
            step = body_size * 1.48
            for item in lines:
                if isinstance(item, tuple):
                    txt, style = item
                else:
                    txt, style = item, "sans"
                fnt = "sans-bold" if style == "bold" else ("mono" if style == "mono" else "sans")
                clr = ink if style == "bold" else "#2B4256"
                sz = body_size - 0.8 if style == "mono" else body_size
                self.text(x + 18, cy, txt, font=fnt, size=sz, color=clr)
                cy += step

    def edge_label(self, cx, cy, label, theme="slate", size=12.5):
        _, _, border, ink, _ = PALETTE[theme]
        w = est_width(label, size, "sans-bold") + 26
        h = 24
        self.rect(cx - w / 2, cy - h / 2, w, h, fill="#FFFFFF", stroke=border, stroke_width=1.1, r=12)
        self.text(cx, cy + 4.5, label, font="sans-bold", size=size, color=ink, anchor="middle")

    def pill(self, x, y, w, h, label, theme="navy", size=15.0):
        bg1, bg2, border, ink, _ = PALETTE[theme]
        self.rect(x, y, w, h, fill=bg1, fill2=bg2, stroke=border, stroke_width=1.5, r=h / 2, shadow=True)
        self.text(x + w / 2, y + h / 2 + size * 0.35, label, font="sans-bold", size=size, color=ink, anchor="middle")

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
                if op.get("arrowEnd"): attrs.append(f'marker-end="url(#arr-{ac.lstrip("#")})"')
                if op.get("arrowStart"): attrs.append(f'marker-start="url(#arr-{ac.lstrip("#")})"')
                body.append(f'<polyline {" ".join(attrs)}/>')
            elif k == "text":
                fam, wt = FONT_MAP_SVG.get(op["font"], FONT_MAP_SVG["sans"])
                attrs = [
                    f'x="{op["x"]:.1f}"', f'y="{op["y"]:.1f}"',
                    f'font-family="{fam}"', f'font-size="{op["size"]:.1f}"',
                    f'font-weight="{wt}"', f'fill="{op["color"]}"',
                    f'text-anchor="{op.get("anchor", "start")}"',
                ]
                if op.get("tracking"):
                    attrs.append(f'letter-spacing="{op["tracking"]:.2f}"')
                body.append(f'<text {" ".join(attrs)}>{html.escape(op["text"])}</text>')

        return (
            f'<?xml version="1.0" encoding="UTF-8"?>\n'
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{self.W}" height="{self.H}" viewBox="0 0 {self.W} {self.H}">\n'
            f'<defs>\n' + "\n".join(defs) + '\n</defs>\n'
            + "\n".join(body) + '\n</svg>\n'
        )

    def emit(self, png_dir: Path | None = None):
        SVG_DIR.mkdir(parents=True, exist_ok=True)
        PDF_DIR.mkdir(parents=True, exist_ok=True)
        svg_path = SVG_DIR / f"{self.slug}.svg"
        pdf_path = PDF_DIR / f"{self.slug}.pdf"
        svg_path.write_text(self.to_svg(), encoding="utf-8")

        spec = {"width": self.W, "height": self.H, "ops": self.ops}
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tf:
            json.dump(spec, tf)
            spec_path = tf.name
        try:
            cmd = [str(ensure_renderer()), "--figure", spec_path, str(pdf_path)]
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
        "Figure 1 · System Architecture",
        "How CVS Breaks the 16 KB Limit: Thin Guards and Shared Logic",
        "Vault UTxOs carry lightweight locks that delegate heavy accounting to shared global rulebooks published once on Cardano",
        width=1440, height=700,
    )

    # Top Section: Thin Guards -> Shared Global Rulebooks -> Per-Vault Mint
    c.lane(40, 154, 1360, 290, "SHARED MODULAR ARCHITECTURE (ALL 18 CORE SCRIPTS BELOW 15.5 KB)", theme="slate")

    c.card(66, 192, 330, 224, "1. Thin UTxO Guards (6)", [
        "Hold vault funds, metadata, requests,",
        "and payout claims directly on-chain.",
        "Check only authentic vault beacons",
        "and delegate to approved logic.",
        ("Tiny size: 2.1 KB to 13.7 KB", "bold"),
    ], theme="teal", badge="Locks", title_size=17.5, body_size=14.5)

    c.card(480, 192, 470, 224, "2. Shared Global Logic Modules (8)", [
        "Published once as reference scripts; reused by every vault.",
        "· CVS-1: Instant sync swaps",
        "· CVS-2: Tier-1 batches & Tier-2 pro-rata epochs",
        "· CVS-3: Managed strategies & Vault-of-Vaults pricer",
        "· Governance: Admin controls, timelock upgrades & closure",
        ("Protected from tampering: delegation & deregistration disabled", "bold"),
    ], theme="violet", badge="Rulebooks", title_size=17.5, body_size=14.2)

    c.card(1034, 192, 340, 224, "3. Per-Vault Templates (4)", [
        "Tiny parameterized scripts tailored",
        "to each vault or curator:",
        "· Unique Vault ID mint (2.5 KB)",
        "· CIP-113 share issuance (1.1 KB)",
        "· Pull-oracle committee (2.7 KB)",
        "· Optional curated factory (4.4 KB)",
    ], theme="amber", badge="Identity", title_size=17.5, body_size=14.2)

    c.line(396, 304, 480, 304, stroke="#54358A", stroke_width=2.6, arrow_end=True)
    c.edge_label(438, 276, "Delegates", theme="violet", size=12.0)
    c.line(950, 304, 1034, 304, stroke="#875D11", stroke_width=2.4, dash=[5, 4], arrow_end=True)
    c.edge_label(992, 276, "Mints / Prices", theme="amber", size=11.5)

    # Bottom Section: One-Shot Vault Launch Flow
    c.lane(40, 478, 1360, 192, "HOW A NEW VAULT LAUNCHES IN ONE ATOMIC TRANSACTION (ZERO CIRCULAR HASHES)", theme="navy")

    c.card(66, 514, 240, 132, "1. One-Shot Seed", [
        "Spend one normal UTxO",
        "to guarantee a globally",
        "unique 28-byte Vault ID.",
    ], theme="slate", title_size=16.5, body_size=14.2)

    c.card(354, 514, 270, 132, "2. Mint Beacons", [
        "Mint 1 Config Beacon,",
        "1 State Beacon, and",
        "1 CIP-68 Metadata NFT.",
    ], theme="amber", title_size=16.5, body_size=14.2)

    c.card(672, 514, 290, 132, "3. Verify Rules", [
        "Configuration guard checks",
        "fee caps, virtual offsets,",
        "and locked token decimals.",
    ], theme="navy", title_size=16.5, body_size=14.2)

    c.card(1010, 514, 364, 132, "4. Live Vault Ready", [
        "Zero shares minted initially (S = 0).",
        "Optional Factory stamps an authentic",
        "curator badge with zero contention.",
    ], theme="teal", badge="Verified", title_size=16.5, body_size=14.2)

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

    c.lane(40, 154, 380, 504, "CORE VAULT ACCOUNTING", theme="navy")
    c.card(66, 192, 328, 126, "Vault State & Beacons", [
        "Holds the Vault State record and",
        "tracks exact cash & share balances.",
        "Never locks CIP-113 tokens directly.",
    ], theme="navy", badge="Accounting", title_size=16.5, body_size=14.2)

    c.card(66, 348, 328, 126, "Pending Request Record", [
        "Holds user instructions, deadline,",
        "and min-ADA carry budget.",
        "Paired 1-to-1 with Request Escrow.",
    ], theme="violet", badge="Queue", title_size=16.5, body_size=14.2)

    c.card(66, 504, 328, 126, "Settled Claim Ticket", [
        "Records exact settled payout owed",
        "to the user after batch clearing.",
        "Paired 1-to-1 with Claim Escrow.",
    ], theme="violet", badge="Payout", title_size=16.5, body_size=14.2)

    c.lane(474, 154, 470, 504, "CIP-113 PROGRAMMABLE CUSTODY ZONE", theme="teal")
    c.card(500, 192, 418, 126, "Companion Cash Custody", [
        "Holds regulated underlying cash staked to",
        "the vault's identity. Every state update",
        "proves exact token conservation.",
    ], theme="teal", badge="Vault Cash", title_size=16.5, body_size=14.2)

    c.card(500, 348, 418, 126, "Request Escrow", [
        "Holds regulated deposits or redeemed shares",
        "while queued. Can always be recovered by",
        "the user even if the request fails.",
    ], theme="teal", badge="Escrow", title_size=16.5, body_size=14.2)

    c.card(500, 504, 418, 126, "Claim Escrow", [
        "Isolates settled user payouts until claimed.",
        "If one user's wallet is frozen, other users'",
        "batch settlements continue uninterrupted.",
    ], theme="teal", badge="Isolated", title_size=16.5, body_size=14.2)

    c.lane(998, 154, 402, 504, "USERS & COMPLIANCE POLICIES", theme="amber")
    c.card(1024, 192, 350, 126, "Separate Share Policy", [
        "Regulated shares mint under their own",
        "CIP-113 policy linked to the vault.",
        "Secondary transfers never stall the vault.",
    ], theme="amber", badge="Policy Split", title_size=16.5, body_size=14.2)

    c.card(1024, 348, 350, 126, "User Programmable Wallet", [
        "Must carry a valid user stake credential",
        "and can never alias the vault's own",
        "companion custody address.",
    ], theme="slate", badge="Anti-Alias", title_size=16.5, body_size=14.2)

    c.card(1024, 504, 350, 126, "Issuer Compliance Rules", [
        "Allowlists, KYC gates, and freeze checks",
        "run automatically on every programmable",
        "token spend on Cardano.",
    ], theme="rose", badge="On-Chain", title_size=16.5, body_size=14.2)

    c.line(394, 255, 500, 255, stroke="#146654", stroke_width=2.4, arrow_end=True, arrow_start=True)
    c.edge_label(447, 228, "1-to-1", theme="teal", size=11.5)
    c.line(394, 411, 500, 411, stroke="#54358A", stroke_width=2.4, arrow_end=True, arrow_start=True)
    c.edge_label(447, 384, "Paired", theme="violet", size=11.5)
    c.line(394, 567, 500, 567, stroke="#54358A", stroke_width=2.4, arrow_end=True, arrow_start=True)
    c.edge_label(447, 540, "Paired", theme="violet", size=11.5)

    c.line(918, 255, 1024, 255, stroke="#875D11", stroke_width=2.2, dash=[5, 4], arrow_end=True)
    c.line(918, 411, 1024, 411, stroke="#364C61", stroke_width=2.4, arrow_end=True, arrow_start=True)
    c.line(918, 567, 1024, 442, stroke="#146654", stroke_width=2.4, arrow_end=True)
    c.line(1199, 474, 1199, 504, stroke="#8D2B38", stroke_width=2.2, dash=[4, 3], arrow_end=True)

    return c


# ============================================================================
# FIGURE 3: CVS-2 Tier-1 Asynchronous Lifecycle & Guaranteed Recovery
# ============================================================================
def build_fig03() -> Canvas:
    c = Canvas(
        "fig03-tier1-async",
        "Figure 3 · CVS-2 Asynchronous Queues",
        "Request, Single-Price Batch Settlement, Delivery, and Recovery",
        "Users submit in parallel with zero contention, clear at one fair price, and always retain an unconditional refund escape",
        width=1440, height=700,
    )

    c.lane(40, 154, 1360, 326, "NORMAL FLOW · PARALLEL SUBMISSION -> FAIR BATCH CLEARING -> PAYOUT", theme="navy")

    c.card(66, 196, 260, 246, "1. Submit Request", [
        "User locks deposit or shares",
        "in an independent Request",
        "UTxO with a deadline.",
        "",
        ("Zero vault contention", "bold"),
        "Hundreds can submit per block.",
    ], theme="slate", badge="0 ExUnits", title_size=16.5, body_size=14.2)

    c.card(396, 196, 355, 246, "2. Single-Price Batch", [
        "Settler clears 1 to N requests in",
        "one transaction against Vault State.",
        "· One fixed exchange rate (zero MEV)",
        "· Deposits net against redemptions",
        "· Fees accrue once per batch",
        ("Valid strictly before deadline", "bold"),
    ], theme="violet", badge="Zero MEV", title_size=16.5, body_size=14.2)

    c.card(836, 192, 536, 112, "Option A · Direct Delivery", [
        "Sends shares or cash straight to the user's wallet inside the",
        "settlement transaction with unique anti-double-spend tagging.",
    ], theme="teal", badge="1 Hop", title_size=16.5, body_size=14.2)

    c.card(836, 326, 248, 120, "Option B · Claim", [
        "Insulated payout ticket",
        "immune to any future",
        "vault pause or loss.",
    ], theme="navy", badge="Insulated", title_size=15.5, body_size=14.0)

    c.card(1134, 326, 238, 120, "Batch Delivery", [
        "Any relayer delivers up to",
        "32 claims across vaults in",
        "one transaction.",
    ], theme="teal", badge="32 / tx", title_size=15.5, body_size=14.0)

    c.line(326, 318, 396, 318, stroke="#54358A", stroke_width=2.6, arrow_end=True)
    c.polyline([(751, 250), (836, 250)], stroke="#146654", stroke_width=2.4, arrow_end=True)
    c.polyline([(751, 386), (836, 386)], stroke="#164878", stroke_width=2.4, arrow_end=True)
    c.line(1084, 386, 1134, 386, stroke="#146654", stroke_width=2.4, arrow_end=True)

    # Bottom Escape Lane
    c.lane(40, 512, 1360, 158, "UNCONDITIONAL USER RECOVERY (NEVER READS VAULT STATE, CONFIG, OR REQUEST PAYLOAD)", theme="rose", dashed=True)

    c.card(66, 546, 420, 102, "Cancel Anytime (User)", [
        "The request controller cancels before settlement;",
        "100% of funds return to the immutable refund address.",
    ], theme="rose", badge="Owner", title_size=16.0, body_size=14.0)

    c.card(518, 546, 420, 102, "Expiry Refund (Anyone)", [
        "Once the deadline passes, anyone can trigger a full",
        "refund, even if the vault is paused or body is corrupt.",
    ], theme="rose", badge="Permissionless", title_size=16.0, body_size=14.0)

    c.card(970, 546, 402, 102, "Zero Overlap at Deadline", [
        "Settlement runs strictly before deadline (< d);",
        "expiry refund runs at or after deadline (>= d).",
    ], theme="slate", badge="Clean Cut", title_size=16.0, body_size=14.0)

    c.polyline([(196, 442), (196, 526), (276, 526), (276, 546)], stroke="#8D2B38", stroke_width=2.2, dash=[6, 4], arrow_end=True)
    c.polyline([(196, 526), (728, 526), (728, 546)], stroke="#8D2B38", stroke_width=2.2, dash=[6, 4], arrow_end=True)

    return c


# ============================================================================
# FIGURE 4: Tier-2 Pro-Rata Epochs and Fair Partial-Fill Splitting
# ============================================================================
def build_fig04() -> Canvas:
    c = Canvas(
        "fig04-tier2-epochs",
        "Figure 4 · CVS-2 Pro-Rata Epochs",
        "Pro-Rata Epoch Cycle and Sybil-Proof Partial-Fill Splitting",
        "Gives illiquid strategies time to raise cash and distributes liquidity fairly without letting small orders starve large holders",
        width=1440, height=710,
    )

    c.lane(40, 154, 1360, 294, "FOUR-STAGE EPOCH CYCLE (WITH ANTI-DEADLOCK TIMEOUTS)", theme="violet")

    c.card(68, 206, 250, 118, "1. Open", [
        "Normal operation.",
        "Users queue deposits",
        "and redemptions freely.",
    ], theme="teal", title_size=17.0, body_size=14.2)

    c.card(396, 206, 250, 118, "2. Sealed", [
        "Commit queued totals.",
        "Instant swaps pause",
        "until epoch completes.",
    ], theme="navy", title_size=17.0, body_size=14.2)

    c.card(724, 206, 250, 118, "3. Realizing", [
        "Optional step: manager",
        "unwinds positions to",
        "raise redemption cash.",
    ], theme="amber", badge="Optional", title_size=17.0, body_size=14.2)

    c.card(1052, 206, 320, 118, "4. Ready (Draining)", [
        "Exchange rate & fill ratio locked.",
        "Cash covers fees + all redemptions.",
        "Settlers drain queued requests.",
    ], theme="violet", title_size=17.0, body_size=14.2)

    c.line(318, 265, 396, 265, stroke="#164878", stroke_width=2.4, arrow_end=True)
    c.edge_label(357, 240, "Seal", theme="navy", size=12.0)
    c.line(646, 265, 724, 265, stroke="#875D11", stroke_width=2.4, arrow_end=True)
    c.edge_label(685, 240, "Realize", theme="amber", size=11.5)
    c.line(974, 265, 1052, 265, stroke="#54358A", stroke_width=2.4, arrow_end=True)
    c.edge_label(1013, 240, "Lock Rate", theme="violet", size=11.5)

    # Direct shortcut over top
    c.polyline([(521, 206), (521, 178), (1212, 178), (1212, 206)], stroke="#54358A", stroke_width=2.0, dash=[5, 4], arrow_end=True)
    c.edge_label(866, 178, "Liquid vaults skip straight from Sealed to Ready", theme="violet", size=12.0)

    # Complete loop along bottom
    c.polyline([(1212, 324), (1212, 418), (150, 418), (150, 324)], stroke="#146654", stroke_width=2.4, arrow_end=True)
    c.edge_label(681, 418, "Complete Epoch (once drained, or after timeout so an epoch can never stall)", theme="teal", size=12.0)

    # Abort escape from Sealed / Realizing
    c.polyline([(521, 324), (521, 372), (235, 372), (235, 324)], stroke="#8D2B38", stroke_width=2.0, dash=[5, 4], arrow_end=True)
    c.polyline([(849, 324), (849, 372), (521, 372)], stroke="#8D2B38", stroke_width=2.0, dash=[5, 4])
    c.edge_label(542, 372, "Abort Epoch (authorized, or permissionless on insolvency / expiry)", theme="rose", size=11.8)

    # Bottom half: Concrete Partial-Fill Example
    c.lane(40, 476, 1360, 204, "CONCRETE EXAMPLE · 60% PRO-RATA FILL (1.00 SHARE DUST FLOOR)", theme="slate")

    c.card(68, 514, 340, 140, "Queued Redemption", [
        ("Alice redeems 10.00 shares", "bold"),
        "Deposits always fill 100%.",
        "Redemptions fill proportionally",
        "based on available exit cash.",
    ], theme="navy", badge="Input", title_size=16.5, body_size=14.2)

    c.card(482, 514, 370, 140, "Pro-Rata Split Rule", [
        "1. Calculate 60% of 10.00 = 6.00 shares.",
        "2. Remainder (4.00) >= 1.00 dust floor.",
        "3. Tiny remainders floor DOWN:",
        ("   splitting orders never wins extra cash.", "bold"),
    ], theme="violet", badge="Sybil-Proof", title_size=16.5, body_size=14.2)

    c.card(926, 506, 446, 68, "Output 1 · Immediate Payout (6.00 shares)", [
        "Paid at locked epoch rate (plus CIP-113 escrow if applicable).",
    ], theme="teal", badge="60% Filled", title_size=15.5, body_size=13.8)

    c.card(926, 592, 446, 68, "Output 2 · Auto Rollover (4.00 shares)", [
        "Continues to next epoch with original refund & slippage rules.",
    ], theme="amber", badge="40% Rolled", title_size=15.5, body_size=13.8)

    c.line(408, 584, 482, 584, stroke="#54358A", stroke_width=2.4, arrow_end=True)
    c.line(852, 560, 926, 540, stroke="#146654", stroke_width=2.4, arrow_end=True)
    c.line(852, 608, 926, 626, stroke="#875D11", stroke_width=2.4, arrow_end=True)

    return c


# ============================================================================
# FIGURE 5: CVS-3 Managed Custody, Strategy Nonce & Guardrails
# ============================================================================
def build_fig05() -> Canvas:
    c = Canvas(
        "fig05-managed-custody",
        "Figure 5 · CVS-3 Managed Vaults",
        "Managed Strategy Custody, Strategy Nonce, and On-Chain Guardrails",
        "Curators deploy capital into allowlisted DeFi protocols while nonce invalidation and circuit breakers protect shareholders",
        width=1440, height=700,
    )

    c.lane(40, 154, 355, 512, "USER PRICING (NONCE UNCHANGED)", theme="teal")
    c.card(66, 192, 303, 134, "Concurrent User Flows", [
        "Unlimited deposits, redemptions,",
        "and NAV checkpoints share one",
        "fresh external valuation until",
        "it expires.",
    ], theme="teal", badge="nonce + 0", title_size=16.5, body_size=14.2)

    c.card(66, 354, 303, 134, "NAV Circuit Breaker", [
        "Compares live share price to a",
        "stored anchor. Abnormal jumps",
        "block deposits and trip the",
        "vault into exit-only Impaired.",
    ], theme="rose", badge="Safety Gate", title_size=16.5, body_size=14.2)

    c.card(66, 516, 303, 124, "Live Valuation Check", [
        "Verifies Valuation v1 freshness",
        "and fails closed if any feed is",
        "missing or stale.",
    ], theme="violet", badge="Fail-Closed", title_size=16.5, body_size=14.2)

    c.lane(432, 154, 396, 512, "MANAGED VAULT CORE", theme="navy")
    c.card(458, 192, 344, 184, "Vault State Accounting", [
        "Tracks two distinct numbers:",
        ("· On-Vault Cash", "bold"),
        "  Immediately available for exits.",
        ("· Signed Net Equity", "bold"),
        "  Cash + deployed - liabilities",
        "  (detects insolvency explicitly).",
    ], theme="navy", badge="Dual Track", title_size=16.5, body_size=14.0)

    c.card(458, 398, 344, 134, "Five Curator Actions", [
        "Allocate, Unwind, Harvest, Rebalance,",
        "and Checkpoint NAV.",
        "Allocations & unwinds are strictly",
        "book-neutral (no fake profit knob).",
    ], theme="violet", badge="Allowlisted", title_size=16.5, body_size=13.8)

    c.card(458, 552, 344, 88, "Permissionless Safety", [
        "Anyone can unwind overdue positions",
        "or trip Impaired / Insolvent checks.",
    ], theme="rose", badge="Liveness", title_size=15.5, body_size=13.8)

    c.lane(866, 154, 534, 512, "EXTERNAL CUSTODY (NONCE + 1 ON MOVES)", theme="amber")
    c.card(892, 192, 482, 114, "Two-Way Adapter Security", [
        "Vault allowlists approved adapter scripts; each adapter",
        "pins the core managed logic hash at compile time.",
    ], theme="slate", badge="2-Way Bind", title_size=16.5, body_size=14.0)

    c.card(892, 334, 482, 140, "Tier-1 · Fungible Receipt Tokens", [
        "Lending or LP receipts (e.g., Liqwid V2 qTokens) sit",
        "directly on the vault UTxO and are conserved",
        "automatically on every non-strategy transaction.",
    ], theme="amber", badge="Liqwid V2", title_size=16.5, body_size=14.0)

    c.card(892, 502, 482, 138, "Tier-2 · External Position Slots", [
        "Asynchronous orders (e.g., SundaeSwap V4) live in",
        "beacon-NFT-authenticated external UTxOs with a",
        "deadline for permissionless recovery.",
    ], theme="teal", badge="SundaeSwap V4", title_size=16.5, body_size=14.0)

    c.line(369, 258, 458, 258, stroke="#146654", stroke_width=2.4, arrow_end=True)
    c.line(369, 420, 458, 452, stroke="#8D2B38", stroke_width=2.2, dash=[5, 4], arrow_end=True)
    c.line(369, 578, 458, 505, stroke="#54358A", stroke_width=2.4, arrow_end=True)
    c.line(630, 376, 630, 404, stroke="#164878", stroke_width=2.4, arrow_end=True, arrow_start=True)

    c.line(802, 450, 892, 405, stroke="#875D11", stroke_width=2.4, arrow_end=True)
    c.edge_label(847, 404, "nonce + 1", theme="amber", size=11.0)
    c.line(802, 498, 892, 558, stroke="#146654", stroke_width=2.4, arrow_end=True)
    c.edge_label(847, 548, "nonce + 1", theme="teal", size=11.0)
    c.line(802, 602, 892, 602, stroke="#8D2B38", stroke_width=2.0, dash=[5, 4], arrow_end=True)

    return c


# ============================================================================
# FIGURE 6: Unified Valuation v1 & Single-Transaction Vault-of-Vaults
# ============================================================================
def build_fig06() -> Canvas:
    c = Canvas(
        "fig06-valuation-vov",
        "Figure 6 · Unified Valuation v1",
        "Three Pricing Modes and Single-Transaction Vault-of-Vaults",
        "Pluggable on-chain or oracle-signed pricing with zero child vault contention when composing funds of funds",
        width=1440, height=700,
    )

    c.lane(40, 154, 1360, 236, "THREE PLUGGABLE VALUATION MODES -> ONE UNIFIED ENVELOPE", theme="violet")

    c.card(66, 190, 310, 174, "Mode 1 · On-Chain", [
        "Reads live Cardano pool or",
        "lending market UTxOs.",
        ("Zero off-chain trust.", "bold"),
        "Used by Liqwid, SundaeSwap,",
        "and Vault-of-Vaults.",
    ], theme="teal", badge="Deterministic", title_size=16.0, body_size=13.8)

    c.card(398, 190, 310, 174, "Mode 2 · Pull Oracle", [
        "M-of-N Ed25519 committee",
        "signs external equity.",
        ("Bound to network & nonce.", "bold"),
        "Ideal for off-chain treasuries",
        "and multi-venue strategies.",
    ], theme="amber", badge="Signed", title_size=16.0, body_size=13.8)

    c.card(730, 190, 310, 174, "Mode 3 · Epoch NAV", [
        "Extends Mode 2 by binding",
        "the signature to the active",
        ("Tier-2 epoch & sequence.", "bold"),
        "Locks fair pro-rata prices",
        "for illiquid redemptions.",
    ], theme="navy", badge="Epoch", title_size=16.0, body_size=13.8)

    c.card(1090, 190, 284, 174, "Valuation Envelope", [
        "Single-pass verification.",
        "Skips opaque proof bytes.",
        "Strict dual freshness checks.",
        ("Never substitutes 0 on", "bold"),
        ("missing or stale feeds.", "bold"),
    ], theme="violet", badge="Fail-Closed", title_size=16.0, body_size=13.8)

    c.line(1040, 277, 1090, 277, stroke="#54358A", stroke_width=2.4, arrow_end=True)
    c.polyline([(221, 364), (221, 378), (1232, 378), (1232, 364)], stroke="#54358A", stroke_width=1.8, dash=[4, 3], arrow_end=True)
    c.line(553, 364, 553, 378, stroke="#54358A", stroke_width=1.8, dash=[4, 3])

    c.lane(40, 422, 1360, 246, "SINGLE-TRANSACTION VAULT-OF-VAULTS (ZERO ORACLE COMMITTEE · ZERO CHILD CONTENTION)", theme="teal")

    c.card(66, 458, 310, 86, "Child Vault A", [
        "Direct custody vault read strictly",
        "as a read-only reference input.",
    ], theme="slate", badge="Read-Only", title_size=16.0, body_size=13.8)

    c.card(66, 560, 310, 86, "Child Vault B", [
        "Managed child vault (supports",
        "2 to 3 nested levels in 1 tx).",
    ], theme="slate", badge="Read-Only", title_size=16.0, body_size=13.8)

    c.card(466, 458, 466, 188, "On-Chain Vault-of-Vaults Pricer", [
        "Computes exact child redemption value across all states:",
        "· Healthy / Impaired: accrues child fees + exit fee",
        "· Closing: applies automatic 0% exit-fee waiver",
        "· Insolvent: oracle-free pro-rata cash share",
        ("Intersects nested validity windows automatically.", "bold"),
    ], theme="teal", badge="No Oracle", title_size=16.5, body_size=14.0)

    c.card(1018, 458, 356, 188, "Parent Vault (1 Atomic Tx)", [
        "Holds child shares as Tier-1 receipts",
        "and prices deposits or checkpoints in",
        "a single Conway transaction.",
        "",
        ("Measured: 22% to 25% of 14M mem", "bold"),
    ], theme="navy", badge="1-Tx Atomic", title_size=16.5, body_size=14.0)

    c.line(376, 501, 466, 526, stroke="#146654", stroke_width=2.2, dash=[5, 4], arrow_end=True)
    c.line(376, 603, 466, 578, stroke="#146654", stroke_width=2.2, dash=[5, 4], arrow_end=True)
    c.edge_label(421, 552, "Ref Only", theme="teal", size=11.5)
    c.line(932, 552, 1018, 552, stroke="#164878", stroke_width=2.6, arrow_end=True)
    c.edge_label(975, 524, "Live NAV", theme="navy", size=11.5)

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
        width=1440, height=700,
    )

    c.lane(40, 154, 1360, 304, "FOUR-STATE HEALTH LIFECYCLE & AUTO-EXPIRING PAUSES", theme="slate")

    c.card(66, 206, 268, 130, "Healthy", [
        "All configured operations open.",
        "Temporary pauses auto-expire",
        "without needing an admin tx.",
    ], theme="teal", badge="Normal", title_size=17.0, body_size=14.0)

    c.card(426, 206, 276, 130, "Impaired", [
        "Blocks new deposits & allocations.",
        "Keeps exits & unwinds open.",
        "Recovery proves positive equity.",
    ], theme="amber", badge="Exit-Only", title_size=17.0, body_size=14.0)

    c.card(794, 206, 268, 130, "Insolvent", [
        "Triggered ONLY by NAV check.",
        "Fees zero out; oracle-free",
        "pro-rata cash wipeout opens.",
    ], theme="rose", badge="Wipeout", title_size=17.0, body_size=14.0)

    c.card(1140, 206, 234, 130, "Closing", [
        "Irreversible wind-down.",
        "Mandatory request buffer.",
        "Exit fees drop to 0%.",
    ], theme="navy", badge="Terminal", title_size=17.0, body_size=14.0)

    c.line(334, 254, 426, 254, stroke="#875D11", stroke_width=2.2, arrow_end=True)
    c.edge_label(380, 228, "CB / Admin", theme="amber", size=11.2)
    c.line(426, 294, 334, 294, stroke="#146654", stroke_width=2.2, arrow_end=True)
    c.edge_label(380, 320, "Restore", theme="teal", size=11.2)
    c.line(702, 270, 794, 270, stroke="#8D2B38", stroke_width=2.2, arrow_end=True)
    c.line(1062, 270, 1140, 270, stroke="#164878", stroke_width=2.2, arrow_end=True)

    # Top arc: Healthy -> Insolvent
    c.polyline([(200, 206), (200, 178), (928, 178), (928, 206)], stroke="#8D2B38", stroke_width=2.0, dash=[5, 4], arrow_end=True)
    c.edge_label(564, 178, "Permissionless NAV checkpoint when equity <= 0 (admins cannot force insolvency)", theme="rose", size=11.5)

    # Bottom arcs: Closing first, then Recapitalize pill cleanly above it
    c.polyline([(142, 336), (142, 434), (1257, 434), (1257, 336)], stroke="#164878", stroke_width=2.0, dash=[5, 4], arrow_end=True)
    c.line(680, 336, 680, 434, stroke="#164878", stroke_width=1.8, dash=[5, 4])
    c.edge_label(700, 434, "Admin initiates irreversible wind-down (Closing) from any active state", theme="navy", size=11.8)

    c.polyline([(928, 336), (928, 386), (200, 386), (200, 336)], stroke="#146654", stroke_width=2.2, arrow_end=True)
    c.edge_label(500, 386, "Recapitalize with fresh cash -> Admin restores directly to Healthy", theme="teal", size=11.8)

    # Bottom half: Timelocked Upgrades & Full Reclamation
    c.lane(40, 488, 1360, 182, "TIMELOCKED UPGRADES & CLEAN TERMINAL CLOSURE", theme="navy")

    c.card(66, 524, 360, 122, "1. Public Proposal & Timelock", [
        "Admin posts proposed config changes on-chain.",
        "Mandatory delay gives shareholders time to",
        "review or exit before new rules activate.",
    ], theme="navy", badge="Notice", title_size=16.0, body_size=13.8)

    c.card(490, 524, 420, 122, "2. 12 Permanently Locked Anchors", [
        "Upgrades can adjust fees, pauses, or adapters,",
        "but NEVER underlying asset, share rules, virtual",
        "offsets, vault ID, or core security guards.",
    ], theme="violet", badge="Immutable", title_size=16.0, body_size=13.8)

    c.card(974, 524, 398, 122, "3. Clean Terminal Closure", [
        "Once supply is zero and all positions close:",
        "burns all beacons and returns 100% of",
        "locked min-ADA and stake deposits.",
    ], theme="rose", badge="100% Reclaim", title_size=16.0, body_size=13.8)

    c.line(426, 585, 490, 585, stroke="#54358A", stroke_width=2.4, arrow_end=True)
    c.line(910, 585, 974, 585, stroke="#8D2B38", stroke_width=2.2, dash=[5, 4], arrow_end=True)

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

    c.lane(40, 154, 356, 504, "UNTRUSTED READ LAYER", theme="slate")
    c.card(66, 192, 304, 102, "Cardano ChainSync", [
        "Streams live blocks and",
        "chain reorganizations.",
    ], theme="slate", badge="Ogmios v6", title_size=16.0, body_size=14.0)

    c.card(66, 322, 304, 176, "Rollback-Safe Indexer", [
        "Standard OpenAPI 3.1 API:",
        "· Instant O(1) share discovery",
        "· 6-field state basis (409 on drift)",
        "· 2,160-block rollback undo log",
        "· Invalidates NAV on UTxO spends",
    ], theme="navy", badge="OpenAPI 3.1", title_size=16.0, body_size=13.6)

    c.card(66, 524, 304, 108, "Signed NAV Ingestion", [
        "Authenticated internal endpoint",
        "verifying oracle envelopes and",
        "external UTxO dependencies.",
    ], theme="amber", badge="Auth", title_size=16.0, body_size=13.6)

    c.line(218, 294, 218, 322, stroke="#364C61", stroke_width=2.2, arrow_end=True)
    c.line(218, 524, 218, 498, stroke="#875D11", stroke_width=2.2, arrow_end=True)

    c.lane(440, 154, 444, 274, "AUTONOMOUS KEEPER (6 WORKERS)", theme="violet")
    workers = [
        ("Batch Settler", "Tier-1 & Tier-2"),
        ("Claim Relayer", "Up to 32 claims/tx"),
        ("Expiry Recovery", "Expired & escrows"),
        ("Oracle Publisher", "Mode 2/3 NAV"),
        ("Fee & Safety Bot", "Fees & CB trips"),
        ("Epoch Driver", "4-stage lifecycle"),
    ]
    for idx, (wname, wdesc) in enumerate(workers):
        col = idx % 2
        row = idx // 2
        wx = 462 + col * 206
        wy = 190 + row * 74
        c.rect(wx, wy, 194, 62, fill="#FAF8FE", stroke="#937BBE", stroke_width=1.2, r=8)
        c.text(wx + 12, wy + 26, wname, font="sans-bold", size=14.0, color="#54358A")
        c.text(wx + 12, wy + 47, wdesc, font="sans", size=12.8, color=MUTED)

    c.lane(440, 458, 444, 200, "WALLET / THIRD-PARTY dAPP", theme="teal")
    c.card(464, 492, 396, 142, "Client SDK & Tx Builders", [
        "Cross-checks every API quote with local",
        "128-bit math and assembles unsigned",
        "transactions, passing raw CBOR bytes",
        "straight to the pre-signing verifier.",
    ], theme="teal", badge="Browser / Edge", title_size=16.0, body_size=13.8)

    c.lane(932, 154, 468, 504, "MANDATORY PRE-SIGNING SECURITY SHIELD", theme="rose", dashed=True)
    c.card(958, 192, 416, 232, "13-Check Conway CBOR Verifier", [
        "Decodes ONLY raw transaction bytes (never",
        "trusts builder summaries). Automatically blocks:",
        "· Hidden governance votes or donations",
        "· Stake hijacks or unsafe collateral drains",
        "· Unexpected mints, signers, or ref scripts",
        "· Misaligned batch, managed, oracle, or",
        "  epoch redeemers",
    ], theme="rose", badge="Zero-Trust", title_size=16.5, body_size=13.8)

    c.card(958, 452, 416, 100, "Wallet / Keeper Signer", [
        "Signs only after all 13 checks pass; verifies",
        "post-signing witness binding to the tx hash.",
    ], theme="navy", badge="Ed25519", title_size=16.0, body_size=13.8)

    c.pill(1010, 582, 312, 52, "Submit to Cardano Network", theme="teal", size=15.0)

    c.line(370, 376, 440, 292, stroke="#164878", stroke_width=2.2, arrow_end=True)
    c.line(370, 434, 440, 548, stroke="#146654", stroke_width=2.2, arrow_end=True)
    c.polyline([(440, 394), (414, 394), (414, 578), (370, 578)], stroke="#875D11", stroke_width=1.8, dash=[5, 4], arrow_end=True)
    c.edge_label(414, 488, "NAV", theme="amber", size=10.8)

    c.line(884, 290, 958, 290, stroke="#8D2B38", stroke_width=2.4, arrow_end=True)
    c.line(884, 560, 958, 360, stroke="#8D2B38", stroke_width=2.4, arrow_end=True)
    c.edge_label(912, 445, "raw tx", theme="rose", size=11.0)

    c.line(1166, 424, 1166, 452, stroke="#164878", stroke_width=2.4, arrow_end=True)
    c.line(1166, 552, 1166, 582, stroke="#146654", stroke_width=2.4, arrow_end=True)

    return c


def main():
    png_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    builders = [
        build_fig01, build_fig02, build_fig03, build_fig04,
        build_fig05, build_fig06, build_fig07, build_fig08,
    ]
    for fn in builders:
        fn().emit(png_dir=png_dir)
    print(f"Done: {len(builders)} vector SVG + PDF figures emitted.")


if __name__ == "__main__":
    main()
