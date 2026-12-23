import XCTest
@testable import SnapshotSupport

final class WorkflowArgumentsTests: XCTestCase {
    func testChromeScopeRefusesOutsideToolbarToPageDragsBeforeDispatch() throws {
        XCTAssertThrowsError(try WorkflowArguments.validateDragScope(scope: "chrome", allowOutside: true)) { error in
            XCTAssertEqual(error.localizedDescription,
                           "--allow-outside requires window scope; chrome scope omits web content")
        }
        XCTAssertNoThrow(try WorkflowArguments.validateDragScope(scope: "chrome", allowOutside: false))
        XCTAssertNoThrow(try WorkflowArguments.validateDragScope(scope: "window", allowOutside: true))
    }

    // Regression test: #447 D3 — see had no way to return a tree deeper than --depth
    func testSeeTakesTruncate() throws {
        let arguments = try WorkflowArguments(["--app", "Claude", "--truncate"], command: "see")

        XCTAssertTrue(arguments.flags.contains("--truncate"))
    }

    // Regression test: #447 D3 — `--depth auto` is the deepest depth see allows
    func testDepthAutoIsTheMaximumDepth() throws {
        let arguments = try WorkflowArguments(["--app", "Claude", "--depth", "auto"], command: "see")

        XCTAssertEqual(arguments.values["--depth"], "50")
    }

    // A query already counts the subtrees its depth left unwalked; --truncate would be silently ignored there.
    func testTruncateIsRefusedForAQuery() {
        XCTAssertThrowsError(try WorkflowArguments([
            "--app", "Claude", "--scope", "query", "--query", "Send", "--truncate",
        ], command: "see")) { error in
            XCTAssertEqual(error.localizedDescription,
                           "--truncate cuts the window and chrome scopes; a --query already counts the subtrees its depth left unwalked")
        }
    }

    func testByIdentifierNeedsNoSnapshotToken() throws {
        let arguments = try WorkflowArguments([
            "--app", "Genesis", "--by-identifier", "focus-hud-primary", "--action", "press",
        ], command: "act")

        XCTAssertEqual(arguments.values["--by-identifier"], "focus-hud-primary")
        XCTAssertNil(arguments.values["--snapshot"])
    }

    func testActStillRequiresASnapshotWithoutAnIdentifier() {
        XCTAssertThrowsError(try WorkflowArguments([
            "--app", "Genesis", "--element", "3", "--action", "press",
        ], command: "act")) { error in
            XCTAssertEqual(error.localizedDescription,
                           "--snapshot required, or --by-identifier to observe and act in one step")
        }
    }

    // A token and an identifier are two answers to "which element", and the token's answer would
    // silently win. Refuse instead of picking.
    func testASnapshotAndAnIdentifierCannotBeGivenTogether() {
        XCTAssertThrowsError(try WorkflowArguments([
            "--app", "Genesis", "--snapshot", "token", "--by-identifier", "focus-hud-primary", "--action", "press",
        ], command: "act")) { error in
            XCTAssertEqual(error.localizedDescription,
                           "--by-identifier observes the app itself and cannot also take a --snapshot token")
        }
    }

    func testAnIdentifierIsOneSelectorAmongTheOthers() {
        for other in [["--element", "2"], ["--coords", "1,2"], ["--region", "r1"]] {
            XCTAssertThrowsError(try WorkflowArguments(
                ["--app", "Genesis", "--by-identifier", "focus-hud-primary", "--action", "click"] + other,
                command: "act"), "\(other) must not combine with --by-identifier")
        }
    }

    func testTheObservationFlagsBelongToTheIdentifierDoorOnly() throws {
        XCTAssertNoThrow(try WorkflowArguments([
            "--app", "Genesis", "--by-identifier", "focus-hud-primary", "--action", "press",
            "--window-index", "1", "--depth", "30",
        ], command: "act"))

        XCTAssertThrowsError(try WorkflowArguments([
            "--app", "Genesis", "--snapshot", "token", "--element", "0", "--action", "press", "--window-index", "1",
        ], command: "act")) { error in
            XCTAssertEqual(error.localizedDescription,
                           "--window-index and --depth describe the observation --by-identifier makes; a snapshot already carries both")
        }
    }

