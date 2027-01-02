import AppKit
import SwiftUI

public extension View {
    /// A field of a small window that takes the keys as soon as the window is there. A popover that a menu opened does not get
    /// them by itself: what a person types would go to the window behind, where one letter is a whole command.
    func typesAtOnce() -> some View { modifier(TypesAtOnce()) }
}

private struct TypesAtOnce: ViewModifier {
    @FocusState private var isTyping: Bool

    func body(content: Content) -> some View {
        content.focused($isTyping).background(KeyWindowMaker { isTyping = true })
    }
}

/// Makes its own window the key one when it comes into it, then says so.
private struct KeyWindowMaker: NSViewRepresentable {
    let isKey: () -> Void

    func makeNSView(context: Context) -> KeyView {
        let view = KeyView()
        view.isKey = isKey
        return view
    }

    func updateNSView(_ view: KeyView, context: Context) { view.isKey = isKey }

    final class KeyView: NSView {
        var isKey: () -> Void = {}

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard window != nil else { return }
            // The popover is not on the screen yet, and a window that is not there cannot take the keys.
            DispatchQueue.main.async { [weak self] in
                guard let self, let window else { return }
                if window.canBecomeKey { window.makeKey() }
                isKey()
            }
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}
