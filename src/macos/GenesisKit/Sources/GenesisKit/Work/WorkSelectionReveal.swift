import AppKit
import SwiftUI

/// Where the selected Work row is on screen. A key step scrolls only when its row is not wholly visible; a click
/// never scrolls. Only the selected row carries the marker view, so the rows at rest pay nothing for it.
@MainActor
public final class WorkSelectionReveal {
    fileprivate weak var marker: NSView?
    fileprivate var ref: String?

    public init() {}

    /// True when the selected row `ref` is wholly inside its scroll view, false when part of it is outside, nil when
    /// the row is not built (a lazy list far from it) or not in a scroll view.
    public func isFullyVisible(_ ref: String) -> Bool? {
        guard self.ref == ref, let marker, marker.window != nil,
              let clip = marker.enclosingScrollView?.contentView else { return nil }
        let frame = marker.convert(marker.bounds, to: clip)
        let shown = clip.bounds
        return frame.minY >= shown.minY - 0.5 && frame.maxY <= shown.maxY + 0.5
    }
}

private struct WorkSelectionRevealKey: EnvironmentKey {
    static let defaultValue: WorkSelectionReveal? = nil
}

public extension EnvironmentValues {
    /// The list's reveal; the selected row registers its marker there.
    var workSelectionReveal: WorkSelectionReveal? {
        get { self[WorkSelectionRevealKey.self] }
        set { self[WorkSelectionRevealKey.self] = newValue }
    }
}

/// An empty AppKit view behind the selected row, the size of the row: its frame in the clip view says what is shown.
struct WorkSelectedRowMarker: NSViewRepresentable {
    let ref: String
    let reveal: WorkSelectionReveal

    func makeNSView(context: Context) -> MarkerView {
        let view = MarkerView()
        view.attach(ref, to: reveal)
        return view
    }

    func updateNSView(_ view: MarkerView, context: Context) { view.attach(ref, to: reveal) }

    static func dismantleNSView(_ view: MarkerView, coordinator: ()) { view.detach() }

    final class MarkerView: NSView {
        private weak var reveal: WorkSelectionReveal?

        override func hitTest(_ point: NSPoint) -> NSView? { nil }
        override func isAccessibilityElement() -> Bool { false }

        func attach(_ ref: String, to reveal: WorkSelectionReveal) {
            self.reveal = reveal
            reveal.marker = self
            reveal.ref = ref
        }

        func detach() {
            guard let reveal, reveal.marker === self else { return }
            reveal.marker = nil
            reveal.ref = nil
        }
    }
}
