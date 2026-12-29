import GenesisKit
import SwiftUI

/// Settings → Recorder: what a new recording records, the camera bubble, the global shortcuts and the menu bar item on
/// one page; the editor and the library on the other. Each row edits the key its reader already reads.
@MainActor
enum RecorderSettingsPages {
    static let frameRateHelp = "These rates apply to the next recording. A running movie keeps its current rate. To change it during a take, use Frame rate in the recording control bar."

    static func section(model: RecorderSettingsModel) -> NativeSettingsSection {
        NativeSettingsSection(
            id: "recorder", title: "Recorder",
            pages: [
                NativeSettingsPage(
                    id: RecorderSettingsPlugin.recordingPageID, title: "Recording", symbol: "record.circle", tint: .red,
                    subtitle: "What a new recording records, the camera bubble, the shortcuts and the menu bar item."
                ) {
                    RecorderRecordingSettings(model: model)
                },
                NativeSettingsPage(
                    id: RecorderSettingsPlugin.editorPageID, title: "Recording editor", symbol: "film", tint: .orange,
                    subtitle: "How the editor's timeline, its tabs and the recordings library behave."
                ) {
                    RecorderEditorSettings(model: model)
                },
            ], order: 38)
    }
}

// MARK: - Recording

private struct RecorderRecordingSettings: View {
    @ObservedObject var model: RecorderSettingsModel

    var body: some View {
        VStack(spacing: 18) {
            recordingCard
            barCard
            movieCard
            cameraCard
            shortcutsCard
            menuBarCard
        }
    }

    /// While still at Same: one frame rate, so Change needed has nothing to switch.
    private var stillRateIsSame: Bool { model.capture(\.idleFps).wrappedValue == 0 }

    private var recordingCard: some View {
        let countdown = model.capture(\.countdown)
        return NativeSettingsCard("Recording", subtitle: "The capture picker's options. They apply to the next recording, also one started from the menu bar or a shortcut.") {
            NativeSettingsToggle("Countdown", detail: "A few seconds to switch to what is recorded after a choice.",
                                 identifier: "recorder.settings.countdown", isOn: countdown)
            Divider()
            NativeSettingsRow("Countdown length",
                              detail: countdown.wrappedValue ? "Seconds before the recording starts." : "Turn Countdown on to use it.") {
                Stepper(value: model.capture(\.countdownSeconds), in: 1...10) {
                    Text(verbatim: "\(model.capture(\.countdownSeconds).wrappedValue) s")
                        .font(.system(size: 12)).monospacedDigit()
                }
                // AppKit's disabled stepper reads as live over the settings backdrop; dim it with the row (C53).
                .nativeSettingsDisabledLook()
                .accessibilityIdentifier("recorder.settings.countdownSeconds")
            }
            .disabled(!countdown.wrappedValue)
            Divider()
            NativeSettingsSegmented(
                "Frame rate", detail: RecorderSettingsPages.frameRateHelp, identifier: "recorder.settings.fps",
                options: CaptureOptions.frameRates.map { NativeSettingsOption($0, "\($0) fps") },
                selection: model.capture(\.fps), minSegmentWidth: 52)
            Divider()
            NativeSettingsSegmented(
                "While still", detail: "Frames per second while nothing moves. Same keeps one rate.",
                identifier: "recorder.settings.idleFps",
                options: CaptureOptions.idleRates.map { NativeSettingsOption($0, $0 == 0 ? "Same" : "\(Self.number($0)) fps") },
                selection: model.capture(\.idleFps), minSegmentWidth: 52)
            Divider()
            // With While still at Same there is no still rate to leave, so the threshold changes nothing (C53).
            NativeSettingsSegmented(
                "Change needed",
                detail: stillRateIsSame
                    ? "While still is Same, so the rate never changes. Pick a still rate to use it."
                    : "How much of the picture must change to leave the still rate.",
                identifier: "recorder.settings.threshold",
                options: CaptureOptions.thresholds.map { NativeSettingsOption($0, "\(Self.number($0)) %") },
                selection: model.capture(\.threshold), minSegmentWidth: 52)
                .disabled(stillRateIsSame)
            Divider()
            NativeSettingsSegmented(
                "When another app takes the focus", detail: "What the open capture picker does when you click another app or window.",
                identifier: "recorder.settings.pickerFocusLoss",
                options: [
                    NativeSettingsOption(CapturePickerFocusLoss.stayOpen, "Stay open",
                                         detail: "It stays until its close button, Escape, a choice or a start from the menu bar."),
                    NativeSettingsOption(CapturePickerFocusLoss.close, "Close", detail: "It closes as a cancel."),
                ],
                selection: model.choice(CapturePickerFocusLoss.key, CapturePickerFocusLoss.stayOpen), minSegmentWidth: 80)
        }
    }

