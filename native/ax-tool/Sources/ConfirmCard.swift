import AppKit
import Darwin
import Foundation
import SnapshotSupport

// `ax-tool confirm`: one question about planned clicks, answered by the person at the Mac and by nothing else.
//
// stdin: one line of JSON (`ConfirmRequest`), then the pipe stays open. Closing it, or a line {"cancel":true}, takes
// the question back. stdout: one line of JSON (`ConfirmOutcome`), then the process ends.
//
// 🛑 Only `ConfirmCard.press` and `ConfirmCard.handleKey` can say yes, and both ask `PhysicalInput` first. The
// controls have no action, so nothing AppKit does by itself (an accessibility press, a key equivalent, `performClick`)
// reaches an answer other than no.

// MARK: - Request and answer

struct ConfirmRequest: Decodable, Equatable {
    struct Bounds: Decodable, Equatable {
        let x: Double
        let y: Double
        let width: Double
        let height: Double

        /// Global points with the origin at the top left of the main display, or nil when they name no area.
        var rect: CGRect? {
            guard [x, y, width, height].allSatisfy({ $0.isFinite && abs($0) < 100_000 }), width > 0, height > 0 else {
                return nil
            }

            return CGRect(x: x, y: y, width: width, height: height)
        }
    }

    struct Step: Decodable, Equatable {
        let label: String
        let bounds: Bounds?
    }

    static let maximumSteps = 50
    static let maximumQuestion = 600
    static let maximumTimeoutMs = 600_000.0

    let question: String
    let app: String
    let steps: [Step]
    let timeoutMs: Double
    /// "cs" or "en"; without it, the system's first language decides.
    let language: String?
    /// "light" or "dark" for this card only; without it, the system's appearance.
    let appearance: String?

    /// Why this request cannot be shown in full, or nil. A question that is cut off must not be answered.
    var problem: String? {
        if ConfirmText.clean(question).isEmpty { return "question is empty" }
        if question.count > Self.maximumQuestion { return "question is longer than \(Self.maximumQuestion) characters" }
        if steps.count > Self.maximumSteps { return "more than \(Self.maximumSteps) steps" }
        if steps.contains(where: { ConfirmText.clean($0.label).isEmpty }) { return "a step has no label" }
        if !timeoutMs.isFinite || timeoutMs < 1 || timeoutMs > Self.maximumTimeoutMs {
            return "timeoutMs must be 1 to \(Int(Self.maximumTimeoutMs))"
        }
        return nil
    }
}

enum ConfirmReason: String {
    case user
    case timeout
    case noScreen = "no_screen"
    case cancelled
}

/// One attempt of a program to answer.
struct ConfirmRefusal: Equatable {
    enum Input: String {
        case click
        case key
        case axPress = "ax_press"
    }

    let input: Input
    let control: String
    let pid: Int64
}

struct ConfirmOutcome: Equatable {
    var yes = false
    var reason: ConfirmReason
    /// Zero-based positions in the request's `steps`.
    var dropped: [Int] = []
    var refused: [ConfirmRefusal] = []
    /// How long the card had been readable; 0 when it never was, so a no from a card nobody saw can be told apart.
    var visibleMs = 0
    var error: String?

    var json: [String: Any] {
        var payload: [String: Any] = [
            "ok": error == nil, "answer": yes ? "yes" : "no", "reason": reason.rawValue, "dropped": dropped,
            "visibleMs": visibleMs,
            "refused": refused.map { ["input": $0.input.rawValue, "control": $0.control, "pid": $0.pid] as [String: Any] },
        ]
        if let error { payload["error"] = error }
        return payload
    }
}

// MARK: - Words

struct ConfirmText {
    let czech: Bool

    init(language: String?, preferred: [String] = Locale.preferredLanguages) {
        czech = (language ?? preferred.first ?? "en").lowercased().hasPrefix("cs")
    }

    var yes: String { czech ? "Ano" : "Yes" }
    var no: String { czech ? "Ne" : "No" }
    var title: String { czech ? "Otázka od GenesisTools" : "Question from GenesisTools" }
    var programTried: String { czech ? "Odpovědět se pokusil program." : "A program tried to answer this." }
    var nothingLeft: String { czech ? "Všechny kroky jsou vynechané." : "Every step is left out." }
    var leaveOut: String { czech ? "Kliknutím krok vynecháte" : "Click to leave this step out" }
    var putBack: String { czech ? "Kliknutím krok vrátíte" : "Click to put this step back" }
    func scrollHint(_ count: Int) -> String {
        czech ? "Počet kroků: \(count). Další uvidíte posunutím." : "\(count) steps. Scroll to see them all."
    }
    var yesHelp: String {
        czech ? "Potvrdí jen myš nebo klávesnice: klikněte, nebo stiskněte Tab a Return"
            : "Only the mouse or the keyboard can confirm: click, or press Tab and then Return"
    }

    func silence(seconds: Int) -> String {
        let time = seconds >= 100 ? "\(Int((Double(seconds) / 60).rounded(.up))) min" : "\(seconds) s"
        return czech ? "Bez odpovědi do \(time) platí Ne." : "No answer in \(time) means No."
    }

    /// Labels come from other apps and from a model. A line break or a direction override would let one of them
    /// redraw the card's own words.
    static func clean(_ text: String) -> String {
        let directions: Set<UInt32> = [0x061C, 0x200E, 0x200F, 0x202A, 0x202B, 0x202C, 0x202D, 0x202E,
                                       0x2066, 0x2067, 0x2068, 0x2069]
        let kept = text.unicodeScalars.filter { !directions.contains($0.value) }
        return String(String.UnicodeScalarView(kept))
            .components(separatedBy: .whitespacesAndNewlines.union(.controlCharacters))
            .filter { !$0.isEmpty }.joined(separator: " ")
    }
}

