import SwiftUI

/// How a tool is called and how it looks, the same in every editor.
public struct ToolName: Identifiable, Equatable, Sendable {
    /// The tools stand in groups with a thin gap between them: 14 names in one row are hard to scan.
    public enum Group: Int, Sendable { case whole, picture, words, onTop, sound, seek, check, head }

    public let id: EditorToolID
    /// The name on its page.
    public let title: String
    /// The short name under the sign.
    public let word: String
    /// An SF Symbol.
    public let symbol: String
    /// `head`: its key stands in the head of the window and not among the signs.
    public let group: Group
    /// The colour of the tool: its sign, the field that it opens, and its blocks on the timeline. Black words stand on it. It is
    /// made once and is the same on a dark and on a light Mac: two colours that follow the Mac are never equal, and then every
    /// control of a page draws at each step of a hand.
    public let color: Color
    /// As a small sign on a white window the colour is a quarter darker, or sand and yellow would not be seen.
    public let signColor: Color
    /// The foot under a raised tile of this colour.
    let footColor: Color

    init(_ group: Group, _ id: String, _ title: String, word: String? = nil, _ symbol: String, _ hex: UInt32) {
        self.group = group
        self.id = EditorToolID(id)
        self.title = title
        self.word = word ?? title
        self.symbol = symbol
        color = Color(.sRGB, red: Double(hex >> 16 & 0xFF) / 255, green: Double(hex >> 8 & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
        signColor = EditorSkin.pair(hex, Self.darker(hex, 0.72))
        footColor = EditorSkin.pair(Self.darker(hex, 0.55), Self.darker(hex, 0.7))
    }

    private static func darker(_ hex: UInt32, _ share: Double) -> UInt32 {
        [16, 8, 0].reduce(UInt32(0)) { $0 | UInt32(Double(hex >> $1 & 0xFF) * share) << $1 }
    }
}

/// The one table of the tools: name, sign, colour, group and order. A part of the app gives pages and never names, so the
/// same tool has the same name and the same place in every editor.
public enum ToolNames {
    public static let table: [ToolName] = [
        ToolName(.whole, "clip", "The clip", "film.fill", 0xF5F5F7),
        ToolName(.picture, "cut", "Cut", "scissors", 0xE9C58C),
        // Only for a video of two clips or more; in one clip the joins stay in Cut.
        ToolName(.picture, "transitions", "Transitions", "rectangle.righthalf.inset.filled.arrow.right", 0x66DDD0),
        ToolName(.picture, "layout", "Layout", "rectangle.split.1x2.fill", 0x57C0FF),
        ToolName(.picture, "frame", "Frame", "aspectratio.fill", 0xA7BCDC),
        ToolName(.picture, "zoom", "Zoom and motion", word: "Zoom", "plus.magnifyingglass", 0xB49CFF),
        ToolName(.words, "words", "Words", "text.quote", 0xFFC93C),
        ToolName(.words, "captions", "Captions", "captions.bubble.fill", 0xE6DDC8),
        ToolName(.words, "text", "Text", "textformat", 0xFF8242),
        ToolName(.words, "notes", "Notes", "person.text.rectangle.fill", 0xFF9D8C),
        ToolName(.onTop, "picture", "Picture", "photo.fill", 0xB7CBD9),
        ToolName(.onTop, "mark", "Mark", "arrow.up.right", 0xC6E64A),
        ToolName(.onTop, "hide", "Hide", "eye.slash.fill", 0x9A9AA3),
        ToolName(.sound, "colour", "Colour", "camera.filters", 0xF2A7C3),
        ToolName(.sound, "sound", "Sound", "speaker.wave.2.fill", 0x4FD394),
        ToolName(.sound, "effects", "Effects", "wand.and.stars", 0xFF86BB),
        ToolName(.seek, "cursor", "Cursor and clicks", word: "Cursor", "cursorarrow.rays", 0xDBA6F0),
        ToolName(.seek, "find", "Find on the screen", word: "Find", "text.magnifyingglass", 0xF0E27A),
        ToolName(.check, "check", "Check", "checkmark.seal.fill", 0xF5F5F7),
        ToolName(.head, "export", "Export", "square.and.arrow.up.fill", 0xD3D7E0),
    ]

    private static let places = Dictionary(uniqueKeysWithValues: table.enumerated().map { ($1.id, $0) })

    /// Where a tool stands in every editor; nil for an id that has no name.
    static func place(_ id: EditorToolID) -> Int? { places[id] }

    /// A tool without a name shows its id, so that a wrong one is seen and does not crash a window.
    public static subscript(_ id: EditorToolID) -> ToolName {
        places[id].map { table[$0] } ?? ToolName(.check, id.rawValue, id.rawValue, "questionmark", 0x9A9AA3)
    }
}

public extension EditorToolID {
    static let clip = EditorToolID("clip")
    static let cut = EditorToolID("cut"), transitions = EditorToolID("transitions"), layout = EditorToolID("layout"), frame = EditorToolID("frame")
    static let zoom = EditorToolID("zoom"), words = EditorToolID("words"), captions = EditorToolID("captions"), text = EditorToolID("text")
    static let notes = EditorToolID("notes"), picture = EditorToolID("picture"), mark = EditorToolID("mark"), hide = EditorToolID("hide")
    static let colour = EditorToolID("colour"), sound = EditorToolID("sound"), effects = EditorToolID("effects"), cursor = EditorToolID("cursor")
    static let find = EditorToolID("find"), check = EditorToolID("check"), export = EditorToolID("export")
}
