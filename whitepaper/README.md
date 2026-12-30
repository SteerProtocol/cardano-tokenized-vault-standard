# Cardano Vault Standard (CVS-3) Whitepaper

This directory contains the unified technical whitepaper, vector figures, and reproducible PDF build pipeline for the **Cardano Vault Standard (CVS-3)**, covering its three composable profiles—**Sync** (Synchronous Vaults), **Async** (Full-Fill Asynchronous Queues and Pro-Rata Draining Epochs), and **Managed** (Managed Strategy Custody, Unified Valuation v1, and Vault-of-Vaults)—on wire protocol `CVS-WIRE-3`.

## Publication Outputs

- **[output/CVS-Whitepaper.pdf](./output/CVS-Whitepaper.pdf):** Typeset publication PDF (Charter + Helvetica Neue + STIX Two Math + Menlo, 8 embedded vector figures, clickable Table of Contents, and PDF bookmarks).
- **[CVS-Whitepaper.md](./CVS-Whitepaper.md):** Canonical Markdown source (510 lines, ~12,650 words, 8 technical tables, worked numerical walkthroughs, and 8 embedded vector SVG figures for native GitHub/Markdown viewing).

## Vector Figures (`figures/svg/` and `figures/pdf/`)

Each diagram is generated deterministically in both vector SVG (embedded in Markdown) and vector PDF (embedded in LaTeX/Tectonic):

1. **Figure 1** (Section 2.1): [fig01-topology-genesis.svg](./figures/svg/fig01-topology-genesis.svg) / [PDF](./figures/pdf/fig01-topology-genesis.pdf): *How CVS-3 Stays Below the 16 KiB Limit: Thin Guards and Shared Logic*
2. **Figure 2** (Section 2.4): [fig02-cip113-custody.svg](./figures/svg/fig02-cip113-custody.svg) / [PDF](./figures/pdf/fig02-cip113-custody.pdf): *Companion Custody and Dual Escrow for Programmable Assets*
3. **Figure 3** (Section 5.1): [fig03-tier1-async.svg](./figures/svg/fig03-tier1-async.svg) / [PDF](./figures/pdf/fig03-tier1-async.pdf): *Full-Fill Async Request, Single-Price Batch Settlement, Delivery, and Recovery*
4. **Figure 4** (Section 5.2): [fig04-tier2-epochs.svg](./figures/svg/fig04-tier2-epochs.svg) / [PDF](./figures/pdf/fig04-tier2-epochs.pdf): *Pro-Rata Epoch Cycle and Sybil-Proof Partial-Fill Splitting*
5. **Figure 5** (Section 6.1): [fig05-managed-custody.svg](./figures/svg/fig05-managed-custody.svg) / [PDF](./figures/pdf/fig05-managed-custody.pdf): *Managed Strategy Custody, Strategy Nonce, and On-Chain Guardrails*
6. **Figure 6** (Section 6.3): [fig06-valuation-vov.svg](./figures/svg/fig06-valuation-vov.svg) / [PDF](./figures/pdf/fig06-valuation-vov.pdf): *Three Pricing Modes and Single-Transaction Vault-of-Vaults*
7. **Figure 7** (Section 7.2): [fig07-health-governance.svg](./figures/svg/fig07-health-governance.svg) / [PDF](./figures/pdf/fig07-health-governance.pdf): *Vault Health States, Bounded Pauses, and Safe Wind-Down*
8. **Figure 8** (Section 8.2): [fig08-offchain-architecture.svg](./figures/svg/fig08-offchain-architecture.svg) / [PDF](./figures/pdf/fig08-offchain-architecture.pdf): *Zero-Trust Indexing, Autonomous Keepers, and Pre-Signing Verifier*

## Reproducible Build Pipeline (`tools/`)

