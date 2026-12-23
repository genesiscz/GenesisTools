import ApplicationServices
import XCTest
@testable import SnapshotSupport

final class ModalDispatchTests: XCTestCase {
    func testModalBlocksBackgroundAndAllowsItsControlsAndCoordinates() throws {
        let rows: [[String: Any]] = [
            ["role":"AXWindow","depth":0], ["role":"AXButton","depth":1],
            ["role":"AXSheet","depth":1,"visible":true,"x":100,"y":100,"width":200,"height":100],
            ["role":"AXButton","depth":2], ["role":"AXButton","depth":1]
        ]
        XCTAssertThrowsError(try validateModalTarget(rows: rows, target: 1))
        XCTAssertThrowsError(try validateModalTarget(rows: rows, target: 4))
        XCTAssertNoThrow(try validateModalTarget(rows: rows, target: 3))
        XCTAssertNoThrow(try validateModalTarget(rows: rows, target: 0, point: CGPoint(x: 150, y: 150)))
        XCTAssertThrowsError(try validateModalTarget(rows: rows, target: 0, point: CGPoint(x: 50, y: 50)))
        var hidden = rows
        hidden[2]["visible"] = false
        XCTAssertNoThrow(try validateModalTarget(rows: hidden, target: 1))
    }
}
final class SnapshotDispatchTests: XCTestCase {
    private enum PrimitiveError: Error {
        case reached
    }

    private func makeContext(
        token: SnapshotToken? = nil,
        observedPID: Int32 = 42,
        observedProcessLaunch: Double = 123,
        observedWindowID: Int = 7,
        observedTreeDigest: String = "stable",
        observedElementIndex: Int = 2,
        observedElementCount: Int = 4,
        observedAt: Double = 1001,
        targetEnabled: Bool = true,
        windowFocused: Bool = true,
        inputFocused: Bool = true,
        allowUnfocusedInput: Bool = false,
        operation: SnapshotDispatchOperation = .mutation
    ) -> SnapshotDispatchContext {
        SnapshotDispatchContext(
            token: token ?? SnapshotToken(pid: 42, launch: 123, window: 7, depth: 20, digest: "stable", created: 1000),
            observedPID: observedPID,
            observedProcessLaunch: observedProcessLaunch,
            observedWindowID: observedWindowID,
            observedTreeDigest: observedTreeDigest,
            observedElementIndex: observedElementIndex,
            observedElementCount: observedElementCount,
            observedAt: observedAt,
            targetEnabled: targetEnabled,
            windowFocused: windowFocused,
            inputFocused: inputFocused,
            allowUnfocusedInput: allowUnfocusedInput,
            operation: operation
        )
    }

    private func assertRejected(
        _ context: SnapshotDispatchContext,
        message: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        var dispatchCount = 0
        XCTAssertThrowsError(try dispatchSnapshotAction(context: context) {
            dispatchCount += 1
            throw PrimitiveError.reached
        }, file: file, line: line) { error in
            XCTAssertEqual(error.localizedDescription, message, file: file, line: line)
        }
        XCTAssertEqual(dispatchCount, 0, "primitive dispatch must remain unreachable", file: file, line: line)
    }

    func testRefusalCategoriesAreTypedBeforeDispatch() {
        for (context, expected) in [
            (makeContext(observedTreeDigest: "changed"), SnapshotRefusal.staleObservation),
            (makeContext(observedWindowID: 8), .scopeChanged),
            (makeContext(inputFocused: false, operation: .input), .focusMismatch),
            (makeContext(targetEnabled: false), .missingTarget)
        ] {
            var dispatches = 0
            XCTAssertThrowsError(try dispatchSnapshotAction(context: context) {
                dispatches += 1
                throw PrimitiveError.reached
            }) { error in
                let category = (error as? SnapshotError)?.category ?? (error as? SnapshotDispatchError)?.category
                XCTAssertEqual(category, expected)
            }
            XCTAssertEqual(dispatches, 0)
        }
    }

    func testValidOperationReachesPrimitiveDispatch() throws {
        let result = try dispatchSnapshotAction(context: makeContext()) { "dispatched" }

        XCTAssertEqual(result, "dispatched")
    }

    func testExpiredSnapshotDoesNotReachPrimitiveDispatch() {
        assertRejected(makeContext(observedAt: 1121), message: "snapshot expired; run see again")
    }

    func testDifferentProcessInstanceDoesNotReachPrimitiveDispatch() {
        assertRejected(makeContext(observedPID: 43), message: "snapshot belongs to a different app instance; run see again")
        assertRejected(makeContext(observedProcessLaunch: 124), message: "snapshot belongs to a different app instance; run see again")
    }

    func testDifferentWindowDoesNotReachPrimitiveDispatch() {
        assertRejected(makeContext(observedWindowID: 8), message: "snapshot belongs to a different window; run see again")
    }

    func testChangedTreeDoesNotReachPrimitiveDispatch() {
        assertRejected(makeContext(observedTreeDigest: "changed"), message: "UI changed; run see again")
    }

    func testInvalidElementIndexDoesNotReachPrimitiveDispatch() {
        assertRejected(makeContext(observedElementIndex: 4), message: "element index outside snapshot")
    }

    func testDisabledCoordinateHitOrAncestorIsRejected() {
        for enabledStates: [Bool?] in [[false, true], [true, false, true]] {
            XCTAssertThrowsError(try validatePointerHitEnabled(enabledStates)) { error in
                XCTAssertEqual(error.localizedDescription, "element is disabled; no action dispatched")
            }
        }
    }

    func testEnabledCoordinateHitAndUnknownAncestorRemainAllowed() {
        XCTAssertNoThrow(try validatePointerHitEnabled([true, nil, true]))
    }

    func testDisabledMutationDoesNotReachPrimitiveDispatch() {
        assertRejected(makeContext(targetEnabled: false), message: "element is disabled; no action dispatched")
    }

    func testForegroundPointerOperationWithWrongWindowFocusDoesNotReachPrimitiveDispatch() {
        assertRejected(
            makeContext(windowFocused: false, operation: .pointer(background: false)),
            message: "wrong frontmost app/window; focus explicitly and refresh"
        )
    }

    func testInputOperationWithWrongInputFocusDoesNotReachPrimitiveDispatch() {
        assertRejected(
            makeContext(inputFocused: false, operation: .input),
            message: "focus changed before input; no action dispatched"
        )
    }

