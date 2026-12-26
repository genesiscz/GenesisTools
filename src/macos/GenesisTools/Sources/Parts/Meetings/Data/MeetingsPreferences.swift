import Foundation
import SwiftUI

/// The Meetings window's own choices, in the app's defaults (Settings → Meetings → Window). The meetings data and its
/// rules live in the meetings config, written through `tools meetings config set`; these only decide how the window
/// shows them.
enum MeetingsPreferences {
    enum OpenOn: String, CaseIterable { case needs, all }
    enum TimelineLines: String, CaseIterable { case changed, all }
    enum AfterExport: String, CaseIterable { case genesis, finder, nothing }
    /// When a question offers a field for an answer the choices do not hold: on every question, or only on one with
    /// no choices.
    enum TypedAnswer: String, CaseIterable {
        case always, noChoices
        func shows(choices: [String]) -> Bool { self == .always || choices.isEmpty }
    }
    enum SpeakerOrder: String, CaseIterable {
        case spoken, transcript

        func ordered(_ speakers: [SpeakerStat]) -> [SpeakerStat] {
            switch self {
            case .spoken: speakers.sorted { $0.spokenSec > $1.spokenSec }
            case .transcript: speakers
            }
        }
    }
    static let openOnKey = "meetings.window.openOn"
    static let daysKey = "meetings.window.days"
    static let timelineKey = "meetings.timeline.lines"
    static let speakerOrderKey = "meetings.speakers.order"
    static let afterExportKey = "meetings.export.after"
    /// When a review row offers a field for an answer its choices do not hold (`Rows`); renamed from
    /// `legacyTypedAnswerKey`, which `migrate` carries over.
    static let typedAnswerKey = "meetings.rows.typedAnswer"
    static let legacyTypedAnswerKey = "meetings.questions.typedAnswer"
    /// Retired in Wave B: every Moment plays in the window's player (`MomentPlayer`). Readers ignore it.
    static let playerKey = "meetings.playback.player"
    /// How long a notice with a button (Undo, Show, Replace) stays, in seconds: every notice with an action, one key.
    static let noticeSecondsKey = "meetings.notices.seconds"
    /// How long a notice without a button stays, in seconds.
    static let plainNoticeSecondsKey = "meetings.notices.plainSeconds"
    /// Which edge of a pane the notices float at.
    static let noticePlaceKey = "meetings.notices.place"
    /// The Undo time of a confirm or a reject only (choices 4, 8 and 15 s, default 8), replaced on 2026-11-09 by
    /// `noticeSecondsKey`. Not carried over: the new key covers every notice with a button and its default is the 30 s
    /// R15 asked for, longer than any old choice. `migrate` removes it.
    static let legacyUndoSecondsKey = "meetings.items.undoSeconds"

    /// The look of the window's tabs, buttons and chips: a `KitLook` by its raw value.
    static let lookKey = "meetings.window.look"
    static let defaultLook = KitLook.aurora

    static func look(_ defaults: UserDefaults = .standard) -> KitLook {
        defaults.string(forKey: lookKey).flatMap(KitLook.init(rawValue:)) ?? defaultLook
    }

    static let dayChoices = [7, 14, 30, 90]
    static let noticeChoices = [8, 15, 30, 60]
    static let plainNoticeChoices = [4, 6, 10, 15]

    /// Where the notices float: at the bottom of the pane, over its last rows, or at its top, under the header.
    enum NoticePlace: String, CaseIterable {
        case bottom, top
        var alignment: Alignment { self == .top ? .top : .bottom }
    }

    static func openOn(_ defaults: UserDefaults = .standard) -> OpenOn {
        defaults.string(forKey: openOnKey).flatMap(OpenOn.init(rawValue:)) ?? .needs
    }

    static func days(_ defaults: UserDefaults = .standard) -> Int {
        let value = defaults.integer(forKey: daysKey)
        return value > 0 ? value : 14
    }

    static func timelineLines(_ defaults: UserDefaults = .standard) -> TimelineLines {
        defaults.string(forKey: timelineKey).flatMap(TimelineLines.init(rawValue:)) ?? .changed
    }