// MARK: - Geometry

enum ConfirmLayout {
    static let ringOutset: CGFloat = 5
    static let badgeSide: CGFloat = 24
    static let gap: CGFloat = 14

    /// Global top-left points to AppKit's bottom-left points.
    static func cocoa(_ rect: CGRect, primaryTop: CGFloat) -> CGRect {
        CGRect(x: rect.minX, y: primaryTop - rect.maxY, width: rect.width, height: rect.height)
    }

    /// The display that holds the middle of `rect`, else the one it covers most; nil when it touches none.
    static func screen(for rect: CGRect, in screens: [CGRect]) -> Int? {
        if let index = screens.firstIndex(where: { $0.contains(CGPoint(x: rect.midX, y: rect.midY)) }) { return index }
        func area(_ index: Int) -> CGFloat {
            let shared = screens[index].intersection(rect)
            return shared.isNull ? 0 : shared.width * shared.height
        }
        return screens.indices.filter { area($0) > 0 }.max { area($0) < area($1) }
    }

    /// Beside the target: right, left, below, above. The first place that covers no planned target wins, else the one
    /// that covers the least. Without a target, the middle of the display, a little above its centre.
    static func card(size: CGSize, target: CGRect?, avoid: [CGRect], visible: CGRect) -> CGRect {
        guard let target else {
            return CGRect(x: (visible.midX - size.width / 2).rounded(),
                          y: (visible.midY - size.height / 2 + visible.height * 0.08).rounded(),
                          width: size.width, height: size.height)
        }

        let room = visible.insetBy(dx: 8, dy: 8)
        func clamped(_ x: CGFloat, _ y: CGFloat) -> CGRect {
            CGRect(x: max(room.minX, min(x, room.maxX - size.width)).rounded(),
                   y: max(room.minY, min(y, room.maxY - size.height)).rounded(),
                   width: size.width, height: size.height)
        }
        let top = target.maxY - size.height
        let places = [
            clamped(target.maxX + gap, top), clamped(target.minX - gap - size.width, top),
            clamped(target.minX, target.minY - gap - size.height), clamped(target.minX, target.maxY + gap),
        ]
        func covered(_ place: CGRect) -> CGFloat {
            avoid.reduce(0) { sum, other in
                let shared = place.intersection(other)
                return sum + (shared.isNull ? 0 : shared.width * shared.height)
            }
        }
        return places.enumerated().min { (covered($0.element), $0.offset) < (covered($1.element), $1.offset) }!.element
    }

    /// Each ring's number sits on one of its corners, on the first one no earlier number uses.
    static func badges(rings: [CGRect?], screens: [CGRect]) -> [CGRect?] {
        var taken: [CGRect] = []
        return rings.map { ring in
            guard let ring else { return nil }
            let corners = [CGPoint(x: ring.minX, y: ring.maxY), CGPoint(x: ring.maxX, y: ring.maxY),
                           CGPoint(x: ring.minX, y: ring.minY), CGPoint(x: ring.maxX, y: ring.minY)]
            let display = screen(for: ring, in: screens).map { screens[$0] }
            let places = corners.map { corner -> CGRect in
                var place = CGRect(x: corner.x - badgeSide / 2, y: corner.y - badgeSide / 2, width: badgeSide, height: badgeSide)
                if let display {
                    place.origin.x = max(display.minX, min(place.minX, display.maxX - badgeSide))
                    place.origin.y = max(display.minY, min(place.minY, display.maxY - badgeSide))
                }
                return place
            }
            let place = places.first { candidate in !taken.contains { $0.intersects(candidate) } } ?? places[0]
            taken.append(place)
            return place
        }
    }
}

// MARK: - Drawing

enum ConfirmInk {
    /// One blue in both appearances: the rings lie on other apps' windows, not on a surface of ours. White text on it
    /// has a contrast of 6 to 1.
    static let plan = NSColor(srgbRed: 0.0, green: 0.36, blue: 0.84, alpha: 1)
    static let out = NSColor(srgbRed: 0.36, green: 0.37, blue: 0.40, alpha: 1)

    /// The same number mark in the card and on the ring, so the eye can pair them. A step that is left out is grey,
    /// hollow and crossed: hue, fill and glyph all differ, and the number stays readable.
    static func number(_ number: Int, dropped: Bool, hover: Bool, outlined: Bool, in rect: CGRect) {
        let circle = NSBezierPath(ovalIn: rect.insetBy(dx: 1.5, dy: 1.5))
        (dropped ? NSColor.white : hover ? (plan.blended(withFraction: 0.22, of: .white) ?? plan) : plan).setFill()
        circle.fill()
        if dropped || outlined {
            // A step that is left out keeps a hover ring: the badge still takes a click.
            (dropped ? (hover ? plan : out) : .white).setStroke()
            circle.lineWidth = dropped && hover ? 2.5 : 1.5
            circle.stroke()
        }
        let attributes: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedDigitSystemFont(ofSize: number > 9 ? rect.height * 0.44 : rect.height * 0.54, weight: .bold),
            .foregroundColor: dropped ? out : NSColor.white,
        ]
        let text = NSAttributedString(string: "\(number)", attributes: attributes)
        let size = text.size()
        text.draw(at: CGPoint(x: rect.midX - size.width / 2, y: rect.midY - size.height / 2))
        guard dropped else { return }