    func testInputOperationWithWrongWindowFocusDoesNotReachPrimitiveDispatch() {
        assertRejected(
            makeContext(windowFocused: false, operation: .input),
            message: "wrong frontmost app/window; focus explicitly, or pass --no-activate to deliver without taking focus"
        )
    }

    func testNoActivateDeliversInputToAnAppThatIsNotFrontmost() throws {
        // The point of --no-activate: keys already route through CGEvent.postToPid, which cannot
        // leave the target process, so the key window is not what makes delivery safe.
        var reached = false
        try dispatchSnapshotAction(
            context: makeContext(windowFocused: false, allowUnfocusedInput: true, operation: .input),
            primitiveDispatch: { reached = true }
        )

        XCTAssertTrue(reached)
    }

    func testNoActivateStillRequiresTheFocusedElement() {
        // 🛑 The other half. Only the KEY WINDOW requirement is waived: which element has focus
        // still decides where the text lands, so waiving that too would type into the wrong field.
        assertRejected(
            makeContext(inputFocused: false, allowUnfocusedInput: true, operation: .input),
            message: "focus changed before input; no action dispatched"
        )
    }

    func testBackgroundPointerOperationDoesNotRequireWindowFocus() throws {
        let result = try dispatchSnapshotAction(
            context: makeContext(windowFocused: false, operation: .pointer(background: true))
        ) { "dispatched" }

        XCTAssertEqual(result, "dispatched")
    }

    func testReadOperationAllowsDisabledTarget() throws {
        let result = try dispatchSnapshotAction(context: makeContext(targetEnabled: false, operation: .read)) {
            "observed"
        }

        XCTAssertEqual(result, "observed")
    }
}

extension SnapshotDispatchTests {
    func testDropdownSelectionRequiresOneExactEnabledObservedOption() throws {
        let option: [String: Any] = ["role": "AXMenuItem", "AXTitle": "High", "AXEnabled": "1", "actions": ["AXPress"]]
        XCTAssertEqual(try exactMenuOptionIndex(rows: [option], value: "High"), 0)
        XCTAssertThrowsError(try exactMenuOptionIndex(rows: [option], value: "high"))
        XCTAssertThrowsError(try exactMenuOptionIndex(rows: [option, option], value: "High"))
        var disabled = option
        disabled["AXEnabled"] = "0"
        XCTAssertThrowsError(try exactMenuOptionIndex(rows: [disabled], value: "High"))
        var unselectable = option
        unselectable["actions"] = ["AXShowMenu"]
        XCTAssertThrowsError(try exactMenuOptionIndex(rows: [unselectable], value: "High"))
    }
    func testSiblingTextDistinguishesRepeatedUnnamedControlsAndRejectsChangedRows() throws {
        let checkbox: [String: Any] = ["role": "AXCheckBox", "depth": 2, "targetKey": "same-checkbox"]
        func rows(_ second: String) -> [[String: Any]] {
            [["role": "AXGroup", "depth": 1], checkbox,
             ["role": "AXStaticText", "depth": 2, "AXValue": "First task"],
             ["role": "AXGroup", "depth": 1], checkbox,
             ["role": "AXStaticText", "depth": 2, "AXValue": second]]
        }
        var observed = rows("Second task")
        try bindTargetsToSiblingText(&observed)
        let key = try XCTUnwrap(observed[4]["targetKey"] as? String)
        XCTAssertNotEqual(observed[1]["targetKey"] as? String, key)
        XCTAssertEqual(try preparedTargetIndex(key: key, rows: observed), 4)
        var changed = rows("Different task")
        try bindTargetsToSiblingText(&changed)
        XCTAssertThrowsError(try preparedTargetIndex(key: key, rows: changed))
        var identical = rows("First task")
        try bindTargetsToSiblingText(&identical)
        XCTAssertThrowsError(try preparedTargetIndex(key: XCTUnwrap(identical[1]["targetKey"] as? String), rows: identical))
    }
    func testPreparedChromeTargetsAreBoundToThePrimaryDocument() throws {
        let toolbar: [String: Any] = ["role": "AXTextField", "AXTitle": "Address", "targetKey": "toolbar"]
        let page: [String: Any] = ["role": "AXWebArea", "depth": 2, "AXURL": "https://example.test/todos"]
        let extensionFrame: [String: Any] = ["role": "AXWebArea", "depth": 5, "AXURL": "chrome-extension://fixture/frame"]
        var original = [toolbar, page, extensionFrame]
        try bindTargetsToBrowserDocument(&original)
        var moved = [toolbar, page, ["role": "AXWebArea", "depth": 5, "AXURL": "chrome-extension://fixture/other"]]
        try bindTargetsToBrowserDocument(&moved)
        XCTAssertEqual(original[0]["targetKey"] as? String, moved[0]["targetKey"] as? String)
        var changed = [toolbar, ["role": "AXWebArea", "depth": 2, "AXURL": "https://example.test/account"]]
        try bindTargetsToBrowserDocument(&changed)
        let key = try XCTUnwrap(original[0]["targetKey"] as? String)
        XCTAssertThrowsError(try preparedTargetIndex(key: key, rows: changed))
        XCTAssertThrowsError(try validatePreparedTarget(before: original[0], after: changed[0], sameElement: true))
        var nativeRows = [toolbar]
        try bindTargetsToBrowserDocument(&nativeRows)
        XCTAssertEqual(nativeRows[0]["targetKey"] as? String, "toolbar")
    }
    func testPreparedFingerprintIgnoresLayoutButRefusesChangedOrAmbiguousTargets() throws {
        let first: [String:Any] = ["role":"AXLink","AXTitle":"Forecast","AXURL":"https://weather.example/today","AXValue":"","x":10,"AXFocused":"0"]
        var moved = first
        moved["x"] = 900
        moved["AXFocused"] = "1"
        let key = try snapshotTargetKey(first)
        XCTAssertEqual(key,try snapshotTargetKey(moved))
        let firstPage: [String:Any] = ["role":"AXWebArea","AXTitle":"Weather","AXURL":"https://weather.example/today"]
        let otherPage: [String:Any] = ["role":"AXWebArea","AXTitle":"Account","AXURL":"https://example.test/account"]
        XCTAssertNotEqual(try snapshotTargetKey(first,ancestors:[firstPage]),try snapshotTargetKey(first,ancestors:[otherPage]))
        moved["AXURL"] = "https://other.example/delete"
        XCTAssertNotEqual(key,try snapshotTargetKey(moved))
        XCTAssertEqual(try preparedTargetIndex(key:key,rows:[["targetKey":"other"],["targetKey":key]]),1)
        XCTAssertThrowsError(try preparedTargetIndex(key:key,rows:[["targetKey":"other"]]))
        XCTAssertThrowsError(try preparedTargetIndex(key:key,rows:[["targetKey":key],["targetKey":key]]))
    }
    func testPreparedClickKeepsTheSameSemanticTarget() throws {
        let before: [String:Any] = ["role":"AXLink","AXTitle":"Forecast","AXEnabled":true,"x":10]
        var after = before
        after["x"] = 200
        after["AXFocused"] = true
        XCTAssertNoThrow(try validatePreparedTarget(before:before,after:after,sameElement:true))
        XCTAssertThrowsError(try validatePreparedTarget(before:before,after:after,sameElement:false))
        after["AXValue"] = "changed"
        XCTAssertThrowsError(try validatePreparedTarget(before:before,after:after,sameElement:true))
        after = before
        after["AXTitle"] = "Delete account"
        XCTAssertThrowsError(try validatePreparedTarget(before:before,after:after,sameElement:true))
        after = before
        after["AXEnabled"] = false
        XCTAssertThrowsError(try validatePreparedTarget(before:before,after:after,sameElement:true))
    }
}

