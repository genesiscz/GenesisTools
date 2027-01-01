//
//  BenchAccessibilityClient.swift
//
//  An accessibility client inside the bench's own process, so that a bench pays what a live window pays.
//

import AppKit
import ApplicationServices

/// The hub turns it on with `GENESIS_HUB_BENCH_AX=1`, the Clips and recorder benches unless `GENESIS_BENCH_AX=0`. The bench is its own assistive client, the way dictation, a window manager
/// or `tools control` is one in a live session. It reads the whole accessibility tree through the AX
/// API (the path an outside app takes), then asks for the focused element every 0.5 s. From the first
/// read on, SwiftUI keeps accessibility nodes for the window and updates their focus after every
/// change, which a bench with no client never pays: the Activity filter click cost 90 ms of main
/// thread in a bench and about a second in the live hub, whose stall stacks were that focus update.
/// A call on the app's own pid is answered in the calling thread, and SwiftUI answers only on the
/// main thread, so the client runs there. Needs the Accessibility grant (a process started from a
/// trusted terminal has it).
@MainActor
public enum BenchAccessibilityClient {
    private static var poll: Timer?

    /// Reads the tree and starts the focus poll; returns how many elements the read visited.
    public static func start() -> Int {
        let app = AXUIElementCreateApplication(getpid())
        var count = 0
        func walk(_ element: AXUIElement, depth: Int) {
            guard depth > 0, count < 50_000 else { return }
            count += 1
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value) == .success,
                  let children = value as? [AXUIElement] else { return }
            for child in children {
                walk(child, depth: depth - 1)
            }
        }
        walk(app, depth: 40)
        poll?.invalidate()
        poll = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in
            var focused: CFTypeRef?
            _ = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &focused)
        }
        return count
    }
}
