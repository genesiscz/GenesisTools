import CoreGraphics
import SnapshotSupport

/// The picture of one window, without its shadow, in the pixels of its display. A good request takes 8 to 50 ms.
///
/// macOS sends every screenshot through its capture service, which reports each client that starts or ends to Control
/// Center. These reports run one after the other at 0.2 to 0.35 s each, sometimes in a burst after 10 s, and the
/// service answers no picture meanwhile (macOS 27.2, 2026-12-22: 16 reports stopped the pictures for 3.3 s, 24 for
/// 8.5 s). A request from that time is often never answered at all, so it is asked again. One session makes two
/// reports, however many pictures it takes: keep one process open, and do not start one for each picture.
func windowImage(_ id: CGWindowID) -> CGImage? {
    askAgain(limits: [1, 2, 4]) {
        CGWindowListCreateImage(.null, .optionIncludingWindow, id, [.boundsIgnoreFraming, .bestResolution])
    }
}