    static func afterExport(_ defaults: UserDefaults = .standard) -> AfterExport {
        defaults.string(forKey: afterExportKey).flatMap(AfterExport.init(rawValue:)) ?? .genesis
    }

    static func typedAnswer(_ defaults: UserDefaults = .standard) -> TypedAnswer {
        defaults.string(forKey: typedAnswerKey).flatMap(TypedAnswer.init(rawValue:)) ?? .always
    }

    static func speakerOrder(_ defaults: UserDefaults = .standard) -> SpeakerOrder {
        defaults.string(forKey: speakerOrderKey).flatMap(SpeakerOrder.init(rawValue:)) ?? .spoken
    }

    static func noticeSeconds(_ defaults: UserDefaults = .standard) -> Int {
        let value = defaults.integer(forKey: noticeSecondsKey)
        return value > 0 ? value : 30
    }

    static func plainNoticeSeconds(_ defaults: UserDefaults = .standard) -> Int {
        let value = defaults.integer(forKey: plainNoticeSecondsKey)
        return value > 0 ? value : Int(NoticeStackTiming.standard.plainSeconds)
    }

    static func noticePlace(_ defaults: UserDefaults = .standard) -> NoticePlace {
        defaults.string(forKey: noticePlaceKey).flatMap(NoticePlace.init(rawValue:)) ?? .bottom
    }

    /// The times a notice stack of this window reads at each notice. An error stays until it is closed.
    static func noticeTiming(_ defaults: UserDefaults = .standard) -> NoticeStackTiming {
        NoticeStackTiming(actionSeconds: Double(noticeSeconds(defaults)), plainSeconds: Double(plainNoticeSeconds(defaults)))
    }

    @MainActor static func makeNoticeStack(clock: NoticeClock? = nil, defaults: UserDefaults = .standard) -> NoticeStackModel {
        NoticeStackModel(clock: clock, timing: { noticeTiming(defaults) },
                         maxVisible: { Notices.maxVisible.value(defaults) }, interaction: {
            NoticeStackInteractionPolicy(pauseWhenInactive: Notices.pauseWhenInactive.value(defaults),
                                         passScrollWhenFits: Notices.passScrollWhenFits.value(defaults))
        })
    }

    /// Removes the keys this version replaced, and carries a renamed key's value over. Run once when the window's model
    /// starts; no reader uses the old keys.
    static func migrate(_ defaults: UserDefaults = .standard) {
        if defaults.object(forKey: legacyUndoSecondsKey) != nil { defaults.removeObject(forKey: legacyUndoSecondsKey) }
        if defaults.object(forKey: playerKey) != nil { defaults.removeObject(forKey: playerKey) }
        if let old = defaults.string(forKey: legacyTypedAnswerKey) {
            if defaults.object(forKey: typedAnswerKey) == nil { defaults.set(old, forKey: typedAnswerKey) }
            defaults.removeObject(forKey: legacyTypedAnswerKey)
        }
    }
}

// MARK: - Wave B window settings (WaveB-Plan.md, "Window settings")

/// One window setting as data: its defaults key, its default, the values a control offers, and the words a control
/// shows. Every opinionated choice of the review rows, the player and the panes is one of these
/// (`.claude/rules/opinionated-settings.md`); the side panel and the Settings page build their controls from them
/// (b-swift-settings-contacts), and views read them through the typed accessors, never a literal.
struct MeetingsWindowSetting<Value: Equatable>: Equatable {
    let key: String
    let defaultValue: Value
    /// The values a control offers, in order; empty for a free number.
    let choices: [Value]
    let title: String
    /// One line under the control that says what it does.
    let detail: String
}

extension MeetingsWindowSetting where Value: RawRepresentable, Value.RawValue == String {
    func value(_ defaults: UserDefaults = .standard) -> Value {
        defaults.string(forKey: key).flatMap(Value.init(rawValue:)) ?? defaultValue
    }
}