        let reach = (rect.width / 2 - 1.5) * 0.707
        let slash = NSBezierPath()
        slash.move(to: CGPoint(x: rect.midX - reach, y: rect.midY - reach))
        slash.line(to: CGPoint(x: rect.midX + reach, y: rect.midY + reach))
        slash.lineWidth = 1.25
        slash.stroke()
    }
}

/// The outline of one planned target. Its window passes every click through.
private final class RingView: NSView {
    var dropped = false { didSet { needsDisplay = true } }

    override func draw(_ dirtyRect: NSRect) {
        let radius = min(9, bounds.height / 3)
        let path = NSBezierPath(roundedRect: bounds.insetBy(dx: 3, dy: 3), xRadius: radius, yRadius: radius)
        NSColor.white.withAlphaComponent(0.92).setStroke()
        path.lineWidth = 5.5
        path.stroke()
        (dropped ? ConfirmInk.out : ConfirmInk.plan).setStroke()
        path.lineWidth = dropped ? 2 : 3
        if dropped { path.setLineDash([5, 4], count: 2, phase: 0) }
        path.stroke()
    }
}

// MARK: - Controls

enum ConfirmControl: Equatable {
    case no
    case yes
    case step(Int)

    var name: String {
        switch self {
        case .no: return "no"
        case .yes: return "yes"
        case .step(let index): return "step \(index + 1)"
        }
    }
}

/// Follows one press from the button down to the button up. Both ends must come from a device, so a program cannot
/// finish a press the person began and then dragged away.
private struct PressTracker {
    private(set) var armed = false

    mutating func down(_ event: NSEvent, _ control: ConfirmControl, _ card: ConfirmCard?) -> Bool {
        armed = card?.admits(event, on: control, .click) == true
        return armed
    }

    mutating func up(_ event: NSEvent, inside: Bool, _ control: ConfirmControl, _ card: ConfirmCard?) {
        guard armed else { return }
        armed = false
        if inside, card?.admits(event, on: control, .click) == true { card?.press(control) }
    }
}

private final class ConfirmButton: NSButton {
    weak var card: ConfirmCard?
    var control = ConfirmControl.no
    private var tracker = PressTracker()

    override var mouseDownCanMoveWindow: Bool { false }
    override var acceptsFirstResponder: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    /// Only the card moves the focus, and only for a key a person pressed.
    override func becomeFirstResponder() -> Bool { card?.movingFocus == true && super.becomeFirstResponder() }
    override func setAccessibilityFocused(_ focused: Bool) {}

    override func mouseDown(with event: NSEvent) {
        guard isEnabled else { return }
        highlight(tracker.down(event, control, card))
    }

    override func mouseDragged(with event: NSEvent) {
        if tracker.armed { highlight(bounds.contains(convert(event.locationInWindow, from: nil))) }
    }

    override func mouseUp(with event: NSEvent) {
        highlight(false)
        tracker.up(event, inside: bounds.contains(convert(event.locationInWindow, from: nil)), control, card)
    }

    override func performClick(_ sender: Any?) { card?.pressedByProgram(control) }
    override func accessibilityPerformPress() -> Bool { card?.pressedByProgram(control) ?? false }
}

/// A numbered mark that takes its step out of the plan and puts it back: a row of the card, or a ring's own number.
private final class StepView: NSView {
    weak var card: ConfirmCard?
    let index: Int
    private let label: NSTextField?
    private let hint = NSImageView()
    private var tracker = PressTracker()
    private var hover = false { didSet { refresh() } }
    private var words = ConfirmText(language: "en")
    var dropped = false { didSet { refresh() } }

