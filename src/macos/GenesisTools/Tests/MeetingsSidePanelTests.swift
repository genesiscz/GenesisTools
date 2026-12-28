import AppKit
import Foundation
import GenesisKit
import SwiftUI
import XCTest
@testable import GenesisToolsMeetings

/// The settings side panel's sections (F8; R8, R26, G52 to G55) and the engine's version 5 rows (decisions 8 and 9).
/// Snapshots: `MEETINGS_UI_SNAPSHOTS=<folder>` (or `MEETINGS_PEOPLE_SHOTS`) renders the panel there at inspector widths,
/// light and dark, and the Settings page's Clip and Tone card.
@MainActor
final class MeetingsSidePanelTests: XCTestCase {
    private func defaults() throws -> (UserDefaults, String) {
        let suite = "meetings.sidepanel.tests.\(UUID().uuidString)"
        return (try XCTUnwrap(UserDefaults(suiteName: suite)), suite)
    }

    func testEveryWindowSettingHasARowInItsSection() throws {
        let (defaults, suite) = try defaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let sections = SidePanelCatalog.windowSections(defaults)
        XCTAssertEqual(sections.map(\.id), ["playback", "rows", "notices", "panes", "transcript", "people"])
        let keys = Set(sections.flatMap(\.windowKeys))
        for key in ["meetings.rows.typedAnswer", "meetings.rows.returnKey", "meetings.rows.choiceKeys", "meetings.rows.decided",
                    "meetings.rows.order", "meetings.rows.lowPriority", "meetings.rows.askReach", "meetings.rows.autoplayNext",
                    "meetings.rows.autoplayDelaySec", "meetings.notices.seconds", "meetings.notices.plainSeconds",
                    "meetings.notices.place", "meetings.notices.maxVisible", "meetings.playback.view", "meetings.playback.speed",
                    "meetings.playback.repeat", "meetings.playback.afterClip", "meetings.playback.moreSec",
                    "meetings.playback.contextSec", "meetings.playback.rewindSec", "meetings.playback.stack.clickInQuestion",
                    "meetings.playback.stack.onTopEnd", "meetings.playback.stack.depth", "meetings.timeline.shown",
                    "meetings.timeline.hoverDelayMs", "meetings.timeline.pinLanes", "meetings.timeline.waveform",
                    "meetings.transcript.followPlayback", "meetings.screen.besidePlayback",
                    "meetings.items.transcriptPane", "meetings.people.renameBlur", "meetings.people.offerNew"] {
            XCTAssertTrue(keys.contains(key), "the panel has a row for \(key)")
        }
        XCTAssertTrue(sections.allSatisfy(\.isDefault), "fresh defaults: every section is at its defaults")
        XCTAssertEqual(sections.first { $0.id == "notices" }?.settingsAnchor, MeetingsSettingsPages.noticesAnchor)
    }

    func testNoticeInteractionChoicesPersistAndReachTheExistingStack() throws {
        let (defaults, suite) = try defaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = MeetingsPreferences.makeNoticeStack(defaults: defaults)
        XCTAssertEqual(model.interactionPolicy, NoticeStackInteractionPolicy(pauseWhenInactive: true, passScrollWhenFits: true))
        let rows = try XCTUnwrap(SidePanelCatalog.windowSections(defaults).first { $0.id == "notices" }).rows
        for key in [MeetingsPreferences.Notices.pauseWhenInactive.key, MeetingsPreferences.Notices.passScrollWhenFits.key] {
            let row = try XCTUnwrap(rows.first { $0.id == key })
            XCTAssertEqual(row.value, .flag(true))
            SidePanelCatalog.write(.flag(false), key: key, to: defaults)
        }
        let reopened = try XCTUnwrap(UserDefaults(suiteName: suite))
        XCTAssertFalse(MeetingsPreferences.Notices.pauseWhenInactive.value(reopened))
        XCTAssertFalse(MeetingsPreferences.Notices.passScrollWhenFits.value(reopened))
        XCTAssertEqual(model.interactionPolicy, NoticeStackInteractionPolicy())
    }

    func testAChangedValueShowsAndTheSectionCanReset() throws {
        let (defaults, suite) = try defaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set("confirm", forKey: "meetings.rows.returnKey")
        defaults.set(1.5, forKey: "meetings.playback.speed")
        let sections = SidePanelCatalog.windowSections(defaults)
        let rows = try XCTUnwrap(sections.first { $0.id == "rows" })
        let returnKey = try XCTUnwrap(rows.rows.first { $0.id == "meetings.rows.returnKey" })
        XCTAssertEqual(returnKey.value, .text("confirm"))
        XCTAssertEqual(returnKey.valueTitle, "Confirm")
        XCTAssertFalse(rows.isDefault)
        let speed = try XCTUnwrap(sections.first { $0.id == "playback" }?.rows.first { $0.id == "meetings.playback.speed" })
        XCTAssertEqual(speed.valueTitle, "1.5×")
        XCTAssertEqual(sections.first { $0.id == "panes" }?.isDefault, true)
    }

