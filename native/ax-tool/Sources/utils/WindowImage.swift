import CoreGraphics
import SnapshotSupport

/// The picture of one window, without its shadow, in the pixels of its display.
///
/// macOS sends every screenshot through its capture service, which serves one connection for each app identity, and
/// all our helpers have the same one. When a helper starts while another one still has a connection, the two push each
/// other out for a moment. A request in that moment is lost, and the call then does not return for more than 20 s
/// (measured on macOS 27.2, 2026-12-22). A good request takes 8 to 50 ms.
func windowImage(_ id: CGWindowID) -> CGImage? {
    askAgain(limits: [1, 2, 4]) {
        CGWindowListCreateImage(.null, .optionIncludingWindow, id, [.boundsIgnoreFraming, .bestResolution])
    }
}