/// A stored number is the value when it is above 0 or one of the choices (the hover delay offers 0 ms); 0 or less that
/// the setting does not offer (an old or a hand-written value) reads as the default.
extension MeetingsWindowSetting where Value == Double {
    func value(_ defaults: UserDefaults = .standard) -> Double {
        guard defaults.object(forKey: key) != nil else { return defaultValue }
        let stored = defaults.double(forKey: key)
        return stored > 0 || choices.contains(stored) ? stored : defaultValue
    }
}

extension MeetingsWindowSetting where Value == Int {
    func value(_ defaults: UserDefaults = .standard) -> Int {
        guard defaults.object(forKey: key) != nil else { return defaultValue }
        let stored = defaults.integer(forKey: key)
        return stored > 0 || choices.contains(stored) ? stored : defaultValue
    }
}

extension MeetingsWindowSetting where Value == Bool {
    func value(_ defaults: UserDefaults = .standard) -> Bool {
        defaults.object(forKey: key) == nil ? defaultValue : defaults.bool(forKey: key)
    }
}

extension MeetingsPreferences {
    enum Projects {
        enum PairOnAssignment: String, CaseIterable {
            case ask, always, never
            var title: String {
                switch self {
                case .ask: "Ask"
                case .always: "Always"
                case .never: "Never"
                }
            }
        }
        static let pairOnAssignment = MeetingsWindowSetting(
            key: "meetings.projects.pairOnAssignment", defaultValue: PairOnAssignment.ask, choices: PairOnAssignment.allCases,
            title: "Pair people after assigning a project", detail: "Pairs only people from the meeting you assigned. Each pairing has its own Undo.")
    }

    /// The review rows (F6).
    enum Rows {
        enum ReturnKey: String, CaseIterable { case edit, confirm }
        enum ChoiceKeys: String, CaseIterable { case on, off }
        /// Where a decided row goes: `atEnd` folds it and moves it below the open rows (U15, U16: 32 rejected questions
        /// stood above the 9 open ones), `inPlace` folds it where it is, `hidden` takes it out of the list.
        enum Decided: String, CaseIterable { case inPlace, hidden, atEnd }
        enum Order: String, CaseIterable { case priority, time }
        enum LowPriority: String, CaseIterable { case hide, show }
        enum AskReach: String, CaseIterable { case always, never }
        enum AutoplayNext: String, CaseIterable { case off, afterAnswer }
        /// How suggested, confirmed and rejected values differ (genesiscz.md 12a). `hueAndGlyph`: a suggestion blue with
        /// a sparkle and its confidence, a confirmed value green with a check, a rejected one red and struck through.
        /// `shade`: the older look, where a suggestion is only a tint.
        enum StateLook: String, CaseIterable { case hueAndGlyph, shade }
        /// How the spelling dialog marks the words a spelling changes (`HighlightStyle` in GenesisKit): `sparkle` is a
        /// gradient with one sheen across it when it appears (none under Reduce Motion), `accent` the accent hue, still.
        enum SpellingMarks: String, CaseIterable {
            case sparkle, accent

            var style: HighlightStyle { self == .sparkle ? .sparkle : .accent }
        }

