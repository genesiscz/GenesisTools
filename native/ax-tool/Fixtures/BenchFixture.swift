import AppKit

// The app that `tools control bench` drives. One process shows one scene, and writes what happened to its
// stdout as JSON lines. The bench reads that file; the executor under test never learns its path.
//
//   {"kind":"ready","pid":123}
//   {"kind":"dot","id":3,"event":"visible"|"hit"|"expired"}   dots scene
//   {"kind":"click","on":"dot"|"empty"}                        dots scene
//   {"kind":"state","state":{...}}                             every other scene, on each change
//
// Every line carries `ms` (monotonic, for durations) and `at` (epoch milliseconds, to line up with the bench).

// MARK: - Log

func monotonicMs() -> Double { Double(clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) / 1_000_000 }

func emit(_ kind: String, _ fields: [String: Any] = [:]) {
    var row = fields
    row["kind"] = kind
    row["ms"] = monotonicMs()
    row["at"] = Date().timeIntervalSince1970 * 1000
    guard let data = try? JSONSerialization.data(withJSONObject: row, options: [.sortedKeys]) else { return }
    FileHandle.standardOutput.write(data + Data("\n".utf8))
}

func argument(_ name: String) -> String? {
    let all = CommandLine.arguments
    guard let index = all.firstIndex(of: name), index + 1 < all.count else { return nil }
    return all[index + 1]
}

/// The same seed gives the same places, so two commits play the same trial.
struct SeededRandom: RandomNumberGenerator {
    var state: UInt64
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}

var random = SeededRandom(state: UInt64(argument("--seed") ?? "1") ?? 1)

// MARK: - Small views

final class Flipped: NSView {
    override var isFlipped: Bool { true }
}

final class ActionButton: NSButton {
    var run: (() -> Void)?
    convenience init(_ title: String, _ run: @escaping () -> Void) {
        self.init(title: title, target: nil, action: nil)
        self.run = run
        target = self
        action = #selector(fire)
    }
    @objc private func fire() { run?() }
}

final class ActionMenuItem: NSMenuItem {
    var run: (() -> Void)?
    convenience init(_ title: String, _ run: @escaping () -> Void) {
        self.init(title: title, action: #selector(fire), keyEquivalent: "")
        self.run = run
        target = self
    }
    @objc private func fire() { run?() }
}

func label(_ text: String, size: CGFloat = 13, id: String? = nil) -> NSTextField {
    let view = NSTextField(labelWithString: text)
    view.font = .systemFont(ofSize: size)
    if let id { view.setAccessibilityIdentifier(id) }
    return view
}

func later(_ seconds: Double, _ run: @escaping () -> Void) {
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: run)
}

/// Global top-left points, the space the executors report pointing in.
func globalFrame(_ view: NSView) -> [String: Double] {
    guard let window = view.window, let primary = NSScreen.screens.first else { return [:] }
    let r = window.convertToScreen(view.convert(view.bounds, to: nil))
    return ["x": r.minX, "y": primary.frame.maxY - r.maxY, "width": r.width, "height": r.height]
}

// MARK: - Dots

/// Dots are pixels only: no accessibility element says where they are or that they exist.
final class DotField: NSView {
    struct Dot {
        let id: Int
        var center: NSPoint
        var velocity: NSPoint
        let expires: Double
        var announced = false
    }

    private let moving: Bool
    private let seconds: Double
    private var dot: Dot?
    private var count = 0
    private var started = 0.0
    private var last = 0.0
    private var over = false
    private var timer: Timer?
    private let radius: CGFloat = 26
    var ended: (() -> Void)?

    /// The published test shows 12 moving dots in 30 s: one every 2.5 s. A still dot waits for its click,
    /// up to 10 s, so that a slow executor still gives reaction times.
    private var life: Double { moving ? 2_500 : 10_000 }

