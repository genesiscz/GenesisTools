import GenesisKit
import SwiftUI

/// A small button of a page, with the same words as a `GhostButton`: a key in the raised look, and the outlined button of the kit
/// in the classic one.
public struct PageKey: View {
    let title: String
    let symbol: String?
    let tooltip: String
    let fullWidth: Bool
    let identifier: String?
    let action: () -> Void
    @Environment(\.editorSkin) private var skin

    public init(_ title: String, symbol: String? = nil, tooltip: String, fullWidth: Bool = false, identifier: String? = nil, action: @escaping () -> Void) {
        self.title = title
        self.symbol = symbol
        self.tooltip = tooltip
        self.fullWidth = fullWidth
        self.identifier = identifier
        self.action = action
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.pageKey")
        if skin.look == .cutout {
            named(Button(action: action) { words }.buttonStyle(EditorKeyStyle(height: fullWidth ? 34 : 27, fills: fullWidth)))
        } else if let symbol {
            GhostButton(title, symbol: symbol, tooltip: tooltip, fullWidth: fullWidth, identifier: identifier, action: action)
        } else {
            named(Button(title, action: action).buttonStyle(.genHoverPlain()))
        }
    }

    @ViewBuilder private var words: some View {
        if let symbol { Label(title, systemImage: symbol) } else { Text(verbatim: title) }
    }

    private func named(_ button: some View) -> some View {
        button.instantTooltip(tooltip).accessibilityLabel(Text(verbatim: title)).accessibilityIdentifier(identifier ?? "")
    }
}

/// A field of a page that an agent can fill too: its accessibility write reaches the text, as typing does.
public struct PageField: View {
    @Binding var text: String
    let prompt: String
    let label: String?
    let identifier: String?
    let focusOnAppear: Bool
    let onCancel: (() -> Void)?
    let onSubmit: () -> Void
    @State private var isTyping = false
    /// Clicks on the edge of the box, which is not the field of the system.
    @State private var clicks = 0
    @Environment(\.editorSkin) private var skin

    public init(_ prompt: String, text: Binding<String>, label: String? = nil, identifier: String? = nil, focusOnAppear: Bool = false,
                onCancel: (() -> Void)? = nil, onSubmit: @escaping () -> Void = {}) {
        _text = text
        self.prompt = prompt
        self.label = label
        self.identifier = identifier
        self.focusOnAppear = focusOnAppear
        self.onCancel = onCancel
        self.onSubmit = onSubmit
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.pageField")
        let isBoxed = skin.look == .cutout
        let field = AgentTextField(prompt, text: $text, label: label, identifier: identifier, isPlain: isBoxed, focusOnAppear: focusOnAppear, focusRequests: clicks,
                                   onTyping: { isTyping = $0 }, onCancel: onCancel, onSubmit: onSubmit)
        if isBoxed {
            field.frame(height: 18).modifier(FieldBox(isTyping: isTyping)).onTapGesture { clicks += 1 }
        } else {
            field.frame(height: 22)
        }
    }
}

public extension View {
    /// The look of a text field on a page: the box of the numbers beside it, with a ring while somebody types. In the classic look
    /// it is the field of the system.
    func pageField() -> some View { modifier(PageFieldLook()) }
}

private struct PageFieldLook: ViewModifier {
    @FocusState private var isTyping: Bool
    @Environment(\.editorSkin) private var skin

    func body(content: Content) -> some View {
        if skin.look == .cutout {
            content.textFieldStyle(.plain).focused($isTyping).modifier(FieldBox(isTyping: isTyping)).onTapGesture { isTyping = true }
        } else {
            content.textFieldStyle(.roundedBorder)
        }
    }
}

private struct FieldBox: ViewModifier {
    let isTyping: Bool
    @Environment(\.editorSkin) private var skin
    @Environment(\.aroundField) private var around

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)
        content
            .font(.system(size: 13, weight: .medium, design: skin.letters))
            .foregroundStyle(skin.colors.text)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(minHeight: 30)
            // On the coloured head of a page a field is paper, as its keys are.
            .background(around == nil ? skin.colors.well : .white, in: shape)
            .overlay { if isTyping { shape.strokeBorder(skin.colors.accent, lineWidth: 1.5) } }
            .contentShape(Rectangle())
    }
}