        static let typedAnswer = MeetingsWindowSetting(
            key: MeetingsPreferences.typedAnswerKey, defaultValue: TypedAnswer.always, choices: TypedAnswer.allCases,
            title: "Typed answer", detail: "When a row offers a field for an answer its choices do not hold.")
        static let returnKey = MeetingsWindowSetting(
            key: "meetings.rows.returnKey", defaultValue: ReturnKey.edit, choices: ReturnKey.allCases,
            title: "Return on a row", detail: "Edit opens the row's editor and a second Return confirms; Confirm decides at once.")
        static let choiceKeys = MeetingsWindowSetting(
            key: "meetings.rows.choiceKeys", defaultValue: ChoiceKeys.on, choices: ChoiceKeys.allCases,
            title: "Number keys pick a choice", detail: "1 to 9 answer the selected row with that choice.")
        static let decided = MeetingsWindowSetting(
            key: "meetings.rows.decided", defaultValue: Decided.atEnd, choices: Decided.allCases,
            title: "Decided rows",
            detail: "At the end: a decided row folds and moves below the open ones. In place: it folds where it is. Hidden: it leaves the list.")
        static let order = MeetingsWindowSetting(
            key: "meetings.rows.order", defaultValue: Order.priority, choices: Order.allCases,
            title: "Row order", detail: "Priority: the order the terminal asks. Time: the transcript's order.")
        static let lowPriority = MeetingsWindowSetting(
            key: "meetings.rows.lowPriority", defaultValue: LowPriority.hide, choices: LowPriority.allCases,
            title: "Low-priority questions", detail: "Hide counts the questions under the priority line; Show lists them.")
        static let askReach = MeetingsWindowSetting(
            key: "meetings.rows.askReach", defaultValue: AskReach.always, choices: AskReach.allCases,
            title: "Ask before a wide change", detail: "Shows what an answer also changes before it is saved.")
        static let autoplayNext = MeetingsWindowSetting(
            key: "meetings.rows.autoplayNext", defaultValue: AutoplayNext.afterAnswer, choices: AutoplayNext.allCases,
            title: "Play the next row", detail: "After an answer, the next open row plays by itself.")
        static let autoplayDelaySec = MeetingsWindowSetting(
            key: "meetings.rows.autoplayDelaySec", defaultValue: 1.0, choices: [0.5, 1, 2, 3],
            title: "Delay before the next row plays", detail: "Seconds between an answer and the next row's sound.")
        static let openPersonPicker = MeetingsWindowSetting(
            key: "meetings.rows.openPersonPicker", defaultValue: true, choices: [true, false],
            title: "Open the people list by itself", detail: "A speaker range's editor opens the person picker with it.")
        static let stateLook = MeetingsWindowSetting(
            key: "meetings.rows.stateLook", defaultValue: StateLook.hueAndGlyph, choices: StateLook.allCases,
            title: "Suggested and confirmed",
            detail: "Hue and glyph: a suggestion is blue with a sparkle, a confirmed answer green with a check. Shade: a suggestion is only a tint.")
        static let spellingMarks = MeetingsWindowSetting(
            key: "meetings.rows.spellingMarks", defaultValue: SpellingMarks.sparkle, choices: SpellingMarks.allCases,
            title: "Words a spelling changes",
            detail: "How the spelling dialog marks them. Sparkle: a gradient that shines once when it opens. Accent: the accent colour, still.")
        static let keepPlace = MeetingsWindowSetting(
            key: "meetings.rows.keepPlace", defaultValue: true, choices: [true, false],
            title: "Keep the next row in place",
            detail: "An answered row keeps its height until you scroll, so the rows under it do not move. Off folds it at once.")
    }

    /// The checks by ear the Items tab prepares (`listen --spot-check`, `listen --long-stretch-words`). The keys are the
    /// ones the Items tab stored before these settings had names, so saved counts stay.
    enum Listen {
        static let spotCheckCount = MeetingsWindowSetting(
            key: "meetings.listen.spotCheckCount", defaultValue: 20, choices: [10, 20, 40, 80],
            title: "Lines in a spot check", detail: "How many guessed lines (50 to 69 %) one spot check asks about, picked at random.")
        static let longStretchWords = MeetingsWindowSetting(
            key: "meetings.listen.longStretchWords", defaultValue: 50, choices: [30, 50, 100, 200],
            title: "Words in a long stretch", detail: "A guessed stretch of this many words or more becomes one question.")
        static let showPrepared = MeetingsWindowSetting(
            key: "meetings.listen.showPrepared", defaultValue: true, choices: [true, false],
            title: "Show the prepared questions", detail: "After Prepare, the Items list shows only the new group of questions.")
        /// The range the Items tab's number fields take for the two counts.
        static let spotCheckRange = 1...100
        static let longStretchRange = 10...500
    }

