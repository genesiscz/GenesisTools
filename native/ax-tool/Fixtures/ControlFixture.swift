import AppKit

final class FlippedContent: NSView {
    override var isFlipped: Bool { true }
}

final class FixtureButton: NSButton {
    var secondary: (() -> Void)?
    override func rightMouseDown(with event: NSEvent) { secondary?() }
}

final class DragSurface: NSView {
    var status: NSTextField?
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { status?.stringValue = "down" }
    override func mouseDragged(with event: NSEvent) { status?.stringValue = "dragging" }
    override func mouseUp(with event: NSEvent) {
        if status?.stringValue == "dragging" { status?.stringValue = "dragged" }
    }
}

/// Depth of the opt-in "Deep" window, or nil when it must not be built at all.
///
/// Opt-in on purpose: `src/control/scripts/live-smoke.ts` asserts this fixture shows exactly two
/// windows, so a third one may only appear when a caller asks for it. The benchmark that asks is
/// `scripts/benchmarks/swift/ax-tool-depth.ts`, which measures an `--id` lookup against a known
/// hierarchy depth.
///
/// The command-line form wins over the environment form because `open(1)` launches through
/// LaunchServices, which does not promise to forward the caller's environment.
func deepWindowDepth() -> (depth: Int, source: String)? {
    let arguments = CommandLine.arguments

    if let flag = arguments.firstIndex(of: "--deep-depth"), flag + 1 < arguments.count,
       let parsed = Int(arguments[flag + 1]), parsed > 0 {
        return (parsed, "arg")
    }

    if let raw = ProcessInfo.processInfo.environment["CONTROL_FIXTURE_DEEP_DEPTH"],
       let parsed = Int(raw), parsed > 0 {
        return (parsed, "env")
    }

    if arguments.contains("--deep") {
        return (60, "default")
    }

    return nil
}

final class CanvasSwatch: NSView {
    var alternate = false
    override func draw(_ dirtyRect: NSRect) {
        (alternate ? NSColor.systemOrange : NSColor.systemPurple).setFill()
        NSBezierPath(rect: bounds).fill()
    }
}

/// Deflects one AX focus request to exercise a real pre-dispatch refusal.
final class RecoveryField: NSTextField {
    weak var decoy: NSTextField?
    var deflectOnce = true
    var changed: (() -> Void)?
    override func setAccessibilityFocused(_ focused: Bool) {
        super.setAccessibilityFocused(focused)
        if focused, deflectOnce, let decoy {
            deflectOnce = false
            window?.makeFirstResponder(decoy)
        }
    }
    override func textDidChange(_ notification: Notification) {
        super.textDidChange(notification)
        changed?()
    }
}

/// Only the reveal button and the final result are accessible. Choosing the
/// square requires the picture. The order never leaves this process.
final class MovingShapes: NSView {
    private var positions: [Int] = []

    override init(frame: NSRect) {
        super.init(frame: frame)
        let button = NSButton(title: "Show shapes", target: self, action: #selector(reveal(_:)))
        button.frame = NSRect(x: 160, y: 94, width: 190, height: 42)
        addSubview(button)
    }

    required init?(coder: NSCoder) { nil }

    @objc private func reveal(_ sender: NSButton) {
        sender.removeFromSuperview()
        positions = [0, 1, 2].shuffled()
        needsDisplay = true
    }

    private func box(_ index: Int) -> NSRect {
        NSRect(x: 20 + index * 170, y: 50, width: 130, height: 130)
    }

    override func draw(_ dirtyRect: NSRect) {
        (positions.isEmpty ? NSColor.windowBackgroundColor : .white).setFill()
        bounds.fill()
        guard let square = positions.first else { return }
        NSColor.systemPurple.setFill()
        for index in 0..<3 {
            if index == square { box(index).fill() }
            else { NSBezierPath(ovalIn: box(index)).fill() }
        }
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        guard let square = positions.first else { return }
        let hit = box(square).contains(convert(event.locationInWindow, from: nil))
        positions.removeFirst()
        needsDisplay = true
        if hit && !positions.isEmpty { return }
        positions.removeAll()
        let status = NSTextField(labelWithString: hit ? "Complete" : "Miss")
        status.frame = NSRect(x: 20, y: 90, width: 470, height: 50)
        status.alignment = .center
        status.font = .systemFont(ofSize: 30)
        status.setAccessibilityIdentifier("result")
        addSubview(status)
    }
}

final class ControlFixture: NSObject, NSApplicationDelegate {
    var windows: [NSWindow] = []
    var counters: [NSTextField] = []
    var swatches: [Int: CanvasSwatch] = [:]
    var saveStatuses: [Int: NSTextField] = [:]