    override var mouseDownCanMoveWindow: Bool { false }
    override var acceptsFirstResponder: Bool { label != nil }
    override var focusRingMaskBounds: NSRect { bounds }
    override func drawFocusRingMask() { NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6).fill() }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func becomeFirstResponder() -> Bool { card?.movingFocus == true && super.becomeFirstResponder() }
    override func setAccessibilityFocused(_ focused: Bool) {}

    /// `text` is nil for the number on a ring, which the card already describes to VoiceOver.
    init(index: Int, text: String?, words: ConfirmText) {
        self.index = index
        self.words = words
        label = text.map { NSTextField(wrappingLabelWithString: $0) }
        super.init(frame: .zero)
        focusRingType = .default
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                                       owner: self))
        guard let label else {
            setAccessibilityElement(false)
            refresh()
            return
        }

        setAccessibilityElement(true)
        setAccessibilityRole(.checkBox)
        setAccessibilityLabel("\(index + 1). \(text ?? "")")
        setAccessibilityIdentifier("confirm-step-\(index + 1)")
        // The cell is an element of its own; without this VoiceOver reads the label twice.
        label.setAccessibilityElement(false)
        label.cell?.setAccessibilityElement(false)
        label.maximumNumberOfLines = 2
        label.cell?.truncatesLastVisibleLine = true
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        hint.setAccessibilityElement(false)
        hint.contentTintColor = .secondaryLabelColor
        hint.symbolConfiguration = .init(pointSize: 10, weight: .semibold)
        for view in [label, hint] {
            view.translatesAutoresizingMaskIntoConstraints = false
            addSubview(view)
        }
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 34),
            label.trailingAnchor.constraint(equalTo: hint.leadingAnchor, constant: -6),
            label.topAnchor.constraint(equalTo: topAnchor, constant: 6),
            label.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -6),
            hint.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8),
            hint.centerYAnchor.constraint(equalTo: centerYAnchor),
            hint.widthAnchor.constraint(equalToConstant: 14),
            heightAnchor.constraint(greaterThanOrEqualToConstant: 28),
        ])
        refresh()
    }

    required init?(coder: NSCoder) { nil }

    private func refresh() {
        let action = dropped ? words.putBack : words.leaveOut
        toolTip = label.map { "\($0.stringValue)\n\(action)" } ?? action
        needsDisplay = true
        guard let label else { return }
        label.attributedStringValue = NSAttributedString(string: label.stringValue, attributes: [
            .font: NSFont.systemFont(ofSize: 13),
            .foregroundColor: dropped ? NSColor.secondaryLabelColor : NSColor.labelColor,
            .strikethroughStyle: dropped ? NSUnderlineStyle.single.rawValue : 0,
        ])
        hint.image = NSImage(systemSymbolName: dropped ? "arrow.uturn.backward" : "xmark", accessibilityDescription: nil)
        hint.isHidden = !hover && !dropped
        setAccessibilityValue(dropped ? 0 : 1)
        setAccessibilityHelp(action)
    }

    override func draw(_ dirtyRect: NSRect) {
        guard label != nil else {
            ConfirmInk.number(index + 1, dropped: dropped, hover: hover, outlined: true, in: bounds)
            return
        }

        if hover || tracker.armed {
            NSColor.labelColor.withAlphaComponent(tracker.armed ? 0.14 : 0.07).setFill()
            NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6).fill()
        }
        ConfirmInk.number(index + 1, dropped: dropped, hover: false, outlined: false,
                          in: CGRect(x: 7, y: bounds.midY - 10, width: 20, height: 20))
    }

    /// The whole row is the target: the label would keep a click on its words for itself.
    override func hitTest(_ point: NSPoint) -> NSView? { super.hitTest(point) == nil ? nil : self }

    override func mouseEntered(with event: NSEvent) { hover = true }
    override func mouseExited(with event: NSEvent) { hover = false }

    override func mouseDown(with event: NSEvent) {
        _ = tracker.down(event, .step(index), card)
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        tracker.up(event, inside: bounds.contains(convert(event.locationInWindow, from: nil)), .step(index), card)
        needsDisplay = true
    }

    override func accessibilityPerformPress() -> Bool { card?.pressedByProgram(.step(index)) ?? false }
}

// MARK: - Windows

private final class ConfirmPanel: NSPanel {
    /// False until a person clicks the card, so neither its arrival nor a posted click takes the keyboard.
    var takesKeyboard = false
    var clicked: ((NSEvent) -> Void)?

    override var canBecomeKey: Bool { takesKeyboard }
    override var canBecomeMain: Bool { false }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown || event.type == .rightMouseDown { clicked?(event) }
        super.sendEvent(event)
    }

    override func resignKey() {
        takesKeyboard = false
        super.resignKey()
    }

    /// Above full-screen apps and their menus, and one step under the action cursor, which passes clicks through.
    /// `sharingType` stays as it is: a never-capture window slows every screen capture down (`NeverCaptureRule`).
    static func make(_ style: NSWindow.StyleMask) -> ConfirmPanel {
        let panel = ConfirmPanel(contentRect: CGRect(x: 0, y: 0, width: 10, height: 10),
                                 styleMask: style.union(.nonactivatingPanel), backing: .buffered, defer: false)
        panel.level = NSWindow.Level(rawValue: NSWindow.Level.screenSaver.rawValue - 1)
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
        panel.animationBehavior = .none
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.allowsToolTipsWhenApplicationIsInactive = true
        return panel
    }

    static func overlay(_ view: NSView, clickThrough: Bool) -> ConfirmPanel {
        let panel = make(.borderless)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = clickThrough
        panel.setAccessibilityElement(false)
        panel.contentView = view
        return panel
    }
}

// MARK: - The card

final class ConfirmCard: NSObject {
    static let width: CGFloat = 350
    private static let fade: TimeInterval = 0.12
    /// Past this many steps the list scrolls; the half row shows that there is more.
    private static let visibleRows: CGFloat = 8.5
    private static let maximumRefusals = 20
    /// How long the card may take to come on screen. At a load average of 535 it took more than a second.
    private static let arrival: TimeInterval = 10

    let request: ConfirmRequest
    private let words: ConfirmText
    private let origin: (NSEvent) -> InputOrigin?
    private let now: () -> TimeInterval
    private let finish: (ConfirmOutcome) -> Void

    private let panel = ConfirmPanel.make([.titled, .fullSizeContentView])
    private let noButton: ConfirmButton
    private let yesButton: ConfirmButton
    private let status = NSTextField(wrappingLabelWithString: "")
    private var rows: [StepView] = []
    private var overlays: [ConfirmPanel] = []
    private var rings: [(index: Int, view: RingView)] = []
    private var badges: [StepView] = []

    /// When the card came on screen; nil while it is not there. Nothing counts before then.
    var visibleSince: TimeInterval?
    private var wasVisible = false
    private(set) var focus = ConfirmControl.no
    fileprivate private(set) var movingFocus = false
    private(set) var dropped: Set<Int> = []
    private(set) var refused: [ConfirmRefusal] = []
    private var deadline: TimeInterval = .infinity
    private var timeout: DispatchWorkItem?
    private var ended = false

