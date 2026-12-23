import AppKit
import SnapshotSupport

/// One line of the caller: what the run does now. The caller owns every word, so this window has no language.
struct StatusLine: Decodable, Equatable {
    enum Mark: String, Decodable { case busy, wait, ok, failed }

    let title: String
    let detail: String
    let mark: Mark
    /// Set on the last line: the window stays for this long, and then the process ends.
    let lingerMs: Double?

    static let longest = 160

    static func read(_ data: Data) -> StatusLine? {
        guard let line = try? JSONDecoder().decode(StatusLine.self, from: data) else { return nil }
        return StatusLine(title: clean(line.title), detail: clean(line.detail), mark: line.mark,
                          lingerMs: line.lingerMs.map { min(max($0, 0), 30_000) })
    }

    private static func clean(_ text: String) -> String {
        String(text.split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(longest))
    }
}

enum StatusLayout {
    static let size = CGSize(width: 330, height: 46)
    private static let margin: CGFloat = 8

    enum Place: String { case top, bottom }

    /// In the middle of the edge. A window of another run already there pushes this one further from the edge.
    static func frame(place: Place, visible: CGRect, taken: [CGRect]) -> CGRect {
        let step = (size.height + margin) * (place == .top ? -1 : 1)
        var frame = CGRect(x: visible.midX - size.width / 2,
                           y: place == .top ? visible.maxY - margin - size.height : visible.minY + margin,
                           width: size.width, height: size.height)
        while taken.contains(where: { $0.intersects(frame) }), visible.contains(frame.offsetBy(dx: 0, dy: step)) {
            frame = frame.offsetBy(dx: 0, dy: step)
        }
        return frame
    }

    /// Two runs that start together both see an empty edge. Once both windows are on screen, the younger one moves.
    static func settle(_ current: CGRect, place: Place, visible: CGRect, older: [CGRect]) -> CGRect {
        older.contains { $0.intersects(current) } ? frame(place: place, visible: visible, taken: older) : current
    }
}

/// Looks again and again for as long as the window shows: with several runs, an older window can move into the place
/// that a younger one took, after any fixed number of looks. One look at the window list takes about 2.5 ms.
func keepSettled(every seconds: TimeInterval = 0.5, _ settle: @escaping () -> Void) -> Timer {
    Timer.scheduledTimer(withTimeInterval: seconds, repeats: true) { _ in settle() }
}

private final class StopButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var mouseDownCanMoveWindow: Bool { false }
}

/// A small window that says what a run does now and what comes next, with a button that stops it.
final class StatusWindow: NSObject {
    private static let fade: TimeInterval = 0.12

    let panel: NSPanel
    private let title = NSTextField(labelWithString: "")
    private let detail = NSTextField(labelWithString: "")
    private let spinner = NSProgressIndicator()
    private let icon = NSImageView()
    private let stop = StopButton()
    private let stopped: () -> Void

    init(stopped: @escaping () -> Void) {
        self.stopped = stopped
        panel = NSPanel(contentRect: CGRect(origin: .zero, size: StatusLayout.size),
                        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        super.init()
        // Under the confirm card, and above full-screen apps. `sharingType` stays: a never-capture window slows every
        // screen capture down (`NeverCaptureRule`).
        panel.level = NSWindow.Level(rawValue: NSWindow.Level.screenSaver.rawValue - 2)
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
        panel.animationBehavior = .none
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.title = "GenesisTools control status"
        panel.allowsToolTipsWhenApplicationIsInactive = true
        panel.contentView = content()
    }

    private func content() -> NSView {
        let size = StatusLayout.size
        let back = NSVisualEffectView(frame: CGRect(origin: .zero, size: size))
        back.material = .hudWindow
        back.state = .active
        back.maskImage = NSImage(size: size, flipped: false) { rect in
            NSColor.black.setFill()
            NSBezierPath(roundedRect: rect, xRadius: 14, yRadius: 14).fill()
            return true
        }

        let mark = CGRect(x: 14, y: (size.height - 18) / 2, width: 18, height: 18)
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false
        spinner.frame = mark
        icon.frame = mark
        icon.setAccessibilityElement(false)

        stop.title = "Stop"
        stop.bezelStyle = .rounded
        stop.controlSize = .regular
        stop.target = self
        stop.action = #selector(pressed)
        stop.toolTip = "Stop this run (or press Esc twice)"
        stop.sizeToFit()
        let width = max(stop.frame.width, 58)
        stop.frame = CGRect(x: size.width - width - 10, y: (size.height - stop.frame.height) / 2, width: width,
                            height: stop.frame.height)

        let left = mark.maxX + 10
        let room = stop.frame.minX - 8 - left
        title.font = .systemFont(ofSize: 13, weight: .semibold)
        title.textColor = .labelColor
        title.frame = CGRect(x: left, y: 23, width: room, height: 17)
        detail.font = .systemFont(ofSize: 11)
        detail.textColor = .secondaryLabelColor
        detail.frame = CGRect(x: left, y: 7, width: room, height: 15)
        for label in [title, detail] {
            label.lineBreakMode = .byTruncatingTail
            label.maximumNumberOfLines = 1
        }
        for view in [spinner, icon, title, detail, stop] { back.addSubview(view) }
        return back
    }

    @objc private func pressed() {
        stop.isEnabled = false
        stopped()
    }

    func show(_ line: StatusLine) {
        title.stringValue = line.title
        title.toolTip = line.title
        detail.stringValue = line.detail
        detail.toolTip = line.detail
        stop.isHidden = line.lingerMs != nil
        if line.mark == .busy {
            icon.image = nil
            spinner.startAnimation(nil)
        } else {
            spinner.stopAnimation(nil)
            let (symbol, color): (String, NSColor) = switch line.mark {
            case .ok: ("checkmark.circle.fill", .systemGreen)
            case .failed: ("exclamationmark.triangle.fill", .systemYellow)
            case .busy, .wait: ("hand.raised.fill", .systemOrange)
            }
            icon.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
            icon.contentTintColor = color
        }
    }

    func appear(at frame: CGRect) {
        panel.setFrame(frame, display: true)
        panel.alphaValue = 0
        panel.orderFrontRegardless()
        turn(to: 1) {}
    }

    func leave(_ done: @escaping () -> Void) { turn(to: 0, done) }

    private func turn(to alpha: CGFloat, _ done: @escaping () -> Void) {
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0 : Self.fade
            panel.animator().alphaValue = alpha
        }, completionHandler: done)
    }
}