final class CursorFeedbackTests: XCTestCase {
    func testFreshValidationRunsAfterPresentationAndBeforeInput() throws {
        var events: [String] = []
        try dispatchAfterPresentation(present: { events.append("present") },
            validate: { events.append("validate") }, dispatch: { events.append("input") })
        XCTAssertEqual(events, ["present", "validate", "input"])
        events.removeAll()
        var pixelsChanged = false
        XCTAssertThrowsError(try dispatchAfterPresentation(present: { pixelsChanged = true }, validate: {
            if pixelsChanged { throw CocoaError(.validationMissingMandatoryProperty) }
        }, dispatch: { events.append("input") }))
        XCTAssertTrue(events.isEmpty)
        XCTAssertThrowsError(try dispatchAfterPresentation(present: { throw CocoaError(.featureUnsupported) },
            validate: { events.append("validate") }, dispatch: { events.append("input") }))
        XCTAssertTrue(events.isEmpty)
    }
    func testPresentationReceiptsAreBoundedAndCannotReleaseAnotherEvent() throws {
        try FileManager.default.createDirectory(atPath: CursorReceipt.directory, withIntermediateDirectories: true,
                                               attributes: [.posixPermissions: 0o700])
        let first = try CursorReceipt()
        let second = try CursorReceipt()
        XCTAssertFalse(CursorReceipt.acknowledge("../events"))
        XCTAssertTrue(CursorReceipt.acknowledge(first.id))
        XCTAssertFalse(second.wait(timeoutMs: 1))
        XCTAssertTrue(first.wait(timeoutMs: 10))
        XCTAssertFalse(first.wait(timeoutMs: 1))
        let started = ProcessInfo.processInfo.systemUptime
        XCTAssertFalse(second.wait(timeoutMs: 5))
        XCTAssertLessThan(ProcessInfo.processInfo.systemUptime - started, 0.2)
        var releasedID: String?
        do {
            let released = try CursorReceipt()
            releasedID = released.id
        }
        XCTAssertFalse(CursorReceipt.acknowledge(releasedID!))
        var event = CursorFeedbackEvent(action: "click", point: .zero)
        event.receiptID = "../../not-a-receipt"
        XCTAssertFalse(event.valid)
        event.receiptID = first.id
        XCTAssertTrue(event.valid)
    }
    func testOnlyActionVerbsHaveFeedback() {
        for verb in ["get", "see", "list", "find", "screenshot", "snapshot", "judge", "resolve", "replay"] {
            XCTAssertNil(CursorFeedbackEvent.semantic(verb), verb)
        }
        for verb in ["press", "click", "move", "drag", "scroll", "set", "type", "key", "paste", "select", "perform", "focus", "hotkey", "window"] {
            XCTAssertNotNil(CursorFeedbackEvent.semantic(verb), verb)
        }
    }
    func testCoordinatesAndPayloadAreBounded() {
        XCTAssertTrue(CursorFeedbackEvent(action: "click", point: CGPoint(x: -1200, y: 500)).valid)
        XCTAssertTrue(CursorFeedbackEvent(action: "key", point: nil).valid)
        XCTAssertFalse(CursorFeedbackEvent(action: "shell", point: .zero).valid)
        XCTAssertFalse(CursorFeedbackEvent(action: "click", point: CGPoint(x: CGFloat.infinity, y: 1)).valid)
        let desktop = CGRect(x: -1920, y: -1080, width: 3840, height: 2160)
        XCTAssertEqual(CursorMotion.viewPoint(CGPoint(x: -100, y: 400), desktop: desktop, primaryTop: 1080),
                       CGPoint(x: 1820, y: 400))
    }
    func testRightAndDoubleClicksAreMarkedApartFromAPlainClick() {
        XCTAssertEqual(CursorClickKind(button: nil, clickCount: nil), .primary)
        XCTAssertEqual(CursorClickKind(button: "left", clickCount: 2), .double)
        XCTAssertEqual(CursorClickKind(button: "right", clickCount: 1), .secondary)
        XCTAssertEqual(CursorClickKind(button: "right", clickCount: 2), .secondary)
        XCTAssertEqual(CursorClickKind(button: "middle", clickCount: nil), .middle)
        XCTAssertTrue(CursorClickKind.secondary.showsMenuGlyph)
        XCTAssertFalse(CursorClickKind.primary.showsMenuGlyph)
        XCTAssertEqual(CursorClickKind.double.rings, 2)
        XCTAssertEqual(CursorClickKind.primary.rings, 1)
        XCTAssertNotEqual(CursorClickKind.secondary.accent.red, CursorClickKind.primary.accent.red)
        XCTAssertEqual(CursorFeedbackEvent.semantic("showmenu"), "click")
    }
    func testTheLabelSaysWhatWhereAndNeverTheValue() {
        XCTAssertEqual(CursorFeedbackText.verb("click", button: "right", clickCount: 1), "Right-click")
        XCTAssertEqual(CursorFeedbackText.verb("click", button: nil, clickCount: 2), "Double-click")
        XCTAssertEqual(CursorFeedbackText.verb("showmenu", button: "right", clickCount: 1), "Context menu")
        XCTAssertEqual(CursorFeedbackText.verb("press", button: nil, clickCount: 1), "Press")
        XCTAssertEqual(CursorFeedbackText.role("AXTextArea"), "text area")
        XCTAssertEqual(CursorFeedbackText.role("AXPopUpButton"), "pop up button")
        XCTAssertNil(CursorFeedbackText.role(""))
        let target = CursorFeedbackText.target(app: "Finder", role: "AXRow", name: "Sidebar row")
        XCTAssertEqual(target, "Finder › “Sidebar row” row")
        XCTAssertEqual(CursorFeedbackText.label(verb: "Right-click", target: target), "Right-click · Finder › “Sidebar row” row")
        XCTAssertEqual(CursorFeedbackText.target(app: "TextEdit", role: "AXTextArea", name: nil), "TextEdit › text area")
        XCTAssertNil(CursorFeedbackText.target(app: nil, role: nil, name: "  "))
        XCTAssertEqual(CursorFeedbackText.label(verb: "Key", target: nil), "Key")
    }
    func testLabelPartsAreCutToOneShortLineWithoutSplittingACharacter() {
        let long = String(repeating: "é", count: 200)
        let cut = CursorFeedbackText.truncate(long, to: 10)
        XCTAssertEqual(cut.count, 10)
        XCTAssertTrue(cut.hasSuffix("…"))
        XCTAssertEqual(CursorFeedbackText.truncate("two\nlines", to: 40), "two lines")
        XCTAssertNil(CursorFeedbackText.fromEnvironment("   ", limit: 10))
        XCTAssertEqual(CursorFeedbackText.fromEnvironment(" why ", limit: 10), "why")
        let label = CursorFeedbackText.label(verb: "Right-click", target: String(repeating: "x", count: 300))
        XCTAssertEqual(label.count, CursorFeedbackText.labelLimit)
        var event = CursorFeedbackEvent(action: "click", point: .zero)
        event.button = "right"
        event.clickCount = 2
        event.label = label
        event.note = CursorFeedbackText.fromEnvironment(String(repeating: "n", count: 500), limit: CursorFeedbackText.noteLimit)
        event.session = "Claude · 1b4001ba"
        XCTAssertTrue(event.valid)
        // The datagram the helper reads holds 4096 bytes; a full label, note and session fit.
        XCTAssertLessThan(try JSONEncoder().encode(event).count, 2048)
        event.button = "secondary"
        XCTAssertFalse(event.valid)
        event.button = "right"
        event.note = String(repeating: "n", count: CursorFeedbackText.noteLimit + 1)
        XCTAssertFalse(event.valid)
    }
    func testTheDetailLineShowsTheWrittenTextAndHidesASecureOne() {
        XCTAssertEqual(CursorFeedbackText.detail(action: "set", text: "zzqx", secure: false), "“zzqx”")
        XCTAssertEqual(CursorFeedbackText.detail(action: "paste", text: "one\ntwo", secure: false), "“one ⏎ two”")
        XCTAssertEqual(CursorFeedbackText.detail(action: "set", text: "", secure: false), "(empty: clears the field)")
        XCTAssertEqual(CursorFeedbackText.detail(action: "paste", text: "", secure: false), "(empty: writes nothing)")
        XCTAssertEqual(CursorFeedbackText.detail(action: "type", text: "", secure: false), "(empty: writes nothing)")
        // Spaces at either end are part of what was written, so they stay inside the quotes.
        XCTAssertEqual(CursorFeedbackText.detail(action: "set", text: " padded ", secure: false), "“ padded ”")
        XCTAssertEqual(CursorFeedbackText.detail(action: "type", text: "   ", secure: false), "“   ”")
        XCTAssertEqual(CursorFeedbackText.detail(action: "type", text: "hunter2", secure: true),
                       "••••••• (7 characters, hidden)")
        let password = CursorFeedbackText.detail(action: "set", text: "correct horse battery staple", secure: true)
        XCTAssertFalse(password?.contains("horse") ?? true)
        XCTAssertEqual(CursorFeedbackText.detail(action: "key", text: "cmd, a", secure: false), "keys cmd+a")
        XCTAssertNil(CursorFeedbackText.detail(action: "click", text: "ignored", secure: false))
        XCTAssertNil(CursorFeedbackText.detail(action: "set", text: nil, secure: false))
        let long = CursorFeedbackText.detail(action: "set", text: String(repeating: "/path", count: 40), secure: false)
        XCTAssertEqual(long?.count, CursorFeedbackText.detailLimit)
        XCTAssertTrue(long?.hasSuffix("…”") ?? false)
    }
    func testAnActSentToTheWindowIsHiddenWhenTheFocusedFieldIsAPassword() {
        // press_key with no element targets the window; the focused input receives the keys.
        XCTAssertTrue(CursorFeedbackText.writesToSecureField(targetSecure: false, sentToWindow: true,
                                                             focused: ["AXTextField", "AXSecureTextField"]))
        XCTAssertTrue(CursorFeedbackText.writesToSecureField(targetSecure: false, sentToWindow: true, focused: nil),
                      "an unreadable recipient counts as a password field")
        XCTAssertFalse(CursorFeedbackText.writesToSecureField(targetSecure: false, sentToWindow: true,
                                                              focused: ["AXTextField", nil]))
        XCTAssertFalse(CursorFeedbackText.writesToSecureField(targetSecure: false, sentToWindow: false, focused: nil))
        XCTAssertTrue(CursorFeedbackText.writesToSecureField(targetSecure: true, sentToWindow: false, focused: nil))
    }
    func testRecipientAttributeClassificationControlsInputMasking() {
        typealias Read = (status: AXError, value: Any?)
        let plainRole: Read = (.success, "AXTextField")
        let absentSubrole: Read = (.attributeUnsupported, nil)
        let cases: [(name: String, role: Read, subrole: Read, hidden: Bool)] = [
            ("plain strings", plainRole, (.success, "AXSearchField"), false),
            ("unsupported subrole", plainRole, absentSubrole, false),
            ("no-value subrole", plainRole, (.noValue, nil), false),
            ("secure subrole", plainRole, (.success, "AXSecureTextField"), true),
            ("secure role", (.success, "AXSecureTextField"), absentSubrole, true),
            ("unsupported role", (.attributeUnsupported, nil), absentSubrole, true),
            ("no-value role", (.noValue, nil), absentSubrole, true),
            ("non-string role", (.success, NSNumber(value: 7)), absentSubrole, true),
            ("non-string subrole", plainRole, (.success, NSNumber(value: 7)), true),
            ("missing successful role", (.success, nil), absentSubrole, true),
            ("missing successful subrole", plainRole, (.success, nil), true),
            ("unresponsive subrole", plainRole, (.cannotComplete, nil), true),
            ("unresponsive role", (.cannotComplete, nil), absentSubrole, true),
            ("invalid element", plainRole, (.invalidUIElement, nil), true),
        ]
        for item in cases {
            let role = CursorFeedbackText.classifyRecipientAttribute(status: item.role.status,
                value: item.role.value, absentAllowed: false)
            let subrole = CursorFeedbackText.classifyRecipientAttribute(status: item.subrole.status,
                value: item.subrole.value, absentAllowed: true)
            let secure = CursorFeedbackText.writesToSecureField(targetSecure: false, sentToWindow: true,
                focused: [role.value, subrole.value], focusedReadFailed: role.failed || subrole.failed)
            XCTAssertEqual(secure, item.hidden, item.name)
            XCTAssertEqual(CursorFeedbackText.detail(action: "type", text: "private-value", secure: secure),
                item.hidden ? "•••••••• (13 characters, hidden)" : "“private-value”", item.name)
        }
    }