    func testPlaybackMotionIsOptionalAndPersists() throws {
        let (defaults, suite) = try defaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let key = "meetings.playback.animateActivity"
        let row = try XCTUnwrap(SidePanelCatalog.windowSections(defaults).flatMap(\.rows).first { $0.id == key })
        XCTAssertEqual(row.value, .flag(true))
        SidePanelCatalog.write(.flag(false), key: key, to: defaults)
        let reopened = try XCTUnwrap(UserDefaults(suiteName: suite))
        let saved = try XCTUnwrap(SidePanelCatalog.windowSections(reopened).flatMap(\.rows).first { $0.id == key })
        XCTAssertEqual(saved.value, .flag(false))
    }

    /// The Screen tab's "Only frames with new text" is a window setting: the reader's pick outlives the tab.
    func testTheScreenTabsQuietFrameFilterIsAPersistedSetting() throws {
        let (defaults, suite) = try defaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let key = MeetingsPreferences.Screen.onlyNewText.key
        let row = try XCTUnwrap(SidePanelCatalog.windowSections(defaults).first { $0.id == "panes" }?.rows.first { $0.id == key })
        XCTAssertEqual(row.value, .flag(true), "the default hides the quiet frames")
        SidePanelCatalog.write(.flag(false), key: key, to: defaults)
        let reopened = try XCTUnwrap(UserDefaults(suiteName: suite))
        XCTAssertFalse(MeetingsPreferences.Screen.onlyNewText.value(reopened))
    }

    func testPausedSeekResumePolicyHasBothChoicesAndPersists() throws {
        let (defaults, suite) = try defaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let key = MeetingsPreferences.Playback.resumeAfterSeek.key
        let rows = SidePanelCatalog.windowSections(defaults).flatMap(\.rows)
        let row = try XCTUnwrap(rows.first { $0.id == key })
        XCTAssertEqual(row.value, .text("selectedTime"))
        XCTAssertEqual(row.choices.map(\.value), [.text("selectedTime"), .text("rewind")])
        SidePanelCatalog.write(.text("rewind"), key: key, to: defaults)
        let reopened = try XCTUnwrap(UserDefaults(suiteName: suite))
        XCTAssertEqual(MeetingsPreferences.Playback.resumeAfterSeek.value(reopened), .rewind)
    }

    func testMissingTonePolicyHasBothChoicesAndKeepsStrictSelection() throws {
        let key = "global.playback.listen.tone.onMissing"
        let (_, fresh) = engine([:])
        let row = try XCTUnwrap(fresh[key])
        XCTAssertEqual(row.value, .text("beep"))
        XCTAssertEqual(row.choices.map(\.value), [.text("beep"), .text("error")])
        let (_, strict) = engine(["tone": .object(["onMissing": .string("error")])])
        XCTAssertEqual(strict[key]?.value, .text("error"))
    }

    func testTheWordsMatchTheSettingsPage() {
        XCTAssertEqual(SidePanelWords.choice("always", key: MeetingsPreferences.typedAnswerKey), "On every question")
        XCTAssertEqual(SidePanelWords.choice("always", key: "meetings.rows.askReach"), "Always")
        XCTAssertEqual(SidePanelWords.choice("moment", key: "meetings.playback.view"), "Its Moment")
        XCTAssertEqual(SidePanelWords.number(300, key: "meetings.timeline.hoverDelayMs"), "300 ms")
        XCTAssertEqual(SidePanelWords.number(30, key: "meetings.notices.seconds"), "30 s")
        XCTAssertEqual(SidePanelWords.number(0.5, key: "meetings.playback.rewindSec"), "0.5 s")
        XCTAssertEqual(SidePanelWords.number(3, key: "meetings.notices.maxVisible"), "3")
    }

    /// `tone.presets` as the service answers it on a Mac without the Tink sound.
    private static let presets: [MeetingsAPI.TonePresets.Preset] = [
        .init(name: "beep", label: "Beep", kind: "sine", volume: 0.6, hz: 880, sec: 0.15, file: nil, available: true),
        .init(name: "soft", label: "Soft", kind: "sine", volume: 0.35, hz: 523, sec: 0.3, file: nil, available: true),
        .init(name: "click", label: "Click", kind: "sine", volume: 0.7, hz: 2000, sec: 0.03, file: nil, available: true),
        .init(name: "glass", label: "Glass", kind: "file", volume: 0.6, hz: nil, sec: nil, file: "/System/Library/Sounds/Glass.aiff", available: true),
        .init(name: "tink", label: "Tink", kind: "file", volume: 0.6, hz: nil, sec: nil, file: "/System/Library/Sounds/Tink.aiff", available: false),
    ]

    /// The engine section of `listen`, with the presets above unless `presets` says otherwise; `files` exist.
    private func engine(_ listen: [String: JSONValue], presets: TonePresetList? = nil,
                        files: Set<String> = []) -> (SidePanelSection, [String: SidePanelRow]) {
        // Its own threshold: the shared one is loaded by any test that renders the transcript pane, which would add
        // the threshold row to this section.
        let section = SidePanelCatalog.engineSection(listen: .object(listen), presets: presets ?? .loaded(Self.presets),
                                                     fileExists: { files.contains($0) },
                                                     threshold: MeetingsApplyThreshold(defaults: UserDefaults(suiteName: "test.threshold.\(UUID().uuidString)")!, migrates: false))
        return (section, Dictionary(uniqueKeysWithValues: section.rows.map { ($0.id, $0) }))
    }

