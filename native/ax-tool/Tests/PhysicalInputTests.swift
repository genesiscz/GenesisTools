import AppKit
import XCTest
@testable import SnapshotSupport
@testable import ax_tool

final class PhysicalInputTests: XCTestCase {
    private let device = InputOrigin(sourcePID: 0, sourceState: 1, userData: 0)

    func testADeviceEventIsAcceptedOnceTheCardWasReadable() {
        XCTAssertEqual(PhysicalInput.judge(device, at: 10.4, visibleSince: 10), .accepted)
        XCTAssertEqual(PhysicalInput.judge(device, at: 10.39, visibleSince: 10), .early)
        XCTAssertEqual(PhysicalInput.judge(device, at: 9, visibleSince: 10), .early, "made before the card, read after it")
        XCTAssertEqual(PhysicalInput.judge(device, at: 10, visibleSince: nil), .early, "the card is not on screen")
    }

    func testAProgramIsNeverAcceptedHoweverItLabelsItsEvent() {
        let forged = InputOrigin(sourcePID: 4213, sourceState: 1, userData: 0)
        XCTAssertEqual(PhysicalInput.judge(forged, at: 20, visibleSince: 10), .program(pid: 4213))
        let marked = InputOrigin(sourcePID: 0, sourceState: 1, userData: 77)
        XCTAssertEqual(PhysicalInput.judge(marked, at: 20, visibleSince: 10), .program(pid: 0))
        let privateSource = InputOrigin(sourcePID: 0, sourceState: 1_963_920_830, userData: 0)
        XCTAssertEqual(PhysicalInput.judge(privateSource, at: 20, visibleSince: 10), .program(pid: 0))
        XCTAssertEqual(PhysicalInput.judge(nil, at: 20, visibleSince: 10), .program(pid: 0), "an unreadable origin is no proof")
        XCTAssertEqual(PhysicalInput.judge(forged, at: 10.1, visibleSince: 10), .program(pid: 4213),
                       "an early attempt of a program is still reported")
    }

    func testTheOriginIsReadFromTheEvent() throws {
        let event = try XCTUnwrap(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: .zero,
                                          mouseButton: .left))
        event.setIntegerValueField(.eventSourceUnixProcessID, value: 4213)
        event.setIntegerValueField(.eventSourceStateID, value: 1)
        event.setIntegerValueField(.eventSourceUserData, value: 9)
        XCTAssertEqual(InputOrigin(event), InputOrigin(sourcePID: 4213, sourceState: 1, userData: 9))
    }
}

/// The card without a window on screen: real views and real event handling, with the event's origin given by the test.
final class ConfirmCardTests: XCTestCase {
    private var outcomes: [ConfirmOutcome] = []
    private let device = InputOrigin(sourcePID: 0, sourceState: 1, userData: 0)
    private let program = InputOrigin(sourcePID: 4213, sourceState: 1, userData: 0)

    private func request(steps: Int = 3, language: String = "en") throws -> ConfirmRequest {
        let list = (0..<steps).map { "{\"label\":\"Click \($0)\",\"bounds\":{\"x\":10,\"y\":10,\"width\":50,\"height\":20}}" }
        let json = "{\"question\":\"Send it?\",\"app\":\"Mail\",\"timeoutMs\":5000,\"language\":\"\(language)\",\"steps\":[\(list.joined(separator: ","))]}"
        return try JSONDecoder().decode(ConfirmRequest.self, from: Data(json.utf8))
    }

    private func card(_ origin: InputOrigin?, steps: Int = 3, visibleSince: TimeInterval? = 0) throws -> ConfirmCard {
        let card = ConfirmCard(request: try request(steps: steps), origin: { _ in origin }, now: { 100 }) { self.outcomes.append($0) }
        card.visibleSince = visibleSince
        card.content?.layoutSubtreeIfNeeded()
        return card
    }