/// Windows of other runs. Each run has its own process, and all of them have the same size and level.
/// `before`: only the windows made before this window number.
private func otherStatusFrames(level: Int, primaryTop: CGFloat, before: Int? = nil) -> [CGRect] {
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    return windows.compactMap { window in
        guard (window[kCGWindowLayer as String] as? NSNumber)?.intValue == level,
              (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value != getpid(),
              before.map({ ((window[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0) < $0 }) ?? true,
              let bounds = window[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: bounds), rect.size == StatusLayout.size else { return nil }
        return CGRect(x: rect.minX, y: primaryTop - rect.maxY, width: rect.width, height: rect.height)
    }
}

/// `live-status [--place top|bottom]`: one JSON line on stdin for each change, `{"kind":"stop"}` on stdout for a press
/// of Stop. The process ends after its last line, or as soon as the caller is gone.
func cmdLiveStatus() -> Never {
    signal(SIGPIPE, SIG_IGN)
    let place = argValue("--place").flatMap(StatusLayout.Place.init) ?? .top
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    app.finishLaunching()

    let window = StatusWindow {
        jsonOutput(["kind": "stop"])
        fflush(stdout)
    }
    var visible = false
    var last = false
    var buffer = Data()

    func take(_ line: StatusLine) {
        window.show(line)
        if !visible {
            visible = true
            let pointer = NSEvent.mouseLocation
            let screen = NSScreen.screens.first { NSMouseInRect(pointer, $0.frame, false) } ?? NSScreen.main
            guard let screen, let primary = NSScreen.screens.first else { exit(0) }
            let taken = otherStatusFrames(level: window.panel.level.rawValue, primaryTop: primary.frame.maxY)
            window.appear(at: StatusLayout.frame(place: place, visible: screen.visibleFrame, taken: taken))
            _ = keepSettled {
                let older = otherStatusFrames(level: window.panel.level.rawValue, primaryTop: primary.frame.maxY,
                                              before: window.panel.windowNumber)
                let current = window.panel.frame
                let settled = StatusLayout.settle(current, place: place, visible: screen.visibleFrame, older: older)
                if settled != current { window.panel.setFrame(settled, display: true) }
            }
        }
        if let linger = line.lingerMs, !last {
            last = true
            DispatchQueue.main.asyncAfter(deadline: .now() + linger / 1000) { window.leave { exit(0) } }
        }
    }

    let input = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
    input.setEventHandler {
        var bytes = [UInt8](repeating: 0, count: 65_536)
        let count = read(STDIN_FILENO, &bytes, bytes.count)
        guard count > 0 else {
            input.cancel()
            if !last { exit(0) }
            return
        }
        buffer.append(contentsOf: bytes.prefix(count))
        // Only the newest line matters: the ones before it are already over.
        var newest: StatusLine?
        while let end = buffer.firstIndex(of: UInt8(ascii: "\n")) {
            if let line = StatusLine.read(buffer.prefix(upTo: end)), newest?.lingerMs == nil { newest = line }
            buffer.removeSubrange(...end)
        }
        if let newest, !last { take(newest) }
    }
    input.resume()
    withExtendedLifetime(input) { app.run() }
    exit(0)
}
