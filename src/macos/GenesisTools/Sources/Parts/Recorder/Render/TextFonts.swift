import AppKit
import CoreText
import Foundation

/// The bundled fonts of the looks (src/utils/recording-editor/text-fonts, all under the SIL Open Font License) and the
/// measures of their letters, read from the same table that text-layout.ts reads.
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
    }

    static let shared = TextFonts(folder: folder())

    private let folder: URL?
    private let index: [Character: Int]
    private let fonts: [Font]
    private let lock = NSLock()
    private var loaded: [String: CGFont] = [:]

    private struct Table: Decodable {
        struct Row: Decodable {
            var family: String
            var weight: Int
            var italic: Bool
            var file: String
            var capHeight: Double
            var other: Double
            var advances: String
            var tops: String
            var bottoms: String
        }

        var chars: String
        var fonts: [Row]
    }

    init(folder: URL?) {
        self.folder = folder
        let table = folder.flatMap { try? Data(contentsOf: $0.appendingPathComponent("fonts.json")) }
            .flatMap { try? JSONDecoder().decode(Table.self, from: $0) }
        index = Dictionary((table?.chars ?? "").enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
        let numbers = { (list: String) in list.split(separator: " ").map { (Double($0) ?? 0) / 1000 } }
        fonts = (table?.fonts ?? []).map {
            Font(family: $0.family, weight: $0.weight, italic: $0.italic, file: $0.file, capHeight: $0.capHeight / 1000,
                 other: $0.other / 1000, advances: numbers($0.advances), tops: numbers($0.tops), bottoms: numbers($0.bottoms))
        }
    }

    /// Contents/Resources/text-fonts of the app, else the checkout that this binary was built from.
    private static func folder() -> URL? {
        var places = [Bundle.main.resourceURL?.appendingPathComponent("text-fonts")]
        if let asked = ProcessInfo.processInfo.environment["GENESIS_TEXT_FONTS_DIR"] { places.insert(URL(fileURLWithPath: asked), at: 0) }
        var up = URL(fileURLWithPath: #filePath)
        while up.path.count > 1, up.lastPathComponent != "src" { up.deleteLastPathComponent() }
        places.append(up.appendingPathComponent("utils/recording-editor/text-fonts"))
        return places.compactMap { $0 }.first { FileManager.default.fileExists(atPath: $0.appendingPathComponent("fonts.json").path) }
    }

    /// The file of a family that is nearest in weight; one that leans the wrong way counts as far away (textFont).
    func font(_ letters: TextLook.Letters) -> Font {
        let inter = fonts.first ?? Font(family: "system", weight: 600, italic: false, file: nil, capHeight: 0.73, other: 0.75,
                                        advances: [], tops: [], bottoms: [])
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
        guard let at = index[character], font.advances[at] >= 0 else { return font.other * px }
        return font.advances[at] * px
    }

    func top(of character: Character, in font: Font) -> Double { extent(character, font, font.tops) ?? 0.75 }

    func bottom(of character: Character, in font: Font) -> Double { extent(character, font, font.bottoms) ?? 0.2 }

    private func extent(_ character: Character, _ font: Font, _ list: [Double]) -> Double? {
        guard let at = index[character], !list.isEmpty, font.advances[at] >= 0 else { return nil }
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
        guard let url = folder?.appendingPathComponent(file), let data = CGDataProvider(url: url as CFURL), let font = CGFont(data) else {
            return nil
        }
        loaded[file] = font
        return font
    }
}
