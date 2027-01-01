import SwiftUI
@testable import GenesisKit
import XCTest
@testable import GenesisToolsRecorder

/// Settings → Recorder: the defaults of the three new choices, the decisions they drive (where a failure goes, when the
/// camera preview shows, what an idle shortcut does), and the page's bindings writing the keys the readers read.
@MainActor
final class RecorderSettingsTests: XCTestCase {
    func testFrameRateHelpDistinguishesSavedAndLiveChanges() async throws {
        let model = RecorderSettingsModel(defaults: defaults, broadcasts: false)
        let page = try XCTUnwrap(RecorderSettingsPages.section(model: model).pages.first)
        let found = expectation(description: "frame-rate row mounted")
        var detail: String?
        let probing = FrameProbe.enabled
        FrameProbe.enabled = true
        defer { FrameProbe.enabled = probing; FrameProbe.reset() }
        let view = page.content().environment(\.nativeSettingsIndexing, true)
            .frame(width: 640).fixedSize(horizontal: false, vertical: true)
            .frameProbe("recorder.settings.recordingPage")
            .onPreferenceChange(NativeSettingsSearchKey.self) { rows in
                if detail == nil, let text = rows.first(where: { $0.title == "Frame rate" })?.detail {
                    detail = text
                    found.fulfill()
                }
            }
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 640, height: 700), styleMask: .borderless,
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: view)
        window.orderInForSnapshot()
        defer { window.close() }
        await fulfillment(of: [found], timeout: 4)
        XCTAssertNotNil(FrameProbe.frames["recorder.settings.recordingPage"])
        let help = try XCTUnwrap(detail)
        XCTAssertTrue(help.contains("next recording"))
        XCTAssertTrue(help.contains("running movie keeps its current rate"))
        XCTAssertTrue(help.contains("recording control bar"))
    }

    private var suiteName = ""
    private var defaults: UserDefaults!

    override func setUp() async throws {
        suiteName = "genesistools.tests.recorder-settings.\(UUID().uuidString)"
        defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suiteName)
        RecorderNotice.outlets = .live
    }

    /// The defect: the recorder's menu bar item was not on screen (no window for it at all) while `isVisible` said
    /// true, so its menu was out of reach and nothing said so (review 2026-11-06).
    func testTheMenuBarItemIsCalledOffScreenWhenItsWindowIsMissingHiddenOrOffEveryScreen() {
        let screens = [CGRect(x: 0, y: 0, width: 1512, height: 982)]
        let bar = CGRect(x: 1200, y: 950, width: 24, height: 24)
        XCTAssertEqual(RecorderMenu.placement(itemVisible: true, window: bar, windowShown: true, screens: screens), .shown)
        XCTAssertEqual(RecorderMenu.placement(itemVisible: false, window: nil, windowShown: false, screens: screens), .hiddenByChoice)
        XCTAssertEqual(RecorderMenu.placement(itemVisible: true, window: nil, windowShown: false, screens: screens), .offScreen)
        XCTAssertEqual(RecorderMenu.placement(itemVisible: true, window: bar, windowShown: false, screens: screens), .offScreen)
        XCTAssertEqual(RecorderMenu.placement(itemVisible: true, window: CGRect(x: -400, y: 950, width: 24, height: 24),
                                              windowShown: true, screens: screens), .offScreen)
    }

    /// The defect: a failed `tools` command's note showed the last six lines of the CLI's help, which named nothing
    /// (review 2026-11-06). The note says the line that names the problem, and Details keeps the whole output.
    func testAFailureNoteNamesTheProblemLineNotTheHelpDump() {
        let dump = """
        error: unknown command 'open'
        (Did you mean opened?)
        Usage: tools recorder [options] [command]

        Commands:
          serve [options]            Run the recorder service
          help [command]             display help for command
        """
        XCTAssertEqual(ToolsRunner.problem(in: dump), "unknown command 'open'")
        XCTAssertEqual(ToolsRunner.problem(in: "recording\nwindow 1 cannot record: it is gone\n"),
                       "window 1 cannot record: it is gone")
        XCTAssertEqual(ToolsRunner.problem(in: "Usage: tools recorder [options] [command]\n\nOptions:\n  -h, --help"),
                       "it printed its usage instead of running")
        XCTAssertNil(ToolsRunner.problem(in: "  \n"))

        var calls: [String] = []
        RecorderNotice.outlets = recordingOutlets { calls.append($0) }
        defer { RecorderNotice.outlets = .live }
        RecorderNotice.failure("“Demo” did not open (exit 1)", output: dump, defaults: defaults)
        XCTAssertEqual(calls.first, "notice: Unknown command 'open'. | \(dump)",
                       "the headline is the error itself; what was running is the report's summary")
    }

    /// The defect: the prompt's content ignored the hidden title bar's safe area, but the panel took the hosting
    /// view's fitting size, which still counted that bar, so the empty band moved from above the heading to under
    /// the buttons (live check 2026-11-07). The panel is exactly as tall as its content now.
    @MainActor
    func testTheRenamePromptIsAsTallAsItsContent() {
        let request = RecorderTitleRequest(heading: "Rename “Demo”", detail: "The library and the editor show this title.",
                                           current: "Demo")
        let prompt = RecorderTitlePrompt(request) { _ in }
        let bare = NSHostingView(rootView: RecorderTitlePromptView(request: request) { _ in })
        XCTAssertEqual(prompt.panel.frame.width, 360, accuracy: 1)
        XCTAssertEqual(prompt.panel.frame.height, bare.fittingSize.height, accuracy: 1)
    }

    func testNothingStoredGivesTheDefaultsAndADamagedValueFallsBackToThem() {
        XCTAssertEqual(RecorderFailureStyle.load(defaults), .notice)
        XCTAssertEqual(CameraPreviewPolicy.load(defaults), .everyCameraRecording)
        XCTAssertEqual(IdleShortcutFeedback.load(defaults), .note)

        defaults.set("modal", forKey: RecorderFailureStyle.key)
        defaults.set(3, forKey: CameraPreviewPolicy.key)
        defaults.set("loud", forKey: IdleShortcutFeedback.key)
        XCTAssertEqual(RecorderFailureStyle.load(defaults), .notice)
        XCTAssertEqual(CameraPreviewPolicy.load(defaults), .everyCameraRecording)
        XCTAssertEqual(IdleShortcutFeedback.load(defaults), .note)

        defaults.set("alert", forKey: RecorderFailureStyle.key)
        defaults.set("picker", forKey: CameraPreviewPolicy.key)
        defaults.set("beep", forKey: IdleShortcutFeedback.key)
        XCTAssertEqual(RecorderFailureStyle.load(defaults), .alert)
        XCTAssertEqual(CameraPreviewPolicy.load(defaults), .pickerRecordings)
        XCTAssertEqual(IdleShortcutFeedback.load(defaults), .beep)
    }

    func testTheKeysNestUnderTheRecorderAndItsArea() {
        XCTAssertEqual(RecorderFailureStyle.key, "recorder.failures.style")
        XCTAssertEqual(CameraPreviewPolicy.key, "recorder.camera.preview")
        XCTAssertEqual(IdleShortcutFeedback.key, "recorder.shortcuts.idleFeedback")
    }

    /// With the preview left out of the movie; one that was not left out never shows (RecorderHuntCameraPreviewLeftOutTests).
    func testTheCameraPreviewShowsByPolicyAndWhoStartedTheRecording() {
        XCTAssertTrue(CameraPreviewPolicy.everyCameraRecording.showsPreview(startedByPicker: true, previewLeftOut: true))
        XCTAssertTrue(CameraPreviewPolicy.everyCameraRecording.showsPreview(startedByPicker: false, previewLeftOut: true),
                      "a CLI or agent recording with the camera shows the preview by default")
        XCTAssertTrue(CameraPreviewPolicy.pickerRecordings.showsPreview(startedByPicker: true, previewLeftOut: true))
        XCTAssertFalse(CameraPreviewPolicy.pickerRecordings.showsPreview(startedByPicker: false, previewLeftOut: true))
        XCTAssertFalse(CameraPreviewPolicy.never.showsPreview(startedByPicker: true, previewLeftOut: true))
        XCTAssertFalse(CameraPreviewPolicy.never.showsPreview(startedByPicker: false, previewLeftOut: true))
        XCTAssertEqual(CameraPreviewPolicy.allCases.filter(\.showsWhilePicking), [.everyCameraRecording, .pickerRecordings])
    }

    func testAFailureIsANoteByDefaultAndAnAlertWhenChosen() {
        var calls: [String] = []
        RecorderNotice.outlets = recordingOutlets { calls.append($0) }

        RecorderNotice.failure("“Demo” has no movie to copy.", more: "  \n", defaults: defaults)
        XCTAssertEqual(calls, ["notice: “Demo” has no movie to copy. | -"], "blank output is no Details")

        defaults.set("alert", forKey: RecorderFailureStyle.key)
        RecorderNotice.failure("The recording did not start.", more: "exit 2", defaults: defaults)
        XCTAssertTrue(calls.last?.hasPrefix("alert: The recording did not start. | ") == true)
        XCTAssertTrue(calls.last?.contains("exit 2") == true)
        XCTAssertEqual(calls.count, 2)
    }

    func testAnAlertKeepsTheRemoteStackEvenWhenNoLogWasPrinted() {
        defaults.set("alert", forKey: RecorderFailureStyle.key)
        var detail: String?
        var outlets = recordingOutlets { _ in }
        outlets.alert = { _, more, _ in detail = more }
        RecorderNotice.outlets = outlets
        RecorderNotice.failure(FailureReport(title: "Recorder", headline: "The request failed.",
                                            log: "", stack: "Error: failed\n    at originalThrow (recorder.ts:4:2)"), defaults: defaults)
        XCTAssertTrue(detail?.contains("at originalThrow") == true)
    }

    func testAShortcutWithNothingToActOnFollowsItsSetting() {
        var calls: [String] = []
        RecorderNotice.outlets = recordingOutlets { calls.append($0) }

        RecorderNotice.nothingToActOn("Nothing to stop", detail: "No recording is running", defaults: defaults)
        XCTAssertEqual(calls, ["note: Nothing to stop | No recording is running"], "the default makes no sound")

        defaults.set("beep", forKey: IdleShortcutFeedback.key)
        RecorderNotice.nothingToActOn("Nothing to stop", detail: "No recording is running", defaults: defaults)
        XCTAssertEqual(calls.last, "beep")

        defaults.set("nothing", forKey: IdleShortcutFeedback.key)
        RecorderNotice.nothingToActOn("Nothing to stop", detail: "No recording is running", defaults: defaults)
        XCTAssertEqual(calls.count, 2, "Nothing shows nothing and plays nothing")

        XCTAssertEqual(RecorderShortcutActions.nothingToActOnTitle(.stop), "Nothing to stop")
        XCTAssertEqual(RecorderShortcutActions.nothingToActOnTitle(.pause), "Nothing to pause")
        XCTAssertEqual(RecorderShortcutActions.nothingToActOnTitle(.mark), "Nothing to mark")
    }

    func testRenameAsksInThePanelByDefaultAndGivesATrimmedNewTitleOnly() {
        var calls: [String] = []
        var panelAnswer: String? = "  Weekly demo  "
        RecorderNotice.outlets = recordingOutlets({ calls.append($0) }, panelAnswer: { panelAnswer }, alertAnswer: "From the alert")
        let request = RecorderTitleRequest(heading: "Rename “Demo”", detail: "Where it shows.", current: "Demo")
        var answers: [String?] = []

        RecorderNotice.askTitle(request, defaults: defaults) { answers.append($0) }
        panelAnswer = "Demo"
        RecorderNotice.askTitle(request, defaults: defaults) { answers.append($0) }
        panelAnswer = "   "
        RecorderNotice.askTitle(request, defaults: defaults) { answers.append($0) }
        panelAnswer = nil
        RecorderNotice.askTitle(request, defaults: defaults) { answers.append($0) }
        XCTAssertEqual(answers, ["Weekly demo", nil, nil, nil], "unchanged, empty and cancelled titles rename nothing")
        XCTAssertEqual(calls, Array(repeating: "titlePanel: Rename “Demo”", count: 4))

        defaults.set("alert", forKey: RecorderFailureStyle.key)
        RecorderNotice.askTitle(request, defaults: defaults) { answers.append($0) }
        XCTAssertEqual(calls.last, "titleAlert: Rename “Demo”")
        XCTAssertEqual(answers.last, "From the alert")
    }

    func testTheNoteSitsUnderTheMenuBarItemInsideTheScreen() {
        let visible = CGRect(x: 0, y: 0, width: 1440, height: 875)
        let size = CGSize(width: 340, height: 44)
        func origin(_ anchor: CGRect?, _ placement: FailureNoticePlacement = .belowAnchor) -> CGPoint {
            FailureNoticePanel.origin(size: size, anchor: anchor, visible: visible, placement: placement)
        }
        // An item in the middle of the menu bar: centred under it, 6 pt below.
        XCTAssertEqual(origin(CGRect(x: 900, y: 875, width: 30, height: 25)), CGPoint(x: 745, y: 825))
        // Near the right edge: pulled inside the screen, 8 pt from it.
        XCTAssertEqual(origin(CGRect(x: 1420, y: 875, width: 30, height: 25)), CGPoint(x: 1092, y: 825))
        // No item on screen: the top right corner.
        XCTAssertEqual(origin(nil), CGPoint(x: 1088, y: 819))
        // The other places ignore the item.
        XCTAssertEqual(origin(CGRect(x: 900, y: 875, width: 30, height: 25), .topRight), CGPoint(x: 1088, y: 819))
        XCTAssertEqual(origin(CGRect(x: 900, y: 875, width: 30, height: 25), .center), CGPoint(x: 550, y: 656))
    }

    func testThePageWritesTheKeysTheRecorderReads() {
        let model = RecorderSettingsModel(defaults: defaults, broadcasts: false)

        XCTAssertEqual(model.capture(\.fps).wrappedValue, 60)
        model.capture(\.fps).wrappedValue = 30
        model.capture(\.countdown).wrappedValue = false
        XCTAssertEqual(CaptureOptions.load(defaults).fps, 30)
        XCTAssertFalse(CaptureOptions.load(defaults).countdown)

        let chord = HotkeyChord(keyCode: 26, modifiers: HotkeyChord.command | HotkeyChord.shift)
        model.setShortcut(.picker, RecorderShortcutBinding(chord: chord, enabled: true))
        model.setShortcut(.mark, RecorderShortcutBinding(chord: RecorderShortcutAction.mark.defaultChord, enabled: false))
        XCTAssertEqual(RecorderShortcutBinding.load(.picker, defaults: defaults), RecorderShortcutBinding(chord: chord))
        XCTAssertFalse(RecorderShortcutBinding.load(.mark, defaults: defaults).enabled)

        XCTAssertEqual(model.choice(CameraPreviewPolicy.key, CameraPreviewPolicy.everyCameraRecording).wrappedValue, .everyCameraRecording)
        model.choice(CameraPreviewPolicy.key, CameraPreviewPolicy.everyCameraRecording).wrappedValue = .never
        XCTAssertEqual(CameraPreviewPolicy.load(defaults), .never)
        model.choice(RecorderFailureStyle.key, RecorderFailureStyle.notice).wrappedValue = .alert
        XCTAssertEqual(RecorderFailureStyle.load(defaults), .alert)
        model.choice(IdleShortcutFeedback.key, IdleShortcutFeedback.note).wrappedValue = .nothing
        XCTAssertEqual(IdleShortcutFeedback.load(defaults), .nothing)

        // A stored value the control does not offer reads as the reader's default.
        defaults.set(5, forKey: EditorModel.lanesShownKey)
        XCTAssertEqual(model.int(EditorModel.lanesShownKey, 4, allowed: EditorModel.lanesShownChoices).wrappedValue, 4)
        model.int(EditorModel.lanesShownKey, 4, allowed: EditorModel.lanesShownChoices).wrappedValue = 6
        XCTAssertEqual(defaults.object(forKey: EditorModel.lanesShownKey) as? Int, 6)
        model.double(EditorModel.idleMinKey, 2).wrappedValue = 5
        XCTAssertEqual(defaults.object(forKey: EditorModel.idleMinKey) as? Double, 5, "the Clip tab reads a Double")
        let tenths = IdleSecondsField.tenths(model.double(EditorModel.idleMinKey, 2))
        XCTAssertEqual(tenths.wrappedValue, 50)
        tenths.wrappedValue = 35
        XCTAssertEqual(defaults.object(forKey: EditorModel.idleMinKey) as? Double, 3.5, "any number of seconds, not only three of them")
        model.bool(RecorderShortcuts.alwaysHeldKey, false).wrappedValue = true
        XCTAssertTrue(defaults.bool(forKey: RecorderShortcuts.alwaysHeldKey))
    }

    func testThePlugInAddsTheRecorderSectionWithItsTwoPages() throws {
        let host = FakeSettingsHost(defaults: defaults)
        RecorderSettingsPlugin().install(in: host)
        let section = try XCTUnwrap(host.sections.first)
        XCTAssertEqual(host.sections.count, 1)
        XCTAssertEqual(section.id, "recorder")
        XCTAssertEqual(section.pages.map(\.id), [RecorderSettingsPlugin.recordingPageID, RecorderSettingsPlugin.editorPageID])
        XCTAssertNil(NativeSettingsStore.validate([section]))
    }

    // MARK: Helpers

    private func recordingOutlets(_ record: @escaping (String) -> Void, panelAnswer: @escaping () -> String? = { nil },
                                  alertAnswer: String? = nil) -> RecorderNoticeOutlets {
        RecorderNoticeOutlets(
            notice: { report, _ in record("notice: \(report.headline) | \(report.hasLog ? report.log : "-")") },
            alert: { text, more, _ in record("alert: \(text) | \(more ?? "-")") },
            note: { record("note: \($0) | \($1)") },
            beep: { record("beep") },
            titlePanel: { request, done in
                record("titlePanel: \(request.heading)")
                done(panelAnswer())
            },
            titleAlert: { request in
                record("titleAlert: \(request.heading)")
                return alertAnswer
            })
    }
}

@MainActor
private final class FakeSettingsHost: FeatureSettingsPluginHost {
    let mode = FeatureSettingsMode.snapshot
    let defaults: UserDefaults
    let appearance: NativeSettingsAppearance
    private(set) var sections: [NativeSettingsSection] = []

    init(defaults: UserDefaults) {
        self.defaults = defaults
        appearance = NativeSettingsAppearance(defaults: defaults, observeExternalChanges: false)
    }

    func register(section: NativeSettingsSection) -> Bool {
        sections.append(section)
        return true
    }

    func showSettings(pageID: String?) {}
    func addAboutInfo(_ line: String) {}
}
