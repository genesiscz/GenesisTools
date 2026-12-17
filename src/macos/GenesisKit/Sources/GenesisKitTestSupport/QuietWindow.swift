import AppKit
import SwiftUI

/// A window for checks of keys and clicks that never takes the user's focus: a non-activating panel that cannot
/// become key or main, at alpha 0, ordered behind every window below the desktop. Its events go in process (the
/// window's `sendEvent` or the app's own queue), never through the window server, so they reach this window only.
@MainActor
public final class QuietWindow {
    public let window: NSWindow

    public init(_ view: AnyView, size: NSSize) {
        _ = NSApplication.shared
        let panel = NoKeyPanel(contentRect: NSRect(origin: .zero, size: size),
                               styleMask: [.nonactivatingPanel, .titled, .resizable, .fullSizeContentView],
                               backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        panel.contentView = NSHostingView(rootView: view)
        panel.alphaValue = 0
        panel.hasShadow = false
        panel.acceptsMouseMovedEvents = true
        panel.collectionBehavior = [.transient, .ignoresCycle, .stationary]
        panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) - 1)
        panel.orderBack(nil)
        window = panel
    }

    public func close() {
        window.orderOut(nil)
        window.close()
    }

    /// The window tells its own views that it is the key window, as the app's window is while the user works in it.
    /// Only this window's `isKeyWindow` changes: the app stays inactive, `NSApp.keyWindow` stays nil, and the window
    /// server sends the user's keys where they went before.
    public func claimKey() {
        (window as? NoKeyPanel)?.claimsKey = true
        NotificationCenter.default.post(name: NSWindow.didBecomeKeyNotification, object: window)
    }

    /// Sends `action` the way a menu item with no target does in the key window: to the first responder that takes it,
    /// up the responder chain, then the window and its delegate. False when none takes it.
    @discardableResult
    public func send(_ action: Selector) -> Bool {
        var responder: NSResponder? = window.firstResponder
        while let next = responder {
            if next.responds(to: action) { return NSApp.sendAction(action, to: next, from: nil) }
            responder = next.nextResponder
        }
        for target in [window as AnyObject, window.delegate as AnyObject?].compactMap({ $0 }) where target.responds(to: action) {
            return NSApp.sendAction(action, to: target, from: nil)
        }
        return false
    }

    /// The responder chain from the first responder, by class name.
    public var responderChain: [String] {
        var names: [String] = []
        var responder: NSResponder? = window.firstResponder
        while let next = responder, names.count < 40 {
            names.append(String(describing: Swift.type(of: next)))
            responder = next.nextResponder
        }
        return names
    }

    /// Lets SwiftUI, the run loop and the main actor's tasks run for `seconds`.
    public func settle(_ seconds: TimeInterval) async {
        let end = Date().addingTimeInterval(seconds)
        repeat {
            drain()
            try? await Task.sleep(for: .milliseconds(10))
        } while Date() < end
        window.contentView?.layoutSubtreeIfNeeded()
    }

    /// Sends what the app's own queue holds, as a running app's run loop does.
    private func drain() {
        while let event = NSApp.nextEvent(matching: .any, until: nil, inMode: .default, dequeue: true) { NSApp.sendEvent(event) }
    }

    public enum Key {
        case up, down, left, right, returnKey, escape
        case character(String)

        var event: (characters: String, code: UInt16, flags: NSEvent.ModifierFlags) {
            func function(_ value: Int) -> String { String(Character(UnicodeScalar(value)!)) }
            switch self {
            case .up: return (function(NSUpArrowFunctionKey), 126, [.function, .numericPad])
            case .down: return (function(NSDownArrowFunctionKey), 125, [.function, .numericPad])
            case .left: return (function(NSLeftArrowFunctionKey), 123, [.function, .numericPad])
            case .right: return (function(NSRightArrowFunctionKey), 124, [.function, .numericPad])
            case .returnKey: return ("\r", 36, [])
            case .escape: return ("\u{1b}", 53, [])
            case let .character(text): return (text, 0, [])
            }
        }
    }

    private func keyEvent(_ type: NSEvent.EventType, _ key: Key, _ modifiers: NSEvent.ModifierFlags) -> NSEvent? {
        let value = key.event
        return NSEvent.keyEvent(with: type, location: .zero, modifierFlags: value.flags.union(modifiers),
                                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                context: nil, characters: value.characters,
                                charactersIgnoringModifiers: value.characters, isARepeat: false, keyCode: value.code)
    }

    /// One key press, down and up, sent to the window's first responder as the window would get it while key.
    public func press(_ key: Key, modifiers: NSEvent.ModifierFlags = []) {
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            if let event = keyEvent(type, key, modifiers) { window.sendEvent(event) }
        }
    }

    /// A key equivalent (a ⌘ chord), offered to the window's views as a menu would leave it to them.
    @discardableResult
    public func keyEquivalent(_ key: Key, modifiers: NSEvent.ModifierFlags = .command) -> Bool {
        guard let event = keyEvent(.keyDown, key, modifiers) else { return false }
        return window.performKeyEquivalent(with: event)
    }

    /// Types `text` one character at a time.
    public func type(_ text: String) {
        for character in text { press(.character(String(character))) }
    }

    /// A left click at `point` (window coordinates) through the app's queue, so `NSApp.currentEvent` is the click. The
    /// pointer first moves there, as a hand does, so a row that wakes its controls on hover has them.
    public func click(at point: NSPoint, modifiers: NSEvent.ModifierFlags = []) async {
        for (type, pressure) in [(NSEvent.EventType.mouseMoved, Float(0)), (.leftMouseDown, Float(1)),
                                 (.leftMouseUp, Float(0))] {
            guard let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: modifiers,
                                                 timestamp: ProcessInfo.processInfo.systemUptime,
                                                 windowNumber: window.windowNumber, context: nil, eventNumber: 0,
                                                 clickCount: 1, pressure: pressure) else { continue }
            NSApp.postEvent(event, atStart: false)
            drain()
            try? await Task.sleep(for: .milliseconds(20))
        }
    }

    /// The text view that takes typed keys now, if one has them.
    public var editingText: NSTextView? { window.firstResponder as? NSTextView }

    /// The frame, in window coordinates, of the one view of the class named `className`; nil when there is none or
    /// more than one.
    public func viewFrame(named className: String) -> NSRect? {
        let frames = viewFrames(named: className)
        return frames.count == 1 ? frames[0] : nil
    }

    /// The frames, in window coordinates, of every view of the class named `className`.
    public func viewFrames(named className: String) -> [NSRect] {
        var found: [NSRect] = []
        var stack = [window.contentView].compactMap { $0 }
        while let view = stack.popLast() {
            if String(describing: Swift.type(of: view)) == className { found.append(view.convert(view.bounds, to: nil)) }
            stack.append(contentsOf: view.subviews)
        }
        return found
    }

    /// Every accessibility element under the window's content, depth first, read in process.
    public func elements() -> [NSAccessibilityProtocol] {
        var found: [NSAccessibilityProtocol] = []
        var stack: [Any] = [window.contentView as Any]
        while let next = stack.popLast() {
            guard let element = next as? NSAccessibilityProtocol else { continue }
            found.append(element)
            if let children = element.accessibilityChildren() { stack.append(contentsOf: children.reversed()) }
        }
        return found
    }

    public func element(identifier: String) -> NSAccessibilityProtocol? {
        elements().first { $0.accessibilityIdentifier() == identifier }
    }

    public func element(label: String) -> NSAccessibilityProtocol? {
        elements().first { $0.accessibilityLabel() == label }
    }

    /// An element's frame in window coordinates.
    public func frame(of element: NSAccessibilityProtocol) -> NSRect { window.convertFromScreen(element.accessibilityFrame()) }
}

/// Never key, never main: a click or a key reaches it without making the test process take the focus.
private final class NoKeyPanel: NSPanel {
    var claimsKey = false
    override var isKeyWindow: Bool { claimsKey || super.isKeyWindow }
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}