    private func key(_ code: UInt16, at time: TimeInterval = 100, flags: NSEvent.ModifierFlags = [], again: Bool = false) throws -> NSEvent {
        try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: time, windowNumber: 0,
                                       context: nil, characters: " ", charactersIgnoringModifiers: " ", isARepeat: again, keyCode: code))
    }

    private func control(_ card: ConfirmCard, _ id: String) -> NSView? {
        func find(_ view: NSView) -> NSView? {
            view.accessibilityIdentifier() == id ? view : view.subviews.lazy.compactMap(find).first
        }
        return card.content.flatMap(find)
    }

    private func click(_ card: ConfirmCard, _ id: String, down: TimeInterval = 100) throws {
        let view = try XCTUnwrap(control(card, id), id)
        let middle = view.convert(CGPoint(x: view.bounds.midX, y: view.bounds.midY), to: nil)
        XCTAssertTrue(card.content?.superview?.hitTest(middle) === view, "a click in the middle of \(id) reaches it")
        for (type, time) in [(NSEvent.EventType.leftMouseDown, down), (.leftMouseUp, down + 0.05)] {
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: middle, modifierFlags: [], timestamp: time,
                                                         windowNumber: 0, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
            if type == .leftMouseDown { view.mouseDown(with: event) } else { view.mouseUp(with: event) }
        }
    }

    func testAPhysicalClickOnYesConfirmsAndNamesTheDroppedSteps() throws {
        let card = try card(device)
        try click(card, "confirm-step-3")
        try click(card, "confirm-step-1")
        try click(card, "confirm-step-1")
        try click(card, "confirm-yes")
        XCTAssertEqual(outcomes, [ConfirmOutcome(yes: true, reason: .user, dropped: [2], visibleMs: 100_000)])
    }

    func testAPostedClickChangesNothingAndIsReported() throws {
        let card = try card(program)
        try click(card, "confirm-yes")
        try click(card, "confirm-step-1")
        XCTAssertEqual(outcomes, [])
        XCTAssertEqual(card.dropped, [])
        XCTAssertEqual(card.refused.map(\.control), ["yes", "step 1"])
        XCTAssertEqual(card.refused.map(\.pid), [4213, 4213])
        XCTAssertEqual(card.statusText, "A program tried to answer this.")
        card.end(ConfirmOutcome(reason: .timeout))
        XCTAssertEqual(outcomes.first?.yes, false)
        XCTAssertEqual(outcomes.first?.refused.count, 2)
    }

    func testAClickFromBeforeTheCardConfirmsNothingAndBlamesNobody() throws {
        let card = try card(device, visibleSince: 99.8)
        try click(card, "confirm-yes", down: 100)
        XCTAssertEqual(outcomes, [])
        XCTAssertEqual(card.refused, [])
    }

    func testAnAccessibilityPressSaysNoButNeverYes() throws {
        let card = try card(device)
        XCTAssertEqual(control(card, "confirm-yes")?.accessibilityPerformPress(), false)
        XCTAssertEqual(control(card, "confirm-step-1")?.accessibilityPerformPress(), false)
        (control(card, "confirm-yes") as? NSButton)?.performClick(nil)
        XCTAssertEqual(outcomes, [])
        XCTAssertEqual(card.dropped, [])
        XCTAssertEqual(card.refused.map(\.input), [.axPress, .axPress, .axPress])
        XCTAssertEqual(control(card, "confirm-no")?.accessibilityPerformPress(), true)
        XCTAssertEqual(outcomes.map(\.yes), [false])
        XCTAssertEqual(outcomes.map(\.reason), [.cancelled])
    }

    func testReturnConfirmsOnlyAfterAPersonMovedTheFocusToYes() throws {
        let first = try card(device)
        XCTAssertTrue(first.handleKey(try key(36)))
        XCTAssertEqual(outcomes, [ConfirmOutcome(reason: .user, visibleMs: 100_000)], "Return on the default button is no")

        outcomes = []
        let second = try card(device)
        XCTAssertTrue(second.handleKey(try key(48)))
        XCTAssertEqual(second.focus, .yes)
        XCTAssertTrue(second.handleKey(try key(36, again: true)))
        XCTAssertEqual(outcomes, [], "a key held since before is no answer")
        XCTAssertTrue(second.handleKey(try key(36)))
        XCTAssertEqual(outcomes, [ConfirmOutcome(yes: true, reason: .user, visibleMs: 100_000)])
    }

    func testAPostedKeyMovesNoFocusAndConfirmsNothing() throws {
        let card = try card(program)
        XCTAssertTrue(card.handleKey(try key(48)))
        XCTAssertTrue(card.handleKey(try key(36)))
        XCTAssertEqual(card.focus, .no)
        XCTAssertEqual(outcomes, [])
        XCTAssertEqual(card.refused.map(\.input), [.key, .key])
        control(card, "confirm-yes")?.setAccessibilityFocused(true)
        XCTAssertEqual(card.focus, .no)
    }

    func testEscapeIsNoAndOtherKeysAreLeftAlone() throws {
        let card = try card(device)
        XCTAssertFalse(card.handleKey(try key(0)))
        XCTAssertFalse(card.handleKey(try key(48, flags: .command)))
        XCTAssertTrue(card.handleKey(try key(53)))
        XCTAssertEqual(outcomes, [ConfirmOutcome(reason: .user, visibleMs: 100_000)])
    }

    func testNothingLeftToDoCannotBeConfirmed() throws {
        let card = try card(device, steps: 1)
        try click(card, "confirm-step-1")
        XCTAssertFalse(card.yesEnabled)
        XCTAssertEqual(card.statusText, "Every step is left out.")
        try click(card, "confirm-yes")
        XCTAssertTrue(card.handleKey(try key(48)))
        XCTAssertTrue(card.handleKey(try key(36)))
        XCTAssertEqual(outcomes, [])
    }

    func testARequestThatCannotBeShownInFullIsRefused() throws {
        func problem(_ change: (inout [String: Any]) -> Void) throws -> String? {
            var body: [String: Any] = ["question": "Send it?", "app": "Mail", "timeoutMs": 5000, "steps": [["label": "Click"]]]
            change(&body)
            return try JSONDecoder().decode(ConfirmRequest.self, from: JSONSerialization.data(withJSONObject: body)).problem
        }
        XCTAssertNil(try problem { _ in })
        XCTAssertNotNil(try problem { $0["question"] = " \n" })
        XCTAssertNotNil(try problem { $0["question"] = String(repeating: "a", count: 601) })
        XCTAssertNotNil(try problem { $0["timeoutMs"] = 0 })
        XCTAssertNotNil(try problem { $0["steps"] = [["label": "\u{202E}"]] })
        XCTAssertNotNil(try problem { $0["steps"] = Array(repeating: ["label": "Click"], count: 51) })
    }

    func testTheWordsFollowTheRequestThenTheSystem() {
        XCTAssertEqual(ConfirmText(language: "cs").yes, "Ano")
        XCTAssertEqual(ConfirmText(language: "en", preferred: ["cs-CZ"]).yes, "Yes")
        XCTAssertEqual(ConfirmText(language: nil, preferred: ["cs-CZ", "en"]).no, "Ne")
        XCTAssertEqual(ConfirmText(language: nil, preferred: []).no, "No")
        XCTAssertEqual(ConfirmText.clean("Send\n\u{202E}\tnow "), "Send now")
    }

    func testTheCardStandsBesideTheTargetAndCoversNoPlannedClick() {
        let visible = CGRect(x: 0, y: 0, width: 1500, height: 900)
        let size = CGSize(width: 350, height: 220)
        let middle = CGRect(x: 600, y: 400, width: 100, height: 30)
        let right = ConfirmLayout.card(size: size, target: middle, avoid: [middle], visible: visible)
        XCTAssertEqual(right.minX, middle.maxX + ConfirmLayout.gap)
        let blocked = ConfirmLayout.card(size: size, target: middle, avoid: [middle, CGRect(x: 800, y: 380, width: 60, height: 30)],
                                         visible: visible)
        XCTAssertEqual(blocked.maxX, middle.minX - ConfirmLayout.gap)
        let edge = CGRect(x: 1420, y: 20, width: 70, height: 30)
        let corner = ConfirmLayout.card(size: size, target: edge, avoid: [edge], visible: visible)
        XCTAssertTrue(visible.contains(corner))
        XCTAssertFalse(corner.intersects(edge))
    }

    func testASecondDisplayKeepsItsOwnRingsAndNumbers() {
        let screens = [CGRect(x: 0, y: 0, width: 1728, height: 1117), CGRect(x: 1728, y: -200, width: 2560, height: 1440)]
        let target = ConfirmLayout.cocoa(CGRect(x: 2000, y: 100, width: 80, height: 24), primaryTop: 1117)
        XCTAssertEqual(target, CGRect(x: 2000, y: 993, width: 80, height: 24))
        XCTAssertEqual(ConfirmLayout.screen(for: target, in: screens), 1)
        XCTAssertNil(ConfirmLayout.screen(for: CGRect(x: -900, y: 0, width: 10, height: 10), in: screens))
        let same = ConfirmLayout.badges(rings: [target, target, nil], screens: screens)
        XCTAssertNil(same[2])
        XCTAssertFalse(same[0]!.intersects(same[1]!), "two steps on one control keep two numbers a person can click")
    }

    func testADroppedStepStillAnswersThePointer() throws {
        func badge(hover: Bool) throws -> Data {
            let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 24, pixelsHigh: 24, bitsPerSample: 8,
                                                        samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                                        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
            NSGraphicsContext.saveGraphicsState()
            defer { NSGraphicsContext.restoreGraphicsState() }
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
            ConfirmInk.number(1, dropped: true, hover: hover, outlined: true, in: CGRect(x: 0, y: 0, width: 24, height: 24))
            return try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
        }
        XCTAssertNotEqual(try badge(hover: true), try badge(hover: false))
    }

    func testAWithdrawnQuestionIsHeardAcrossReads() throws {
        var split = ConfirmCancelWatch()
        XCTAssertFalse(split.take(Data(#"{"can"#.utf8)))
        XCTAssertTrue(split.take(Data("cel\":true}\n".utf8)))
        var early = ConfirmCancelWatch()
        XCTAssertTrue(early.take(Data(("{\"cancel\":true}\n" + String(repeating: " ", count: 5000)).utf8)))
    }

    func testTheBytesBehindTheRequestLineAreKept() throws {
        let pipe = Pipe()
        pipe.fileHandleForWriting.write(Data("request\n{\"cancel\":true}\n".utf8))
        let read = try XCTUnwrap(readConfirmLine(within: 1, from: pipe.fileHandleForReading.fileDescriptor))
        XCTAssertEqual(String(decoding: read.line, as: UTF8.self), "request")
        XCTAssertEqual(String(decoding: read.rest, as: UTF8.self), "{\"cancel\":true}\n")
    }
}