    private var barCard: some View {
        NativeSettingsCard("Recording bar", subtitle: "The bar that floats beside a recording. A change applies the next time it opens.") {
            NativeSettingsSegmented(
                "Look", detail: "Dark is the default. Glass keeps the bar's earlier look.",
                identifier: "recorder.settings.barLook",
                options: RecordingBarLook.allCases.map { NativeSettingsOption($0, $0.title, detail: $0.detail) },
                selection: model.choice(RecordingBarLook.key, RecordingBarLook.dark), minSegmentWidth: 80)
        }
    }

    private var movieCard: some View {
        NativeSettingsCard("What the movie keeps", subtitle: "In the menu bar, Record Screen with Microphone and System Audio turns both sound tracks on for that recording, and Record Screen with System Audio Only records the Mac\u{2019}s sound alone.") {
            NativeSettingsToggle("System audio", detail: "What the Mac plays, as its own track.",
                                 identifier: "recorder.settings.systemAudio", isOn: model.capture(\.systemAudio))
            Divider()
            NativeSettingsSegmented(
                "System audio of a window or app",
                detail: model.capture(\.systemAudio).wrappedValue
                    ? "Whose sound a window or app movie keeps. A display or an area keeps everything the Mac plays."
                    : "Turn System audio on to use it.",
                identifier: "recorder.settings.systemAudioScope",
                options: [
                    NativeSettingsOption(SystemAudioScope.all, "Everything",
                                         detail: "Everything the Mac plays, as a display movie keeps it."),
                    NativeSettingsOption(SystemAudioScope.app, "Only that app",
                                         detail: "Only the recorded window's app. Other apps, alerts and music stay out."),
                ],
                selection: model.capture(\.systemAudioScope), minSegmentWidth: 96)
                .disabled(!model.capture(\.systemAudio).wrappedValue)
            Divider()
            NativeSettingsToggle("Microphone", detail: "Your voice, as its own track.",
                                 identifier: "recorder.settings.microphone", isOn: model.capture(\.microphone))
            Divider()
            NativeSettingsToggle("Draw the cursor in the editor",
                                 detail: "Records without the system cursor; the editor draws it smoothed and at any size. Off keeps the system cursor in the movie.",
                                 identifier: "recorder.settings.drawCursor", isOn: model.capture(\.drawCursor))
            Divider()
            NativeSettingsToggle("Record ⌘ and ⌃ shortcuts",
                                 detail: "Keeps the shortcuts pressed with ⌘ or ⌃ for the editor's shortcut overlay. Plain typing is never kept.",
                                 identifier: "recorder.settings.shortcutsOverlay", isOn: model.capture(\.shortcutsOverlay))
            Divider()
            NativeSettingsToggle("Keep screen dimmers", detail: "Off leaves HazeOver and other dimming overlays out of the movie.",
                                 identifier: "recorder.settings.keepOverlays", isOn: model.capture(\.keepOverlays))
        }
    }