    private static let soundPath = "global.playback.listen.tone.sound"
    private static let volumePath = "global.playback.listen.tone.sound.volume"

    /// Decision 9 (config version 5): two pads, before and after the asked spot, choices 1 to 10 s, no default. An unset
    /// side follows the other one, as the engine reads it; a write goes to its own key and never to padSec.
    func testThePadIsTwoRowsBeforeAndAfterTheAskedSpot() throws {
        let (fresh, freshRows) = engine([:])
        let before = try XCTUnwrap(freshRows["global.playback.listen.padBeforeSec"])
        let after = try XCTUnwrap(freshRows["global.playback.listen.padAfterSec"])
        XCTAssertEqual(Array(fresh.rows.prefix(2)).map(\.title), ["Before the asked spot", "After it"])
        XCTAssertEqual(before.choices.map(\.title), ["Not set", "1 s", "2 s", "3 s", "5 s", "10 s"])
        XCTAssertEqual(before.value, .text(""), "no default: the first listen asks")
        XCTAssertEqual(after.valueTitle, "Not set")
        XCTAssertTrue(before.isDefault && after.isDefault)

        let (_, rows) = engine(["padBeforeSec": .number(3)])
        let setBefore = try XCTUnwrap(rows["global.playback.listen.padBeforeSec"])
        let sameAfter = try XCTUnwrap(rows["global.playback.listen.padAfterSec"])
        XCTAssertEqual(setBefore.valueTitle, "3 s")
        XCTAssertEqual(sameAfter.valueTitle, "Same as before", "one side set stands for both")
        XCTAssertEqual(SidePanelCatalog.enginePick(.number(5), for: sameAfter), .set(.number(5)))
        XCTAssertEqual(SidePanelCatalog.enginePick(.text(""), for: setBefore), .unset)
        XCTAssertEqual(SidePanelCatalog.enginePick(.number(3), for: setBefore), .nothing, "the value it shows writes nothing")

        let (_, odd) = engine(["padBeforeSec": .number(4), "padAfterSec": .number(1)])
        XCTAssertEqual(odd["global.playback.listen.padBeforeSec"]?.choices.map(\.title), ["Same as after", "1 s", "2 s", "3 s", "4 s", "5 s", "10 s"])
        XCTAssertFalse(fresh.enginePaths.contains { $0.hasSuffix(".padSec") }, "version 5 refuses padSec")
    }

    /// Decision 8: the sound menu lists `tone.presets`, greys a sound this Mac lacks, and writes a whole `{ preset }`.
    func testTheSoundRowListsTheNamedTonesAndWritesAPreset() throws {
        let (section, rows) = engine(["tone": .object(["enabled": .bool(false), "leadSec": .number(0.6),
                                                       "sound": .object(["hz": .number(523), "sec": .number(0.3), "volume": .number(0.35)])])])
        XCTAssertEqual(section.footnote, "Applies from the next clip. The clip that plays keeps its sound.")
        XCTAssertEqual(section.enginePaths, ["global.playback.listen.padBeforeSec", "global.playback.listen.padAfterSec",
                                             "global.playback.listen.tone.enabled", "global.playback.listen.tone.leadSec",
                                             Self.soundPath, "global.playback.listen.tone.onMissing", "global.playback.listen.longestClipSec"],
                       "the volume goes with the sound: one unset, no second write")
        let sound = try XCTUnwrap(rows[Self.soundPath])
        XCTAssertEqual(sound.value, .text("soft"), "a stored sine with Soft's pitch and length is Soft")
        XCTAssertEqual(sound.choices.map(\.title), ["Beep", "Soft", "Click", "Glass", "Tink", "Sound file…"])
        XCTAssertEqual(sound.choices.filter { !$0.available }.map(\.title), ["Tink"])
        XCTAssertEqual(sound.choices.last?.startsGroup, true)
        XCTAssertEqual(sound.tone, .sine(hz: 523, sec: 0.3, volume: 0.35), "Play plays the saved sound")
        XCTAssertNil(sound.problem)
        XCTAssertEqual(rows["global.playback.listen.tone.enabled"]?.value, .flag(false))
        XCTAssertFalse(section.isEnabled(sound), "off while Tone is off")
        XCTAssertEqual(SidePanelCatalog.enginePick(.text("click"), for: sound), .set(.object(["preset": .string("click")])))
        XCTAssertEqual(SidePanelCatalog.enginePick(.text("soft"), for: sound), .nothing)
        XCTAssertEqual(SidePanelCatalog.enginePick(SidePanelCatalog.chooseFileValue, for: sound), .chooseFile)
        XCTAssertFalse(section.isDefault)

        let (fresh, freshRows) = engine([:])
        XCTAssertEqual(freshRows[Self.soundPath]?.value, .text("beep"))
        XCTAssertEqual(freshRows[Self.volumePath]?.value, .number(0.6))
        XCTAssertTrue(fresh.isDefault)

        let (_, custom) = engine(["tone": .object(["sound": .object(["hz": .number(440)])])])
        XCTAssertEqual(custom[Self.soundPath]?.valueTitle, "Custom (440 Hz)")
        XCTAssertEqual(custom[Self.soundPath]?.choices.map(\.title).suffix(2), ["Custom (440 Hz)", "Sound file…"])
        XCTAssertEqual(SidePanelCatalog.enginePick(SidePanelCatalog.customValue, for: try XCTUnwrap(custom[Self.soundPath])), .nothing)
    }