    /// The notice stack (F4 keys stay in `MeetingsPreferences`; this adds the visible count).
    enum Notices {
        static let pauseWhenInactive = MeetingsWindowSetting(
            key: "meetings.notices.pauseWhenInactive", defaultValue: true, choices: [true, false],
            title: "Keep notices while the window is inactive",
            detail: "Pause their expiry clocks until this window is active again.")
        static let passScrollWhenFits = MeetingsWindowSetting(
            key: "meetings.notices.passScrollWhenFits", defaultValue: true, choices: [true, false],
            title: "Scroll the page through short notices",
            detail: "Wheel scrolling reaches the page when the notice stack fits without scrolling.")
        static let maxVisible = MeetingsWindowSetting(
            key: "meetings.notices.maxVisible", defaultValue: 3, choices: [2, 3, 5, 8],
            title: "Notices shown at once", detail: "Older notices fold into “+N more”.")
    }

    /// The Moment player (F1b).
    enum Playback {
        enum View: String, CaseIterable { case moment, meeting }
        enum Repeat: String, CaseIterable { case off, once }
        enum AfterClip: String, CaseIterable { case stop, offerMore, `continue` }
        enum ClickInQuestion: String, CaseIterable { case push, replace }
        enum OnTopEnd: String, CaseIterable { case `return`, stop }
        enum ResumeAfterSeek: String, CaseIterable { case selectedTime, rewind }

        static let view = MeetingsWindowSetting(
            key: "meetings.playback.view", defaultValue: View.moment, choices: View.allCases,
            title: "Player view", detail: "What a click on a time plays: its Moment (a short clip), or the meeting on from there. The timeline opens on the same.")
        static let animateActivity = MeetingsWindowSetting(
            key: "meetings.playback.animateActivity", defaultValue: true, choices: [true, false],
            title: "Playback motion",
            detail: "Fade the playing row and heard line, and move the audio-level mark. Reduce Motion keeps them still.")
        static let speed = MeetingsWindowSetting(
            key: "meetings.playback.speed", defaultValue: 1.0, choices: [0.75, 1, 1.25, 1.5, 2],
            title: "Speed", detail: "How fast a Moment plays.")
        static let repeatClip = MeetingsWindowSetting(
            key: "meetings.playback.repeat", defaultValue: Repeat.off, choices: Repeat.allCases,
            title: "Repeat", detail: "Once plays a Moment a second time after a short gap.")
        static let afterClip = MeetingsWindowSetting(
            key: "meetings.playback.afterClip", defaultValue: AfterClip.offerMore, choices: AfterClip.allCases,
            title: "At the end of a clip", detail: "Stop, offer “Play 30 s more”, or play on.")
        static let moreSec = MeetingsWindowSetting(
            key: "meetings.playback.moreSec", defaultValue: 30.0, choices: [10, 30, 60],
            title: "“Play more” length", detail: "Seconds that “Play more” adds after a clip.")
        static let contextSec = MeetingsWindowSetting(
            key: "meetings.playback.contextSec", defaultValue: 120.0, choices: [60, 120, 300],
            title: "Context around a Moment", detail: "Seconds the zoomed timeline shows around the Moment.")
        static let rewindSec = MeetingsWindowSetting(
            key: "meetings.playback.rewindSec", defaultValue: 1.0, choices: [0.5, 1, 2, 5],
            title: "Rewind on play again", detail: "Seconds a paused Moment goes back when it plays again, without the tone.")
        static let resumeAfterSeek = MeetingsWindowSetting(
            key: "meetings.playback.resumeAfterSeek", defaultValue: ResumeAfterSeek.selectedTime, choices: ResumeAfterSeek.allCases,
            title: "After seeking while paused", detail: "Resume at the selected time, or apply the usual rewind first.")
        static let clickInQuestion = MeetingsWindowSetting(
            key: "meetings.playback.stack.clickInQuestion", defaultValue: ClickInQuestion.push, choices: ClickInQuestion.allCases,
            title: "A time in a question", detail: "Push plays it over the Moment and comes back; Replace plays it instead.")
        static let onTopEnd = MeetingsWindowSetting(
            key: "meetings.playback.stack.onTopEnd", defaultValue: OnTopEnd.return, choices: OnTopEnd.allCases,
            title: "When a pushed Moment ends", detail: "Return goes back to the Moment below; Stop stays.")
        static let stackDepth = MeetingsWindowSetting(
            key: "meetings.playback.stack.depth", defaultValue: 3, choices: [2, 3, 5],
            title: "Moments kept below", detail: "How many Moments the player keeps to come back to.")
        /// The player's keys without a modifier (ux checklist: single-key shortcuts can be turned off).
        static let keys = MeetingsWindowSetting(
            key: "meetings.playback.keys", defaultValue: true, choices: [true, false],
            title: "Player keys without ⌘",
            detail: "Space plays or pauses, Left and Right go 5 s, [ and ] step through the pins, Esc goes back. Never in a text field.")
    }

