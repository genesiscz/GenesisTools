import AppKit
import SwiftUI

/// How the editing blocks look. A window hands one value down (`.environment(\.editorSkin, …)`) and every block below
/// reads it, so a new look is a new value and no change of a block. `.classic` is the recording editor's own look.
public struct EditorSkin: Equatable, Sendable {
    /// What a block draws in another form and not only in another colour.
    public enum Look: String, Sendable {
        /// Flat bars on a dark window.
        case classic
        /// The look of the Clips window: raised blocks and keys, thick sliders, a hill for the sound, dark and light.
        case cutout
    }

    public struct Colors: Equatable, Sendable {
        public var window: Color
        public var panel: Color
        public var lane: Color
        /// Behind the picture.
        public var stage: Color
        /// The ground of a number, a menu and a chosen row on a page.
        public var well: Color
        public var hairline: Color
        public var accent: Color
        public var playhead: Color
        /// The frame of a selected clip.
        public var selected: Color
        public var text: Color
        public var dim: Color
        /// The sound of the whole movie, and of one track under its row.
        public var sound: Color
        public var trackSound: Color
    }

    /// What a block on a lane stands for. Open, so that a window can name kinds of its own.
    public struct BlockKind: Hashable, Sendable {
        public let id: String
        public init(_ id: String) { self.id = id }

        public static let zoom = BlockKind("zoom")
        public static let hide = BlockKind("hide")
        public static let spotlight = BlockKind("spotlight")
        public static let text = BlockKind("text")
        public static let note = BlockKind("note")
        public static let shape = BlockKind("shape")
        public static let speed = BlockKind("speed")
        public static let cameraHide = BlockKind("cameraHide")
    }

    /// The colour of a block, and of the words on it.
    public struct BlockLook: Equatable, Sendable {
        public var fill: Color
        public var ink: Color

        public init(fill: Color, ink: Color) {
            self.fill = fill
            self.ink = ink
        }
    }

    public struct Shapes: Equatable, Sendable {
        /// A block that fills its lane, and one of several rows.
        public var block: CGFloat
        public var smallBlock: CGFloat
        public var lane: CGFloat
        public var clip: CGFloat
        public var band: CGFloat
        /// How strong a block that is not selected shows.
        public var restingBlock: Double
        /// How high a block is that has its lane for itself, and one of several rows.
        public var blockHeight: CGFloat
        public var rowHeight: CGFloat
        /// The darker foot under a block and a key (0: they are flat).
        public var edge: CGFloat
    }

    /// The look of a button in the inspector.
    public struct KeyLook: Equatable, Sendable {
        public var fill: Color
        public var radius: CGFloat
        /// The words of a button that deletes.
        public var warning: Color
        /// The foot of a raised key.
        public var edge: Color
        /// The one key of a page that a person presses most.
        public var main: Color
        public var mainInk: Color
        public var mainEdge: Color
    }

    public var look: Look
    public var colors: Colors
    public var blocks: [BlockKind: BlockLook]
    public var shapes: Shapes
    public var key: KeyLook
    /// The letters of blocks, tags and the ruler.
    public var letters: Font.Design

    /// What a hand has marked: the accent of the Mac, or the one of the look.
    public var mark: Color { look == .cutout ? colors.accent : .accentColor }

    /// A time as this look writes it: "0:06" in the new one, where a leading zero says nothing.
    public func short(_ time: String) -> String {
        look == .cutout && time.count > 4 && time.hasPrefix("0") && time.dropFirst(2).first == ":" ? String(time.dropFirst()) : time
    }

    /// A kind that the skin does not name takes the accent.
    public func block(_ kind: BlockKind) -> BlockLook { blocks[kind] ?? BlockLook(fill: colors.accent, ink: .white) }

    /// Near-black lanes, the blue of a zoom, the red playhead, the white frame of a selected clip (as on a selected zoom;
    /// yellow read as a warning). Dark text on the light blocks, white on the others.
    public static let classic: EditorSkin = {
        let dark = Color.black.opacity(0.78)
        let accent = Color(red: 0.04, green: 0.45, blue: 0.98)
        return EditorSkin(
            look: .classic,
            colors: Colors(window: Color(white: 0.105), panel: Color(white: 0.135), lane: Color(white: 0.17),
                           stage: Color(white: 0.105), well: .white.opacity(0.08),
                           hairline: .white.opacity(0.08), accent: accent, playhead: Color(red: 0.98, green: 0.27, blue: 0.27),
                           selected: .white.opacity(0.95), text: .white.opacity(0.88), dim: .white.opacity(0.5),
                           sound: Color(red: 0.35, green: 0.82, blue: 0.55), trackSound: .green),
            blocks: [
                .zoom: BlockLook(fill: accent, ink: .white),
                .hide: BlockLook(fill: Color(red: 1, green: 0.62, blue: 0.2), ink: dark),
                .spotlight: BlockLook(fill: Color(red: 1, green: 0.88, blue: 0.45), ink: dark),
                .text: BlockLook(fill: Color(red: 0.3, green: 0.85, blue: 0.5), ink: dark),
                .shape: BlockLook(fill: Color(red: 1, green: 0.45, blue: 0.35), ink: dark),
                .speed: BlockLook(fill: Color(red: 0.7, green: 0.55, blue: 1), ink: .white),
                .cameraHide: BlockLook(fill: Color(red: 0.35, green: 0.78, blue: 0.95), ink: dark),
            ],
            shapes: Shapes(block: 7, smallBlock: 5, lane: 7, clip: 8, band: 6, restingBlock: 0.8, blockHeight: 30, rowHeight: 18, edge: 0),
            key: KeyLook(fill: .white.opacity(0.08), radius: 7, warning: Color(red: 1, green: 0.45, blue: 0.42), edge: .clear,
                         main: accent, mainInk: .white, mainEdge: .clear),
            letters: .default)
    }()