    /// Need 2: a preset or a file reads as itself, not as Beep's values; before the presets answer, the default still
    /// reads as Beep and a stored preset by its name.
    func testASavedPresetOrFileReadsAsItself() throws {
        let (_, preset) = engine(["tone": .object(["sound": .object(["preset": .string("glass")])])])
        let glass = try XCTUnwrap(preset[Self.soundPath])
        XCTAssertEqual(glass.valueTitle, "Glass")
        XCTAssertEqual(glass.tone, .preset("glass", volume: nil))
        XCTAssertEqual(preset[Self.volumePath]?.value, .number(0.6), "a preset without a volume plays at its own")

        let (_, missing) = engine(["tone": .object(["sound": .object(["preset": .string("tink")])])])
        XCTAssertEqual(missing[Self.soundPath]?.problem, "Tink is not on this Mac, so clips do not play. Pick another sound.")

        let (_, waiting) = engine(["tone": .object(["sound": .object(["preset": .string("soft")])])], presets: .loading)
        XCTAssertEqual(waiting[Self.soundPath]?.valueTitle, "Soft")
        XCTAssertEqual(waiting[Self.soundPath]?.choices.map(\.title), ["Soft", "Sound file…"])
        let (_, fresh) = engine([:], presets: .unavailable("the service did not answer"))
        XCTAssertEqual(fresh[Self.soundPath]?.valueTitle, "Beep")
        XCTAssertEqual(fresh[Self.soundPath]?.detail.hasSuffix("The named sounds did not load: the service did not answer."), true)
    }

    /// Need 3: "Sound file…" writes `{ file }` with the absolute path the panel picked; a cancel writes nothing. A saved
    /// file shows its name, its path as the tooltip, and a sentence when it is gone.
    func testASoundFileIsPickedShownAndNamedWhenItIsGone() async throws {
        let path = "/Users/alice/Sounds/chime.m4a"
        let (_, present) = engine(["tone": .object(["sound": .object(["file": .string(path), "volume": .number(0.6)])])], files: [path])
        let file = try XCTUnwrap(present[Self.soundPath])
        XCTAssertEqual(file.value, .file(path))
        XCTAssertEqual(file.valueTitle, "chime.m4a")
        XCTAssertEqual(file.valueHelp, path)
        XCTAssertNil(file.problem)
        XCTAssertEqual(file.choices.suffix(2).map(\.title), ["chime.m4a", "Sound file…"])
        XCTAssertEqual(file.choices.suffix(2).first?.startsGroup, true)

        let (_, gone) = engine(["tone": .object(["sound": .object(["file": .string(path), "volume": .number(0.6)])])])
        XCTAssertEqual(gone[Self.soundPath]?.problem, "chime.m4a is not there, so clips do not play. Pick another sound.")

        var written: [JSONValue?] = []
        var askedNear: [String?] = []
        let picked = expectation(description: "a file was picked")
        SidePanelCatalog.applyEngine(SidePanelCatalog.chooseFileValue, for: file, chooseFile: { near in
            askedNear.append(near)
            return "/Users/alice/Sounds/bell.wav"
        }, write: { written.append($0); picked.fulfill() })
        await fulfillment(of: [picked], timeout: 2)
        XCTAssertEqual(written, [.object(["file": .string("/Users/alice/Sounds/bell.wav")])])
        XCTAssertEqual(askedNear, [path], "the panel opens in the saved file's folder")

        let cancelled = expectation(description: "the panel was cancelled")
        SidePanelCatalog.applyEngine(SidePanelCatalog.chooseFileValue, for: file, chooseFile: { _ in
            cancelled.fulfill()
            return nil
        }, write: { written.append($0) })
        await fulfillment(of: [cancelled], timeout: 2)
        await Task.yield()
        XCTAssertEqual(written.count, 1, "a cancel writes nothing")
    }

    /// Need 4: the volume row is a 0 to 1 slider at `tone.sound.volume`; its default is the sound's own volume.
    func testTheVolumeSliderWritesTheSoundsVolume() throws {
        let (_, rows) = engine(["tone": .object(["sound": .object(["preset": .string("soft"), "volume": .number(0.2)])])])
        let volume = try XCTUnwrap(rows[Self.volumePath])
        XCTAssertEqual(volume.slider, SidePanelRow.Slider(range: 0...1, step: 0.05))
        XCTAssertEqual(volume.value, .number(0.2))
        XCTAssertEqual(volume.defaultValue, .number(0.35), "Soft's own volume")
        XCTAssertFalse(volume.isDefault)
        XCTAssertEqual(SidePanelCatalog.enginePick(.number(0.45), for: volume), .set(.number(0.45)))
        XCTAssertEqual(SidePanelWords.percent(0.45), "45 %")
        XCTAssertEqual(SidePanelWords.fileName("/Users/alice/Sounds/a-long-chime-name.m4a"), "a-long…ame.m4a")
        XCTAssertEqual(SidePanelWords.fileName("/Users/alice/Sounds/chime.m4a"), "chime.m4a")
        let (_, own) = engine(["tone": .object(["sound": .object(["preset": .string("click")])])])
        XCTAssertEqual(own[Self.volumePath]?.value, .number(0.7))
        XCTAssertEqual(own[Self.volumePath]?.isDefault, true)
    }