    func testPreparationChangesTheRecipientBeforeTheCursorDetailIsFormatted() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let source = try String(contentsOf: root.appendingPathComponent("Sources/SnapshotWorkflow.swift"),
                                encoding: .utf8)
        let preparation = try XCTUnwrap(source.range(of: "if workflowFlag(\"--prepare\") {"))
        let focusedRead = try XCTUnwrap(source.range(of: "let focusedInput = axAttribute(app, \"AXFocusedUIElement\")"))
        let recipient = try XCTUnwrap(source.range(of: "ActionCursor.describeRecipient("))
        let detail = try XCTUnwrap(source.range(of: "ActionCursor.describeInput(action:"))
        let dispatch = try XCTUnwrap(source.range(of: "try dispatchSnapshotAction(context: context)"))
        XCTAssertLessThan(preparation.lowerBound, focusedRead.lowerBound)
        XCTAssertLessThan(focusedRead.lowerBound, recipient.lowerBound)
        XCTAssertLessThan(recipient.lowerBound, detail.lowerBound)
        XCTAssertLessThan(detail.lowerBound, dispatch.lowerBound)

        var focused: [String?] = ["AXTextField", nil]
        XCTAssertFalse(CursorFeedbackText.writesToSecureField(targetSecure: false, sentToWindow: true, focused: focused))
        // Activation of the selected window restores its password field instead of the old plain one.
        focused = ["AXTextField", "AXSecureTextField"]
        let secure = CursorFeedbackText.writesToSecureField(targetSecure: false, sentToWindow: true, focused: focused)
        XCTAssertEqual(CursorFeedbackText.detail(action: "key", text: "q", secure: secure), "keys •")
        XCTAssertEqual(CursorFeedbackText.detail(action: "paste", text: "private-value", secure: secure),
                       "•••••••• (13 characters, hidden)")
    }

    func testTheDetailLineHidesAKeyThatTypesIntoASecureField() {
        XCTAssertEqual(CursorFeedbackText.detail(action: "key", text: "q", secure: true), "keys •")
        XCTAssertEqual(CursorFeedbackText.detail(action: "key", text: "shift, 7", secure: true), "keys shift+•")
        XCTAssertEqual(CursorFeedbackText.detail(action: "key", text: "shift+7", secure: true), "keys shift+•")
        XCTAssertEqual(CursorFeedbackText.detail(action: "hotkey", text: "space", secure: true), "keys •")
        for named in ["apostrophe", "comma", "kp_1", "kp_decimal", "slash"] {
            XCTAssertEqual(CursorFeedbackText.detail(action: "key", text: named, secure: true), "keys •", named)
        }
        XCTAssertEqual(CursorFeedbackText.detail(action: "key", text: "cmd+comma", secure: true), "keys cmd+•")
        XCTAssertEqual(CursorFeedbackText.detail(action: "key", text: "shift+tab", secure: true), "keys shift+tab")
        XCTAssertEqual(CursorFeedbackText.detail(action: "key", text: "f5", secure: true), "keys f5")
        XCTAssertEqual(CursorFeedbackText.detail(action: "key", text: "q", secure: false), "keys q")
        XCTAssertEqual(CursorFeedbackText.detail(action: "key", text: "cmd+comma", secure: false), "keys cmd+comma")
    }
    func testEveryKeyTheSecureLabelShowsIsARealKeyThatTypesNothing() throws {
        // A typo in the readable list would leave a real key unmasked and match nothing; every name must parse.
        for name in NativeKeyChord.nonPrintingKeys {
            XCTAssertNoThrow(try NativeKeyChord(name), name)
        }
    }
    func testAFullDetailStillFitsTheHelperDatagram() {
        var event = CursorFeedbackEvent(action: "text", point: .zero)
        event.label = String(repeating: "x", count: CursorFeedbackText.labelLimit)
        event.note = String(repeating: "n", count: CursorFeedbackText.noteLimit)
        event.session = String(repeating: "s", count: CursorFeedbackText.sessionLimit)
        // Four bytes per character is the worst case UTF-8 has.
        event.detail = CursorFeedbackText.detail(action: "set", text: String(repeating: "😀", count: 300), secure: false)
        XCTAssertTrue(event.valid)
        XCTAssertLessThan(try JSONEncoder().encode(event).count, 2048)
        event.detail = String(repeating: "d", count: CursorFeedbackText.detailLimit + 1)
        XCTAssertFalse(event.valid)
    }
    func testCursorMappingTracksDisplaysAboveLeftAndRightAndChangedPrimaryHeight() {
        let laptop = CGRect(x:0,y:0,width:2056,height:1329)
        let left = CGRect(x:-1488,y:1329,width:2560,height:1440)
        let right = CGRect(x:1072,y:1329,width:3440,height:1440)
        let desktop = laptop.union(left).union(right)
        for point in [CGPoint(x:500,y:500), CGPoint(x:-700,y:-600), CGPoint(x:2600,y:-600)] {
            let cocoa = CursorMotion.appKitPoint(point,primaryTop:laptop.maxY)
            let local = CursorMotion.viewPoint(point,desktop:desktop,primaryTop:laptop.maxY)
            XCTAssertEqual(CGPoint(x:desktop.minX+local.x,y:desktop.maxY-local.y),cocoa)
            XCTAssertTrue([laptop,left,right].contains { $0.contains(cocoa) })
        }
        let point = CGPoint(x:500,y:500)
        XCTAssertEqual(CursorMotion.viewPoint(point,desktop:laptop,primaryTop:1329),point)
        XCTAssertEqual(CursorMotion.viewPoint(point,desktop:desktop,primaryTop:1329),CGPoint(x:1988,y:1940))
        let resized = CGRect(x:0,y:0,width:1728,height:1117)
        XCTAssertEqual(CursorMotion.viewPoint(point,desktop:resized,primaryTop:1117),point)
    }
    func testCursorEventRetainsDisplayLocalCoordinatesAcrossDifferentGlobalOrigins() {
        var event = CursorFeedbackEvent(action:"click",point:CGPoint(x:-700,y:-600))
        event.displayID = 4
        XCTAssertFalse(event.valid)
        event.displayX = 788
        event.displayY = 840
        XCTAssertTrue(event.valid)
        XCTAssertEqual(event.displayPoint,CGPoint(x:788,y:840))
        event.displayY = -1
        XCTAssertFalse(event.valid)
    }
    func testMovementEndsAtTheTargetAndReducedMotionDoesNotGlide() {
        let from = CGPoint(x: -50, y: 10), to = CGPoint(x: 800, y: 400)
        let points = CursorMotion.points(from: from, to: to)
        XCTAssertEqual(points.first, from)
        XCTAssertEqual(points.last, to)
        XCTAssertEqual(CursorMotion.points(from: from, to: to, reduced: true), [to])
        XCTAssertLessThanOrEqual(CursorMotion.duration(from: from, to: to), 0.65)
        XCTAssertTrue(points.allSatisfy { $0.x.isFinite && $0.y.isFinite })
    }
    func testBundledArtworkHasAllTwelveCuaSemanticStates() throws {
        let artwork = try CuaCursorArtwork()
        XCTAssertEqual(artwork.actionNames.count, 12)
        for action in artwork.actionNames {
            XCTAssertFalse(artwork.layer(action: action, reduced: true).sublayers?.isEmpty ?? true)
        }
    }
}