    /// The transcript blocks and a selection's clip (F9).
    enum Transcript {
        // 70% explained microphone power makes the inline echo cue selective; the popover keeps every measurement.
        static let defaultEchoAbove = 70
        static let echoAbove = MeetingsWindowSetting(
            key: "meetings.transcript.echoAbove", defaultValue: defaultEchoAbove, choices: [0, 50, 60, 70, 80, 90],
            title: "Mark echo above", detail: "Explained microphone power that shows an echo glyph on a line. 0 turns the glyph off; measurements stay in its popover.")
        static let wordHighlights = MeetingsWindowSetting(
            key: "meetings.transcript.wordHighlights", defaultValue: true, choices: [true, false],
            title: "Highlight the spoken word", detail: "Use saved ASR timing evidence for exact matched words; untimed words keep the line highlight.")
        static let flashRaised = MeetingsWindowSetting(
            key: "meetings.transcript.flashRaised", defaultValue: true, choices: [true, false],
            title: "Flash lines raised by an answer", detail: "Briefly highlight the source lines whose confidence an answer raised, once per answer.")
        static let raisedFlashSec = MeetingsWindowSetting(
            key: "meetings.transcript.raisedFlashSec", defaultValue: 1.2, choices: [0.5, 1.2, 2],
            title: "Raised-line flash length", detail: "Seconds a line stays highlighted when an answer raised it or a point of the summary led to it.")
        static let dimPast = MeetingsWindowSetting(
            key: "meetings.transcript.dimPast", defaultValue: true, choices: [true, false],
            title: "Dim what was heard", detail: "Blocks the playback has passed turn fainter.")
        static let avatars = MeetingsWindowSetting(
            key: "meetings.transcript.avatars", defaultValue: true, choices: [true, false],
            title: "Initials beside each block", detail: "A round badge with the speaker's initials starts each block.")
        static let blockBreakSec = MeetingsWindowSetting(
            key: "meetings.transcript.blockBreakSec", defaultValue: 0.0, choices: [0, 5, 10, 30],
            title: "New block after a pause", detail: "Seconds of silence that start a new block of the same speaker. Off: one block per turn.")
        static let clipSec = MeetingsWindowSetting(
            key: "meetings.selection.clipSec", defaultValue: 5.0, choices: [3, 5, 10],
            title: "Clip of a selection", detail: "Seconds “Clip” plays from the first selected line.")

        /// The cached timestamp model "Word timings…" uses (`word-timings generate --model`); nothing is downloaded.
        enum TimingModel: String, CaseIterable { case whisperTurbo = "onnx-community/whisper-large-v3-turbo_timestamped" }
        static let timingModel = MeetingsWindowSetting(
            key: "meetings.transcript.timingModel", defaultValue: TimingModel.whisperTurbo, choices: TimingModel.allCases,
            title: "Word timings model", detail: "The cached model that times the words of a range. Nothing is downloaded.")
        /// The language "Word timings…" listens for: the meeting's (`global.language` of the config), none (the model
        /// detects it), or one named.
        enum TimingLanguage: String, CaseIterable { case meeting, detect, cs, en }
        static let timingLanguage = MeetingsWindowSetting(
            key: "meetings.transcript.timingLanguage", defaultValue: TimingLanguage.meeting, choices: TimingLanguage.allCases,
            title: "Word timings language", detail: "The language the model listens for when it times words.")

        /// The language code the timings ask for: nil lets the model detect it.
        static func timingLanguageCode(_ choice: TimingLanguage, meeting: String?) -> String? {
            switch choice {
            case .meeting: meeting
            case .detect: nil
            case .cs, .en: choice.rawValue
            }
        }

