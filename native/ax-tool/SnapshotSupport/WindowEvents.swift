import AppKit
import Darwin

/// What a verification pins before an event is posted.
public enum SnapshotVerifyTarget: Equatable {
    /// The element the snapshot captured, at the frame it was captured with.
    case element
    /// The window only, at its CG bounds. Used once a drag is under way.
    case window
}

public enum WindowEventError: Error, LocalizedError {
    case unavailable(String)
    public var errorDescription: String? {
        switch self {
        case .unavailable(let message): return message
        }
    }
}

/// Builds process-targeted events without posting them or moving the physical pointer.
public final class WindowEventFactory {
    private typealias SetLocation = @convention(c) (CGEvent, CGPoint) -> Void
    private let handle: UnsafeMutableRawPointer
    private let setLocation: SetLocation
    private let windowID: Int
    private let bounds: CGRect

    public init(windowID: Int, bounds: CGRect) throws {
        guard windowID > 0, bounds.width > 0, bounds.height > 0,
              let handle = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", RTLD_LAZY) else {
            throw WindowEventError.unavailable("window-addressed event support is unavailable")
        }
        guard let symbol = dlsym(handle, "CGEventSetWindowLocation") else {
            dlclose(handle)
            throw WindowEventError.unavailable("CGEventSetWindowLocation is unavailable; no event dispatched")
        }
        self.handle = handle
        self.setLocation = unsafeBitCast(symbol, to: SetLocation.self)
        self.windowID = windowID
        self.bounds = bounds
    }

    deinit { dlclose(handle) }

    /// Which thing a drag step must pin: the dragged element, or only the window.
    ///
    /// A drag verifies the element ONCE, before mouse-down, because from then on the
    /// element is supposed to move — that is what a drag is. Every later step pins the
    /// window instead. `verifyPoint` used to ignore this choice and assert the captured
    /// element frame on every step, so any drag that moved its own target aborted after
    /// the first movement and left a half-completed drag behind.
    public static func dragVerifyTarget(point: CGPoint, start: CGPoint) -> SnapshotVerifyTarget {
        point == start ? .element : .window
    }

    /// The frame a verify step must pin for a given target: the window's CG bounds once a drag
    /// is under way, the element's captured frame otherwise.
    ///
    /// This selection IS the drag regression. `dragVerifyTarget` only decides which target a
    /// step names; what that choice pins lived inline in a nested function, so it could be
    /// reverted with every test still green. It is a free function to keep both branches
    /// assertable.
    public static func expectedVerifyFrame(target: SnapshotVerifyTarget, windowBounds: CGRect,
                                           elementFrame: CGRect) -> CGRect {
        switch target {
        case .window: return windowBounds
        case .element: return elementFrame
        }
    }

    public func drag(start: CGPoint, points: [CGPoint], stepDelay: Double,
                     verify: (CGPoint) throws -> Void, post: (CGEvent) -> Void) throws {
        try drag(start: start, points: points, stepDelay: stepDelay, liveBounds: nil, verify: verify, post: post)
    }

    /// `liveBounds` is the `--allow-outside` drag: the path may leave the snapshot window, and the window may move with
    /// it (a panel dragged by its body). Each step reads where the window is now and computes the window-local location
    /// against that, so an app that converts `locationInWindow` to screen gets the global point; against the snapshot
    /// bounds a moving window saw every step off by the distance it had already moved. Only the start must lie inside.
    public func drag(start: CGPoint, points: [CGPoint], stepDelay: Double, liveBounds: (() -> CGRect?)?,
                     verify: (CGPoint) throws -> Void, post: (CGEvent) -> Void) throws {
        let down = try mouse(type: .leftMouseDown, point: start, clickCount: 1)
        var release = try mouse(type: .leftMouseUp, point: start, clickCount: 1)
        func postRelease() {
            if let liveBounds {
                // Posting the last move can move the window after its release event was allocated.
                // Refresh the local field without risking a new allocation after mouse-down.
                setLocation(release, snapshotWindowPoint(release.location, in: liveBounds() ?? bounds))
            }
            post(release)
        }
        try verify(start)
        post(down)
        do {
            for point in points {
                Thread.sleep(forTimeInterval: stepDelay)
                try verify(point)
                let frame = liveBounds.map { $0() ?? bounds }
                let move = try mouse(type: .leftMouseDragged, point: point, clickCount: 1, frame: frame)
                let nextRelease = try mouse(type: .leftMouseUp, point: point, clickCount: 1, frame: frame)
                post(move)
                release = nextRelease
            }
        } catch {
            postRelease()
            // A takeover keeps its own type, so the caller reports it as the terminal refusal it is.
            if error is UserTakeoverError {
                throw error
            }
            throw WindowEventError.unavailable("drag interrupted after mouse-down: \(error.localizedDescription); inspect the partial outcome")
        }
        postRelease()
    }

    public func scroll(point: CGPoint, deltaX: Int32, deltaY: Int32) throws -> CGEvent {
        guard bounds.contains(point), let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel,
            wheelCount: 2, wheel1: deltaY, wheel2: deltaX, wheel3: 0) else {
            throw WindowEventError.unavailable("could not allocate window-addressed scroll event")
        }
        event.location = point
        setLocation(event, snapshotWindowPoint(point, in: bounds))
        // WebKit's CoreGraphicsSPI.h names this private field kCGSEventWindowIDField.
        event.setIntegerValueField(CGEventField(rawValue: 51)!, value: Int64(windowID))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(windowID))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(windowID))
        return event
    }

    /// A plain CGEvent mouse event (`CGEvent(mouseEventSource:mouseType:mouseCursorPosition:mouseButton:)`) at
    /// the global `point`, with the window number fields and the window-local location set. The second
    /// right-click delivery, for a view that ignores the NSEvent-built `mouse` event. The window-local location
    /// is required: without it the event opened nothing on a background SwiftUI fixture (2026-10-15), because
    /// the app is not under the real pointer. Posted with `postToPid`, it never moves the pointer: only a post
    /// at the HID or session tap does.
    public func pidMouse(type: CGEventType, button: CGMouseButton, point: CGPoint, clickCount: Int) throws -> CGEvent {
        guard point.x.isFinite, point.y.isFinite, bounds.contains(point),
              let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
            throw WindowEventError.unavailable("mouse point is outside snapshot window \(windowID); no event dispatched")
        }
        setLocation(event, snapshotWindowPoint(point, in: bounds))
        event.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))
        // WebKit's CoreGraphicsSPI.h names this private field kCGSEventWindowIDField.
        event.setIntegerValueField(CGEventField(rawValue: 51)!, value: Int64(windowID))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(windowID))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(windowID))
        return event
    }

    /// A foreground click enters the global HID stream; a background click keeps the window-addressed route.
    /// The gate owns the matching release, including when the user takes over after mouse-down.
    public func pressClick(point: CGPoint, button: CGMouseButton, clickCount: Int, modifiers: CGEventFlags,
                           background: Bool, pid: pid_t, gate: SyntheticInputGate,
                           post: @escaping (CGEvent, pid_t?) -> Void = { event, target in
                               event.markSynthetic()
                               if let target { event.postToPid(target) } else { event.post(tap: .cghidEventTap) }
                           }) throws -> SyntheticInputGate.Held {
        let types: (CGEventType, CGEventType, NSEvent.EventType, NSEvent.EventType)
        switch button {
        case .left: types = (.leftMouseDown, .leftMouseUp, .leftMouseDown, .leftMouseUp)
        case .right: types = (.rightMouseDown, .rightMouseUp, .rightMouseDown, .rightMouseUp)
        case .center: types = (.otherMouseDown, .otherMouseUp, .otherMouseDown, .otherMouseUp)
        default: throw WindowEventError.unavailable("unsupported mouse button")
        }
        let down: CGEvent
        let up: CGEvent
        if background {
            down = try mouse(type: types.2, point: point, clickCount: clickCount)
            up = try mouse(type: types.3, point: point, clickCount: clickCount)
        } else {
            guard point.x.isFinite, point.y.isFinite, bounds.contains(point),
                  let pressed = CGEvent(mouseEventSource: nil, mouseType: types.0, mouseCursorPosition: point, mouseButton: button),
                  let released = CGEvent(mouseEventSource: nil, mouseType: types.1, mouseCursorPosition: point, mouseButton: button) else {
                throw WindowEventError.unavailable("cannot make a foreground click inside snapshot window \(windowID)")
            }
            down = pressed
            up = released
        }
        for event in [down, up] {
            event.flags = modifiers
            event.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))
            event.setIntegerValueField(.mouseEventButtonNumber, value: Int64(button.rawValue))
        }
        let target = background ? pid : nil
        return try gate.press({ post(down, target) }, release: { post(up, target) })
    }

    /// `frame` nil: the point must lie in the snapshot window and is located against it. A frame: the window's bounds
    /// right now, for a step of an `--allow-outside` drag; the point may lie anywhere.
    public func mouse(type: NSEvent.EventType, point: CGPoint, clickCount: Int, frame: CGRect? = nil) throws -> CGEvent {
        // Split from the bounds check on purpose: Int(Double.nan) traps, so a non-finite point must
        // never reach the formatter that describes the rectangle.
        guard point.x.isFinite, point.y.isFinite else {
            throw WindowEventError.unavailable("mouse point \(point.x),\(point.y) is not a finite coordinate")
        }

        let window = frame ?? bounds
        guard frame != nil || bounds.contains(point) else {
            let received = "\(Int(point.x.rounded())),\(Int(point.y.rounded()))"
            let rectangle = "\(Int(bounds.origin.x.rounded())),\(Int(bounds.origin.y.rounded())) "
                + "\(Int(bounds.width.rounded()))x\(Int(bounds.height.rounded()))"
            throw WindowEventError.unavailable(
                "mouse point \(received) is outside snapshot window \(windowID), whose bounds are \(rectangle)")
        }
        let local = NSPoint(x: point.x - window.minX, y: window.maxY - point.y)
        guard let event = NSEvent.mouseEvent(with: type, location: local, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: windowID, context: nil,
            eventNumber: 0, clickCount: clickCount, pressure: 0)?.cgEvent else {
            throw WindowEventError.unavailable("could not allocate window-addressed mouse event")
        }
        // Setting the global position clears the private window-local field.
        event.location = point
        setLocation(event, snapshotWindowPoint(point, in: window))
        event.setIntegerValueField(.mouseEventClickState, value: Int64(clickCount))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(windowID))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(windowID))
        return event
    }
}