extension SnapshotDispatchTests {
    func testNativeWindowIdentityDistinguishesIdenticalFrames() {
        XCTAssertTrue(matchesNativeWindowIdentity(reportedID: 7, expectedID: 7, frameMatches: true))
        XCTAssertFalse(matchesNativeWindowIdentity(reportedID: 8, expectedID: 7, frameMatches: true))
        XCTAssertFalse(matchesNativeWindowIdentity(reportedID: 7, expectedID: 7, frameMatches: false))
    }
    func testUnavailableNativeWindowIdentityRetainsGeometryFallback() {
        XCTAssertTrue(matchesNativeWindowIdentity(reportedID: nil, expectedID: 7, frameMatches: true))
        XCTAssertFalse(matchesNativeWindowIdentity(reportedID: nil, expectedID: 7, frameMatches: false))
    }
}

extension SnapshotDispatchTests {
    func testTransientObservationRecoversWithoutRepeatingInput() throws {
        var reads = 0
        var inputs = 0
        inputs += 1
        let recovered = try recoverSnapshotRead(now: { 1 }, isTransient: { _ in true }) {
            reads += 1
            if reads == 1 { throw SnapshotError.refusal(.staleObservation, "capture changed") }
            return "fresh"
        }
        XCTAssertEqual(recovered.value, "fresh")
        XCTAssertEqual(recovered.retries, 1)
        XCTAssertEqual(inputs, 1)
        XCTAssertEqual(reads, 2)
    }
    func testAVanishedElementIsReadAgainButAnOtherTreeErrorIsNot() throws {
        var reads = 0
        let recovered = try recoverSnapshotRead(now: { 1 }, isTransient: ObservedTreeError.isVanished) {
            reads += 1
            if reads == 1 { throw ObservedTreeError("AX tree read failed (-25202)", vanished: true) }
            return "tree"
        }
        XCTAssertEqual(recovered.value, "tree")
        XCTAssertEqual(reads, 2)
        XCTAssertThrowsError(try recoverSnapshotRead(now: { 1 }, isTransient: ObservedTreeError.isVanished) { () -> String in
            throw ObservedTreeError("AX tree exceeds 2000 elements")
        })
    }
    func testObservationRecoveryIsBoundedAndDoesNotRetryPermanentFailures() {
        for transient in [true, false] {
            var reads = 0
            XCTAssertThrowsError(try recoverSnapshotRead(now: { 1 }, isTransient: { _ in transient }) { () -> String in
                reads += 1
                throw SnapshotError.refusal(.scopeChanged, "test failure")
            })
            XCTAssertEqual(reads, transient ? 3 : 1)
        }
        var time: TimeInterval = 0
        var reads = 0
        XCTAssertThrowsError(try recoverSnapshotRead(now: { time }, isTransient: { _ in true }) { () -> String in
            reads += 1
            time = 2
            throw SnapshotError.refusal(.staleObservation, "deadline")
        })
        XCTAssertEqual(reads, 1)
    }
}

