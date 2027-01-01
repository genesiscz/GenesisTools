import SwiftUI

extension EditorSkin {
    /// The blocks of the recording editor in the colours of the system: that editor is always dark, and this window is not.
    static let clips: EditorSkin = {
        var skin = EditorSkin.classic
        skin.colors.accent = ClipsSkin.cutouts(.text)
        skin.colors.text = ClipsSkin.cutouts(.text)
        skin.colors.dim = ClipsSkin.cutouts(.second)
        skin.letters = .rounded
        return skin
    }()

    /// The same on the coloured field of an effect.
    static let panel: EditorSkin = {
        var skin = EditorSkin.clips
        skin.colors.accent = ClipsSkin.cutouts(.ink)
        skin.colors.text = ClipsSkin.cutouts(.ink)
        skin.colors.dim = ClipsSkin.cutouts(.inkSecond)
        return skin
    }()
}
