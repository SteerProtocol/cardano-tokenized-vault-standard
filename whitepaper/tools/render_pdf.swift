import Foundation
import CoreGraphics
import CoreText
import ImageIO
import PDFKit
import UniformTypeIdentifiers

// MARK: - Declarative Vector Spec Types

struct ColorSpec: Decodable {
    let hex: String
    let alpha: Double?
}

struct DrawOp: Decodable {
    let op: String
    // Geometry
    let x: Double?
    let y: Double?
    let w: Double?
    let h: Double?
    let r: Double?
    let x1: Double?
    let y1: Double?
    let x2: Double?
    let y2: Double?
    let points: [[Double]]?
    // Style
    let fill: String?
    let fill2: String?
    let stroke: String?
    let strokeWidth: Double?
    let dash: [Double]?
    let opacity: Double?
    let shadow: Bool?
    let arrowEnd: Bool?
    let arrowStart: Bool?
    let arrowColor: String?
    // Text
    let text: String?
    let font: String? // "sans", "sans-bold", "serif", "serif-bold", "mono", "mono-bold"
    let size: Double?
    let color: String?
    let anchor: String? // "start", "middle", "end"
    let tracking: Double?
}

struct FigureSpec: Decodable {
    let width: Double
    let height: Double
    let ops: [DrawOp]
}

// MARK: - Helpers

func parseHexColor(_ hex: String, alpha: Double = 1.0) -> CGColor {
    var s = hex.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.hasPrefix("#") { s.removeFirst() }
    var val: UInt64 = 0
    Scanner(string: s).scanHexInt64(&val)
    let r = CGFloat((val >> 16) & 0xFF) / 255.0
    let g = CGFloat((val >> 8) & 0xFF) / 255.0
    let b = CGFloat(val & 0xFF) / 255.0
    return CGColor(colorSpace: CGColorSpaceCreateDeviceRGB(), components: [r, g, b, CGFloat(alpha)])!
}

func resolveFont(_ style: String, size: Double) -> CTFont {
    let name: String
    switch style {
    case "sans-bold": name = "HelveticaNeue-Bold"
    case "sans-medium": name = "HelveticaNeue-Medium"
    case "serif": name = "Charter-Roman"
    case "serif-bold": name = "Charter-Bold"
    case "mono": name = "Menlo-Regular"
    case "mono-bold": name = "Menlo-Bold"
    default: name = "HelveticaNeue"
    }
    return CTFontCreateWithName(name as CFString, CGFloat(size), nil)
}

func roundedRectPath(x: Double, y: Double, w: Double, h: Double, r: Double) -> CGPath {
    let radius = CGFloat(min(r, min(w, h) / 2.0))
    let rect = CGRect(x: x, y: y, width: w, height: h)
    if radius <= 0.01 {
        return CGPath(rect: rect, transform: nil)
    }
    return CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
}

func drawArrowHead(ctx: CGContext, tip: CGPoint, from: CGPoint, color: CGColor, size: CGFloat = 10.0) {
    let dx = tip.x - from.x
    let dy = tip.y - from.y
    let len = hypot(dx, dy)
    guard len > 0.001 else { return }
    let ux = dx / len
    let uy = dy / len
    let px = -uy
    let py = ux
    let base = CGPoint(x: tip.x - ux * size, y: tip.y - uy * size)
    let left = CGPoint(x: base.x + px * (size * 0.48), y: base.y + py * (size * 0.48))
    let right = CGPoint(x: base.x - px * (size * 0.48), y: base.y - py * (size * 0.48))
    ctx.saveGState()
    ctx.setFillColor(color)
    ctx.beginPath()
    ctx.move(to: tip)
    ctx.addLine(to: left)
    ctx.addLine(to: right)
    ctx.closePath()
    ctx.fillPath()
    ctx.restoreGState()
}

