import SwiftUI

/// Why a moment is worth a look: the eight words of src/clips/lib/reasons.ts. The skin gives each one a colour and a sign.
/// A clip without a reason has nil and never one of these, because nobody measured anything.
enum ClipsReason: String, Codable, CaseIterable, Sendable {
    case laugh, shout, quiet, said, chat, viewers, game, sound
    /// A word that only a newer service knows. It has the neutral colour, no sign, and the sentence that came with it.
    case other

    init(from decoder: Decoder) throws {
        self = ClipsReason(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .other
    }
}

/// How the pages of the Clips window look. The window hands one value down (`.environment(\.clipsSkin, …)`), and a page
/// asks for a role and never for a colour. So another look changes this file and the drawing of a card, and no page.
struct ClipsSkin: Equatable, Sendable {
    /// The looks a person can choose. A comic one is in the design and is not built.
    enum Look: String, CaseIterable, Sendable {
        case cutouts, stickers
        var title: String { self == .cutouts ? "Cut out" : "Stickers" }
    }

    enum Role: CaseIterable, Sendable {
        case window, side, field, sky, hill, hillBehind
        case text, second, third, hairline, chosenRow
        /// The large and the small keys, and the one key of a page that a person will most likely press.
        case key, keyText, keyEdge, mainKey, mainKeyText, mainKeyEdge
        /// A key in the coloured room of the clip: grey would look dirty there on a light window.
        case roomKey
        case warning, live, snip
        /// Text and marks on a colour field, in both faces.
        case ink, inkSecond
        /// A white thing on a colour field: the tag of an emote, a key on a panel.
        case paper, paperEdge
        /// Under the clip on its stage. On a yellow wall a strong one looks like dirt.
        case stageShadow
    }

    /// A thing that has a colour because of what it is.
    enum Tint: Hashable, Sendable {
        case reason(ClipsReason)
        case streamer(Int)
    }

    /// How much of its colour a thing takes.
    enum Shade: Hashable, CaseIterable, Sendable {
        case full
        /// The room behind the clip.
        case room
        /// The sound under the clip that has not played yet.
        case rest
        /// A band or a question in its colour.
        case band
        /// A block that is only offered.
        case offered
        /// A sign in the side list; a little darker on a light window.
        case sign
    }

    let look: Look
    private let roles: [Role: Color]
    private let tints: [Tint: [Shade: Color]]
    let values: [Role: SkinColor]

    static func == (a: ClipsSkin, b: ClipsSkin) -> Bool { a.look == b.look }

    func callAsFunction(_ role: Role) -> Color { roles[role] ?? .primary }
    /// Without a reason the colour is neutral.
    func callAsFunction(_ reason: ClipsReason?, _ shade: Shade = .full) -> Color { tint(.reason(reason ?? .other), shade) }
    func callAsFunction(streamer mark: Int, _ shade: Shade = .full) -> Color { tint(.streamer(mark % Self.marks.count), shade) }
    private func tint(_ tint: Tint, _ shade: Shade) -> Color { tints[tint]?[shade] ?? .gray }

    // MARK: The numbers of the design

    static let reasons: [ClipsReason: SkinColor] = [
        .laugh: SkinColor(0xFFC93C), .shout: SkinColor(0xFF8242), .chat: SkinColor(0x57C0FF), .viewers: SkinColor(0xFF86BB),
        .game: SkinColor(0xB49CFF), .sound: SkinColor(0x4FD394), .quiet: SkinColor(0xB7CBD9), .said: SkinColor(0xE6DDC8), .other: SkinColor(0x9A9AA3),
    ]
    /// The colours of the streamers. They stand on the ring around his picture and on his own page, and on no card.
    static let marks: [SkinColor] = [SkinColor(0xC6E64A), SkinColor(0xFF9D8C), SkinColor(0x66DDD0), SkinColor(0xE9C58C), SkinColor(0xDBA6F0), SkinColor(0xA7BCDC)]