    func testAnIdentifierRefusesASecondIdentity() {
        XCTAssertThrowsError(try WorkflowArguments([
            "--app", "Genesis", "--by-identifier", "focus-hud-primary", "--action", "press",
            "--target-key", String(repeating: "a", count: 64),
        ], command: "act"))

        XCTAssertThrowsError(try WorkflowArguments([
            "--app", "Genesis", "--by-identifier", "focus-hud-primary", "--action", "press",
            "--revalidate-scope", "element",
        ], command: "act"))
    }

    func testAnUnpreparedFocusTakesTheRowPin() {
        // `elementAction` in src/control/lib/computer-use/session.ts pins every unprepared row this way.
        XCTAssertNoThrow(try WorkflowArguments([
            "--app", "Fixture", "--snapshot", "token", "--element", "3", "--action", "focus",
            "--target-key", String(repeating: "a", count: 64), "--revalidate-scope", "element",
        ], command: "act"))
    }

    func testDragCanPinTheObservedHandleInALiveUpdatingWindow() {
        let base = ["--app", "Fixture", "--snapshot", "token", "--element", "3", "--action", "drag",
                    "--to", "200,300", "--duration", "1", "--revalidate-scope", "element"]
        XCTAssertNoThrow(try WorkflowArguments(base + ["--target-key", String(repeating: "a", count: 64)], command: "act"))
        XCTAssertThrowsError(try WorkflowArguments(base, command: "act"), "An unpinned index cannot bypass full-window validation")
    }

    func testPreparedDragUsesWindowRelativeCoordinatesAndRemainsForeground() {
        let base = ["--app", "Fixture", "--snapshot", "token", "--action", "drag", "--coords", "100,200",
                    "--to", "100,300", "--prepare", "--target-key", String(repeating: "a", count: 64)]
        XCTAssertNoThrow(try WorkflowArguments(base + ["--frame", "window"], command: "act"))
        XCTAssertThrowsError(try WorkflowArguments(base, command: "act"), "screen coordinates cannot follow a window moved during focus")
        XCTAssertThrowsError(try WorkflowArguments(base + ["--frame", "window", "--background"], command: "act"))
    }

    func testPreparationMovesKeyboardFocusOnlyForActionsThatType() {
        // A drag handle or a title-bar accessory cannot take keyboard focus: asking for it failed every prepared drag.
        XCTAssertFalse(preparationFocusesElement(action: "drag"))
        XCTAssertFalse(preparationFocusesElement(action: "click"))
        for action in ["press", "key", "type", "paste", "select", "set"] {
            XCTAssertTrue(preparationFocusesElement(action: action), action)
        }
    }

    func testOnlyADragMayLeaveTheWindow() throws {
        // The parser keeps a list of flags per command; a flag missing from it is refused as an unknown
        // option before anything runs, which is how the first --allow-outside build failed live.
        let drag = try WorkflowArguments([
            "--app", "Genesis", "--snapshot", "token", "--action", "drag", "--coords", "1676,1249",
            "--to", "1100,1249", "--duration", "0.4", "--background", "--allow-outside",
        ], command: "act")
        XCTAssertTrue(drag.flags.contains("--allow-outside"))

        XCTAssertThrowsError(try WorkflowArguments([
            "--app", "Genesis", "--snapshot", "token", "--action", "click", "--coords", "1676,1249", "--allow-outside",
        ], command: "act")) { error in
            XCTAssertEqual(error.localizedDescription, "option is not valid for click")
        }
    }

    func testRevalidateScopeOffersOnlyTheScopesThatAreImplemented() {
        // `app` was accepted and behaved exactly like `window`: no app-wide check existed.
        let base = ["--app", "Fixture", "--snapshot", "token", "--element", "0", "--action", "press"]

        XCTAssertNoThrow(try WorkflowArguments(base + ["--revalidate-scope", "window"], command: "act"))
        XCTAssertThrowsError(try WorkflowArguments(base + ["--revalidate-scope", "app"], command: "act")) { error in
            XCTAssertEqual(error.localizedDescription, "--revalidate-scope must be element or window")
        }
    }

