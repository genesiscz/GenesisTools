import AppKit
import CoreImage
import CoreText
import Foundation

/// The bitmaps that a text with a look is made of: the letters of a word, what lies under them (shadow, glow, outlines)
/// and the boxes. Each is drawn once and kept, and the motion only moves them. An image stands round the point where the
/// word begins on its line, y up.
final class TextCardInk: @unchecked Sendable {
    /// What a word or a letter looks like; the key of its bitmaps.
    struct Style: Hashable {
        var font: String
        var weight: Int
        var italic: Bool
        var slant: Double
        var spacing: Double
        /// The size it is drawn at, in pixels.
        var px: Double
        var fill: String
        var to: String?
        var angle: Double
    }

    private let lock = NSLock()
    private var images: RecentCache<String, CIImage>
    private var layouts = RecentCache<String, (TextLook, TextCardLayout)>(limit: 32)
    private let fonts: TextFonts
    static let space = CGColorSpace(name: CGColorSpace.sRGB)!

    init(limit: Int = 240, fonts: TextFonts = .shared) {
        images = RecentCache(limit: limit)
        self.fonts = fonts
    }

    private func kept(_ key: String, _ make: () -> CIImage?) -> CIImage? {
        lock.lock()
        let known = images.value(for: key)
        lock.unlock()
        if let known { return known }
        guard let made = make() else { return nil }
        lock.lock()
        images.set(made, for: key)
        lock.unlock()
        return made
    }

    /// The layout of a card, worked out once for all its frames.
    func layout(_ key: String, look: TextLook, _ make: () -> TextCardLayout) -> TextCardLayout {
        lock.lock()
        let known = layouts.value(for: key)
        lock.unlock()
        if let known, known.0 == look { return known.1 }
        let made = make()
        lock.lock()
        layouts.set((look, made), for: key)
        lock.unlock()
        return made
    }

    // MARK: letters

    private struct Glyphs {
        var path: CGPath
        /// Pictures such as an emoji have no path.
        var pictures: [CTRun]
        var width: Double
    }