Requirements on macOS:
- **Working directory:** Run commands from the **repository root** (`cardano-tokenized-vault-standard/`).
- **Toolchain:** **Python 3** (standard library only), **Swift** (macOS CoreGraphics/PDFKit), **Pandoc** (`>= 3.x`), and **Tectonic** (`>= 0.15`).
- **Tectonic network bundle:** First-time Tectonic builds require network access (pass `--allow-network` to `build_whitepaper.py`, or ensure the TeX Live bundle is already cached locally) to download required TeX packages.
- **System fonts:** **STIX Two Math** (install separately if not already present on macOS), plus standard macOS fonts **Charter**, **Helvetica Neue**, and **Menlo**.

```bash
# Run from repository root:
# Regenerate all 8 vector SVG + PDF figures and build output/CVS-Whitepaper.pdf
python3 whitepaper/tools/build_whitepaper.py --with-figures --allow-network

# Rebuild PDF only (reusing cached Tectonic bundles and existing figures/pdf/*.pdf)
python3 whitepaper/tools/build_whitepaper.py

# Optional: also render high-DPI PNG page previews for visual review
python3 whitepaper/tools/build_whitepaper.py --with-figures --qa-dir /tmp/cvs-wp-qa
```

Pipeline files:
- [`tools/draw_figures.py`](./tools/draw_figures.py): Declarative generator emitting all 8 vector SVGs and CoreGraphics vector PDFs.
- [`tools/render_pdf.swift`](./tools/render_pdf.swift): Native macOS CoreGraphics/CoreText/PDFKit renderer for vector figure PDFs and PNG page previews.
- [`tools/template.tex`](./tools/template.tex): XeTeX/Tectonic publication template (Charter, Helvetica Neue, STIX Two Math, Menlo).
- [`tools/breakcode.lua`](./tools/breakcode.lua): Pandoc Lua filter for monospace identifier soft-breaking, automatic table column sizing, native table captions, and `.svg` to `.pdf` vector figure rewriting.
- [`tools/build_whitepaper.py`](./tools/build_whitepaper.py): End-to-end build driver.

## Authoritative Companion Specifications

The whitepaper explains design rationale, mathematical proofs, invariants, and verified benchmarks. Implementers should treat the versioned normative specifications in `../specs/` and `../contracts/` as the canonical wire and API source of truth:

- [../specs/CVS-CORE.md](../specs/CVS-CORE.md): Core accounting kernel, fees, governance, and withdraw-zero topology
- [../specs/CVS-SYNC.md](../specs/CVS-SYNC.md): CVS-3 Sync profile (ERC-4626 synchronous execution)
- [../specs/CVS-ASYNC.md](../specs/CVS-ASYNC.md): CVS-3 Async profile (ERC-7540 full-fill batching, opaque recovery, and pro-rata draining epochs)
- [../specs/CVS-MANAGED.md](../specs/CVS-MANAGED.md): CVS-3 Managed profile (strategy custody, circuit breaker, Valuation v1 Modes 1 to 3, Vault-of-Vaults, and adapters)
- [../specs/CVS-ECOSYSTEM.md](../specs/CVS-ECOSYSTEM.md): Factory/Registry, CIP-68/CIP-25/CIP-113, 13-check Conway verifier, indexer, and keeper
- [../specs/vectors/wire.cddl](../specs/vectors/wire.cddl) and [../specs/vectors/schema.json](../specs/vectors/schema.json): Canonical `CVS-WIRE-3` CBOR wire format and JSON Schema
- [../specs/vectors/math-vectors.json](../specs/vectors/math-vectors.json): Exact BigInt mathematical test vectors
- [../specs/openapi/cvs-api-v1.yaml](../specs/openapi/cvs-api-v1.yaml): OpenAPI 3.1.0 indexing and NAV ingestion contract
- [../contracts/BUDGETS.md](../contracts/BUDGETS.md): Silent-trace Plutus V3 script sizes (18 core validators) and 103-row `aiken tx simulate` ExUnits benchmarks
- [../docs/AUDIT_HANDOFF.md](../docs/AUDIT_HANDOFF.md): Frozen 22-validator audit scope and reproducible SHA-256 verification commands
- [../deployments/preview.e2e-report.json](../deployments/preview.e2e-report.json): Live Cardano Preview E2E and 95.1-hour continuous soak report