    init(request: ConfirmRequest, origin: @escaping (NSEvent) -> InputOrigin? = { $0.cgEvent.map { InputOrigin($0) } },
         now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
         finish: @escaping (ConfirmOutcome) -> Void) {
        self.request = request
        self.origin = origin
        self.now = now
        self.finish = finish
        words = ConfirmText(language: request.language)
        noButton = ConfirmButton(title: words.no, target: nil, action: nil)
        yesButton = ConfirmButton(title: words.yes, target: nil, action: nil)
        super.init()
        build()
    }

    var content: NSView? { panel.contentView }
    var statusText: String { status.stringValue }
    var yesEnabled: Bool { yesButton.isEnabled }

    // MARK: Input

    /// True when a person made this event and had time to aim it. An attempt by a program is recorded and shown,
    /// except on No: a program may always say no, which ends the question at once.
    fileprivate func admits(_ event: NSEvent, on control: ConfirmControl, _ input: ConfirmRefusal.Input) -> Bool {
        switch PhysicalInput.judge(origin(event), at: event.timestamp, visibleSince: visibleSince) {
        case .accepted:
            return true
        case .early:
            return false
        case .program(let pid):
            if control == .no {
                end(ConfirmOutcome(reason: .cancelled))
            } else {
                refuse(ConfirmRefusal(input: input, control: control.name, pid: pid))
            }
            return false
        }
    }

    /// An accessibility press has no event behind it, so it can never prove a person. VoiceOver reads the card and
    /// can say no; for yes its user moves to Yes with Tab and presses Return.
    @discardableResult
    func pressedByProgram(_ control: ConfirmControl) -> Bool {
        if control == .no {
            end(ConfirmOutcome(reason: .cancelled))
            return true
        }

        refuse(ConfirmRefusal(input: .axPress, control: control.name, pid: 0))
        return false
    }

    /// Runs only for input that `admits` let through.
    fileprivate func press(_ control: ConfirmControl) {
        switch control {
        case .no:
            end(ConfirmOutcome(reason: .user))
        case .yes:
            if yesButton.isEnabled { end(ConfirmOutcome(yes: true, reason: .user)) }
        case .step(let index):
            if dropped.remove(index) == nil { dropped.insert(index) }
            refresh()
        }
    }

    /// Every key this process receives. A person's keys come here only after a click on the card.
    /// Returns false for a key the card has no use for.
    func handleKey(_ event: NSEvent) -> Bool {
        let escape: UInt16 = 53, tab: UInt16 = 48, forward: Set<UInt16> = [124, 125], back: Set<UInt16> = [123, 126]
        let activate: Set<UInt16> = [36, 76, 49]
        let code = event.keyCode
        guard code == escape || code == tab || forward.contains(code) || back.contains(code) || activate.contains(code),
              event.modifierFlags.isDisjoint(with: [.command, .control, .option]) else {
            return false
        }

        guard admits(event, on: code == escape ? .no : focus == .no ? .yes : focus, .key), !event.isARepeat else {
            return true
        }

        if code == escape {
            press(.no)
        } else if activate.contains(code) {
            press(focus)
        } else {
            moveFocus(back.contains(code) || (code == tab && event.modifierFlags.contains(.shift)) ? -1 : 1)
        }
        return true
    }

    private func moveFocus(_ step: Int) {
        let order = [ConfirmControl.no, .yes] + rows.map { .step($0.index) }
        let index = order.firstIndex(of: focus) ?? 0
        focus = order[(index + step + order.count) % order.count]
        showFocus()
    }

    private func showFocus() {
        movingFocus = true
        defer { movingFocus = false }
        switch focus {
        case .no: panel.makeFirstResponder(noButton)
        case .yes: panel.makeFirstResponder(yesButton)
        case .step(let index):
            panel.makeFirstResponder(rows[index])
            rows[index].scrollToVisible(rows[index].bounds)
        }
    }

    private func refuse(_ refusal: ConfirmRefusal) {
        if refused.count < Self.maximumRefusals { refused.append(refusal) }
        let first = refused.count == 1
        refresh()
        if first { announce(words.programTried) }
    }

    func end(_ outcome: ConfirmOutcome) {
        guard !ended else { return }
        ended = true
        var outcome = outcome
        outcome.dropped = dropped.sorted()
        outcome.refused = refused
        outcome.visibleMs = visibleSince.map { max(0, Int((now() - $0) * 1000)) } ?? 0
        finish(outcome)
    }

    // MARK: Content