extension SnapshotDispatchTests {
    /// A bare "focus changed" left the caller guessing, and it retried into a page that had moved.
    func testInputRefusalNamesWhatHoldsFocus() {
        let base = makeContext(inputFocused: false, operation: .input)
        let context = SnapshotDispatchContext(
            token: base.token, observedPID: base.observedPID, observedProcessLaunch: base.observedProcessLaunch,
            observedWindowID: base.observedWindowID, observedTreeDigest: base.observedTreeDigest,
            observedElementIndex: base.observedElementIndex, observedElementCount: base.observedElementCount,
            observedAt: base.observedAt, targetEnabled: base.targetEnabled, windowFocused: base.windowFocused,
            inputFocused: false, operation: .input, focusHolder: "AXList \"Suggestions\"")
        assertRejected(context,
                       message: "focus changed before input; no action dispatched; focus is on AXList \"Suggestions\", not the target")
    }
}

final class AttachedSheetFocusTests: XCTestCase {
    private func owns(_ focused: String, sheets: [String: [String]]) -> Bool {
        focusedWindowBelongsToOwner(owner: "owner" as NSString, focused: focused as NSString) { current in
            (sheets[current as! String] ?? []).map { $0 as NSString }
        }
    }

    func testDirectWindowAndAttachedNestedSheetsAreAccepted() {
        let sheets = ["owner": ["save"], "save": ["go-to-folder"]]
        XCTAssertTrue(owns("owner", sheets: [:]))
        XCTAssertTrue(owns("save", sheets: sheets))
        XCTAssertTrue(owns("go-to-folder", sheets: sheets))
    }