func renderSpec(_ spec: FigureSpec, into ctx: CGContext) {
    let H = CGFloat(spec.height)
    // Flip coordinate system to SVG top-down (y = 0 at top)
    ctx.saveGState()
    ctx.translateBy(x: 0, y: H)
    ctx.scaleBy(x: 1, y: -1)

    for op in spec.ops {
        let alpha = op.opacity ?? 1.0
        ctx.saveGState()

        switch op.op {
        case "rect":
            let x = op.x ?? 0, y = op.y ?? 0, w = op.w ?? 0, h = op.h ?? 0, r = op.r ?? 0
            let path = roundedRectPath(x: x, y: y, w: w, h: h, r: r)
            if op.shadow == true {
                ctx.saveGState()
                ctx.setShadow(offset: CGSize(width: 0, height: -2.5), blur: 7.0, color: parseHexColor("#0F2233", alpha: 0.09))
                ctx.addPath(path)
                ctx.setFillColor(parseHexColor(op.fill ?? "#FFFFFF", alpha: alpha))
                ctx.fillPath()
                ctx.restoreGState()
            }
            if let f1 = op.fill, let f2 = op.fill2 {
                ctx.saveGState()
                ctx.addPath(path)
                ctx.clip()
                let cs = CGColorSpaceCreateDeviceRGB()
                let colors = [parseHexColor(f1, alpha: alpha), parseHexColor(f2, alpha: alpha)] as CFArray
                if let grad = CGGradient(colorsSpace: cs, colors: colors, locations: [0.0, 1.0]) {
                    ctx.drawLinearGradient(grad, start: CGPoint(x: x, y: y), end: CGPoint(x: x, y: y + h), options: [])
                }
                ctx.restoreGState()
            } else if let f1 = op.fill {
                ctx.addPath(path)
                ctx.setFillColor(parseHexColor(f1, alpha: alpha))
                ctx.fillPath()
            }
            if let sc = op.stroke {
                ctx.addPath(path)
                ctx.setStrokeColor(parseHexColor(sc, alpha: alpha))
                ctx.setLineWidth(CGFloat(op.strokeWidth ?? 1.5))
                if let d = op.dash, !d.isEmpty {
                    ctx.setLineDash(phase: 0, lengths: d.map { CGFloat($0) })
                }
                ctx.strokePath()
            }

        case "line":
            let p1 = CGPoint(x: op.x1 ?? 0, y: op.y1 ?? 0)
            let p2 = CGPoint(x: op.x2 ?? 0, y: op.y2 ?? 0)
            let sc = parseHexColor(op.stroke ?? "#5A7288", alpha: alpha)
            ctx.setStrokeColor(sc)
            ctx.setLineWidth(CGFloat(op.strokeWidth ?? 2.0))
            ctx.setLineCap(.round)
            if let d = op.dash, !d.isEmpty {
                ctx.setLineDash(phase: 0, lengths: d.map { CGFloat($0) })
            }
            // Trim slightly at arrowhead end so stroke doesn't poke past tip
            var endPt = p2
            if op.arrowEnd == true {
                let dx = p2.x - p1.x, dy = p2.y - p1.y, len = hypot(dx, dy)
                if len > 8 { endPt = CGPoint(x: p2.x - dx / len * 7.0, y: p2.y - dy / len * 7.0) }
            }
            ctx.beginPath()
            ctx.move(to: p1)
            ctx.addLine(to: endPt)
            ctx.strokePath()
            if op.arrowEnd == true {
                let ac = parseHexColor(op.arrowColor ?? op.stroke ?? "#5A7288", alpha: alpha)
                drawArrowHead(ctx: ctx, tip: p2, from: p1, color: ac)
            }
            if op.arrowStart == true {
                let ac = parseHexColor(op.arrowColor ?? op.stroke ?? "#5A7288", alpha: alpha)
                drawArrowHead(ctx: ctx, tip: p1, from: p2, color: ac)
            }

        case "polyline":
            guard let pts = op.points, pts.count >= 2 else { break }
            let cgPts = pts.map { CGPoint(x: $0[0], y: $0[1]) }
            let sc = parseHexColor(op.stroke ?? "#5A7288", alpha: alpha)
            ctx.setStrokeColor(sc)
            ctx.setLineWidth(CGFloat(op.strokeWidth ?? 2.2))
            ctx.setLineCap(.round)
            ctx.setLineJoin(.round)
            if let d = op.dash, !d.isEmpty {
                ctx.setLineDash(phase: 0, lengths: d.map { CGFloat($0) })
            }
            var drawPts = cgPts
            if op.arrowEnd == true && drawPts.count >= 2 {
                let a = drawPts[drawPts.count - 2]
                let b = drawPts[drawPts.count - 1]
                let dx = b.x - a.x, dy = b.y - a.y, len = hypot(dx, dy)
                if len > 8 { drawPts[drawPts.count - 1] = CGPoint(x: b.x - dx / len * 7.0, y: b.y - dy / len * 7.0) }
            }
            ctx.beginPath()
            ctx.move(to: drawPts[0])
            for i in 1..<drawPts.count { ctx.addLine(to: drawPts[i]) }
            ctx.strokePath()
            if op.arrowEnd == true {
                let ac = parseHexColor(op.arrowColor ?? op.stroke ?? "#5A7288", alpha: alpha)
                drawArrowHead(ctx: ctx, tip: cgPts[cgPts.count - 1], from: cgPts[cgPts.count - 2], color: ac)
            }
            if op.arrowStart == true {
                let ac = parseHexColor(op.arrowColor ?? op.stroke ?? "#5A7288", alpha: alpha)
                drawArrowHead(ctx: ctx, tip: cgPts[0], from: cgPts[1], color: ac)
            }

        case "text":
            let str = op.text ?? ""
            let x = CGFloat(op.x ?? 0)
            let y = CGFloat(op.y ?? 0)
            let font = resolveFont(op.font ?? "sans", size: op.size ?? 16.0)
            let color = parseHexColor(op.color ?? "#0F2233", alpha: alpha)
            var attrs: [NSAttributedString.Key: Any] = [
                NSAttributedString.Key(kCTFontAttributeName as String): font,
                NSAttributedString.Key(kCTForegroundColorAttributeName as String): color
            ]
            if let tr = op.tracking, tr != 0 {
                attrs[NSAttributedString.Key(kCTKernAttributeName as String)] = CGFloat(tr)
            }
            let attrStr = NSAttributedString(string: str, attributes: attrs)
            let line = CTLineCreateWithAttributedString(attrStr)
            let width = CGFloat(CTLineGetTypographicBounds(line, nil, nil, nil))
            var drawX = x
            if op.anchor == "middle" { drawX = x - width / 2.0 }
            else if op.anchor == "end" { drawX = x - width }
            // Un-flip locally for CoreText right-side-up baseline
            ctx.saveGState()
            ctx.translateBy(x: drawX, y: y)
            ctx.scaleBy(x: 1, y: -1)
            ctx.textPosition = .zero
            CTLineDraw(line, ctx)
            ctx.restoreGState()

        default:
            break
        }

        ctx.restoreGState()
    }
    ctx.restoreGState()
}