    private func build() {
        panel.title = words.title
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isMovableByWindowBackground = true
        panel.appearance = request.appearance.flatMap { NSAppearance(named: $0 == "dark" ? .darkAqua : .aqua) }
        panel.clicked = { [weak self] event in self?.takeKeyboard(event) }

        let name = ConfirmText.clean(request.app)
        let owner = Self.runningApp(request.app)
        let icon = NSImageView(image: owner?.icon ?? NSImage())
        icon.isHidden = owner?.icon == nil
        icon.setAccessibilityElement(false)
        let app = NSTextField(labelWithString: name)
        app.font = .systemFont(ofSize: 12, weight: .medium)
        app.textColor = .secondaryLabelColor
        app.lineBreakMode = .byTruncatingTail
        app.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let asker = NSTextField(labelWithString: "GenesisTools")
        asker.font = .systemFont(ofSize: 11)
        asker.textColor = .secondaryLabelColor
        let gap = NSView()
        gap.setContentHuggingPriority(.init(1), for: .horizontal)
        let header = NSStackView(views: [icon, app, gap, asker])
        header.distribution = .fill
        header.spacing = 6

        let question = NSTextField(wrappingLabelWithString: ConfirmText.clean(request.question))
        question.font = .systemFont(ofSize: 15, weight: .semibold)
        question.isSelectable = false
        question.setAccessibilityIdentifier("confirm-question")

        rows = request.steps.enumerated().map { index, step in
            let row = StepView(index: index, text: ConfirmText.clean(step.label), words: words)
            row.card = self
            return row
        }

        status.font = .systemFont(ofSize: 11)
        status.isSelectable = false
        status.maximumNumberOfLines = 2
        status.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        status.setAccessibilityIdentifier("confirm-status")
        for (button, control, id) in [(noButton, ConfirmControl.no, "confirm-no"), (yesButton, .yes, "confirm-yes")] {
            button.card = self
            button.control = control
            button.bezelStyle = .rounded
            button.controlSize = .large
            button.setAccessibilityIdentifier(id)
            button.widthAnchor.constraint(greaterThanOrEqualToConstant: 72).isActive = true
        }
        // Draws No as the default button once the card has the keyboard. The key itself never gets this far:
        // `handleKey` takes it first.
        noButton.keyEquivalent = "\r"
        noButton.toolTip = "Esc"
        yesButton.toolTip = words.yesHelp
        yesButton.setAccessibilityHelp(words.yesHelp)
        let line = NSView()
        line.setContentHuggingPriority(.init(1), for: .horizontal)
        status.translatesAutoresizingMaskIntoConstraints = false
        line.addSubview(status)
        let footer = NSStackView(views: [line, noButton, yesButton])
        footer.distribution = .fill
        footer.spacing = 8

        let list = stepList()
        let column = NSStackView(views: [header, question] + (list.map { [$0] } ?? []) + [footer])
        column.orientation = .vertical
        column.alignment = .leading
        column.spacing = 12
        column.setCustomSpacing(8, after: header)
        let surface = NSVisualEffectView()
        surface.material = .popover
        surface.blendingMode = .behindWindow
        surface.state = .active
        column.translatesAutoresizingMaskIntoConstraints = false
        surface.addSubview(column)
        NSLayoutConstraint.activate([
            surface.widthAnchor.constraint(equalToConstant: Self.width),
            column.topAnchor.constraint(equalTo: surface.topAnchor, constant: 16),
            column.bottomAnchor.constraint(equalTo: surface.bottomAnchor, constant: -16),
            column.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 16),
            column.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -16),
            icon.widthAnchor.constraint(equalToConstant: 18),
            icon.heightAnchor.constraint(equalToConstant: 18),
            line.heightAnchor.constraint(equalToConstant: 30),
            status.leadingAnchor.constraint(equalTo: line.leadingAnchor),
            status.trailingAnchor.constraint(equalTo: line.trailingAnchor),
            status.centerYAnchor.constraint(equalTo: line.centerYAnchor),
        ] + column.arrangedSubviews.map { $0.widthAnchor.constraint(equalTo: column.widthAnchor) })
        surface.translatesAutoresizingMaskIntoConstraints = false
        panel.setContentSize(surface.fittingSize)
        surface.translatesAutoresizingMaskIntoConstraints = true
        panel.contentView = surface
        refresh()
    }

    /// The rows reach a little past the text column, so a number lines up with the words above it while the hover
    /// fill keeps its margin.
    private func stepList() -> NSView? {
        guard let list = stepRows() else { return nil }
        let place = NSView()
        list.translatesAutoresizingMaskIntoConstraints = false
        place.addSubview(list)
        if list is NSScrollView {
            let hint = NSTextField(labelWithString: words.scrollHint(rows.count))
            hint.font = .systemFont(ofSize: 11)
            hint.textColor = .secondaryLabelColor
            hint.translatesAutoresizingMaskIntoConstraints = false
            place.addSubview(hint)
            NSLayoutConstraint.activate([
                hint.topAnchor.constraint(equalTo: place.topAnchor), hint.leadingAnchor.constraint(equalTo: place.leadingAnchor),
                list.topAnchor.constraint(equalTo: hint.bottomAnchor, constant: 6),
            ])
        } else {
            list.topAnchor.constraint(equalTo: place.topAnchor).isActive = true
        }
        NSLayoutConstraint.activate([
            list.bottomAnchor.constraint(equalTo: place.bottomAnchor),
            list.leadingAnchor.constraint(equalTo: place.leadingAnchor, constant: -7),
            list.trailingAnchor.constraint(equalTo: place.trailingAnchor, constant: 7),
        ])
        return place
    }

    private func stepRows() -> NSView? {
        guard !rows.isEmpty else { return nil }
        let stack = NSStackView(views: rows)
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 0
        rows.forEach { $0.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true }
        guard CGFloat(rows.count) > Self.visibleRows else { return stack }

        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.scrollerStyle = .legacy
        scroll.autohidesScrollers = false
        let page = FlippedPage()
        page.translatesAutoresizingMaskIntoConstraints = false
        stack.translatesAutoresizingMaskIntoConstraints = false
        page.addSubview(stack)
        scroll.documentView = page
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: page.topAnchor), stack.bottomAnchor.constraint(equalTo: page.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: page.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: page.trailingAnchor),
            page.widthAnchor.constraint(equalTo: scroll.contentView.widthAnchor),
            scroll.heightAnchor.constraint(equalToConstant: 28 * Self.visibleRows),
        ])
        return scroll
    }

    private func refresh() {
        for view in rows + badges { view.dropped = dropped.contains(view.index) }
        for ring in rings { ring.view.dropped = dropped.contains(ring.index) }
        let nothingLeft = !rows.isEmpty && dropped.count == rows.count
        yesButton.isEnabled = !nothingLeft
        if nothingLeft {
            show(words.nothingLeft, warning: false)
        } else if !refused.isEmpty {
            show(words.programTried, warning: true)
        } else {
            let left = deadline == .infinity ? request.timeoutMs / 1000 : max(0, deadline - now())
            show(words.silence(seconds: Int(left.rounded(.up))), warning: false)
        }
    }

    /// The line holds two rows from the start, so a new text moves nothing.
    private func show(_ text: String, warning: Bool) {
        guard status.stringValue != text else { return }
        status.stringValue = text
        status.textColor = warning ? .labelColor : .secondaryLabelColor
        status.font = .systemFont(ofSize: 11, weight: warning ? .semibold : .regular)
    }

    private func announce(_ text: String) {
        NSAccessibility.post(element: panel, notification: .announcementRequested, userInfo: [
            .announcement: text, .priority: NSAccessibilityPriorityLevel.high.rawValue,
        ])
    }

    // MARK: On screen

    private static func runningApp(_ name: String) -> NSRunningApplication? {
        let apps = NSWorkspace.shared.runningApplications
        return apps.first { $0.localizedName == name } ?? apps.first { $0.bundleIdentifier == name }
    }

    /// The display of the app's front window, for a question without bounds. The window list needs no grant for this.
    private func appWindow() -> CGRect? {
        guard let pid = Self.runningApp(request.app)?.processIdentifier,
              let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
                as? [[String: Any]] else {
            return nil
        }

        return list.first {
            ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid
                && ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0
        }.flatMap { ($0[kCGWindowBounds as String] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0) } }
    }

    /// Puts the rings, their numbers and the card on their displays. Runs again when the displays change.
    private func place() {
        overlays.forEach { $0.orderOut(nil) }
        overlays = []
        rings = []
        badges = []
        let screens = NSScreen.screens
        guard let primary = screens.first else { return }
        let frames = screens.map(\.frame)
        let targets = request.steps.map { step -> CGRect? in
            guard let rect = step.bounds?.rect else { return nil }
            let place = ConfirmLayout.cocoa(rect, primaryTop: primary.frame.maxY)
                .insetBy(dx: -ConfirmLayout.ringOutset, dy: -ConfirmLayout.ringOutset)
            return ConfirmLayout.screen(for: place, in: frames) == nil ? nil : place
        }
        let numbers = ConfirmLayout.badges(rings: targets, screens: frames)
        for (index, target) in targets.enumerated() {
            guard let target else { continue }
            let view = RingView()
            rings.append((index, view))
            let ring = ConfirmPanel.overlay(view, clickThrough: true)
            ring.setFrame(target, display: true)
            overlays.append(ring)
        }
        for (index, frame) in numbers.enumerated() {
            guard let frame else { continue }
            let view = StepView(index: index, text: nil, words: words)
            view.card = self
            badges.append(view)
            let badge = ConfirmPanel.overlay(view, clickThrough: false)
            badge.setFrame(frame, display: true)
            overlays.append(badge)
        }

        let first = targets.compactMap { $0 }.first
        let anchor = first ?? appWindow().map { ConfirmLayout.cocoa($0, primaryTop: primary.frame.maxY) }
        let screen = anchor.flatMap { ConfirmLayout.screen(for: $0, in: frames) }.map { screens[$0] }
            ?? screens.first { $0.frame.contains(NSEvent.mouseLocation) } ?? primary
        panel.contentView?.layoutSubtreeIfNeeded()
        let size = panel.contentView?.fittingSize ?? panel.frame.size
        panel.setFrame(ConfirmLayout.card(size: size, target: first, avoid: (targets + numbers).compactMap { $0 },
                                          visible: screen.visibleFrame), display: true)
        refresh()
        overlays.forEach { $0.orderFrontRegardless() }
        panel.orderFrontRegardless()
    }

    /// A person clicked the card, so the keys may come here until they click somewhere else.
    private func takeKeyboard(_ event: NSEvent) {
        guard PhysicalInput.judge(origin(event), at: event.timestamp, visibleSince: visibleSince) == .accepted else { return }
        panel.takesKeyboard = true
        panel.makeKey()
        showFocus()
    }

    private func noteVisibility() {
        guard panel.isVisible, panel.occlusionState.contains(.visible) else {
            visibleSince = nil
            return
        }

        guard visibleSince == nil else { return }
        let first = !wasVisible
        wasVisible = true
        visibleSince = now() + (Self.reduceMotion ? 0 : Self.fade)
        if first { startTimeout() }
    }

    /// The person's time runs from the first moment they can see the card. A card that never came on screen got no
    /// silence for an answer, so its no has the other reason.
    private func startTimeout() {
        timeout?.cancel()
        let seconds = wasVisible ? request.timeoutMs / 1000 : Self.arrival
        if wasVisible { deadline = now() + seconds }
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            end(ConfirmOutcome(reason: wasVisible ? .timeout : .noScreen))
        }
        timeout = work
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: work)
        refresh()
    }

    private static var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    func show() {
        startTimeout()
        let windows = { [self] in overlays + [panel] }
        place()
        if !Self.reduceMotion {
            windows().forEach { $0.alphaValue = 0 }
            NSAnimationContext.runAnimationGroup { context in
                context.duration = Self.fade
                context.timingFunction = CAMediaTimingFunction(name: .easeOut)
                windows().forEach { $0.animator().alphaValue = 1 }
            }
        }
        let center = NotificationCenter.default
        center.addObserver(forName: NSWindow.didChangeOcclusionStateNotification, object: panel, queue: .main) { [weak self] _ in
            self?.noteVisibility()
        }
        noteVisibility()
        center.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            if confirmScreenMissing() { self?.end(ConfirmOutcome(reason: .noScreen)) } else { self?.place() }
        }
        NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            self?.handleKey(event) == true ? nil : event
        }
        let clock = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.refresh() }
        clock.tolerance = 0.2
        RunLoop.main.add(clock, forMode: .common)
        announce("\(ConfirmText.clean(request.app)). \(ConfirmText.clean(request.question))")
    }
}