    /// The look of the editors that are made of tools. The numbers are the ones of ClipsSkin in the Clips window; each colour is
    /// a pair for a dark and a light Mac. A block has the colour of its tool, and black words stand on it.
    public static let cutout: EditorSkin = {
        let ink = Color(red: 0.067, green: 0.067, blue: 0.067), text = pair(0xF5F5F7, 0x1D1D1F)
        func block(_ tool: EditorToolID) -> BlockLook { BlockLook(fill: ToolNames[tool].color, ink: ink) }
        return EditorSkin(
            look: .cutout,
            colors: Colors(window: pair(0x17171A, 0xFFFFFF), panel: pair(0x26262B, 0xF0EFEC), lane: pair(0x26262B, 0xF0EFEC),
                           stage: pair(0x251C1A, 0xFFEAE2), well: pair(0xFFFFFF, 0x000000, 0.075, 0.06),
                           hairline: pair(0xFFFFFF, 0x000000, 0.09, 0.1), accent: pair(0xB49CFF, 0x7A5BD8), playhead: text,
                           selected: text, text: text, dim: pair(0xEBEBF5, 0x32323A, 0.64, 0.76),
                           sound: pair(0x4FD394, 0x4FD394), trackSound: pair(0x4FD394, 0x4FD394)),
            blocks: [
                .zoom: block(.zoom), .hide: block(.hide), .spotlight: block(.hide), .text: block(.text), .note: block(.notes), .shape: block(.mark), .speed: block(.cut),
                .cameraHide: block(.picture),
            ],
            shapes: Shapes(block: 9, smallBlock: 7, lane: 9, clip: 12, band: 9, restingBlock: 1, blockHeight: 24, rowHeight: 21, edge: 3),
            key: KeyLook(fill: pair(0x34343B, 0xF1F0EC), radius: 11, warning: pair(0xFF8A80, 0xC4261D), edge: pair(0x0C0C0E, 0xCBC9C2),
                         main: pair(0xFFFFFF, 0x1B1B1E), mainInk: pair(0x111111, 0xFFFFFF), mainEdge: pair(0xB9BCC6, 0x000000)),
            letters: .rounded)
    }()

    /// The same on the coloured field of a tool: black words, and the keys are paper.
    public func onPanel(of tool: EditorToolID? = nil) -> EditorSkin {
        let ink = Color(red: 0.067, green: 0.067, blue: 0.067)
        var skin = self
        (skin.colors.text, skin.colors.dim, skin.colors.accent) = (ink, ink.opacity(0.72), ink)
        (skin.colors.hairline, skin.colors.well) = (.black.opacity(0.14), .black.opacity(0.1))
        // A switch that is on is green, and nobody would see it on the green field of the sound.
        if tool == .sound { skin.colors.sound = ink }
        skin.key = KeyLook(fill: .white, radius: key.radius, warning: Color(red: 0.7, green: 0.08, blue: 0.05), edge: .black.opacity(0.35), main: ink, mainInk: .white,
                           mainEdge: .black)
        return skin
    }

    /// The page of a tool: its sliders have the tool's colour, and its keys stand out from the ground of the page.
    public func onPage(of tool: EditorToolID) -> EditorSkin {
        var skin = colored(ToolNames[tool].color)
        skin.key.fill = Self.pageKey
        return skin
    }

    /// Made once, or no page would be equal to the one before.
    private static let pageKey = pair(0x34343B, 0xFFFFFF)

    func colored(_ accent: Color) -> EditorSkin {
        var skin = self
        skin.colors.accent = accent
        return skin
    }

    /// A colour for a dark and a light Mac, with how strong it is on each.
    public static func pair(_ dark: UInt32, _ light: UInt32, _ darkStrength: Double = 1, _ lightStrength: Double = 1) -> Color {
        func color(_ hex: UInt32, _ strength: Double) -> NSColor {
            NSColor(srgbRed: Double(hex >> 16 & 0xFF) / 255, green: Double(hex >> 8 & 0xFF) / 255, blue: Double(hex & 0xFF) / 255, alpha: strength)
        }
        let (night, day) = (color(dark, darkStrength), color(light, lightStrength))
        return Color(nsColor: NSColor(name: nil) { $0.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? night : day })
    }
}

private struct EditorSkinKey: EnvironmentKey {
    static let defaultValue = EditorSkin.classic
}

public extension EnvironmentValues {
    var editorSkin: EditorSkin {
        get { self[EditorSkinKey.self] }
        set { self[EditorSkinKey.self] = newValue }
    }
}