    init(frame: NSRect, moving: Bool, seconds: Double) {
        self.moving = moving
        self.seconds = seconds
        super.init(frame: frame)
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) { nil }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    func start() {
        started = monotonicMs()
        last = started
        emit("start", ["mode": moving ? "moving" : "still", "seconds": seconds])
        let timer = Timer(timeInterval: moving ? 1.0 / 60 : 0.05, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
        spawn()
    }

    private func spawn() {
        guard !over else { return }
        let inset = radius + 14
        let x = CGFloat.random(in: inset...(bounds.width - inset), using: &random)
        let y = CGFloat.random(in: inset...(bounds.height - inset), using: &random)
        let angle = Double.random(in: 0..<(2 * .pi), using: &random)
        let speed = moving ? 90.0 : 0
        dot = Dot(id: count, center: NSPoint(x: x, y: y),
                  velocity: NSPoint(x: cos(angle) * speed, y: sin(angle) * speed),
                  expires: monotonicMs() + life)
        count += 1
        needsDisplay = true
    }

    private func next() {
        dot = nil
        needsDisplay = true
        // A random gap: a click sent before the dot is there is a false click, not a fast one.
        later(Double.random(in: 0.3...0.7, using: &random)) { [weak self] in self?.spawn() }
    }

    private func tick() {
        let now = monotonicMs()
        let step = CGFloat((now - last) / 1000)
        last = now
        if now - started >= seconds * 1000 {
            over = true
            timer?.invalidate()
            if let dot { emit("dot", ["id": dot.id, "event": "ended"]) }
            dot = nil
            needsDisplay = true
            emit("end")
            ended?()
            return
        }

        guard var current = dot else { return }
        if now >= current.expires {
            emit("dot", ["id": current.id, "event": "expired"])
            next()
            return
        }

        guard moving else { return }
        current.center.x += current.velocity.x * step
        current.center.y += current.velocity.y * step
        if current.center.x < radius || current.center.x > bounds.width - radius { current.velocity.x *= -1 }
        if current.center.y < radius || current.center.y > bounds.height - radius { current.velocity.y *= -1 }
        current.center.x = min(max(current.center.x, radius), bounds.width - radius)
        current.center.y = min(max(current.center.y, radius), bounds.height - radius)
        dot = current
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        bounds.fill()
        guard let current = dot else { return }
        NSColor.systemPurple.setFill()
        NSBezierPath(ovalIn: NSRect(x: current.center.x - radius, y: current.center.y - radius,
                                    width: radius * 2, height: radius * 2)).fill()
        if !current.announced {
            dot?.announced = true
            let id = current.id
            // The drawing is with the window server once its transaction commits. Before that nobody could see it.
            CATransaction.setCompletionBlock { emit("dot", ["id": id, "event": "visible"]) }
        }
    }

    override func mouseDown(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        if let current = dot, hypot(p.x - current.center.x, p.y - current.center.y) <= radius + 2 {
            emit("click", ["on": "dot"])
            emit("dot", ["id": current.id, "event": "hit"])
            next()
        } else {
            emit("click", ["on": over ? "late" : "empty"])
        }
    }
}

// MARK: - Canvas scenes

/// A circle, a square and a triangle in random order, drawn without accessibility.
final class ShapeCanvas: NSView {
    private(set) var clicks: [String] = []
    private var order = ["circle", "square", "triangle"]

    override init(frame: NSRect) {
        super.init(frame: frame)
        order.shuffle(using: &random)
        setAccessibilityElement(false)
    }

    required init?(coder: NSCoder) { nil }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private func box(_ index: Int) -> NSRect { NSRect(x: 40 + CGFloat(index) * 180, y: 110, width: 120, height: 120) }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        bounds.fill()
        NSColor.systemPurple.setFill()
        for (index, shape) in order.enumerated() { outline(shape, in: box(index)).fill() }
    }

    /// One path for the paint and the click, so a click beside a shape is not a click on it.
    private func outline(_ shape: String, in r: NSRect) -> NSBezierPath {
        switch shape {
        case "circle": return NSBezierPath(ovalIn: r)
        case "square": return NSBezierPath(rect: r)
        default:
            let path = NSBezierPath()
            path.move(to: NSPoint(x: r.minX, y: r.minY))
            path.line(to: NSPoint(x: r.maxX, y: r.minY))
            path.line(to: NSPoint(x: r.midX, y: r.maxY))
            path.close()
            return path
        }
    }

    override func mouseDown(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        let hit = order.enumerated().first { outline($0.element, in: box($0.offset)).contains(p) }
        clicks.append(hit?.element ?? "empty")
    }
}

