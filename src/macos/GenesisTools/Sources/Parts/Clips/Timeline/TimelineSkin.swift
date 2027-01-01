import AppKit
import SwiftUI

/// The roles and reasons of the skin for the timeline, which draws with AppKit. Each colour is made once.
enum TimelineSkin {
    private static let roles = Dictionary(uniqueKeysWithValues: ClipsSkin.cutouts.values.map { ($0, $1.nsColor) })
    private static let reasons = ClipsSkin.reasons.mapValues { ClipsSkin.shades($0).mapValues(\.nsColor) }

    static func color(_ role: ClipsSkin.Role) -> NSColor { roles[role] ?? .labelColor }
    static func color(_ reason: ClipsReason, _ shade: ClipsSkin.Shade = .full) -> NSColor { reasons[reason]?[shade] ?? .gray }

    static func rounded(_ size: CGFloat, _ weight: NSFont.Weight) -> NSFont {
        let font = NSFont.systemFont(ofSize: size, weight: weight)
        return font.fontDescriptor.withDesign(.rounded).flatMap { NSFont(descriptor: $0, size: size) } ?? font
    }

    static let block = rounded(13.5, .bold)
    private static let smallBlock = rounded(12, .bold)
    private static let tinyBlock = rounded(10.5, .bold)
    /// The letters of a block of this height.
    static func block(_ height: CGFloat) -> NSFont { height >= 26 ? block : height >= 17 ? smallBlock : tinyBlock }
    static let word = rounded(13, .bold)
    /// The spoken words, from the size that reads best to the smallest one that still reads well.
    static let words = [word, rounded(12, .bold), rounded(11, .bold)]
    static let label = NSFont.systemFont(ofSize: 12.5, weight: .medium)
    static let openLabel = rounded(12.5, .bold)
    static let longLabel = NSFont.systemFont(ofSize: 11, weight: .medium)
    static let longOpenLabel = rounded(11, .bold)
    static let time = rounded(13, .bold)
    static let ruler = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)

    /// The colour of a tool, the same as its sign on the rail and the head of its page. Each one is made once.
    static func tool(_ tool: EditorToolID) -> NSColor { tools[tool] ?? .gray }
    private static let tools = Dictionary(uniqueKeysWithValues: ToolNames.table.map { ($0.id, NSColor($0.color)) })

    private struct Sign: Hashable { let name: String; let isInk: Bool }
    @MainActor private static var signs: [Sign: NSImage] = [:]

    /// The sign of a kind of effect: black on its colour, or in the text colour on a pale one.
    @MainActor static func sign(_ name: String, isInk: Bool) -> NSImage? {
        let key = Sign(name: name, isInk: isInk)
        if let known = signs[key] { return known }
        let look = NSImage.SymbolConfiguration(pointSize: 11.5, weight: .bold).applying(.init(paletteColors: [color(isInk ? .ink : .text)]))
        let image = NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(look)
        signs[key] = image
        return image
    }
}

extension ClipsReason {
    /// The sign that stands for this kind of effect on a block and on its panel.
    var symbol: String {
        switch self {
        case .shout, .said: "textformat"
        case .chat: "bubble.left.fill"
        case .sound: "music.note"
        case .viewers: "person.2.fill"
        case .quiet, .laugh: "exclamationmark.triangle.fill"
        case .game: "plus.magnifyingglass"
        case .other: "circle.fill"
        }
    }
}
