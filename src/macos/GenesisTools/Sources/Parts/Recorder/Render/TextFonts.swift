import AppKit
import CoreText
import Foundation
import GenesisKitEditing

/// The fonts of the looks (the bundled ones of src/utils/recording-editor/text-fonts, all under the SIL Open Font License,
/// and his own) with the measures of their letters, from the same tables that text-layout.ts reads (FontTables).
final class TextFonts: @unchecked Sendable {
    struct Font {
        var family: String
        var weight: Int
        var italic: Bool
        /// Nil is the Mac's own font.
        var file: String?
        var capHeight: Double
        fileprivate var other: Double
        fileprivate var advances: [Double]
        fileprivate var tops: [Double]
        fileprivate var bottoms: [Double]
        /// Where a character stands in the three lists above.
        fileprivate var index: [Character: Int]
    }

    static let shared = TextFonts(tables: .shared)

    private let tables: FontTables
    private let lock = NSLock()
    private var loaded: [String: CGFont] = [:]
    private var known: (stamp: String, fonts: [Font])?

    init(tables: FontTables) { self.tables = tables }

    private func fonts() -> [Font] {
        let current = tables.current()
        lock.lock()
        defer { lock.unlock() }
        if let known, known.stamp == current.stamp { return known.fonts }
        let numbers = { (list: String) in list.split(separator: " ").map { (Double($0) ?? 0) / 1000 } }
        let fonts = current.tables.flatMap { table in
            let index = Dictionary(table.chars.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
            return table.fonts.map {
                Font(family: $0.family, weight: $0.weight, italic: $0.italic, file: table.folder.appendingPathComponent($0.file).path,
                     capHeight: $0.capHeight / 1000, other: $0.other / 1000, advances: numbers($0.advances), tops: numbers($0.tops),
                     bottoms: numbers($0.bottoms), index: index)
            }
        }
        known = (current.stamp, fonts)
        return fonts
    }

    /// The file of a family that is nearest in weight; one that leans the wrong way counts as far away (textFont).
    func font(_ letters: TextLook.Letters) -> Font {
        let fonts = fonts()
        let inter = fonts.first ?? Font(family: "system", weight: 600, italic: false, file: nil, capHeight: 0.73, other: 0.75,
                                        advances: [], tops: [], bottoms: [], index: [:])
        if letters.font == "system" {
            var system = inter
            system.family = "system"
            system.weight = 600
            system.file = nil
            return system
        }
        let far = { (font: Font) in abs(font.weight - letters.weight) + (font.italic == letters.italic ? 0 : 2000) }
        return fonts.filter { $0.family == letters.font }.min { far($0) < far($1) } ?? inter
    }

    func width(of character: Character, in font: Font, px: Double) -> Double {
        if font.file == nil { return systemWidth(character, px: px) }
        guard let at = font.index[character], font.advances[at] >= 0 else { return font.other * px }
        return font.advances[at] * px
    }

    func top(of character: Character, in font: Font) -> Double { extent(character, font, font.tops) ?? 0.75 }

    func bottom(of character: Character, in font: Font) -> Double { extent(character, font, font.bottoms) ?? 0.2 }

    private func extent(_ character: Character, _ font: Font, _ list: [Double]) -> Double? {
        guard let at = font.index[character], !list.isEmpty, font.advances[at] >= 0 else { return nil }
        return list[at]
    }

    private var systemWidths: [String: Double] = [:]

    private func systemWidth(_ character: Character, px: Double) -> Double {
        let key = "\(character)|\(px)"
        lock.lock()
        defer { lock.unlock() }
        if let known = systemWidths[key] { return known }
        let line = CTLineCreateWithAttributedString(NSAttributedString(string: String(character), attributes: [
            .font: NSFont.systemFont(ofSize: px, weight: .semibold),
        ]))
        let width = CTLineGetTypographicBounds(line, nil, nil, nil)
        if systemWidths.count > 4000 { systemWidths = [:] }
        systemWidths[key] = width
        return width
    }

    /// The font to draw with. `slant` leans the letters by degrees.
    func drawn(_ font: Font, px: Double, slant: Double) -> CTFont {
        withUnsafePointer(to: CGAffineTransform(a: 1, b: 0, c: tan(slant * .pi / 180), d: 1, tx: 0, ty: 0)) { lean in
            guard let file = font.file, let loaded = load(file) else {
                let system = NSFont.systemFont(ofSize: px, weight: .semibold) as CTFont
                return slant == 0 ? system : CTFontCreateCopyWithAttributes(system, px, lean, nil)
            }
            return CTFontCreateWithGraphicsFont(loaded, px, slant == 0 ? nil : lean, nil)
        }
    }

    private func load(_ file: String) -> CGFont? {
        lock.lock()
        defer { lock.unlock() }
        if let known = loaded[file] { return known }
        guard let data = CGDataProvider(url: URL(fileURLWithPath: file) as CFURL), let font = CGFont(data) else {
            return nil
        }
        loaded[file] = font
        return font
    }
}