    private var cameraCard: some View {
        let camera = model.capture(\.camera)
        return NativeSettingsCard("Camera", subtitle: "The camera bubble beside the screen recording. The editor can move, resize and hide it later.") {
            NativeSettingsToggle("Camera bubble", detail: "Records the camera beside the screen. Drag the preview to place the bubble.",
                                 identifier: "recorder.settings.camera", isOn: camera)
            Divider()
            NativeSettingsSegmented(
                "Bubble size", detail: camera.wrappedValue ? "The preview's side on screen." : "Turn Camera bubble on to use it.",
                identifier: "recorder.settings.cameraSize",
                options: [NativeSettingsOption(140, "Small"), NativeSettingsOption(200, "Medium"), NativeSettingsOption(260, "Large")],
                selection: model.int(CameraBubble.Key.size, 200, allowed: CameraBubble.sizes), minSegmentWidth: 64)
                .disabled(!camera.wrappedValue)
            Divider()
            NativeSettingsSegmented(
                "Bubble shape", detail: camera.wrappedValue ? "The preview's shape, and the bubble's in a new edit." : "Turn Camera bubble on to use it.",
                identifier: "recorder.settings.cameraShape",
                options: [NativeSettingsOption(EditProject.CameraShape.circle, "Circle"),
                          NativeSettingsOption(EditProject.CameraShape.rounded, "Rounded"),
                          NativeSettingsOption(EditProject.CameraShape.square, "Square")],
                selection: model.choice(CameraBubble.Key.shape, EditProject.CameraShape.circle), minSegmentWidth: 64)
                .disabled(!camera.wrappedValue)
            Divider()
            NativeSettingsPicker(
                "Show the camera preview", detail: "When the live preview of the camera floats on screen while it records.",
                identifier: "recorder.settings.cameraPreview",
                options: [
                    NativeSettingsOption(CameraPreviewPolicy.everyCameraRecording, "Every recording with the camera",
                                         detail: "Also a recording the CLI or an agent started. Every such recording leaves the preview out of its screen movie, so only the bubble the editor draws shows.",
                                         symbol: "video"),
                    NativeSettingsOption(CameraPreviewPolicy.pickerRecordings, "Picker recordings",
                                         detail: "Only a recording the capture picker or the Start shortcut started; its movie leaves the preview out. Others record the camera with no preview.",
                                         symbol: "rectangle.dashed.badge.record"),
                    NativeSettingsOption(CameraPreviewPolicy.never, "Never",
                                         detail: "No preview, not even in the picker. The camera still records, and the editor places the bubble.",
                                         symbol: "video.slash"),
                ],
                selection: model.choice(CameraPreviewPolicy.key, CameraPreviewPolicy.everyCameraRecording), width: 260)
        }
        .nativeSettingsAnchor("camera")
    }

    private var shortcutsCard: some View {
        NativeSettingsCard("Shortcuts", subtitle: "Global shortcuts that work in any app while the recorder's menu bar item runs. Click a shortcut to record a new one.") {
            ForEach(RecorderShortcutAction.allCases) { action in
                shortcutRow(action)
                Divider()
            }
            NativeSettingsToggle("Hold stop, pause and mark keys",
                                 detail: "On: those keys belong to the recorder all the time. Off: they reach other apps while nothing records.",
                                 identifier: "recorder.settings.alwaysHeld", isOn: model.bool(RecorderShortcuts.alwaysHeldKey, false))
            Divider()
            NativeSettingsSegmented(
                "When a shortcut has nothing to act on", detail: "Stop, pause or mark pressed while no recording runs.",
                identifier: "recorder.settings.idleFeedback",
                options: [
                    NativeSettingsOption(IdleShortcutFeedback.note, "Note",
                                         detail: "No sound. A short note by the pointer says that no recording runs, then fades. It takes no focus."),
                    NativeSettingsOption(IdleShortcutFeedback.beep, "Beep", detail: "The system alert sound, and nothing on screen."),
                    NativeSettingsOption(IdleShortcutFeedback.nothing, "Nothing", detail: "No sound and nothing on screen."),
                ],
                selection: model.choice(IdleShortcutFeedback.key, IdleShortcutFeedback.note), minSegmentWidth: 64)
        }
        .nativeSettingsAnchor("shortcuts")
    }