private final class FlippedPage: NSView {
    override var isFlipped: Bool { true }
}

// MARK: - The command

/// True when nobody can see a card: no display, a locked session, another user's session in front, or every display
/// asleep.
private func confirmScreenMissing() -> Bool {
    if NSScreen.screens.isEmpty || sessionScreenLocked() { return true }
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
          (session[kCGSessionOnConsoleKey as String] as? NSNumber)?.boolValue == true else {
        return true
    }

    return NSScreen.screens.allSatisfy { screen in
        let id = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
        return id.map { CGDisplayIsAsleep($0) != 0 } ?? true
    }
}

private func confirmAnswer(_ outcome: ConfirmOutcome) -> Never {
    jsonOutput(outcome.json)
    fflush(stdout)
    exit(0)
}

/// Whether the caller withdrew its question. The word can come split over two reads, or with the request line.
struct ConfirmCancelWatch {
    private static let word = Data("\"cancel\"".utf8)
    private var tail = Data()

    mutating func take(_ bytes: Data) -> Bool {
        let seen = tail + bytes
        tail = Data(seen.suffix(Self.word.count - 1))
        return seen.range(of: Self.word) != nil
    }
}

/// The first line of the input and what came after it in the same reads, or nil when no line came in time. A read with
/// no deadline would leave a process behind.
func readConfirmLine(within seconds: Double, from input: Int32 = STDIN_FILENO) -> (line: Data, rest: Data)? {
    let deadline = ProcessInfo.processInfo.systemUptime + seconds
    var line = Data()
    var bytes = [UInt8](repeating: 0, count: 65_536)
    while line.count <= 1_000_000 {
        let left = deadline - ProcessInfo.processInfo.systemUptime
        var descriptor = pollfd(fd: input, events: Int16(POLLIN), revents: 0)
        guard left > 0, poll(&descriptor, 1, Int32(left * 1000) + 1) > 0 else { return nil }
        let count = read(input, &bytes, bytes.count)
        guard count > 0 else { return nil }
        line.append(contentsOf: bytes.prefix(count))
        if let end = line.firstIndex(of: UInt8(ascii: "\n")) {
            return (Data(line.prefix(upTo: end)), Data(line.suffix(from: line.index(after: end))))
        }
    }
    return nil
}