        /// The pause that starts a new block, nil for one block per turn.
        static func breakAfterGapSec(_ stored: Double) -> Double? { stored > 0 ? stored : nil }
    }

    /// The Speakers tab (F9).
    enum Speakers {
        static let showQuestions = MeetingsWindowSetting(
            key: "meetings.speakers.showQuestions", defaultValue: true, choices: [true, false],
            title: "Open questions on the lanes", detail: "A “?” banner marks each open question on the talk-time lanes.")
        static let hintChips = MeetingsWindowSetting(
            key: "meetings.speakers.hintChips", defaultValue: 3, choices: [2, 3, 5],
            title: "Hint stretches shown", detail: "Stretches under a speaker before “Review N” lists them all.")
    }

    /// A speaker's rename field and its person picker (F10).
    enum People {
        static let renameBlur = MeetingsWindowSetting(
            key: "meetings.people.renameBlur", defaultValue: PersonNameBlur.keepDraft, choices: PersonNameBlur.allCases,
            title: "A typed name left unsaved", detail: "Keep it: the field holds the name with Save. Save it: leaving the field saves it.")
        static let offerNew = MeetingsWindowSetting(
            key: "meetings.people.offerNew", defaultValue: PersonPickerAddRule.noExactMatch, choices: PersonPickerAddRule.allCases,
            title: "Offer a new speaker", detail: "When no one has the typed name, or only when no one matches it at all.")
    }

    /// The Screen tab's list.
    enum Screen {
        static let onlyNewText = MeetingsWindowSetting(
            key: "meetings.screen.onlyNewText", defaultValue: true, choices: [true, false],
            title: "Only frames with new text", detail: "The Screen tab leaves out the frames whose text the display already showed.")
    }

    /// The timeline and the panes (F9 reads them; the side panel shows them).
    enum Panes {
        enum TranscriptPane: String, CaseIterable { case auto, always, never }
        enum SourcesOpen: String, CaseIterable { case auto, always, never }
        /// When ⌘Q needs a second press (`MeetingsQuitKeyGuard`): right after a play link moved the keyboard here, at
        /// every ⌘Q, or never.
        enum QuitKey: String, CaseIterable { case afterLink, always, never }

        static let timelineShown = MeetingsWindowSetting(
            key: "meetings.timeline.shown", defaultValue: true, choices: [true, false],
            title: "Timeline", detail: "The dock's timeline above the player controls.")
        static let hoverDelayMs = MeetingsWindowSetting(
            key: "meetings.timeline.hoverDelayMs", defaultValue: 300, choices: [0, 150, 300, 600],
            title: "Hover delay", detail: "Milliseconds before a pin's card opens under the pointer.")
        static let followPlayback = MeetingsWindowSetting(
            key: "meetings.transcript.followPlayback", defaultValue: true, choices: [true, false],
            title: "Transcript follows playback", detail: "The heard line stays in view while a Moment plays.")
        static let screenBesidePlayback = MeetingsWindowSetting(
            key: "meetings.screen.besidePlayback", defaultValue: true, choices: [true, false],
            title: "Screen beside the sound", detail: "The frame of the Moment that plays shows in the dock.")
        static let transcriptPane = MeetingsWindowSetting(
            key: "meetings.items.transcriptPane", defaultValue: TranscriptPane.auto, choices: TranscriptPane.allCases,
            title: "Transcript beside the rows", detail: "Auto shows it when the window is wide enough.")
        /// The window's width moves the sidebar by default (window audit H5); off, only the toolbar button does (eve t101).
        static let autoHideSidebar = MeetingsWindowSetting(
            key: "meetings.window.autoHideSidebar", defaultValue: true, choices: [true, false],
            title: "Hide the sidebar in a narrow window",
            detail: "Below 1150 pt wide the sidebar steps aside and comes back when the window widens. Off: only the toolbar button shows or hides it.")
        static let openQuestions = MeetingsWindowSetting(
            key: "meetings.window.openQuestions", defaultValue: true, choices: [true, false],
            title: "Open questions in the sidebar",
            detail: "The questions of all meetings about who speaks, with their number. Off: View → Open Questions (⌘4) still shows them.")
        /// 700, not the first pick of 560: 560 is the window's smallest height (`MeetingsFace.minimumSize`), so the dock
        /// never folded at any size, and at 600 pt the full dock (about 330 pt) left about 90 pt of rows.
        static let collapseHeight = MeetingsWindowSetting(
            key: "meetings.timeline.collapseHeight", defaultValue: 700, choices: [0, 480, 560, 700],
            title: "Fold the dock below", detail: "A window lower than this shows the dock as one line, so the rows keep the room.")
        static let screenHeight = MeetingsWindowSetting(
            key: "meetings.screen.height", defaultValue: 150, choices: [100, 150, 200],
            title: "Screen height in the dock", detail: "Points the frame beside the sound takes.")