    /// An earlier write that lands, or its 5 s timer, never clears a newer draft: the release of a second drag still
    /// finds the draft and writes it.
    func testAnEarlierVolumeWriteKeepsANewerDraft() {
        XCTAssertEqual(SidePanelSlider.draft(0.6, afterSaved: 0.4, editing: true), 0.6, "the knob moves again: the 0.4 write lands")
        XCTAssertEqual(SidePanelSlider.draft(0.6, afterSaved: 0.4, editing: false), 0.6, "released at 0.6 before 0.4 landed")
        XCTAssertNil(SidePanelSlider.draft(0.6, afterSaved: 0.6, editing: false), "the draft's own value is saved")
        XCTAssertEqual(SidePanelSlider.draft(0.6, afterSaved: 0.6, editing: true), 0.6, "a drag keeps its draft")
        XCTAssertEqual(SidePanelSlider.draft(0.6, afterTimeoutOf: 0.4, editing: false), 0.6, "the 0.4 write's timer")
        XCTAssertEqual(SidePanelSlider.draft(0.4, afterTimeoutOf: 0.4, editing: true), 0.4, "a drag holds on")
        XCTAssertNil(SidePanelSlider.draft(0.4, afterTimeoutOf: 0.4, editing: false), "a write that did not land gives up")
    }

    /// F8: a window row writes the type its reader reads, so `integer(forKey:)` and the typed accessors see it.
    func testAWindowRowWritesTheTypeItsReaderReads() throws {
        let (defaults, suite) = try defaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        SidePanelCatalog.write(.number(5), key: MeetingsPreferences.Notices.maxVisible.key, to: defaults)
        XCTAssertTrue(defaults.object(forKey: MeetingsPreferences.Notices.maxVisible.key) is Int)
        XCTAssertEqual(MeetingsPreferences.Notices.maxVisible.value(defaults), 5)
        SidePanelCatalog.write(.number(1.25), key: MeetingsPreferences.Playback.speed.key, to: defaults)
        XCTAssertEqual(MeetingsPreferences.Playback.speed.value(defaults), 1.25)
        SidePanelCatalog.write(.text("top"), key: MeetingsPreferences.noticePlaceKey, to: defaults)
        XCTAssertEqual(MeetingsPreferences.noticePlace(defaults), .top)
        SidePanelCatalog.write(.flag(false), key: MeetingsPreferences.Panes.timelineShown.key, to: defaults)
        XCTAssertFalse(MeetingsPreferences.Panes.timelineShown.value(defaults))
        SidePanelCatalog.write(.text("commit"), key: MeetingsPreferences.People.renameBlur.key, to: defaults)
        XCTAssertEqual(MeetingsPreferences.People.renameBlur.value(defaults), .commit)
        XCTAssertEqual(SidePanelCatalog.segments("global.playback.listen.tone.sound"), ["global", "playback", "listen", "tone", "sound"])
    }

    /// F8, G55, a-review-fix-swift open question 4: the panel's open state and folds are remembered (not settings), and
    /// the notice placement is an observed value the panel changes at once.
    func testThePanelStateIsRememberedAndTheNoticePlaceIsObserved() throws {
        let (defaults, suite) = try defaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = MeetingsWindowModel(defaults: defaults, loadDetail: { _ in })
        XCTAssertFalse(model.sidePanelOpen)
        model.sidePanelOpen = true
        model.sidePanelFolded = ["panes"]
        let again = MeetingsWindowModel(defaults: defaults, loadDetail: { _ in })
        XCTAssertTrue(again.sidePanelOpen, "the next window opens with the panel")
        XCTAssertEqual(again.sidePanelFolded, ["panes"])
        XCTAssertEqual(again.noticePlace, .bottom)
        SidePanelCatalog.write(.text("top"), key: MeetingsPreferences.noticePlaceKey, to: defaults)
        again.windowSettingsChanged()
        XCTAssertEqual(again.noticePlace, .top, "the panel's change moves the stack without a relaunch")
        again.remembersPanel = false
        again.sidePanelOpen = false
        XCTAssertTrue(defaults.bool(forKey: MeetingsWindowModel.sidePanelOpenKey), "a snapshot run keeps the saved state")
    }