    func testActConsumesAnOptionLookingTokenAsThePrecedingValue() throws {
        let arguments = try WorkflowArguments([
            "--app", "Fixture", "--snapshot", "token", "--element", "0", "--action", "set", "--value", "--background",
        ], command: "act")

        XCTAssertEqual(arguments.values["--value"], "--background")
        XCTAssertFalse(arguments.flags.contains("--background"))
    }

    func testPreparationRequiresAnExplicitForegroundElementAction() throws {
        let base = ["--app","Fixture","--snapshot","token","--element","1","--action","click","--prepare"]
        XCTAssertTrue(try WorkflowArguments(base,command:"act").flags.contains("--prepare"))
        XCTAssertThrowsError(try WorkflowArguments(base+["--background"],command:"act"))
        XCTAssertThrowsError(try WorkflowArguments(["--app","Fixture","--snapshot","token","--coords","1,2","--action","click","--prepare"],command:"act"))
        XCTAssertNoThrow(try WorkflowArguments(["--app","Fixture","--snapshot","token","--element","1","--action","press","--prepare"],command:"act"))
    }
    func testDuplicateOptionsAreRejected() {
        XCTAssertThrowsError(try WorkflowArguments(["--app", "Fixture", "--app", "Other"], command: "see"))
    }

    func testUnknownOptionsAreRejected() {
        XCTAssertThrowsError(try WorkflowArguments(["--app", "Fixture", "--unknown", "value"], command: "see"))
    }

    func testRefreshOwnsPath() throws {
        let refreshed = try WorkflowArguments([
            "--app", "Fixture", "--snapshot", "token", "--element", "0", "--action", "press", "--refresh", "--path", "/tmp/after.png",
        ], command: "act")
        XCTAssertTrue(refreshed.flags.contains("--refresh"))
        XCTAssertEqual(refreshed.values["--path"], "/tmp/after.png")

        XCTAssertThrowsError(try WorkflowArguments([
            "--app", "Fixture", "--snapshot", "token", "--element", "0", "--action", "press", "--path", "/tmp/after.png",
        ], command: "act")) { error in
            XCTAssertEqual(error.localizedDescription, "--path requires --refresh")
        }
    }

    func testTextOnlyRefreshRequiresRefreshAndRefusesImagePath() throws {
        let args = ["--app", "Fixture", "--snapshot", "token", "--element", "0", "--action", "press"]
        XCTAssertNoThrow(try WorkflowArguments(args + ["--refresh", "--no-image"], command: "act"))
        XCTAssertThrowsError(try WorkflowArguments(args + ["--no-image"], command: "act"))
        XCTAssertThrowsError(try WorkflowArguments(args + ["--refresh", "--no-image", "--path", "/tmp/after.png"], command: "act"))
    }

    func testSelectOnlyFlagsAreRejectedForPaste() {
        XCTAssertThrowsError(try WorkflowArguments([
            "--app", "Fixture", "--snapshot", "token", "--element", "0", "--action", "paste", "--range", "0,1",
        ], command: "act"))
    }

    func testPasteReplacementRequiresPreparation() throws {
        let base = ["--app", "Fixture", "--snapshot", "token", "--element", "0", "--action", "paste", "--text", "value"]
        XCTAssertNoThrow(try WorkflowArguments(base + ["--replace", "--prepare"], command: "act"))
        XCTAssertThrowsError(try WorkflowArguments(base + ["--replace"], command: "act"))
        XCTAssertThrowsError(try WorkflowArguments([
            "--app", "Fixture", "--snapshot", "token", "--element", "0", "--action", "set", "--value", "value", "--replace", "--prepare",
        ], command: "act"))
    }

    func testTypeTextBoundaryUsesUTF16Units() throws {
        for length in [255, 256] {
            XCTAssertNoThrow(try WorkflowArguments([
                "--app", "Fixture", "--snapshot", "token", "--element", "0", "--action", "type",
                "--text", String(repeating: "x", count: length),
            ], command: "act"))
        }

        XCTAssertThrowsError(try WorkflowArguments([
            "--app", "Fixture", "--snapshot", "token", "--element", "0", "--action", "type",
            "--text", String(repeating: "x", count: 257),
        ], command: "act"))
    }
}

