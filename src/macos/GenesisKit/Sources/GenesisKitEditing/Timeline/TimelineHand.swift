import AppKit
import SwiftUI

public extension View {
    /// Two fingers move and pinch the timeline under the pointer: `pan` hears points to the right, `zoom` a factor and the
    /// x it goes round. A scroll that goes up and down stays with the list around it, and with Command it zooms.
    func timelineHand(pan: @escaping (CGFloat) -> Void, zoom: @escaping (_ factor: Double, _ x: CGFloat) -> Void) -> some View {
        background(TimelineHand(pan: pan, zoom: zoom))
    }
}

/// Hears the wheel and the pinch over its own frame. A view of its own in front would take the clicks too.
private struct TimelineHand: NSViewRepresentable {
    let pan: (CGFloat) -> Void
    let zoom: (Double, CGFloat) -> Void

    final class Hand: NSView {
        var pan: (CGFloat) -> Void = { _ in }
        var zoom: (Double, CGFloat) -> Void = { _, _ in }
        private var monitor: Any?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = window == nil ? nil : NSEvent.addLocalMonitorForEvents(matching: [.scrollWheel, .magnify]) { [weak self] event in
                MainActor.assumeIsolated { self?.takes(event) == true } ? nil : event
            }
        }

        func takes(_ event: NSEvent) -> Bool {
            guard event.window === window, !isHiddenOrHasHiddenAncestor else { return false }
            let point = convert(event.locationInWindow, from: nil)
            guard visibleRect.contains(point) else { return false }
            if event.type == .magnify {
                zoom(1 + Double(event.magnification), point.x)
                return true
            }
            let fast: CGFloat = event.hasPreciseScrollingDeltas ? 1 : 12
            if event.modifierFlags.contains(.command) {
                zoom(exp(Double(event.scrollingDeltaY * fast) / 120), point.x)
                return true
            }
            guard abs(event.scrollingDeltaX) > abs(event.scrollingDeltaY) else { return false }
            pan(-event.scrollingDeltaX * fast)
            return true
        }
    }

    func makeNSView(context: Context) -> Hand { Hand() }

    func updateNSView(_ view: Hand, context: Context) {
        view.pan = pan
        view.zoom = zoom
    }

    static func dismantleNSView(_ view: Hand, coordinator: ()) { view.removeFromSuperview() }
}