func renderFigure(jsonPath: String, pdfPath: String, pngPath: String?) throws {
    let data = try Data(contentsOf: URL(fileURLWithPath: jsonPath))
    let spec = try JSONDecoder().decode(FigureSpec.self, from: data)
    // 1. Vector PDF (scale 0.5pt per SVG unit -> 1440px = 720pt = 10in crisp vector PDF)
    let pdfScale: CGFloat = 0.5
    var mediaBox = CGRect(x: 0, y: 0, width: CGFloat(spec.width) * pdfScale, height: CGFloat(spec.height) * pdfScale)
    let pdfUrl = URL(fileURLWithPath: pdfPath)
    guard let pdfCtx = CGContext(pdfUrl as CFURL, mediaBox: &mediaBox, nil) else {
        throw NSError(domain: "render_pdf", code: 1, userInfo: [NSLocalizedDescriptionKey: "Cannot create PDF context"])
    }
    pdfCtx.beginPDFPage(nil)
    pdfCtx.scaleBy(x: pdfScale, y: pdfScale)
    renderSpec(spec, into: pdfCtx)
    pdfCtx.endPDFPage()
    pdfCtx.closePDF()

    // 2. Optional PNG preview (1.0x = 1440px wide, crisp for visual review)
    if let pngPath = pngPath {
        let W = Int(spec.width), H = Int(spec.height)
        let cs = CGColorSpaceCreateDeviceRGB()
        guard let bm = CGContext(
            data: nil, width: W, height: H, bitsPerComponent: 8, bytesPerRow: W * 4,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            throw NSError(domain: "render_pdf", code: 2, userInfo: [NSLocalizedDescriptionKey: "Cannot create bitmap context"])
        }
        renderSpec(spec, into: bm)
        guard let img = bm.makeImage() else { return }
        let url = URL(fileURLWithPath: pngPath)
        guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else { return }
        CGImageDestinationAddImage(dest, img, nil)
        CGImageDestinationFinalize(dest)
    }
}