func cmdConfirm() -> Never {
    signal(SIGPIPE, SIG_IGN)
    guard let (line, rest) = readConfirmLine(within: 10) else {
        confirmAnswer(ConfirmOutcome(reason: .cancelled, error: "no request line on stdin"))
    }

    let request: ConfirmRequest
    do {
        request = try JSONDecoder().decode(ConfirmRequest.self, from: line)
    } catch {
        confirmAnswer(ConfirmOutcome(reason: .cancelled, error: "the request is not valid: \(error)"))
    }
    if let problem = request.problem {
        confirmAnswer(ConfirmOutcome(reason: .cancelled, error: problem))
    }
    var cancel = ConfirmCancelWatch()
    if cancel.take(rest) {
        confirmAnswer(ConfirmOutcome(reason: .cancelled))
    }
    if confirmScreenMissing() {
        confirmAnswer(ConfirmOutcome(reason: .noScreen))
    }

    // Prohibited while it starts, because macOS can bring a new accessory app to the front (measured on the action
    // cursor, 2026-10-13). Accessory once the card is up, because a person's click must be able to give it the keyboard.
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    app.finishLaunching()
    let card = ConfirmCard(request: request) { confirmAnswer($0) }

    var sources: [DispatchSourceProtocol] = []
    for number in [SIGTERM, SIGINT, SIGHUP] {
        signal(number, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
        source.setEventHandler { card.end(ConfirmOutcome(reason: .cancelled)) }
        source.resume()
        sources.append(source)
    }
    let input = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
    input.setEventHandler {
        var bytes = [UInt8](repeating: 0, count: 4096)
        let count = read(STDIN_FILENO, &bytes, bytes.count)
        if count <= 0 || cancel.take(Data(bytes.prefix(count))) { card.end(ConfirmOutcome(reason: .cancelled)) }
    }
    input.resume()
    sources.append(input)

    let gone: () -> Void = { card.end(ConfirmOutcome(reason: .noScreen)) }
    for name in ["com.apple.screenIsLocked", "com.apple.screensaver.didstart"] {
        DistributedNotificationCenter.default().addObserver(forName: Notification.Name(name), object: nil, queue: .main) { _ in gone() }
    }
    for name in [NSWorkspace.screensDidSleepNotification, NSWorkspace.sessionDidResignActiveNotification,
                 NSWorkspace.willSleepNotification] {
        NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: .main) { _ in gone() }
    }

    card.show()
    DispatchQueue.main.async { app.setActivationPolicy(.accessory) }
    withExtendedLifetime(sources) { app.run() }
    confirmAnswer(ConfirmOutcome(reason: .cancelled, error: "the event loop ended"))
}
