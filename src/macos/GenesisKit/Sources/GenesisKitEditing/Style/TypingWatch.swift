import AppKit
import SwiftUI

public extension View {
    /// For a field that keeps what was typed until the typing ends. A click anywhere else in the window ends it BEFORE
    /// the click counts: a key that acts on the value would otherwise take the old one, and the typed one would wait in
    /// the field for the next thing that is chosen. `end` writes what was typed; it may be called a second time.
    ///
    /// `selectsAll`: the click that gives the field the keys chooses the whole value, so the next digit replaces it. A
    /// drag over a part still chooses the part.
    func endsTyping(atAClickElsewhereWhile types: Bool, selectsAll: Bool = false, _ end: @escaping () -> Void) -> some View {
        background(TypingWatch(types: types, selectsAll: selectsAll, end: end))
    }
}

private struct TypingWatch: NSViewRepresentable {
    let types: Bool
    let selectsAll: Bool
    let end: () -> Void

    func makeNSView(context: Context) -> TypingWatchView { TypingWatchView() }

    func updateNSView(_ view: TypingWatchView, context: Context) {
        view.end = end
        view.watch(types, selectsAll: selectsAll)
    }

    static func dismantleNSView(_ view: TypingWatchView, coordinator: Void) { view.watch(false, selectsAll: false) }
}

private final class TypingWatchView: NSView {
    var end: () -> Void = {}
    private var monitor: Any?

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    func watch(_ types: Bool, selectsAll: Bool) {
        guard types != (monitor != nil) else { return }
        if let monitor {
            NSEvent.removeMonitor(monitor)
            self.monitor = nil
            return
        }

        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] event in
            MainActor.assumeIsolated { self?.clicked(event) }
            return event
        }
        if selectsAll { Task { [weak self] in await self?.selectAll() } }
    }

    private func clicked(_ event: NSEvent) {
        guard let window, event.window === window, !bounds.contains(convert(event.locationInWindow, from: nil)) else { return }
        end()
        window.makeFirstResponder(nil)
    }

    /// The click sets its own caret when the button of the mouse comes up, so the choice waits for that.
    private func selectAll() async {
        let deadline = ContinuousClock.now + .seconds(1)
        while NSEvent.pressedMouseButtons & 1 == 1, ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(10)) }
        guard monitor != nil, NSEvent.pressedMouseButtons & 1 == 0, let editor = window?.firstResponder as? NSTextView, editor.isFieldEditor,
              editor.selectedRange().length == 0 else { return }
        editor.selectAll(nil)
    }
}