extension WorkflowArgumentsTests {
    func testTextOnlyObservationDoesNotAcceptAnImageDestination() throws {
        let read = try WorkflowArguments(["--app", "Fixture", "--no-image"], command: "see")
        XCTAssertTrue(read.flags.contains("--no-image"))
        XCTAssertThrowsError(try WorkflowArguments(["--app", "Fixture", "--no-image", "--path", "/tmp/read.png"], command: "see"))
    }
}

final class PerceptionArgumentTests: XCTestCase {
    func testNativeOCROptionsAndExclusiveRegionTargets() throws {
        let see = try WorkflowArguments(["--app", "Fixture", "--perception", "ocr", "--perception-width", "800"], command: "see")
        XCTAssertEqual(see.values["--perception"], "ocr")
        XCTAssertThrowsError(try WorkflowArguments(["--app", "Fixture", "--perception", "icons"], command: "see"))
        XCTAssertThrowsError(try WorkflowArguments(["--app", "Fixture", "--perception", "ocr", "--no-image"], command: "see"))
        XCTAssertThrowsError(try WorkflowArguments(["--app", "Fixture", "--perception-width", "800"], command: "see"))
        let reuse = try WorkflowArguments(["--app", "Fixture", "--perception", "ocr", "--perception-reuse", "/tmp/ocr.json"],
                                          command: "see")
        XCTAssertEqual(reuse.values["--perception-reuse"], "/tmp/ocr.json")
        XCTAssertThrowsError(try WorkflowArguments(["--app", "Fixture", "--perception-reuse", "/tmp/ocr.json"], command: "see"))
        XCTAssertThrowsError(try WorkflowArguments(["--app", "Fixture", "--perception", "ocr", "--perception-reuse", ""],
                                                   command: "see"))
        let action = ["--app", "Fixture", "--snapshot", "token", "--action", "click", "--region", "v0"]
        XCTAssertNoThrow(try WorkflowArguments(action, command: "act"))
        XCTAssertThrowsError(try WorkflowArguments(action + ["--coords", "1,2"], command: "act"))
        XCTAssertThrowsError(try WorkflowArguments(action + ["--element", "1"], command: "act"))
        XCTAssertThrowsError(try WorkflowArguments(["--app", "Fixture", "--snapshot", "token", "--action", "press", "--region", "v0"], command: "act"))
    }
}


extension WorkflowArgumentsTests {
    func testNativeKeyChordsCoverNavigationKeypadAndFunctionKeys() throws {
        for (name, code) in [("Home", 115), ("Page_Up", 116), ("Next", 121), ("End", 119), ("ForwardDelete", 117),
                             ("F20", 90), ("KP_Enter", 76), ("KP_0", 82), ("comma", 43), ("backslash", 42)] {
            XCTAssertEqual(try NativeKeyChord(name).code, UInt16(code), name)
        }
        let chord = try NativeKeyChord(" Super + Shift + Left ")
        XCTAssertEqual(chord.code, 123)
        XCTAssertTrue(chord.flags.contains(.maskCommand))
        XCTAssertTrue(chord.flags.contains(.maskShift))
        XCTAssertThrowsError(try NativeKeyChord("cmd,a,b"))
        XCTAssertThrowsError(try NativeKeyChord("cmd"))
        XCTAssertThrowsError(try NativeKeyChord("cmd,,a"))
        XCTAssertThrowsError(try NativeKeyChord("exec shell"))
        XCTAssertEqual(try NativeKeyChord.modifiers("alt"), .maskAlternate)
        XCTAssertEqual(try NativeKeyChord.modifiers("cmd+shift"), [.maskCommand, .maskShift])
        XCTAssertThrowsError(try NativeKeyChord.modifiers("cmd,a"))
        XCTAssertNoThrow(try WorkflowArguments(["--app", "Fixture", "--snapshot", "token", "--element", "0",
                                                "--action", "click", "--modifiers", "alt"], command: "act"))
        XCTAssertThrowsError(try WorkflowArguments(["--app", "Fixture", "--snapshot", "token", "--element", "0",
                                                   "--action", "press", "--modifiers", "alt"], command: "act"))
        XCTAssertThrowsError(try WorkflowArguments(["--app", "Fixture", "--snapshot", "token", "--element", "0",
                                                   "--action", "click", "--modifiers", "alt,q"], command: "act"))
        XCTAssertThrowsError(try WorkflowArguments(["--app", "Fixture", "--snapshot", "token", "--element", "0",
                                                   "--action", "key", "--keys", "cmd,a,b"], command: "act"))
    }
}