    /// G53: at the 900 pt minimum the three columns left the meeting about 120 pt beside the panel, so the list steps
    /// aside while the panel is open in a window narrower than sidebar, list, meeting and panel.
    func testTheListStepsAsideForThePanelInANarrowWindow() {
        XCTAssertTrue(MeetingsRootView.panelHidesList(width: 900, panelOpen: true))
        XCTAssertTrue(MeetingsRootView.panelHidesList(width: 1319, panelOpen: true))
        XCTAssertFalse(MeetingsRootView.panelHidesList(width: 1320, panelOpen: true))
        XCTAssertFalse(MeetingsRootView.panelHidesList(width: 900, panelOpen: false))
        XCTAssertFalse(MeetingsRootView.panelHidesList(width: 0, panelOpen: true), "before the first layout: three columns")
        // w_21k9ux1b: below 1150 pt the sidebar steps aside in the same three columns, so the toolbar's sidebar button
        // toggles the sidebar, not the meeting list; the places are a menu above the list while it is hidden.
        XCTAssertTrue(MeetingsRootView.sidebarHides(width: 1149))
        XCTAssertFalse(MeetingsRootView.sidebarHides(width: 1150))
        XCTAssertEqual(MeetingsRootView.columns(sidebarHides: true), .doubleColumn)
        XCTAssertEqual(MeetingsRootView.columns(sidebarHides: false), .all)
        XCTAssertTrue(MeetingsRootView.listShowsPlaces(.doubleColumn))
        XCTAssertFalse(MeetingsRootView.listShowsPlaces(.all), "the sidebar shows the places itself")
    }

