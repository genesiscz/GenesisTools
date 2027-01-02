import GenesisKitBase
import SwiftUI

/// What stood around a light field before the field changed it.
struct AroundField {
    let scheme: ColorScheme
    let skin: EditorSkin
    let look: KitLook
}

private struct AroundFieldKey: EnvironmentKey { static let defaultValue: AroundField? = nil }

extension EnvironmentValues {
    var aroundField: AroundField? {
        get { self[AroundFieldKey.self] }
        set { self[AroundFieldKey.self] = newValue }
    }
}

public extension View {
    /// A field that is light on a dark Mac too (the head of a page, the white bar over an element): what stands on it is drawn
    /// as on a light Mac. Its popovers need `popoverFace()`.
    func lightField() -> some View { modifier(LightField()) }

    /// The content of a popover that opens from a light field. A popover is a window with the ground of the app, and the
    /// letters that it gets from the field are dark: on a dark Mac nobody could read them.
    func popoverFace() -> some View { modifier(PopoverFace()) }
}

private struct LightField: ViewModifier {
    @Environment(\.aroundField) private var around
    @Environment(\.colorScheme) private var scheme
    @Environment(\.editorSkin) private var skin
    @Environment(\.kitLook) private var look

    func body(content: Content) -> some View {
        content
            .environment(\.colorScheme, .light)
            .environment(\.aroundField, around ?? AroundField(scheme: scheme, skin: skin, look: look))
    }
}

private struct PopoverFace: ViewModifier {
    @Environment(\.aroundField) private var around
    @Environment(\.colorScheme) private var scheme
    @Environment(\.editorSkin) private var skin
    @Environment(\.kitLook) private var look

    func body(content: Content) -> some View {
        content
            .foregroundStyle(.primary)
            .tint(around == nil ? nil : Color.accentColor)
            .environment(\.colorScheme, around?.scheme ?? scheme)
            .environment(\.editorSkin, around?.skin ?? skin)
            .kitLook(around?.look ?? look)
            .environment(\.aroundField, nil)
    }
}