    private func shortcutRow(_ action: RecorderShortcutAction) -> some View {
        let binding = model.shortcut(action)
        return NativeSettingsRow(action.title, detail: binding.enabled ? action.detail : "Off: the keys reach other apps. Recording a new shortcut turns it on.") {
            HStack(spacing: 10) {
                HotkeyRecorder(
                    chord: Binding(get: { binding.chord }, set: { chord in
                        model.setShortcut(action, RecorderShortcutBinding(chord: chord, enabled: true))
                    }),
                    defaultChord: action.defaultChord, identifier: "recorder.settings.shortcut.\(action.rawValue)",
                    onListening: { listening in model.listening(listening ? action : nil) })
                Toggle(action.title, isOn: Binding(get: { binding.enabled }, set: { on in
                    model.setShortcut(action, RecorderShortcutBinding(chord: binding.chord, enabled: on))
                }))
                .labelsHidden().toggleStyle(.switch).controlSize(.small)
                .instantTooltip(binding.enabled ? "Turn this shortcut off" : "Turn this shortcut on")
                .accessibilityIdentifier("recorder.settings.shortcut.\(action.rawValue).enabled")
            }
        }
    }

    private var menuBarCard: some View {
        NativeSettingsCard("Menu bar", subtitle: "The recorder's item in the menu bar, and where its messages go.") {
            NativeSettingsToggle("Show separate Recorder item",
                                 detail: "Keep Recorder running with its own menu bar item.",
                                 identifier: MenuBarSettings.recorderKey, isOn: model.bool(MenuBarSettings.recorderKey, true))
            Divider()
            NativeSettingsToggle("Quick actions in Recent",
                                 detail: "Each recent recording opens a menu: open, copy the movie or a GIF, show in Finder, rename, its meeting, Trash. Off: a click opens the editor.",
                                 identifier: "recorder.settings.recentActions", isOn: model.bool(RecorderMenu.recentActionsKey, true))
            Divider()
            NativeSettingsSegmented(
                "Recorder failures", detail: "A failure no editor window shows (a quick action, a recording that did not open or start), and the Rename prompt.",
                identifier: "recorder.settings.failureStyle",
                options: [
                    NativeSettingsOption(RecorderFailureStyle.notice, "Notice",
                                         detail: "A small window with the error, its log and buttons to try again or copy the context for an agent. Rename asks in a small panel. Neither brings the recorder's windows to the front."),
                    NativeSettingsOption(RecorderFailureStyle.alert, "Alert",
                                         detail: "A dialog that brings the recorder and its windows to the front and waits for you."),
                ],
                selection: model.choice(RecorderFailureStyle.key, RecorderFailureStyle.notice), minSegmentWidth: 72)
            failureNoticeRows
                .disabled(model.choice(RecorderFailureStyle.key, RecorderFailureStyle.notice).wrappedValue != .notice)
        }
        .nativeSettingsAnchor("menu-bar")
    }

    /// The notice's own choices; they do nothing while failures show as an alert, so they grey out then.
    @ViewBuilder
    private var failureNoticeRows: some View {
        Divider()
        NativeSettingsSegmented(
            "Notice details", detail: "Whether the notice opens with its log showing: each warning and every step, or the raw output.",
            identifier: "recorder.settings.failureDetails",
            options: [
                NativeSettingsOption(RecorderFailureDetails.open, "Open",
                                     detail: "The log shows under the error; drag the window's edge to make it larger."),
                NativeSettingsOption(RecorderFailureDetails.folded, "Folded",
                                     detail: "Only the error and its buttons; Show details opens the log."),
            ],
            selection: model.choice(RecorderFailureDetails.key, RecorderFailureDetails.open), minSegmentWidth: 64)
        Divider()
        NativeSettingsSegmented(
            "Notice place", detail: "Where the failure notice appears.",
            identifier: "recorder.settings.failurePlacement",
            options: [
                NativeSettingsOption(FailureNoticePlacement.belowAnchor, "Menu bar item",
                                     detail: "Under the recorder's menu bar item, or the top right corner while the item is hidden."),
                NativeSettingsOption(FailureNoticePlacement.topRight, "Top right",
                                     detail: "The top right corner, where macOS shows notifications."),
                NativeSettingsOption(FailureNoticePlacement.center, "Centre",
                                     detail: "The middle of the screen's upper part, where macOS shows an alert."),
            ],
            selection: model.choice(RecorderFailureStyle.placementKey, FailureNoticePlacement.belowAnchor), minSegmentWidth: 72)
        Divider()
        NativeSettingsSegmented(
            "Notice closes", detail: "Whether the notice goes away by itself. The pointer on it holds it open.",
            identifier: "recorder.settings.failureAutoClose",
            options: [
                NativeSettingsOption(RecorderFailureAutoClose.never, "Never",
                                     detail: "It stays until you close it (Escape, or its close button)."),
                NativeSettingsOption(RecorderFailureAutoClose.oneMinute, "After 1 min",
                                     detail: "It closes a minute after it appeared or after the pointer left it."),
                NativeSettingsOption(RecorderFailureAutoClose.fiveMinutes, "After 5 min",
                                     detail: "It closes five minutes after it appeared or after the pointer left it."),
            ],
            selection: model.choice(RecorderFailureAutoClose.key, RecorderFailureAutoClose.never), minSegmentWidth: 72)
    }