    private static let grounds: [Role: SkinColor] = [
        .window: SkinColor(0x17171A, 0xFFFFFF), .side: SkinColor(0x1F1F23, 0xF5F4F1), .field: SkinColor(0x26262B, 0xF0EFEC),
        .sky: SkinColor(0x1B2831, 0xDFF2FF), .hill: SkinColor(0x57C0FF), .hillBehind: SkinColor(0x2A4353, 0xB9E2FB),
        .text: SkinColor(0xF5F5F7, 0x1D1D1F),
        .second: SkinColor(dark: .init(0xEBEBF5, 0.64), light: .init(0x32323A, 0.76)),
        // The design has 0.5 and 0.72. On the side list, a field and the sky that is 4.3 to 1, and text needs 4.5.
        .third: SkinColor(dark: .init(0xEBEBF5, 0.54), light: .init(0x3C3C43, 0.75)),
        .hairline: SkinColor(dark: .init(0xFFFFFF, 0.09), light: .init(0x000000, 0.1)),
        .chosenRow: SkinColor(dark: .init(0xFFFFFF, 0.1), light: .init(0x000000, 0.075)),
        .key: SkinColor(0x34343B, 0xF1F0EC), .keyText: SkinColor(0xFFFFFF, 0x111111), .keyEdge: SkinColor(0x0C0C0E, 0xCBC9C2),
        .roomKey: SkinColor(0x34343B, 0xFFFFFF),
        .mainKey: SkinColor(0xFFFFFF, 0x1B1B1E), .mainKeyText: SkinColor(0x111111, 0xFFFFFF), .mainKeyEdge: SkinColor(0xB9BCC6, 0x000000),
        .warning: SkinColor(0xFFC24B, 0xB06F00), .live: SkinColor(0xFF4D4D), .snip: SkinColor(0xFF5A36),
        .ink: SkinColor(0x111111), .inkSecond: SkinColor(dark: .init(0x111111, 0.75), light: .init(0x111111, 0.75)),
        .stageShadow: SkinColor(dark: .init(0x000000, 0.42), light: .init(0x3A2E14, 0.2)),
        .paper: SkinColor(0xFFFFFF), .paperEdge: SkinColor(dark: .init(0x000000, 0.35), light: .init(0x000000, 0.35)),
    ]

    /// The seat behind the clip is darker than the window on a dark face.
    private static let room = SkinColor(0x131316, 0xFFFFFF)
    private static let black = SkinColor(0x000000)

    static func shades(_ color: SkinColor) -> [Shade: SkinColor] {
        let window = grounds[.window] ?? color
        return [.full: color, .room: color.mixed(dark: 0.09, light: 0.42, with: room), .rest: color.mixed(dark: 0.34, light: 0.66, with: room),
                .band: color.mixed(0.24, with: window), .offered: color.mixed(0.3, with: window), .sign: color.mixed(dark: 1, light: 0.78, with: black)]
    }

    private init(look: Look) {
        self.look = look
        values = Self.grounds
        roles = Self.grounds.mapValues(\.color)
        var tints: [Tint: [Shade: Color]] = [:]
        for (reason, color) in Self.reasons { tints[.reason(reason)] = Self.shades(color).mapValues(\.color) }
        for (index, color) in Self.marks.enumerated() { tints[.streamer(index)] = Self.shades(color).mapValues(\.color) }
        self.tints = tints
    }

    /// Look 2 of the design: he steps out of his card, and the room has the colour of the reason.
    static let cutouts = ClipsSkin(look: .cutouts)
    /// Look 1: the same page with the picture of the clip on each card, for a person who wants it calmer.
    static let stickers = ClipsSkin(look: .stickers)
    static func of(_ look: Look) -> ClipsSkin { look == .cutouts ? cutouts : stickers }
}

/// The letters of the window. Rounded ones for what you look at, plain ones for what you read.
enum ClipsFont {
    static func page(_ size: CGFloat = 46) -> Font { .system(size: size, weight: .black, design: .rounded) }
    static func part(_ size: CGFloat = 20) -> Font { .system(size: size, weight: .heavy, design: .rounded) }
    static func name(_ size: CGFloat = 13.5) -> Font { .system(size: size, weight: .bold, design: .rounded) }
    static func label(_ size: CGFloat = 13) -> Font { .system(size: size, weight: .semibold, design: .rounded) }
    static func read(_ size: CGFloat = 13) -> Font { .system(size: size) }
    static func strong(_ size: CGFloat = 13) -> Font { .system(size: size, weight: .semibold) }
    /// How much closer the large letters stand. SF Pro Rounded brings most of it for its size already.
    static func tracking(_ size: CGFloat) -> CGFloat { size >= 27 ? 0 : size >= 18 ? -0.02 * size : 0 }
}

/// The measures that more than one page needs.
enum ClipsMeasure {
    static let edge: CGFloat = 24
    static let cardGap: CGFloat = 18.5
    static let tileGap: CGFloat = 12
    static let card = CGSize(width: 126, height: 170)
    static let wallCard = CGSize(width: 126, height: 164)
    static let cardCorner: CGFloat = 20
    static let panelCorner: CGFloat = 26
    /// How far a head stands over the upper edge of its card.
    static let head: CGFloat = 24
}

private struct ClipsSkinKey: EnvironmentKey {
    static let defaultValue = ClipsSkin.cutouts
}

extension EnvironmentValues {
    var clipsSkin: ClipsSkin {
        get { self[ClipsSkinKey.self] }
        set { self[ClipsSkinKey.self] = newValue }
    }
}