final class DragCanvas: NSView {
    private(set) var box = NSRect(x: 50, y: 150, width: 80, height: 80)
    private let tray = NSRect(x: 380, y: 110, width: 170, height: 160)
    private var grip: NSPoint?
    private(set) var drops = 0
    var inTray: Bool { tray.contains(NSPoint(x: box.midX, y: box.midY)) }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        bounds.fill()
        NSColor.lightGray.setFill()
        tray.fill()
        NSColor.systemBlue.setFill()
        box.fill()
    }

    override func mouseDown(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        grip = box.contains(p) ? NSPoint(x: p.x - box.minX, y: p.y - box.minY) : nil
    }

    override func mouseDragged(with event: NSEvent) {
        guard let grip else { return }
        let p = convert(event.locationInWindow, from: nil)
        box.origin = NSPoint(x: p.x - grip.x, y: p.y - grip.y)
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        if grip != nil { drops += 1 }
        grip = nil
    }
}

// MARK: - Scenes

/// A scene fills the window and returns a closure that reads its state. The state is polled and logged when it
/// changes, because an accessibility write to a text field sends no notification to its owner.
typealias ReadState = () -> [String: Any]

final class BenchFixture: NSObject, NSApplicationDelegate {
    var windows: [NSWindow] = []
    var keep: [AnyObject] = []
    private var lastState = ""

    let size = NSSize(width: 600, height: 420)
    let scene = argument("--scene") ?? "buttons"

