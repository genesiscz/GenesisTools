import SwiftUI

/// The look of the recording editor. Classic brings back the editor of before, with every number as it was.
enum EditorLook: String, CaseIterable {
    case cutout, classic

    static let key = "recorder.look"
    static func load(_ defaults: UserDefaults = .standard) -> EditorLook { defaults.string(forKey: key).flatMap(EditorLook.init) ?? .cutout }

    var title: String { self == .cutout ? "Colourful" : "Classic" }
    var detail: String { self == .cutout ? "Every tool has its colour, dark and light like the Mac." : "The dark editor of before." }
    var skin: EditorSkin { self == .cutout ? .cutout : .classic }
}

/// The skin of this editor. One value to change its whole look, and to take the change back. It holds for the life of the
/// process, because an open window must not be drawn in two looks.
enum RecorderSkin {
    static let current: EditorSkin = (fixed ?? EditorLook.load()).skin
    /// Set before the first view by a window that shows only the tools (RecorderDesk.swift): it has no classic look.
    nonisolated(unsafe) static var fixed: EditorLook?
    static var isCutout: Bool { current.look == .cutout }
    /// The title of a tab of the classic look.
    static let title: Font = .system(size: 15, weight: .semibold)
}

enum RecorderPalette {
    private static let colors = RecorderSkin.current.colors
    static let window = colors.window
    static let panel = colors.panel
    static let lane = colors.lane
    static let well = colors.well
    static let hairline = colors.hairline
    static let zoom = colors.accent
    static let playhead = colors.playhead
    static let selected = colors.selected
    static let text = colors.text
    static let dim = colors.dim
    /// The name of one value: quiet beside its control in the new look.
    static let label = RecorderSkin.isCutout ? colors.dim : colors.text
    /// The words of a small tag.
    static let badge: Color = RecorderSkin.isCutout ? colors.dim : KitPalette.dim

    /// Lines and rings over the ground of the window: white on the dark classic one, and the colour of the words in the new
    /// look, which can be light.
    static func ink(_ strength: Double) -> Color { RecorderSkin.isCutout ? colors.text.opacity(strength) : .white.opacity(strength) }
}