    @objc func saveLater(_ sender: NSButton) {
        guard let status = saveStatuses[sender.tag] else { return }
        status.stringValue = "Saving"
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
            status.stringValue = "Saved"
            NSAccessibility.post(element: status, notification: .valueChanged)
        }
    }

    @objc func incrementFromMenu(_ sender: NSMenuItem) {
        for counter in counters {
            counter.stringValue = String((Int(counter.stringValue) ?? 0) + 10)
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let editItem = NSMenuItem(title: "Edit", action: nil, keyEquivalent: "")
        let edit = NSMenu(title: "Edit")
        edit.addItem(NSMenuItem(title: "Select All", action: Selector(("selectAll:")), keyEquivalent: "a"))
        edit.addItem(NSMenuItem(title: "Paste", action: Selector(("paste:")), keyEquivalent: "v"))
        editItem.submenu = edit
        menu.addItem(editItem)
        let fixtureItem = NSMenuItem(title: "Fixture", action: nil, keyEquivalent: "")
        let fixtureMenu = NSMenu(title: "Fixture")
        let incrementItem = NSMenuItem(title: "Increment counters", action: #selector(incrementFromMenu(_:)), keyEquivalent: "")
        incrementItem.target = self
        fixtureMenu.addItem(incrementItem)
        fixtureItem.submenu = fixtureMenu
        menu.addItem(fixtureItem)
        NSApp.mainMenu = menu
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1200, height: 800)
        let drive = CommandLine.arguments.contains("--visual-drive")
        if drive {
            let frame = NSRect(x: screen.minX + 80, y: screen.minY + 100, width: 510, height: 230)
            let window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
            window.title = "Workspace"
            window.titlebarAppearsTransparent = true
            window.backgroundColor = NSColor.windowBackgroundColor
            window.isOpaque = true
            window.contentView = MovingShapes(frame: NSRect(origin: .zero, size: frame.size))
            windows.append(window)
            window.orderFrontRegardless()
        }
        for index in 0..<(drive ? 0 : 2) {
            let window = NSWindow(contentRect: NSRect(x: screen.minX + 40 + CGFloat(index) * 380,
                                                      y: screen.minY + 80, width: 350,
                                                      height: CommandLine.arguments.contains("--dropdown") ? 500 : (CommandLine.arguments.contains("--delayed-save") ? 460 : 420)),
                                  styleMask: [.titled, .closable], backing: .buffered, defer: false)
            window.title = "Control fixture"
            window.isReleasedWhenClosed = false
            let content = window.contentView!
            let counter = NSTextField(labelWithString: "0")
            counter.frame = NSRect(x: 20, y: 370, width: 280, height: 24)
            counter.setAccessibilityIdentifier("counter")
            content.addSubview(counter)
            counters.append(counter)
            if CommandLine.arguments.contains("--visual") {
                let canvas = CanvasSwatch(frame: NSRect(x: 150, y: 374, width: 35, height: 18))
                canvas.setAccessibilityElement(false)
                content.addSubview(canvas)
                swatches[index] = canvas
                let paint = NSButton(title: "Paint", target: self, action: #selector(paintCanvas(_:)))
                paint.tag = index
                paint.frame = NSRect(x: 200, y: 370, width: 100, height: 26)
                paint.setAccessibilityIdentifier("paint")
                content.addSubview(paint)
            }
            for buttonIndex in 0..<2 {
                let button = FixtureButton(title: "Increment", target: self, action: #selector(increment(_:)))
                button.secondary = { counter.stringValue = String((Int(counter.stringValue) ?? 0) + 100) }
                button.tag = index * 10 + buttonIndex
                button.frame = NSRect(x: 20 + buttonIndex * 150, y: 315, width: 130, height: 32)
                if !CommandLine.arguments.contains("--anonymous-buttons") {
                    button.setAccessibilityIdentifier("increment-\(index)-\(buttonIndex)")
                }
                content.addSubview(button)
            }
            let field: NSTextField = CommandLine.arguments.contains("--guard-recovery") ? RecoveryField(string: "seed") : NSTextField(string: "seed")
            if let recovery = field as? RecoveryField {
                let decoy = NSTextField(string: "untouched")
                decoy.frame = NSRect(x: 20, y: 240, width: 290, height: 22)
                decoy.setAccessibilityIdentifier("recovery-decoy")
                content.addSubview(decoy)
                recovery.decoy = decoy
                recovery.changed = { counter.stringValue = String((Int(counter.stringValue) ?? 0) + 1) }
            }
            field.frame = NSRect(x: 20, y: 265, width: 290, height: 26)
            field.setAccessibilityIdentifier("input")
            content.addSubview(field)
            if CommandLine.arguments.contains("--dropdown") {
                let priority = NSPopUpButton(frame: NSRect(x: 20, y: 460, width: 290, height: 28), pullsDown: false)
                priority.addItems(withTitles: ["Low", "Normal", "High"])
                priority.selectItem(withTitle: "Normal")
                priority.setAccessibilityIdentifier("priority")
                priority.setAccessibilityLabel("Priority")
                content.addSubview(priority)
            }
            if CommandLine.arguments.contains("--delayed-save") {
                let save = NSButton(title: "Save changes", target: self, action: #selector(saveLater(_:)))
                save.tag = index
                save.frame = NSRect(x: 20, y: 420, width: 130, height: 24)
                save.setAccessibilityIdentifier("save-later")
                content.addSubview(save)
                let status = NSTextField(labelWithString: "Idle")
                status.frame = NSRect(x: 170, y: 420, width: 130, height: 24)
                status.setAccessibilityIdentifier("save-status")
                content.addSubview(status)
                saveStatuses[index] = status
            }
            if CommandLine.arguments.contains("--semantic") {
                let toggle = NSButton(checkboxWithTitle: "Show line numbers", target: nil, action: nil)
                toggle.frame = NSRect(x: 20, y: 240, width: 290, height: 22)
                toggle.setAccessibilityIdentifier("line-numbers")
                content.addSubview(toggle)
            }
            if CommandLine.arguments.contains("--cursor-proof"), index == 0 {
                let proof = NSButton(checkboxWithTitle: "Cursor proof", target: nil, action: nil)
                proof.frame = NSRect(x: 20, y: 240, width: 130, height: 22)
                proof.setAccessibilityIdentifier("cursor-proof")
                content.addSubview(proof)
                let proofInput = NSTextField(string: "")
                proofInput.frame = NSRect(x: 170, y: 237, width: 145, height: 26)
                proofInput.setAccessibilityIdentifier("cursor-proof-input")
                content.addSubview(proofInput)
            }
            let disabled = NSButton(title: "Disabled", target: self, action: #selector(increment(_:)))
            disabled.isEnabled = false
            disabled.frame = NSRect(x: 20, y: 210, width: 130, height: 32)
            content.addSubview(disabled)
            let dragStatus = NSTextField(labelWithString: "idle")
            dragStatus.frame = NSRect(x: 170, y: 185, width: 150, height: 22)
            dragStatus.setAccessibilityIdentifier("dragStatus")
            content.addSubview(dragStatus)
            let drag = DragSurface(frame: NSRect(x: 170, y: 210, width: 140, height: 32))
            drag.setAccessibilityElement(true)
            drag.setAccessibilityRole(.group)
            drag.setAccessibilityLabel("Drag surface")
            drag.setAccessibilityIdentifier("drag")
            drag.wantsLayer = true
            drag.layer?.backgroundColor = NSColor.systemBlue.cgColor
            drag.status = dragStatus
            content.addSubview(drag)
            let scroll = NSScrollView(frame: NSRect(x: 20, y: 20, width: 300, height: 160))
            scroll.hasVerticalScroller = true
            scroll.setAccessibilityIdentifier("scroll")
            let document = FlippedContent(frame: NSRect(x: 0, y: 0, width: 280, height: 600))
            for row in 0..<15 {
                let label = NSTextField(labelWithString: "Row \(row)")
                label.frame = NSRect(x: 5, y: row * 30, width: 200, height: 24)
                document.addSubview(label)
            }
            let offscreen = NSButton(title: "Offscreen", target: self, action: #selector(increment(_:)))
            offscreen.tag = index * 10
            offscreen.frame = NSRect(x: 5, y: 500, width: 130, height: 32)
            document.addSubview(offscreen)
            scroll.documentView = document
            content.addSubview(scroll)
            windows.append(window)
            if CommandLine.arguments.contains("--background") {
                window.orderFrontRegardless()
            } else {
                window.makeKeyAndOrderFront(nil)
            }
        }
        let deep = deepWindowDepth()

        if let deep {
            let window = makeDeepWindow(depth: deep.depth, screen: screen)
            windows.append(window)

            if CommandLine.arguments.contains("--background") {
                window.orderFrontRegardless()
            } else {
                window.makeKeyAndOrderFront(nil)
            }
        }

        if !CommandLine.arguments.contains("--background") {
            NSApp.activate(ignoringOtherApps: true)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
            let suffix = deep.map { " deep:\($0.depth) deepSource:\($0.source)" } ?? ""
            print("ready:\(ProcessInfo.processInfo.processIdentifier)\(suffix)")
            fflush(stdout)
        }
    }

    /// A chain of `depth` nested `NSBox`es with one button at the bottom, identified `deep-leaf`.
    ///
    /// Every box carries `deep-<level>` so the real accessibility depth of the leaf can be read
    /// back rather than assumed: AppKit decides how many accessibility levels one `NSBox` becomes,
    /// and that number is what the depth cap in `findByIdentifier` counts.
    ///
    /// All boxes share one frame instead of insetting, so a 60-level chain still has a visible,
    /// non-degenerate leaf; an element accessibility reports as zero-sized is a different test.
    private func makeDeepWindow(depth: Int, screen: NSRect) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: screen.minX + 40 + 2 * 380, y: screen.minY + 80,
                                                  width: 320, height: 200),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Deep"
        window.isReleasedWhenClosed = false
        var parent = window.contentView!

        for level in 0..<depth {
            let box = NSBox(frame: NSRect(x: 0, y: 0, width: 320, height: 200))
            box.boxType = .custom
            box.titlePosition = .noTitle
            box.borderWidth = 0
            box.contentViewMargins = .zero
            box.setAccessibilityIdentifier("deep-\(level)")
            parent.addSubview(box)
            parent = box.contentView ?? box
        }

        // Inert on purpose: the benchmark only looks this button up, and an action here would let
        // a stray press change the counters the other two windows assert on.
        let leaf = NSButton(title: "Leaf", target: nil, action: nil)
        leaf.frame = NSRect(x: 20, y: 20, width: 130, height: 32)
        leaf.setAccessibilityIdentifier("deep-leaf")
        parent.addSubview(leaf)
        return window
    }

    @objc func paintCanvas(_ sender: NSButton) {
        let canvas = swatches[sender.tag]
        canvas?.alternate.toggle()
        canvas?.needsDisplay = true
        canvas?.displayIfNeeded()
    }

    @objc func increment(_ sender: NSButton) {
        let counter = counters[sender.tag / 10]
        counter.stringValue = String((Int(counter.stringValue) ?? 0) + (sender.tag % 10 == 0 ? 1 : 10))
    }
}

let app = NSApplication.shared
let delegate = ControlFixture()
app.setActivationPolicy(.regular)
app.delegate = delegate
app.run()