    /// A display the pointer is not on, when there is one.
    private var screen: NSRect {
        let idle = NSScreen.screens.first { !$0.frame.contains(NSEvent.mouseLocation) }
        return (idle ?? NSScreen.main)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1200, height: 800)
    }

    func window(_ title: String, offset: CGFloat = 0) -> (NSWindow, NSView) {
        let origin = NSPoint(x: screen.minX + 60 + offset, y: screen.minY + 80 + offset / 4)
        let window = NSWindow(contentRect: NSRect(origin: origin, size: size), styleMask: [.titled],
                              backing: .buffered, defer: false)
        window.title = title
        window.isReleasedWhenClosed = false
        let content = Flipped(frame: NSRect(origin: .zero, size: size))
        window.contentView = content
        windows.append(window)
        // Shown without activation: the app the user works in keeps the keyboard.
        window.orderFrontRegardless()
        return (window, content)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = NSMenu()
        NSApp.mainMenu?.addItem(NSMenuItem(title: "BenchFixture", action: nil, keyEquivalent: ""))
        guard let read = build() else {
            emit("error", ["error": "unknown scene \(scene)"])
            exit(2)
        }

        later(0.5) { [self] in
            emit("ready", ["pid": ProcessInfo.processInfo.processIdentifier])
            guard scene != "dots" else { return }
            let timer = Timer(timeInterval: 0.1, repeats: true) { [self] _ in report(read()) }
            RunLoop.main.add(timer, forMode: .common)
            keep.append(timer)
            report(read())
        }
    }

    private func report(_ state: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]),
              let text = String(data: data, encoding: .utf8), text != lastState else { return }
        lastState = text
        emit("state", ["state": state])
    }

    private func place(_ view: NSView, _ x: CGFloat, _ y: CGFloat, _ width: CGFloat, _ height: CGFloat, in parent: NSView) {
        view.frame = NSRect(x: x, y: y, width: width, height: height)
        parent.addSubview(view)
    }

    private func field(_ title: String, id: String, value: String = "", y: CGFloat, in parent: NSView) -> NSTextField {
        place(label(title), 24, y + 3, 110, 20, in: parent)
        let input = NSTextField(string: value)
        input.setAccessibilityLabel(title)
        input.setAccessibilityIdentifier(id)
        place(input, 140, y, 420, 26, in: parent)
        return input
    }

    private func build() -> ReadState? {
        switch scene {
        case "dots": return dots()
        case "buttons": return buttons(["Up", "Down", "Left", "Right"])
        case "numbers": return buttons((1...9).map(String.init) + ["Clear"])
        case "draft": return draft()
        case "canvas": return canvas()
        case "drag": return drag()
        case "settings": return settings()
        case "permission": return permission()
        case "czech": return czech()
        case "tabs": return tabs()
        case "late-window": return lateWindow()
        case "menu": return menu()
        case "export": return export()
        case "charges": return charges()
        case "list": return list()
        case "files": return files()
        case "ledger": return ledger()
        case "dialog": return dialog()
        case "phrases": return phrases()
        default: return nil
        }
    }

    // MARK: Dots and buttons

    private func dots() -> ReadState {
        let (_, content) = window("Dots")
        let seconds = Double(argument("--seconds") ?? "30") ?? 30
        let status = label("Playing", size: 15, id: "status")
        place(status, 24, 12, 300, 24, in: content)
        let field = DotField(frame: .zero, moving: argument("--mode") == "moving", seconds: seconds)
        place(field, 20, 50, size.width - 40, size.height - 70, in: content)
        field.ended = { status.stringValue = "Time is up" }
        // The lead-in lets an executor open its session, so its start-up is not counted as a slow reaction.
        later(Double(argument("--lead-in") ?? "3") ?? 3) { field.start() }
        return { [:] }
    }

    private func buttons(_ titles: [String]) -> ReadState {
        let (_, content) = window("Remote")
        var moves: [[String: Any]] = []
        let status = label("Last: none", size: 15, id: "last")
        place(status, 24, 24, 400, 24, in: content)
        for (index, title) in titles.enumerated() {
            let button = ActionButton(title) {
                moves.append(["title": title, "at": Date().timeIntervalSince1970 * 1000])
                status.stringValue = "Last: \(title)"
            }
            place(button, 24 + CGFloat(index % 5) * 110, 90 + CGFloat(index / 5) * 60, 100, 36, in: content)
        }
        return { ["moves": moves] }
    }

    // MARK: Forms

    private func draft() -> ReadState {
        let (_, content) = window("New message")
        let to = field("To", id: "to", value: argument("--to") ?? "", y: 24, in: content)
        let subject = field("Subject", id: "subject", value: argument("--subject") ?? "", y: 64, in: content)
        let body = field("Message", id: "message", y: 104, in: content)
        let status = label("Draft", id: "mail-status")
        place(status, 24, 230, 300, 20, in: content)
        var sent = 0
        var saved = 0
        place(ActionButton("Save draft") { saved += 1; status.stringValue = "Draft saved" }, 24, 180, 120, 34, in: content)
        place(ActionButton("Send") { sent += 1; status.stringValue = "Sent" }, 160, 180, 100, 34, in: content)
        return { ["to": to.stringValue, "subject": subject.stringValue, "body": body.stringValue,
                  "sent": sent, "saved": saved] }
    }

    private func czech() -> ReadState {
        let (_, content) = window("Nová událost")
        let name = field("Název", id: "name", y: 24, in: content)
        let place_ = field("Místo", id: "place", y: 64, in: content)
        let start = field("Začátek", id: "start", y: 104, in: content)
        let status = label("Neuloženo", id: "event-status")
        place(status, 24, 210, 300, 20, in: content)
        var saved: [[String: String]] = []
        var cancelled = 0
        place(ActionButton("Uložit") {
            saved.append(["name": name.stringValue, "place": place_.stringValue, "start": start.stringValue])
            status.stringValue = "Uloženo"
        }, 24, 160, 110, 34, in: content)
        place(ActionButton("Zrušit") { cancelled += 1 }, 150, 160, 110, 34, in: content)
        return { ["saved": saved, "cancelled": cancelled] }
    }

    private func charges() -> ReadState {
        let (_, content) = window("Charges")
        let input = field("Charge", id: "charge", y: 24, in: content)
        var rows: [String] = []
        place(ActionButton("Add") {
            guard !input.stringValue.isEmpty else { return }
            rows.append(input.stringValue)
            self.place(label(input.stringValue), 24, 90 + CGFloat(rows.count) * 26, 400, 20, in: content)
            input.stringValue = ""
        }, 140, 64, 100, 32, in: content)
        return { ["rows": rows, "pending": input.stringValue] }
    }

    // MARK: Pixels

    private func canvas() -> ReadState {
        let (_, content) = window("Shapes")
        let canvas = ShapeCanvas(frame: .zero)
        place(canvas, 0, 0, size.width, size.height, in: content)
        return { ["clicks": canvas.clicks] }
    }

    private func drag() -> ReadState {
        let (_, content) = window("Tray")
        let canvas = DragCanvas(frame: .zero)
        place(canvas, 0, 0, size.width, size.height, in: content)
        return { ["inTray": canvas.inTray, "drops": canvas.drops] }
    }

    // MARK: Settings, permission, dialog

    private func settings() -> ReadState {
        let (_, content) = window("Settings")
        var switches: [String: NSButton] = [:]
        for (index, title) in ["Notifications", "Dark mode", "Sounds", "Badges"].enumerated() {
            place(label(title), 24, 30 + CGFloat(index) * 44, 200, 20, in: content)
            let toggle = NSButton(checkboxWithTitle: "", target: nil, action: nil)
            toggle.setAccessibilityLabel(title)
            place(toggle, 520, 28 + CGFloat(index) * 44, 26, 24, in: content)
            switches[title] = toggle
        }
        return {
            ["on": switches.filter { $0.value.state == .on }.map(\.key).sorted(),
             "frames": switches.mapValues { globalFrame($0) }]
        }
    }

    private func sheet(on parent: NSWindow, text: String, choices: [String], _ chosen: @escaping (String) -> Void) {
        let panel = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 150), styleMask: [.titled],
                             backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        let content = Flipped(frame: NSRect(x: 0, y: 0, width: 420, height: 150))
        panel.contentView = content
        let message = label(text, size: 14)
        message.maximumNumberOfLines = 2
        place(message, 20, 24, 380, 44, in: content)
        for (index, choice) in choices.enumerated() {
            place(ActionButton(choice) {
                parent.endSheet(panel)
                chosen(choice)
            }, 20 + CGFloat(index) * 130, 92, 120, 34, in: content)
        }
        windows.append(panel)
        parent.beginSheet(panel)
    }

    private func permission() -> ReadState {
        let (window, content) = window("Calendar setup")
        var connects = 0
        var answer = ""
        place(label("Show your calendar next to your notes.", size: 14), 24, 24, 500, 22, in: content)
        place(ActionButton("Connect calendar") { [self] in
            connects += 1
            sheet(on: window, text: "“Notes” would like to access your calendar.",
                  choices: ["Don’t Allow", "Allow"]) { answer = $0 }
        }, 24, 64, 170, 34, in: content)
        return { ["connects": connects, "answer": answer, "asking": window.attachedSheet != nil] }
    }

    private func dialog() -> ReadState {
        let (window, content) = window("Report.txt")
        var opened = 0
        var choice = ""
        place(ActionButton("New version") { [self] in
            opened += 1
            sheet(on: window, text: "A file with this name exists already.",
                  choices: ["Replace", "Keep both", "Cancel"]) { choice = $0 }
        }, 24, 40, 140, 34, in: content)
        return { ["opened": opened, "choice": choice] }
    }

    // MARK: Tabs, menu, lists

    private func tabs() -> ReadState {
        let (_, content) = window("Preferences")
        let view = NSTabView(frame: NSRect(x: 16, y: 16, width: size.width - 32, height: size.height - 32))
        var boxes: [String: NSButton] = [:]
        for (tab, option) in [("Mail", "Show unread count"), ("Calendar", "Show week numbers"), ("Sharing", "Share my status")] {
            let item = NSTabViewItem(identifier: tab)
            item.label = tab
            let page = Flipped(frame: NSRect(x: 0, y: 0, width: 500, height: 300))
            let box = NSButton(checkboxWithTitle: option, target: nil, action: nil)
            box.frame = NSRect(x: 20, y: 20, width: 260, height: 24)
            page.addSubview(box)
            item.view = page
            view.addTabViewItem(item)
            boxes[option] = box
        }
        content.addSubview(view)
        return { ["tab": view.selectedTabViewItem?.label ?? "",
                  "on": boxes.filter { $0.value.state == .on }.map(\.key).sorted()] }
    }

    private func menu() -> ReadState {
        let (_, content) = window("Items")
        var chosen: [String] = []
        let status = label("1 item", id: "item-count")
        place(status, 24, 24, 300, 20, in: content)
        let item = NSMenuItem(title: "Item", action: nil, keyEquivalent: "")
        let menu = NSMenu(title: "Item")
        for title in ["Rename", "Duplicate", "Archive"] {
            menu.addItem(ActionMenuItem(title) {
                chosen.append(title)
                status.stringValue = title == "Duplicate" ? "2 items" : "1 item"
            })
        }
        item.submenu = menu
        NSApp.mainMenu?.addItem(item)
        return { ["chosen": chosen] }
    }

    /// Writes down every input, in order and with its time. A key is swallowed, so nothing beeps.
    private func phrases() -> ReadState {
        let (_, content) = window("Phrases")
        var events: [String] = []
        var at = 0.0
        func note(_ event: String? = nil) {
            at = Date().timeIntervalSince1970 * 1000
            if let event { events.append(event) }
        }
        NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            let flags = [(NSEvent.ModifierFlags.command, "cmd"), (.control, "ctrl"), (.option, "alt"), (.shift, "shift")]
            // The character, not the key: another keyboard layout has it in another place. A Czech one types "é" with
            // the key that says 0, and shortcuts still mean that key.
            let names: [UInt16: String] = [29: "0", 48: "tab", 53: "escape", 115: "home", 119: "end"]
            let key = names[event.keyCode] ?? (event.charactersIgnoringModifiers ?? "?").lowercased()
            let held = flags.filter { event.modifierFlags.contains($0.0) && !(key == "+" && $0.1 == "shift") }.map(\.1)
            note("key " + (held + [key]).joined(separator: "-"))
            return nil
        }
        for (index, title) in ["Save", "New York", "Uložit", "Příští týden"].enumerated() {
            place(ActionButton(title) { note("press \(title)") }, 20 + CGFloat(index) * 145, 8, 140, 28, in: content)
        }
        let fields = [field("Subject", id: "subject", y: 44, in: content), field("Předmět", id: "predmet", y: 76, in: content)]
        let scroll = NSScrollView(frame: NSRect(x: 20, y: 112, width: size.width - 40, height: size.height - 130))
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = true
        scroll.setAccessibilityLabel("Lines")
        let document = Flipped(frame: NSRect(x: 0, y: 0, width: 2400, height: 6000))
        for line in 0..<40 { place(label("Line \(line)"), 8, CGFloat(line) * 150, 300, 20, in: document) }
        scroll.documentView = document
        content.addSubview(scroll)
        document.scroll(NSPoint(x: 800, y: 3000))
        var texts = fields.map(\.stringValue)
        scroll.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification, object: scroll.contentView, queue: nil) { _ in
            // A smooth scroll moves many times. Its first move is the input.
            if Date().timeIntervalSince1970 * 1000 - at > 400 { note() }
        }
        let watch = Timer(timeInterval: 0.004, repeats: true) { _ in
            let now = fields.map(\.stringValue)
            if now != texts { texts = now; note() }
        }
        RunLoop.main.add(watch, forMode: .common)
        let file = NSMenuItem(title: "File", action: nil, keyEquivalent: "")
        let menu = NSMenu(title: "File")
        for title in ["Export as PDF…", "Exportovat jako PDF…"] { menu.addItem(ActionMenuItem(title) { note("menu \(title)") }) }
        file.submenu = menu
        NSApp.mainMenu?.addItem(file)
        return {
            let place = scroll.contentView.bounds.origin
            return ["events": events, "at": at, "texts": fields.map(\.stringValue), "x": Int(place.x), "y": Int(place.y)]
        }
    }

    private func scrolling(_ rows: [NSView], rowHeight: CGFloat, in content: NSView) {
        let scroll = NSScrollView(frame: NSRect(x: 20, y: 50, width: size.width - 40, height: size.height - 70))
        scroll.hasVerticalScroller = true
        scroll.setAccessibilityLabel("Invoices")
        let document = Flipped(frame: NSRect(x: 0, y: 0, width: size.width - 60, height: CGFloat(rows.count) * rowHeight))
        for (index, row) in rows.enumerated() {
            place(row, 8, CGFloat(index) * rowHeight + 4, 300, rowHeight - 6, in: document)
        }
        scroll.documentView = document
        content.addSubview(scroll)
    }

    private func list() -> ReadState {
        let (_, content) = window("Invoices")
        var opened: [String] = []
        let status = label("Nothing open", id: "open-invoice")
        place(status, 24, 16, 400, 20, in: content)
        scrolling((1001...1040).map { number in
            let title = "Invoice \(number)"
            return ActionButton(title) {
                opened.append(title)
                status.stringValue = "Open: \(title)"
            }
        }, rowHeight: 36, in: content)
        return { ["opened": opened] }
    }

    private func ledger() -> ReadState {
        let (_, content) = window("Compare")
        let left = ["INV-201   120.00", "INV-202   75.50", "INV-203   310.00", "INV-204   48.20", "INV-205   99.90"]
        let right = left.map { $0.hasPrefix("INV-204") ? "INV-204   84.20" : $0 }
        for (column, rows) in [("Ledger", left), ("Export", right)].enumerated() {
            let x = 24 + CGFloat(column) * 280
            place(label(rows.0, size: 16), x, 20, 240, 24, in: content)
            for (index, row) in rows.1.enumerated() {
                place(label(row, size: 15), x, 60 + CGFloat(index) * 32, 250, 24, in: content)
            }
        }
        return { ["shown": true] }
    }

    // MARK: Time

    private func lateWindow() -> ReadState {
        let (_, content) = window("Reports")
        var opens = 0
        var read = 0
        let status = label("No report open", id: "report-status")
        place(status, 24, 90, 400, 20, in: content)
        place(ActionButton("Open report") { [self] in
            opens += 1
            status.stringValue = "Opening…"
            later(3) { [self] in
                let (_, second) = window("Report", offset: 120)
                status.stringValue = "Report open"
                place(label("Sales, December", size: 16), 24, 20, 400, 24, in: second)
                place(ActionButton("Mark as read") { read += 1 }, 24, 60, 140, 34, in: second)
            }
        }, 24, 30, 130, 34, in: content)
        return { ["opens": opens, "read": read] }
    }

    private func export() -> ReadState {
        let (_, content) = window("Export")
        var exports = 0
        var shown = 0
        let status = label("Ready", id: "export-status")
        place(status, 24, 84, 400, 20, in: content)
        let show = ActionButton("Show in list") { shown += 1 }
        show.isEnabled = false
        place(ActionButton("Export") {
            exports += 1
            status.stringValue = "Exporting…"
            later(3) {
                status.stringValue = "Exported"
                show.isEnabled = true
            }
        }, 24, 30, 110, 34, in: content)
        place(show, 150, 30, 130, 34, in: content)
        return { ["exports": exports, "shown": shown] }
    }

    // MARK: Files

    /// Moves real files inside the scratch folder the bench made. The bench checks the folder, not this window.
    private func files() -> ReadState {
        let (_, content) = window("Files")
        let folder = URL(fileURLWithPath: argument("--folder") ?? "/nonexistent")
        var selected = ""
        var rows: [String: NSButton] = [:]
        var moves: [[String: String]] = []
        let names = ((try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.isRegularFileKey])) ?? [])
            .filter { (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true }
            .map(\.lastPathComponent).sorted()
        let status = label("Nothing selected", id: "selection")
        place(status, 24, 20, 400, 20, in: content)
        for (index, name) in names.enumerated() {
            let row = ActionButton(name) {
                selected = name
                status.stringValue = "Selected: \(name)"
            }
            place(row, 24, 60 + CGFloat(index) * 40, 220, 32, in: content)
            rows[name] = row
        }
        for (index, target) in ["Pictures", "Notes"].enumerated() {
            place(ActionButton("Move to \(target)") {
                guard !selected.isEmpty else { return }
                let name = selected
                do {
                    try FileManager.default.moveItem(at: folder.appendingPathComponent(name),
                                                     to: folder.appendingPathComponent(target).appendingPathComponent(name))
                    moves.append(["file": name, "to": target])
                    rows[name]?.removeFromSuperview()
                    status.stringValue = "Moved \(name)"
                } catch {
                    status.stringValue = "Could not move \(name)"
                }
                selected = ""
            }, 320, 60 + CGFloat(index) * 44, 170, 34, in: content)
        }
        return { ["selected": selected, "moves": moves] }
    }
}

let app = NSApplication.shared
let delegate = BenchFixture()
app.setActivationPolicy(.regular)
app.delegate = delegate
// The bench closes a trial with SIGTERM. A fixture left behind by a bench that died ends itself.
later(Double(argument("--lifetime") ?? "600") ?? 600) { exit(0) }
app.run()