    func testOtherWindowsAndForeignOrDetachedSheetsAreRejected() {
        let sheets = ["owner": ["save"], "other-window": ["foreign-save"]]
        XCTAssertFalse(owns("other-window", sheets: sheets))
        XCTAssertFalse(owns("foreign-save", sheets: sheets))
        XCTAssertFalse(owns("detached-save", sheets: sheets))
        XCTAssertFalse(owns("save", sheets: [:]), "An old sheet identity is not sufficient after detachment")
    }

    func testAttachmentIsReadAgainForEachAdmission() {
        var attached = true
        let read: (CFTypeRef) -> [CFTypeRef] = { owner in
            (owner as! String) == "owner" && attached ? ["save" as NSString] : []
        }
        XCTAssertTrue(focusedWindowBelongsToOwner(owner: "owner" as NSString, focused: "save" as NSString, attachedSheets: read))
        attached = false
        XCTAssertFalse(focusedWindowBelongsToOwner(owner: "owner" as NSString, focused: "save" as NSString, attachedSheets: read))
    }

    func testCyclesAndDeepAttachmentsRespectTheTraversalLimit() {
        var reads = 0
        XCTAssertFalse(focusedWindowBelongsToOwner(owner: "a" as NSString, focused: "missing" as NSString, attachedSheets: { node in
            reads += 1
            return [(node as! String) == "a" ? "b" as NSString : "a" as NSString]
        }))
        XCTAssertEqual(reads, 2)
        reads = 0
        XCTAssertFalse(focusedWindowBelongsToOwner(owner: NSNumber(value: 0), focused: NSNumber(value: 100), attachedSheets: { node in
            reads += 1
            return [NSNumber(value: (node as! NSNumber).intValue + 1)]
        }, maximumNodes: 4))
        XCTAssertEqual(reads, 4)
    }

    func testNestedSheetStillBlocksControlsInTheOuterSheet() {
        let rows: [[String: Any]] = [
            ["role": "AXWindow", "depth": 0],
            ["role": "AXSheet", "depth": 1, "visible": true],
            ["role": "AXTextField", "depth": 2],
            ["role": "AXSheet", "depth": 2, "visible": true],
            ["role": "AXTextField", "depth": 3],
        ]
        XCTAssertTrue(owns("inner", sheets: ["owner": ["outer"], "outer": ["inner"]]))
        XCTAssertThrowsError(try validateModalTarget(rows: rows, target: 2))
        XCTAssertNoThrow(try validateModalTarget(rows: rows, target: 4))
    }
}

extension SnapshotDispatchTests {
    func testAnnotationUsesCapturedIDRegardlessOfEqualFrameOrder() {
        XCTAssertEqual(annotationWindowIndex(candidates: [(7, true), (8, true)], capturedWindowID: 8), 1)
        XCTAssertEqual(annotationWindowIndex(candidates: [(8, true), (7, true)], capturedWindowID: 8), 0)
    }
    func testAnnotationGeometryFallbackMustBeUniqueAndHaveNoConflictingID() {
        XCTAssertEqual(annotationWindowIndex(candidates: [(nil, true), (nil, false)], capturedWindowID: 8), 0)
        XCTAssertNil(annotationWindowIndex(candidates: [(nil, true), (nil, true)], capturedWindowID: 8))
        XCTAssertNil(annotationWindowIndex(candidates: [(7, true)], capturedWindowID: 8))
        XCTAssertNil(annotationWindowIndex(candidates: [(8, false), (nil, true)], capturedWindowID: 8))
        XCTAssertNil(annotationWindowIndex(candidates: [(8, true), (8, true)], capturedWindowID: 8))
        XCTAssertNil(annotationWindowIndex(candidates: [], capturedWindowID: 8))
    }
}

final class AttachedSheetScanTests: XCTestCase {
    // A fixed clock: the deadline never depends on how fast the test machine is.
    private let start = Date(timeIntervalSinceReferenceDate: 0)
    private var far: Date { start.addingTimeInterval(60) }
    private var fixedNow: () -> Date { { self.start } }

    func testFocusedSheetIsAcceptedWithoutReadingAnyOtherRole() {
        var reads: [String] = []
        let found = attachedSheetCandidates(["a", "b", "save"].map { $0 as NSString }, focused: "save" as NSString,
                                            deadline: far, now: fixedNow) {
            reads.append($0 as! String)
            return true
        }
        XCTAssertEqual(found.map { $0 as! String }, ["save"])
        XCTAssertEqual(reads, ["save"])
    }

    func testFocusedCandidateLookupStopsAtTheDeadline() {
        var clock = start
        var reads: [String] = []
        // Every clock read costs one second, so the deadline passes while the lookup is still scanning.
        let found = attachedSheetCandidates(["a", "b", "save"].map { $0 as NSString }, focused: "save" as NSString,
                                            deadline: start.addingTimeInterval(1.5),
                                            now: { defer { clock = clock.addingTimeInterval(1) }; return clock }) {
            reads.append($0 as! String)
            return true
        }
        XCTAssertTrue(found.isEmpty)
        XCTAssertEqual(reads, [])
    }

