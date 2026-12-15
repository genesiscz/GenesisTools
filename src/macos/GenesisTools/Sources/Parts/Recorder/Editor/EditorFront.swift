import AppKit

/// Brings an editor window forward when it opens with focus. The request comes over the recorder service while another
/// app (a terminal) is active, and since macOS 14 an app comes forward only when the active app yields to it, so
/// `NSApp.activate` from this background face is refused: the window opened behind the terminal. The face's own
/// request to System Events is refused the same way (measured 2026-12-15), so the caller in the terminal makes the face
/// frontmost (`hostOpenEditor` in src/recorder/lib/service-client.ts, with the pid `window.open` answers). Here the
/// window at least goes in front of the other apps' windows when the activation did not take.
@MainActor
enum EditorFront {
    static func bring(_ window: NSWindow) {
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak window] in
            guard let window, !NSApp.isActive else { return }
            window.orderFrontRegardless()
            HubPerf.log("recorder.editor: activation refused; window ordered in front, the caller makes the face frontmost")
        }
    }
}