    private static func number(_ value: Double) -> String {
        value == value.rounded() ? String(Int(value)) : String(value)
    }
}

// MARK: - Editor

private struct RecorderEditorSettings: View {
    @ObservedObject var model: RecorderSettingsModel

    var body: some View {
        VStack(spacing: 18) {
            lookCard
            timelineCard
            outsideEditsCard
            tabsCard
            libraryCard
            Text("The editor's View menu and its tabs change the same settings. An open editor follows a change at once.")
                .font(.system(size: 11)).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var lookCard: some View {
        NativeSettingsCard("Look", subtitle: "A change applies the next time the recorder starts. The keys, the menus and the exported movies are the same in both.") {
            NativeSettingsSegmented(
                "Editor", detail: "Classic is the dark editor of before.", identifier: "recorder.settings.look",
                options: EditorLook.allCases.map { NativeSettingsOption($0, $0.title, detail: $0.detail) },
                selection: model.choice(EditorLook.key, EditorLook.cutout), minSegmentWidth: 80)
        }
    }

    private var timelineCard: some View {
        let snap = model.bool(EditorModel.snapKey, true)
        return NativeSettingsCard("Timeline", subtitle: "Dragging, keys and the lanes. The editor's View menu has the same switches.") {
            NativeSettingsToggle("Snap while dragging", detail: "Edges snap to the playhead and to other edges. Hold ⌘ while dragging to place an edge freely.",
                                 identifier: "recorder.settings.snap", isOn: snap)
            Divider()
            NativeSettingsToggle("Tap when snapping", detail: snap.wrappedValue ? "A trackpad tap when an edge snaps." : "Turn Snap while dragging on to use it.",
                                 identifier: "recorder.settings.snapHaptic", isOn: model.bool(EditorModel.snapHapticKey, true))
                .disabled(!snap.wrappedValue)
            Divider()
            NativeSettingsToggle("Single-key shortcuts", detail: "S, Z, T, A, B, C, I, O, J, K, L and Space without ⌘. Off: only the ⌘ keys work.",
                                 identifier: "recorder.settings.singleKeys", isOn: model.bool(EditorMenuTarget.singleKeysKey, true))
            Divider()
            NativeSettingsToggle("Click on the preview selects",
                                 detail: "A click on a text, picture or shape of the paused movie chooses it. Off: a click on the preview only plays or pauses.",
                                 identifier: "recorder.settings.previewClickSelects", isOn: model.bool(PreviewView.clickSelectsKey, true))
            Divider()
            NativeSettingsToggle("Ask what to do with a dragged range",
                                 detail: "A drag on the frames lane opens a popover (cut, speed, zoom, hide, text, export). Off: the drag marks the export part.",
                                 identifier: "recorder.settings.rangePopover", isOn: model.bool(EditorModel.rangePopoverKey, true))
            Divider()
            NativeSettingsToggle("Display switch lines through every lane",
                                 detail: "A recording of several displays: the lines where the movie changes display run through the clips, effects and sound too. Off: only through the display rows.",
                                 identifier: "recorder.settings.displaySwitchLines", isOn: model.bool(EditorModel.displaySwitchLinesKey, true))
            Divider()
            NativeSettingsSegmented(
                "Effect lanes before scrolling", detail: "Past this many effect lanes the lanes area scrolls, with a fade at the cut edge.",
                identifier: "recorder.settings.lanesShown",
                options: EditorModel.lanesShownChoices.map { NativeSettingsOption($0, $0 == 0 ? "All" : "\($0)") },
                selection: model.int(EditorModel.lanesShownKey, 4, allowed: EditorModel.lanesShownChoices), minSegmentWidth: 44)
        }
    }

    private var outsideEditsCard: some View {
        let banner = model.bool(EditorModel.agentEditBannerKey, true)
        return NativeSettingsCard("Edits from outside the window", subtitle: "What an open editor does when the CLI, an agent or another window changes the edit.") {
            NativeSettingsToggle("Show a banner of what changed", detail: "The time, who wrote it, and one line per change, on the preview.",
                                 identifier: "recorder.settings.agentBanner", isOn: banner)
            Divider()
            NativeSettingsSegmented(
                "Keep the banner", detail: banner.wrappedValue ? "Seconds the banner stays." : "Turn the banner on to use it.",
                identifier: "recorder.settings.agentSeconds",
                options: EditorModel.agentEditSecondsChoices.map { NativeSettingsOption($0, "\(Int($0)) s") },
                selection: model.double(EditorModel.agentEditSecondsKey, 6, allowed: EditorModel.agentEditSecondsChoices),
                minSegmentWidth: 48)
                .disabled(!banner.wrappedValue)
            Divider()
            NativeSettingsToggle("Flash the changed items", detail: "The timeline segments it touched; the preview for the frame, cursor, captions or clicks.",
                                 identifier: "recorder.settings.agentFlash", isOn: model.bool(EditorModel.agentEditFlashKey, true))
            Divider()
            NativeSettingsToggle("Move the playhead to the change", detail: "Not while the movie plays.",
                                 identifier: "recorder.settings.agentSeek", isOn: model.bool(EditorModel.agentEditSeekKey, true))
        }
    }

    private var tabsCard: some View {
        NativeSettingsCard("Clip, captions and export", subtitle: "Choices the editor's tabs keep for the next time.") {
            NativeSettingsRow("Still parts longer than",
                              detail: "The Clip tab's Cut Still Parts takes stretches where nothing moves and nothing is heard for this long.") {
                IdleSecondsField(seconds: model.double(EditorModel.idleMinKey, 2), identifier: "recorder.settings.idleMin")
            }
            Divider()
            NativeSettingsSegmented(
                "Then", detail: "Cut them, or play them that much faster so the viewer sees time pass.",
                identifier: "recorder.settings.idleSpeed",
                options: [NativeSettingsOption(0, "Cut"), NativeSettingsOption(4, "4×"), NativeSettingsOption(8, "8×"),
                          NativeSettingsOption(16, "16×")],
                selection: model.int(EditorModel.idleSpeedKey, 0), minSegmentWidth: 48)
            Divider()
            NativeSettingsSegmented(
                "Cut Fillers takes", detail: "The Captions tab's Cut Fillers. Words such as \"like\" are also real words, so they are not cut by default.",
                identifier: "recorder.settings.fillerLevel",
                options: FillerLevel.allCases.map { NativeSettingsOption($0, $0.title) },
                selection: model.choice(EditorModel.fillerLevelKey, FillerLevel.sounds), minSegmentWidth: 72)
            Divider()
            NativeSettingsToggle("Join narrow captions on the timeline", detail: "Captions too short to read stand as one block with their words; a click still chooses one. New timeline only.",
                                 identifier: "recorder.settings.joinCaptions", isOn: model.bool(CaptionBlocks.joinKey, true))
            Divider()
            NativeSettingsToggle("Show the export in Finder", detail: "Finder comes to the front with the new file selected.",
                                 identifier: "recorder.settings.revealAfterExport", isOn: model.bool(EditorModel.revealAfterExportKey, true))
            Divider()
            NativeSettingsToggle("Copy the export to the clipboard", detail: "The file, ready to paste into a chat or a mail.",
                                 identifier: "recorder.settings.copyAfterExport", isOn: model.bool(EditorModel.copyAfterExportKey, false))
        }
    }

    private var libraryCard: some View {
        NativeSettingsCard("Recordings library") {
            NativeSettingsToggle("Scrub cards on hover", detail: "Moving the pointer across a card plays through the recording.",
                                 identifier: "recorder.settings.hoverScrub", isOn: model.bool(LibraryModel.hoverScrubKey, true))
        }
    }
}