    private func line(_ text: String, _ style: Style) -> CTLine {
        let font = fonts.font(TextLook.Letters(font: style.font, weight: style.weight, italic: style.italic))
        return CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: [
            .font: fonts.drawn(font, px: style.px, slant: style.slant),
            .kern: style.spacing * style.px,
        ]))
    }

    /// Where each letter of a word begins, for a look that moves letters.
    func offsets(_ text: String, _ style: Style) -> [Double] {
        let line = line(text, style)
        return text.indices.map { Double(CTLineGetOffsetForStringIndex(line, text[..<$0].utf16.count, nil)) }
    }

    /// The width of the letters as they are drawn, with their kerning.
    func width(_ text: String, _ style: Style) -> Double {
        let kern = text.isEmpty ? 0 : style.spacing * style.px
        return CTLineGetTypographicBounds(line(text, style), nil, nil, nil) - kern
    }

    private func glyphs(_ text: String, _ style: Style) -> Glyphs {
        let line = line(text, style)
        let path = CGMutablePath()
        var pictures: [CTRun] = []
        for run in CTLineGetGlyphRuns(line) as? [CTRun] ?? [] {
            let attributes = CTRunGetAttributes(run) as NSDictionary
            guard let font = attributes[kCTFontAttributeName] else { continue }
            let runFont = font as! CTFont
            if CTFontGetSymbolicTraits(runFont).contains(.traitColorGlyphs) {
                pictures.append(run)
                continue
            }
            let count = CTRunGetGlyphCount(run)
            var ids = [CGGlyph](repeating: 0, count: count)
            var places = [CGPoint](repeating: .zero, count: count)
            CTRunGetGlyphs(run, CFRange(), &ids)
            CTRunGetPositions(run, CFRange(), &places)
            for (id, place) in zip(ids, places) {
                guard let glyph = CTFontCreatePathForGlyph(runFont, id, nil) else { continue }
                path.addPath(glyph, transform: CGAffineTransform(translationX: place.x, y: place.y))
            }
        }
        return Glyphs(path: path, pictures: pictures, width: CTLineGetTypographicBounds(line, nil, nil, nil))
    }

    /// The letters alone.
    func over(_ text: String, _ style: Style) -> CIImage? {
        kept("o|\(text)|\(style)") {
            let glyphs = glyphs(text, style)
            let ink = CGRect(x: 0, y: -style.px * 0.3, width: glyphs.width, height: style.px * 1.5)
            let bounds = (glyphs.path.isEmpty ? ink : glyphs.path.boundingBox.union(glyphs.pictures.isEmpty ? .null : ink)).insetBy(dx: -2, dy: -2)
            return Self.bitmap(bounds) { context in
                Self.fill(glyphs.path, TextLook.Paint(color: style.fill, to: style.to, angle: style.angle), in: context,
                          across: CGRect(x: 0, y: 0, width: glyphs.width, height: style.px * 0.74))
                context.textMatrix = .identity
                for run in glyphs.pictures { CTRunDraw(run, context, CFRange()) }
            }
        }
    }

    /// The shadow, the glow and the outlines, which lie under the letters of every word of the card.
    func under(_ text: String, _ style: Style, look: TextLook) -> CIImage? {
        guard look.shadow != nil || look.glow != nil || !look.outline.isEmpty else { return nil }
        let px = style.px
        return kept("u|\(text)|\(style)|\(look.outline)|\(String(describing: look.shadow))|\(String(describing: look.glow))") {
            let glyphs = glyphs(text, style)
            guard !glyphs.path.isEmpty else { return nil }
            let rings = look.outline.reduce(into: [(color: String, width: Double)]()) { rings, ring in
                rings.append((ring.color, (rings.last?.width ?? 0) + ring.width * px))
            }
            let outer = rings.last?.width ?? 0
            let shadow = look.shadow
            let reach = outer + max((shadow?.blur ?? 0) * px * 1.6 + max(abs(shadow?.x ?? 0), abs(shadow?.y ?? 0)) * px, (look.glow?.size ?? 0) * px * 1.8) + 3
            return Self.bitmap(glyphs.path.boundingBox.insetBy(dx: -reach, dy: -reach)) { context in
                context.setLineJoin(.round)
                context.setLineCap(.round)
                let silhouette = { (color: CGColor) in
                    context.setFillColor(color)
                    context.addPath(glyphs.path)
                    context.fillPath()
                    guard outer > 0 else { return }
                    context.setStrokeColor(color)
                    context.setLineWidth(2 * outer)
                    context.addPath(glyphs.path)
                    context.strokePath()
                }
                if let shadow { Self.drawShadow(shadow, px: px, in: context, silhouette: silhouette) }
                if let glow = look.glow {
                    let color = Self.color(glow.color, alpha: glow.strength)
                    for blur in [glow.size, glow.size * 0.45] {
                        context.saveGState()
                        context.setShadow(offset: .zero, blur: blur * px, color: color)
                        context.beginTransparencyLayer(auxiliaryInfo: nil)
                        silhouette(Self.color(rings.last?.color ?? glow.color))
                        context.endTransparencyLayer()
                        context.restoreGState()
                    }
                }
                for ring in rings.reversed() {
                    context.setStrokeColor(Self.color(ring.color))
                    context.setFillColor(Self.color(ring.color))
                    context.setLineWidth(2 * ring.width)
                    context.addPath(glyphs.path)
                    context.drawPath(using: .fillStroke)
                }
            }
        }
    }

    private static func drawShadow(_ shadow: TextLook.Shadow, px: Double, in context: CGContext, silhouette: (CGColor) -> Void) {
        let color = color(shadow.color)
        context.saveGState()
        defer { context.restoreGState() }
        context.setAlpha(shadow.opacity)
        guard shadow.solid else {
            context.setShadow(offset: CGSize(width: shadow.x * px, height: -shadow.y * px), blur: shadow.blur * px, color: color)
            context.beginTransparencyLayer(auxiliaryInfo: nil)
            silhouette(color)
            context.endTransparencyLayer()
            return
        }
        context.beginTransparencyLayer(auxiliaryInfo: nil)
        let steps = max(1, Int(max(abs(shadow.x), abs(shadow.y)) * px / 1.5))
        for step in 0...steps {
            let share = Double(step) / Double(steps)
            context.saveGState()
            context.translateBy(x: shadow.x * px * share, y: -shadow.y * px * share)
            silhouette(color)
            context.restoreGState()
        }
        context.endTransparencyLayer()
    }

    // MARK: boxes

    /// A box of this size round its own middle.
    func box(_ box: TextLook.Box, size: CGSize, px: Double, seed: Int) -> CIImage? {
        let size = CGSize(width: size.width.rounded(), height: size.height.rounded())
        guard size.width >= 2, size.height >= 2 else { return nil }
        return kept("b|\(box)|\(size)|\(Int(px))|\(seed)") {
            let rect = CGRect(x: -size.width / 2, y: -size.height / 2, width: size.width, height: size.height)
            let path = TextCardBoxes.path(box.shape, rect: rect, radius: box.radius * px, px: px, seed: seed)
            let edge = (box.edge?.width ?? 0) * px
            let soft = box.shape == .paper ? px * 0.16 : 0
            return Self.bitmap(path.boundingBox.insetBy(dx: -edge - soft * 2 - 2, dy: -edge - soft * 2 - 2)) { context in
                context.setAlpha(box.opacity)
                if soft > 0 {
                    context.setShadow(offset: CGSize(width: 0, height: -soft * 0.4), blur: soft, color: CGColor(gray: 0, alpha: 0.45))
                }
                context.beginTransparencyLayer(auxiliaryInfo: nil)
                if let ring = box.edge {
                    context.setLineJoin(.round)
                    context.setStrokeColor(Self.color(ring.color))
                    context.setLineWidth(2 * edge)
                    context.addPath(path)
                    context.strokePath()
                }
                Self.fill(path, box.paint, in: context, across: rect)
                context.endTransparencyLayer()
            }
        }
    }

    /// A box with its bar where the plate has them. One that moves is drawn for its frame only and not kept. A bar without
    /// a plate stands on the picture as the letters do, so it has their shadow.
    func plate(_ plate: TextCardPlate, box: TextLook.Box, shadow: TextLook.Shadow?, px: Double, seed: Int) -> CIImage? {
        let shadow = box.opacity > 0 ? nil : shadow
        let draw = { () -> CIImage? in
            let path = box.opacity > 0 ? plate.path(box, px: px, seed: seed) : CGMutablePath()
            let bar = plate.bar.map { CGRect(x: $0.minX, y: -$0.maxY, width: $0.width, height: $0.height) }
            let edge = (box.edge?.width ?? 0) * px
            let reach = shadow.map { ($0.blur * 1.6 + max(abs($0.x), abs($0.y))) * px + 2 } ?? 0
            let bounds = (path.isEmpty ? .null : path.boundingBox.insetBy(dx: -edge, dy: -edge)).union(bar ?? .null).insetBy(dx: -reach, dy: -reach)
            guard !bounds.isNull else { return nil }
            let fades = plate.opening.how == .fade
            return Self.bitmap(bounds) { context in
                context.saveGState()
                context.setAlpha(box.opacity * (fades ? plate.opening.plate : 1))
                context.beginTransparencyLayer(auxiliaryInfo: nil)
                if let ring = box.edge {
                    context.setLineJoin(.round)
                    context.setStrokeColor(Self.color(ring.color))
                    context.setLineWidth(2 * edge)
                    context.addPath(path)
                    context.strokePath()
                }
                Self.fill(path, box.paint, in: context, across: CGRect(x: plate.full.minX, y: -plate.full.maxY, width: plate.full.width, height: plate.full.height))
                context.endTransparencyLayer()
                context.restoreGState()
                guard let bar, let color = box.bar?.color else { return }
                context.setAlpha(fades ? plate.opening.bar : 1)
                context.setFillColor(Self.color(color))
                if let shadow {
                    context.setShadow(offset: CGSize(width: shadow.x * px, height: -shadow.y * px), blur: shadow.blur * px,
                                      color: Self.color(shadow.color, alpha: shadow.opacity))
                }
                context.fill(bar)
            }
        }
        return plate.opening.isOpen ? kept("p|\(box)|\(String(describing: shadow))|\(plate.full)|\(Int(px))|\(seed)", draw) : draw()
    }

    // MARK: drawing

    private static func fill(_ path: CGPath, _ paint: TextLook.Paint, in context: CGContext, across rect: CGRect) {
        guard let to = paint.to else {
            context.setFillColor(color(paint.color))
            context.addPath(path)
            context.fillPath()
            return
        }
        guard let gradient = CGGradient(colorsSpace: space, colors: [color(paint.color), color(to)] as CFArray, locations: [0, 1]) else { return }
        // 90 runs from top to bottom, 0 from left to right.
        let along = paint.angle * .pi / 180
        let half = CGVector(dx: cos(along) * rect.width / 2, dy: -sin(along) * rect.height / 2)
        context.saveGState()
        context.addPath(path)
        context.clip()
        context.drawLinearGradient(gradient, start: CGPoint(x: rect.midX - half.dx, y: rect.midY - half.dy),
                                   end: CGPoint(x: rect.midX + half.dx, y: rect.midY + half.dy),
                                   options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        context.restoreGState()
    }

    static func color(_ hex: String, alpha: Double = 1) -> CGColor {
        let value = UInt32(hex.dropFirst(), radix: 16) ?? 0xFFFFFF
        return CGColor(srgbRed: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255,
                       blue: Double(value & 0xFF) / 255, alpha: alpha)
    }

    private static func bitmap(_ bounds: CGRect, _ draw: (CGContext) -> Void) -> CIImage? {
        let box = bounds.integral
        guard box.width > 0, box.height > 0, box.width < 8000, box.height < 8000,
              let context = CGContext(data: nil, width: Int(box.width), height: Int(box.height), bitsPerComponent: 8, bytesPerRow: 0,
                                      space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        context.translateBy(x: -box.minX, y: -box.minY)
        draw(context)
        return context.makeImage().map { CIImage(cgImage: $0).transformed(by: CGAffineTransform(translationX: box.minX, y: box.minY)) }
    }
}