    func testScanStopsAtTheDeadlineBetweenRoleReads() {
        var clock = Date()
        let deadline = clock.addingTimeInterval(1)
        var reads: [String] = []
        let found = attachedSheetCandidates(["a", "b", "c"].map { $0 as NSString }, focused: "missing" as NSString,
                                            deadline: deadline, now: { clock }) { candidate in
            reads.append(candidate as! String)
            // A slow provider: this one read uses up the whole budget.
            clock = clock.addingTimeInterval(2)
            return true
        }
        XCTAssertEqual(reads, ["a"])
        XCTAssertEqual(found.map { $0 as! String }, ["a"])
    }

    func testNestedChainStillFindsADeeperFocusedSheet() {
        let tree = ["owner": ["toolbar", "save"], "save": ["go-to-folder"]]
        let roles: Set<String> = ["save", "go-to-folder"]
        XCTAssertTrue(focusedWindowBelongsToOwner(owner: "owner" as NSString, focused: "go-to-folder" as NSString) { node in
            attachedSheetCandidates((tree[node as! String] ?? []).map { $0 as NSString },
                                    focused: "go-to-folder" as NSString, deadline: self.far,
                                    now: self.fixedNow) { roles.contains($0 as! String) }
        })
    }
}

extension AttachedSheetFocusTests {
    func testFocusedControlAdmitsOnlyItsExplicitlyLinkedPopup() {
        let windows = ["field": "settings", "list": "popup", "other-list": "other-popup", "foreign-field": "other-settings"]
        var links = ["list"]
        let windowOf: (CFTypeRef) -> CFTypeRef? = { windows[$0 as! String].map { $0 as NSString } }
        let linked: (CFTypeRef) -> [CFTypeRef] = { _ in links.map { $0 as NSString } }
        func admitted(_ popup: String, control: String? = "field") -> Bool {
            linkedPopupBelongsToFocusedWindow(popup: popup as NSString, focusedWindow: "settings" as NSString,
                focusedControl: control.map { $0 as NSString }, windowOf: windowOf, linkedElements: linked)
        }
        XCTAssertFalse(focusedWindowBelongsToOwner(owner: "popup" as NSString, focused: "settings" as NSString,
                                                   attachedSheets: { _ in [] }), "the sheet-only policy refused this valid child")
        XCTAssertTrue(admitted("popup"))
        XCTAssertFalse(admitted("other-popup"), "an unrelated window of the same process is not linked")
        XCTAssertFalse(admitted("popup", control: "foreign-field"), "the anchor must belong to the current key window")
        XCTAssertFalse(admitted("popup", control: nil))
        links = []
        XCTAssertFalse(admitted("popup"), "the live relation must disappear when the popup closes")
        links = ["other-list"]
        XCTAssertFalse(admitted("popup"), "a replacement popup does not authorize the stale one")
        XCTAssertTrue(admitted("other-popup"))
    }

    func testLinkedPopupScanIsBoundedAndRequiresAWindowOwner() {
        var reads = 0
        XCTAssertFalse(linkedPopupBelongsToFocusedWindow(popup: "popup" as NSString, focusedWindow: "settings" as NSString,
            focusedControl: "field" as NSString, windowOf: { value in
                reads += 1
                return (value as! String) == "field" ? "settings" as NSString : nil
            }, linkedElements: { _ in (0..<100).map { "linked-\($0)" as NSString } }, maximumLinks: 3))
        XCTAssertEqual(reads, 4)
    }
}

extension ModalDispatchTests {
    func testUnreadableBranchProtectsItsTargetsAndCoordinatesButNotReadableSiblings() throws {
        let rows: [[String: Any]] = [
            ["role": "AXWindow", "depth": 0],
            ["role": "AXGroup", "depth": 1, "x": 0, "y": 0, "width": 100, "height": 100,
             "childrenUnreadable": "AX children read failed (-25200); subtree was not observed"],
            ["role": "AXButton", "depth": 2],
            ["role": "AXButton", "depth": 1, "x": 150, "y": 0, "width": 50, "height": 50]
        ]
        XCTAssertThrowsError(try validateModalTarget(rows: rows, target: 1))
        XCTAssertThrowsError(try validateModalTarget(rows: rows, target: 2))
        XCTAssertThrowsError(try validateModalTarget(rows: rows, target: 0))
        XCTAssertNoThrow(try validateModalTarget(rows: rows, target: 3))
        XCTAssertThrowsError(try validateModalTarget(rows: rows, target: 0, point: CGPoint(x: 50, y: 50)))
        XCTAssertNoThrow(try validateModalTarget(rows: rows, target: 0, point: CGPoint(x: 175, y: 25)))
    }
}

extension ModalDispatchTests {
    func testIncompleteBranchValidationUsesCurrentGlobalCoordinates() throws {
        for origin in [CGPoint(x: -500, y: 100), CGPoint(x: 300, y: -400)] {
            let window = CGRect(origin: origin, size: CGSize(width: 400, height: 300))
            let rows: [[String: Any]] = [
                ["role": "AXWindow", "depth": 0],
                ["role": "AXGroup", "depth": 1, "x": origin.x + 10, "y": origin.y + 10,
                 "width": 100, "height": 100, "childrenUnreadable": "AX failure"]
            ]
            let inside = try snapshotCoordinatePoint("20,20", frame: "window", window: window)
            XCTAssertEqual(inside, CGPoint(x: origin.x + 20, y: origin.y + 20))
            XCTAssertThrowsError(try validateModalTarget(rows: rows, target: 0, point: inside))
            let outside = try snapshotCoordinatePoint("200,200", frame: "window", window: window)
            XCTAssertNoThrow(try validateModalTarget(rows: rows, target: 0, point: outside))
            let screen = try snapshotCoordinatePoint("200,200", frame: "screen", window: window)
            XCTAssertEqual(screen, CGPoint(x: 200, y: 200))
        }
        XCTAssertThrowsError(try snapshotCoordinatePoint("nan,2", frame: "window", window: .zero))
        for bad in ["10,x,20", "10,,20", "10,20,", "inf,2"] {
            XCTAssertEqual(commaNumbers(bad), [], bad)
        }
        XCTAssertEqual(commaNumbers("10, -20.5"), [10, -20.5])
        XCTAssertEqual(commaIntegers("0,0,x,10,20"), [])
        XCTAssertEqual(commaIntegers("0, 0, 10, 20"), [0, 0, 10, 20])
        XCTAssertThrowsError(try snapshotCoordinatePoint("1,2,3", frame: "screen", window: .zero))
    }
}