    /// F8: a config write names the value it replaces, the same on the service and the command (decision 13).
    func testAnEngineWriteNamesTheValueItReplaces() {
        let raw = JSONValue.object(["global": .object(["playback": .object(["listen": .object(["padBeforeSec": .number(3)])])])])
        let path = ["global", "playback", "listen", "padBeforeSec"]
        let set = MeetingsConfigWrite.set(path, .number(5), readFrom: raw)
        XCTAssertEqual(set, .set(path: path, value: .number(5), expect: .number(3)))
        XCTAssertEqual(set.args, ["config", "set", #"["global","playback","listen","padBeforeSec"]"#, "5", "--expect", "3"])
        XCTAssertEqual(set.pathArgument, #"["global","playback","listen","padBeforeSec"]"#, "the service reads the same JSON path")
        let unset = MeetingsConfigWrite.unset(["global", "playback", "listen", "longestClipSec"], readFrom: raw)
        XCTAssertEqual(unset.args, ["config", "unset", #"["global","playback","listen","longestClipSec"]"#, "--expect", "null"])
    }

    /// D1: how a play link reaches the window is a setting, opening the window and keeping the keyboard by default.
    func testThePlayLinkRowsDefaultToOpenAndKeepAndWriteTheirPaths() throws {
        let empty = SidePanelCatalog.windowPlaySection(.null)
        XCTAssertEqual(empty.rows.map(\.id), ["global.playback.window.mode", "global.playback.window.focus"])
        XCTAssertEqual(empty.rows.map(\.value), [.text("open"), .text("keep")])
        XCTAssertTrue(empty.isDefault)
        let saved = SidePanelCatalog.windowPlaySection(.object(["mode": .string("running"), "focus": .string("take")]))
        XCTAssertEqual(saved.rows.map(\.valueTitle), ["Play in the terminal", "Moves to Meetings"])
        XCTAssertFalse(saved.isDefault)
        XCTAssertEqual(try SidePanelCatalog.enginePick(.text("running"), for: empty.rows.required(0)), .set(.string("running")))
        XCTAssertEqual(saved.enginePaths, ["global.playback.window.mode", "global.playback.window.focus"])
    }

    func testTheEngineDefaultIsTheBeepSine() throws {
        XCTAssertEqual(MeetingsAPI.ToneSoundSetting.engineDefault, .sine(hz: 880, sec: 0.15, volume: 0.6), "DEFAULT_TONE_SOUND in config.ts")
        XCTAssertEqual(SidePanelCatalog.toneSetting(.null), .engineDefault)
        XCTAssertEqual(SidePanelCatalog.toneSetting(.object([:])), .engineDefault, "a stored {} reads as the default sine")
        XCTAssertNil(SidePanelCatalog.namedSine(.sine(hz: 881.5, sec: 0.15, volume: 0.6), in: Self.presets))
        XCTAssertEqual(SidePanelCatalog.namedSine(.sine(hz: 880, sec: 0.15, volume: 0.2), in: Self.presets)?.name, "beep",
                       "the volume is its own row")
    }

    func testSnapshotsOfThePanel() throws {
        let environment = ProcessInfo.processInfo.environment
        guard let folder = environment["MEETINGS_UI_SNAPSHOTS"] ?? environment["MEETINGS_PEOPLE_SHOTS"] else { return }
        let (defaults, suite) = try defaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set("confirm", forKey: "meetings.rows.returnKey")
        let presets = TonePresetList.loaded(Self.presets)
        let states: [(String, JSONValue)] = [
            ("preset", .object(["padBeforeSec": .number(3), "tone": .object(["leadSec": .number(0.4),
                                                                              "sound": .object(["preset": .string("soft"), "volume": .number(0.5)])])])),
            ("gone-file", .object(["padBeforeSec": .number(2), "padAfterSec": .number(5),
                                   "tone": .object(["sound": .object(["file": .string("/Users/alice/Sounds/a-long-chime-name.m4a"),
                                                                       "volume": .number(0.6)])])])),
        ]
        for (name, listen) in states {
            let engine = SidePanelCatalog.engineSection(listen: listen, presets: presets, fileExists: { _ in false })
            let sections = [engine] + SidePanelCatalog.windowSections(defaults)
            for dark in [false, true] {
                for width in [280.0, 340.0] {
                    try PeopleSnapshot.render(
                        SidePanelSections(sections: sections, change: { _, _ in }, reset: { _ in }, playTone: { _ in },
                                          openSettings: { _ in }, folded: ["playback", "rows", "notices", "panes", "transcript", "people"],
                                          setFolded: { _, _ in })
                            .frame(height: 760),
                        width: width, dark: dark, to: "\(folder)/side-panel-\(name)-\(Int(width))-\(dark ? "dark" : "light").png")
                }
            }
            // The Settings window is dark; a glass card is invisible to this capture, so the card takes a solid theme.
            try PeopleSnapshot.render(
                MeetingsCatalogCard(section: engine, change: { _, _ in }, reset: { _ in }, playTone: { _ in })
                    .padding(20)
                    .environment(\.nativeSettingsTheme, .graphite),
                width: 680, dark: true, to: "\(folder)/settings-card-\(name)-dark.png")
        }
    }
}

// MARK: The config keys of the settings pages

extension MeetingsSidePanelTests {
    private func raw(_ json: String) throws -> JSONValue { try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8)) }

    private func catalog(_ raw: JSONValue) -> [SidePanelSection] {
        [MeetingsConfigCatalog.files(raw), MeetingsConfigCatalog.callWindow(raw), MeetingsConfigCatalog.neverCapture(raw),
         MeetingsConfigCatalog.language(raw, known: ["cs", "en"]), MeetingsConfigCatalog.labelers(raw),
         MeetingsConfigCatalog.learning(raw), MeetingsConfigCatalog.wordSuggestions(raw), MeetingsConfigCatalog.listening(raw)]
    }

    /// The schema's defaults, read from the file that owns them: a card at its defaults equals what the engine does.
    func testTheConfigCardsShowTheSchemasDefaults() throws {
        let empty = try raw("{}")
        XCTAssertTrue(catalog(empty).allSatisfy(\.isDefault))
        let rows = catalog(empty).flatMap(\.rows)
        XCTAssertEqual(Set(rows.map(\.id)).count, rows.count, "a key has one row")
        let source = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("utils/meetings/config.ts"), encoding: .utf8)
        for row in rows {
            guard case .engine(let path) = row.store else { return XCTFail("\(row.title) is no config key") }
            let key = try XCTUnwrap(path.split(separator: ".").last)
            XCTAssertTrue(source.contains("\(key):"), "config.ts has no key \(path)")
        }
    }

    func testAConfigCardReadsWhatTheFileHoldsAndSurvivesWrongValues() throws {
        let saved = try raw(#"""
        {"global":{"capture":{"pieceSec":90,"frameCompression":{"enabled":false},
          "recorders":{"native":{"audio":{"sources":["system"]},"neverCapture":{"action":"quit","relaunch":false,"quitApps":["com.example.dimmer"]}}}}}}
        """#)
        let files = MeetingsConfigCatalog.files(saved).rows
        XCTAssertEqual(files.map(\.value), [.text("system"), .number(90), .flag(false), .number(400), .number(60)])
        XCTAssertEqual(files.map { $0.requires?.words }, [nil, nil, nil, "Off while the pictures keep their size.",
                                                          "Off while the pictures keep their size."])
        XCTAssertEqual(MeetingsConfigCatalog.neverCapture(saved).rows.map(\.value), [.text("quit"), .flag(false)])
        XCTAssertTrue(MeetingsConfigCatalog.quitsApps(saved))
        XCTAssertEqual(MeetingsConfigCatalog.neverCaptureApps(saved), ["com.example.dimmer"])
        XCTAssertEqual(NeverCaptureAppsCard.adding(["com.example.dimmer", "com.example.other"], to: ["com.example.dimmer"]),
                       ["com.example.dimmer", "com.example.other"])
        XCTAssertEqual(NeverCaptureAppsCard.removing("com.example.dimmer", from: ["com.example.dimmer"]), [])

        let wrong = try raw(#"{"global":{"capture":{"pieceSec":1e300,"recorders":{"native":{"audio":{"sources":[]},"neverCapture":{"action":"later"}}}}}}"#)
        let odd = MeetingsConfigCatalog.files(wrong).rows
        XCTAssertEqual(try odd.required(1).value, .number(180), "clamped, not a trap")
        XCTAssertEqual(try odd.required(0).choices.last?.title, "No sound", "an empty list shows as it is")
        XCTAssertEqual(try MeetingsConfigCatalog.neverCapture(wrong).rows.required(0).choices.last?.title, "later", "a newer value stays")
    }

    func testASettingsControlNeverOffersOrClampsAValueTheConfigCannotHold() throws {
        let rows = MeetingsConfigCatalog.language(try raw("{}"), known: ["cs", "en-US"]).rows
        func values(_ path: String) throws -> [SidePanelValue] {
            try XCTUnwrap(rows.first { $0.id == path }).choices.map(\.value)
        }
        XCTAssertTrue(try values("global.language").contains(.text("en-US")))
        XCTAssertEqual(try values("sources.recorder.words.language"), [.text(""), .text("auto"), .text("cs")])

        XCTAssertEqual(MeetingsRecordingPage.soundRetentionDays(40_000), 40_000)
        XCTAssertEqual(MeetingsRecordingPage.pauseReminder(.number(7200)), 7200)
        XCTAssertEqual(MeetingsRecordingPage.pauseReminder(nil), 120)
        XCTAssertEqual(MeetingsRecordingPage.pauseReminder(.number(1e300)), 9_007_199_254_740_992)
        XCTAssertEqual(MeetingsConfigCatalog.pickerRange(0..<3601, showing: 7200), 0..<7201)
        XCTAssertEqual(MeetingsConfigCatalog.pickerRange(1..<337, showing: 48), 1..<337)
    }

    /// `--light` must reach the SwiftUI content of a card or sheet picture, not only its window.
    func testAPartPictureTakesTheAskedAppearance() {
        final class Seen { var scheme: ColorScheme? }
        struct Probe: View {
            @Environment(\.colorScheme) private var scheme
            let seen: Seen
            var body: some View {
                seen.scheme = scheme
                return Color.clear.frame(width: 10, height: 10)
            }
        }
        for light in [true, false] {
            let seen = Seen()
            let window = MeetingsWindow.partWindow(AnyView(Probe(seen: seen)), light: light)
            window.layoutIfNeeded()
            XCTAssertEqual(seen.scheme, light ? .light : .dark)
            XCTAssertEqual(window.appearance?.name, light ? .aqua : .darkAqua)
        }
    }

    func testTheConfigCardsDrawTheirRows() throws {
        let raw = try raw(#"{"global":{"capture":{"recorders":{"native":{"neverCapture":{"action":"quit"}}}}}}"#)
        for section in catalog(raw) {
            let card = MeetingsCatalogCard(section: section, change: { _, _ in }, reset: { _ in }).environment(\.nativeSettingsTheme, .graphite)
            let text = try MeetingQuestionPicture.text(card, name: "settings-\(section.id)", native: true, width: 700)
            // The recognition misreads a word now and then: one title may be missing, a card that draws nothing fails.
            let missing = section.rows.map(\.title).filter { !text.localizedCaseInsensitiveContains($0) }
            XCTAssertLessThanOrEqual(missing.count, 1, "\(section.id) misses \(missing): \(text)")
        }
        let apps = NeverCaptureAppsCard(apps: ["com.example.dimmer"]) { _ in }.environment(\.nativeSettingsTheme, .graphite)
        let text = try MeetingQuestionPicture.text(apps, name: "settings-neverCaptureApps", native: true, width: 700)
        XCTAssertTrue(text.contains("dimmer") || text.contains("Add an app"), text)
    }

    // MARK: ⌘Q

    /// A play link brings the window forward while another app is typed in: a ⌘Q meant for that app must not end this one.
    func testQuitAsksAgainOnlyAfterALinkTookTheKeyboard() throws {
        let keys = MeetingsQuitKeyGuard()
        XCTAssertFalse(keys.holdsBack("q", setting: .afterLink, at: 100), "an app the user opened quits at once")
        keys.tookKeyboard(at: 100)
        XCTAssertTrue(keys.holdsBack("q", setting: .afterLink, at: 101))
        XCTAssertTrue(keys.holdsBack("q", setting: .afterLink, isRepeat: true, at: 101.5), "a held key is no second press")
        XCTAssertFalse(keys.holdsBack("q", setting: .afterLink, at: 102), "the second press quits")
        XCTAssertTrue(keys.holdsBack("w", setting: .afterLink, at: 102.5), "⌘W closes the window the same way")
        XCTAssertFalse(keys.holdsBack("q", setting: .afterLink, at: 104), "three seconds later nobody types into the old app")

        XCTAssertFalse(MeetingsQuitKeyGuard().holdsBack("w", setting: .always, at: 100), "always is about quitting")
        let always = MeetingsQuitKeyGuard()
        XCTAssertTrue(always.holdsBack("q", setting: .always, at: 100))
        XCTAssertTrue(always.holdsBack("q", setting: .always, at: 104), "a late second press asks again")
        let never = MeetingsQuitKeyGuard()
        never.tookKeyboard(at: 100)
        XCTAssertFalse(never.holdsBack("q", setting: .never, at: 100.5))
    }

    func testTheQuitKeyIsASettingOfTheWindow() throws {
        let (defaults, suite) = try defaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        XCTAssertEqual(MeetingsPreferences.Panes.quitKey.value(defaults), .afterLink)
        let row = try XCTUnwrap(SidePanelCatalog.windowSections(defaults).flatMap(\.rows).first { $0.id == "meetings.window.quitKey" })
        XCTAssertEqual(row.choices.map(\.title), ["Twice after a play link", "Always twice", "Once"])
        SidePanelCatalog.write(.text("never"), key: row.id, to: defaults)
        XCTAssertEqual(MeetingsPreferences.Panes.quitKey.value(defaults), .never)
    }
}