extension WorkflowArgumentsTests {
    func testSeeAndActAcceptTheCallerBudget() throws {
        let see = try WorkflowArguments(["--app", "Brave", "--budget-ms", "9998"], command: "see")
        XCTAssertEqual(see.values["--budget-ms"], "9998")
        let act = try WorkflowArguments([
            "--app", "Brave", "--snapshot", "token", "--element", "3", "--action", "press", "--budget-ms", "4000",
        ], command: "act")
        XCTAssertEqual(act.values["--budget-ms"], "4000")
        for invalid in ["0", "99", "600001", "1.5", "soon"] {
            XCTAssertThrowsError(try WorkflowArguments(["--app", "Brave", "--budget-ms", invalid], command: "see")) { error in
                XCTAssertEqual(error.localizedDescription, "--budget-ms must be an integer from 100 to 600000")
            }
        }
    }
}

extension WorkflowArgumentsTests {
    func testTheObservedValueDigestIsOnlyForKeys() throws {
        let digest = String(repeating: "a", count: 64)
        let key = try WorkflowArguments(["--app", "Brave", "--snapshot", "t", "--element", "3", "--action", "key",
                                         "--keys", "return", "--expect-value-sha256", digest], command: "act")
        XCTAssertEqual(key.values["--expect-value-sha256"], digest)
        XCTAssertThrowsError(try WorkflowArguments(["--app", "Brave", "--snapshot", "t", "--element", "3", "--action", "press",
                                                    "--expect-value-sha256", digest], command: "act"))
        XCTAssertThrowsError(try WorkflowArguments(["--app", "Brave", "--snapshot", "t", "--element", "3", "--action", "key",
                                                    "--keys", "return", "--expect-value-sha256", "short"], command: "act"))
    }

    func testQueryScopeNeedsItsQuery() throws {
        let see = try WorkflowArguments(["--app", "Brave", "--scope", "query", "--query", "Review with agent",
                                         "--query-role", "AXButton"], command: "see")
        XCTAssertEqual(see.values["--query"], "Review with agent")
        for invalid in [["--scope", "query"], ["--query", "x"], ["--scope", "query", "--query", " "],
                        ["--scope", "window", "--query-role", "AXButton"]] {
            XCTAssertThrowsError(try WorkflowArguments(["--app", "Brave"] + invalid, command: "see"), "\(invalid)")
        }
    }
}

extension WorkflowArgumentsTests {
    func testPrintableShortcutsResolveLogicalLettersInTheSuppliedLayout() throws {
        let translated: [UInt16: String] = [6: "y", 16: "z"]
        let chord = try NativeKeyChord("CMD+Z", characterForKey: { code, _ in translated[code] })
        XCTAssertEqual(chord.code, 16, "The active layout's z key must be used, not the US-position y key")
        XCTAssertEqual(chord.flags, .maskCommand)
        XCTAssertEqual(try NativeKeyChord("cmd,z").code, 6, "The pure parser remains layout independent")
    }
}

extension WorkflowArgumentsTests {
    func testPlusIsFoundOnTheShiftLayerOfAnotherKey() throws {
        // As on a Swiss German layout: Shift and "1" type "+".
        let layout: (UInt16, CGEventFlags) -> String? = { code, flags in
            code == 18 ? (flags.contains(.maskShift) ? "+" : "1") : nil
        }
        let chord = try NativeKeyChord("plus", characterForKey: layout)
        XCTAssertEqual(chord.code, 18)
        XCTAssertEqual(chord.flags, .maskShift)
        let shortcut = try NativeKeyChord("cmd+plus", characterForKey: layout)
        XCTAssertEqual(shortcut.code, 18)
        XCTAssertEqual(shortcut.flags, [.maskCommand, .maskShift])
    }
}

extension WorkflowArgumentsTests {
    func testRecordedPhysicalKeyCodesBypassTheCurrentKeyboardLayout() throws {
        for code: UInt16 in [0, 12, 16, 18, 43, 124] {
            let chord = try NativeKeyChord("cmd+shift+code:\(code)", characterForKey: { _, _ in
                XCTFail("A recorded physical code must not be translated as a layout character")
                return "q"
            })
            XCTAssertEqual(chord.code, code)
            XCTAssertEqual(chord.flags, [.maskCommand, .maskShift])
        }
        for key in ["code:-1", "code:128", "code:1.5", "code:", "code:16,z"] {
            XCTAssertThrowsError(try NativeKeyChord(key), key)
        }
    }