func renderPdfPagesToPng(pdfPath: String, outDir: String, dpi: Double = 150.0) throws {
    guard let doc = PDFDocument(url: URL(fileURLWithPath: pdfPath)) else {
        throw NSError(domain: "render_pdf", code: 3, userInfo: [NSLocalizedDescriptionKey: "Cannot open PDF \(pdfPath)"])
    }
    try FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)
    let scale = CGFloat(dpi / 72.0)
    let cs = CGColorSpaceCreateDeviceRGB()
    for i in 0..<doc.pageCount {
        guard let page = doc.page(at: i) else { continue }
        let box = page.bounds(for: .mediaBox)
        let W = Int(ceil(box.width * scale))
        let H = Int(ceil(box.height * scale))
        guard let ctx = CGContext(
            data: nil, width: W, height: H, bitsPerComponent: 8, bytesPerRow: W * 4,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { continue }
        ctx.setFillColor(CGColor(colorSpace: cs, components: [1, 1, 1, 1])!)
        ctx.fill(CGRect(x: 0, y: 0, width: W, height: H))
        ctx.scaleBy(x: scale, y: scale)
        page.draw(with: .mediaBox, to: ctx)
        guard let img = ctx.makeImage() else { continue }
        let outUrl = URL(fileURLWithPath: outDir).appendingPathComponent(String(format: "page-%02d.png", i + 1))
        if let dest = CGImageDestinationCreateWithURL(outUrl as CFURL, UTType.png.identifier as CFString, 1, nil) {
            CGImageDestinationAddImage(dest, img, nil)
            CGImageDestinationFinalize(dest)
        }
    }
    print("Rendered \(doc.pageCount) pages to \(outDir)")
}

// MARK: - CLI Entrypoint

let args = CommandLine.arguments
if args.count >= 4 && args[1] == "--figure" {
    let png = args.count >= 5 ? args[4] : nil
    try renderFigure(jsonPath: args[2], pdfPath: args[3], pngPath: png)
} else if args.count >= 4 && args[1] == "--pdf-to-png" {
    let dpi = args.count >= 5 ? (Double(args[4]) ?? 150.0) : 150.0
    try renderPdfPagesToPng(pdfPath: args[2], outDir: args[3], dpi: dpi)
} else {
    fputs("Usage:\n  render_pdf --figure <spec.json> <out.pdf> [out.png]\n  render_pdf --pdf-to-png <in.pdf> <out_dir> [dpi]\n", stderr)
    exit(1)
}