        /// How a run of the engine ended stays under its meeting until it is closed; a failed one always shows.
        static let engineResult = MeetingsWindowSetting(
            key: "meetings.engine.showResult", defaultValue: true, choices: [true, false],
            title: "Show how an engine run ended",
            detail: "The new guesses and questions stand under the meeting until you close them. Off: only a run that works, waits or failed shows.")

        static let summaryLines = MeetingsWindowSetting(
            key: "meetings.summary.showLines", defaultValue: false, choices: [true, false],
            title: "Show the cited lines of a summary",
            detail: "Every point of a summary shows its transcript lines at once. Off: one line says when they were said, and a click opens them.")

        static let sourcesOpen = MeetingsWindowSetting(
            key: "meetings.context.sourcesOpen", defaultValue: SourcesOpen.auto, choices: SourcesOpen.allCases,
            title: "Open the sources of a meeting",
            detail: "What each source saw and heard, on the Context tab. Auto opens it when there are several sources or something is missing.")

        static let quitKey = MeetingsWindowSetting(
            key: "meetings.window.quitKey", defaultValue: QuitKey.afterLink, choices: QuitKey.allCases,
            title: "⌘Q quits when pressed",
            detail: "A play link can move the keyboard here while you type. A ⌘Q or ⌘W in the next 3 seconds was perhaps meant for the other app, so it asks for a second press.")

        static let frameBoxes = MeetingsWindowSetting(
            key: "meetings.screen.viewer.boxes", defaultValue: true, choices: [true, false],
            title: "Boxes in the frame viewer", detail: "Outline the text recognized in a recording frame.")
        static let frameFocusSingle = MeetingsWindowSetting(
            key: "meetings.screen.viewer.focusSingle", defaultValue: true, choices: [true, false],
            title: "Zoom to a single search result", detail: "Focus the matched screen text when a search has one result. Click the box again to fit the frame.")
        static let frameAutoDisplay = MeetingsWindowSetting(
            key: "meetings.screen.viewer.autoDisplay", defaultValue: true, choices: [true, false],
            title: "Follow recorded display focus", detail: "Auto shows the display that had focus at that time. Recordings without focus history keep the selected display.")
        static let frameSeek = MeetingsWindowSetting(
            key: "meetings.screen.viewer.seekPlayback", defaultValue: true, choices: [true, false],
            title: "Frame time seeks playback", detail: "Moving the frame viewer's time also seeks active playback; paused audio stays paused.")

        enum Waveform: String, CaseIterable { case speakers, plain }

        /// Two rows: with one, two items a second apart were a count that no zoom took apart.
        static let pinLanes = MeetingsWindowSetting(
            key: "meetings.timeline.pinLanes", defaultValue: 2, choices: [1, 2, 3],
            title: "Rows of marks", detail: "Rows the whole-meeting timeline has for items that are close in time, before it joins them into a count.")
        static let waveform = MeetingsWindowSetting(
            key: "meetings.timeline.waveform", defaultValue: Waveform.speakers, choices: Waveform.allCases,
            title: "Waveform colours", detail: "Each speaker's colour where that speaker talks, or one colour. The classic look has one colour.")
    }
}