    func testLayoutResolutionPreservesModifiersAndUsesTheCommandLayer() throws {
        var seenFlags: [CGEventFlags] = []
        let chord = try NativeKeyChord("cmd+shift+alt+ctrl+fn+z", characterForKey: { code, flags in
            seenFlags.append(flags)
            return code == 16 && flags == .maskCommand ? "z" : nil
        })
        XCTAssertEqual(chord.code, 16)
        XCTAssertEqual(chord.flags, [.maskCommand, .maskShift, .maskAlternate, .maskControl, .maskSecondaryFn])
        XCTAssertFalse(seenFlags.isEmpty)
        XCTAssertTrue(seenFlags.allSatisfy { $0 == .maskCommand })
        let withoutCommand = try NativeKeyChord("shift+z", characterForKey: { code, flags in
            XCTAssertTrue(flags.isEmpty)
            return code == 16 ? "z" : nil
        })
        XCTAssertEqual(withoutCommand.code, 16)
        XCTAssertEqual(withoutCommand.flags, .maskShift)
    }

    func testPlusTakesShiftOnlyWhereTheLayoutNeedsIt() throws {
        let american = try NativeKeyChord("cmd+plus", characterForKey: { code, _ in code == 24 ? "=" : nil })
        XCTAssertEqual(american.code, 24)
        XCTAssertEqual(american.flags, [.maskCommand, .maskShift])
        let czech = try NativeKeyChord("cmd+plus", characterForKey: { code, _ in code == 18 ? "+" : nil })
        XCTAssertEqual(czech.code, 18)
        XCTAssertEqual(czech.flags, .maskCommand)
    }

    func testLayoutResolutionKeepsSpecialKeysAndUnresolvedPrintableKeys() throws {
        for key in ["left", "return", "tab", "f1", "f20", "kp_0", "kp_add", "kp_enter"] {
            let chord = try NativeKeyChord("cmd+" + key, characterForKey: { _, _ in
                XCTFail("Special key \(key) must not be translated")
                return nil
            })
            XCTAssertEqual(chord.code, try NativeKeyChord(key).code)
            XCTAssertEqual(chord.flags, .maskCommand)
        }
        XCTAssertEqual(try NativeKeyChord("cmd+z", characterForKey: { _, _ in nil }).code, 6)
        XCTAssertThrowsError(try NativeKeyChord("cmd,not-a-key", characterForKey: { _, _ in "z" }))
    }

    func testLegacyHotkeyPunctuationAliasesUseTheSharedLayoutResolver() throws {
        let aliases: [String: UInt16] = ["dot": 47, "quote": 39, "dash": 27, "equals": 24,
                                        "leftbracket": 33, "rightbracket": 30, "backtick": 50]
        for (alias, code) in aliases {
            XCTAssertEqual(try NativeKeyChord("cmd," + alias).code, code)
            let resolved = try NativeKeyChord("cmd," + alias, characterForKey: { candidate, flags in
                XCTAssertEqual(flags, .maskCommand)
                return candidate == 0 ? ["dot": ".", "quote": "'", "dash": "-", "equals": "=",
                                         "leftbracket": "[", "rightbracket": "]", "backtick": "`"][alias] : nil
            })
            XCTAssertEqual(resolved.code, 0, "The alias must resolve by its logical character too")
        }
    }

    func testLayoutResolutionUsesNamedPunctuationAndPrefersTheExistingPosition() throws {
        let punctuation = try NativeKeyChord("cmd+slash", characterForKey: { code, _ in code == 27 ? "/" : nil })
        XCTAssertEqual(punctuation.code, 27)
        var searched: [UInt16] = []
        let existing = try NativeKeyChord("cmd+z", characterForKey: { code, _ in
            searched.append(code)
            return "z"
        })
        XCTAssertEqual(existing.code, 6)
        XCTAssertEqual(searched, [6], "Do not move a key whose original position already matches")
    }
}
