import AppKit
import SwiftUI

/// Whether a view has its cursor on the stack. What was pushed is popped once, also when the view is turned off or goes
/// away under the pointer, so no later pop takes the cursor of another view.
struct EditorCursorHold: Equatable {
    enum Step { case push, pop }

    private(set) var isPushed = false

    mutating func pointer(inside: Bool, enabled: Bool) -> Step? {
        let wanted = inside && (enabled || isPushed)
        guard wanted != isPushed else { return nil }
        isPushed = wanted
        return wanted ? .push : .pop
    }
}

private struct EditorCursor: ViewModifier {
    let cursor: NSCursor
    @State private var hold = EditorCursorHold()
    @Environment(\.isEnabled) private var isEnabled

    func body(content: Content) -> some View {
        content
            .onHover { point($0) }
            .onChange(of: isEnabled) { _, enabled in if !enabled { point(false) } }
            .onDisappear { point(false) }
    }

    private func point(_ inside: Bool) {
        switch hold.pointer(inside: inside, enabled: isEnabled) {
        case .push: cursor.push()
        case .pop: NSCursor.pop()
        case nil: break
        }
    }
}

public extension View {
    /// The arrows to both sides while the pointer is over something that is dragged sideways.
    func editorResizeCursor() -> some View { modifier(EditorCursor(cursor: .resizeLeftRight)) }
}
