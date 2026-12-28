import AppKit
import GenesisKit
import SwiftUI
import UniformTypeIdentifiers

/// Meetings config keys that a page shows as plain rows: a switch, a picker or a number, each with its default from
/// src/utils/meetings/config.ts. A card is a `SidePanelSection`, so it gets the same rows and "Reset to Defaults" as the
/// Window page's cards, and a write goes through `config.set` on the row's own path.
enum MeetingsConfigCatalog {
    private static let capture = "global.capture"
    private static let native = "global.capture.recorders.native"
    private static let observe = "sources.recorder.observe"
    private static let voice = "global.speakerLabels.voice"
    private static let playback = "global.playback"
    static let neverCapturePath = "\(native).neverCapture"

    // MARK: Recording

    /// What a recording writes, and how small its pictures get.
    static func files(_ raw: JSONValue) -> SidePanelSection {
        let smaller = "\(capture).frameCompression.enabled"
        let off = "Off while the pictures keep their size."
        return SidePanelSection(id: "files", title: "Files of a recording", rows: [
            sounds(raw),
            counter(raw, "\(capture).pieceSec", "Save the recording every",
                    "Pictures, screen text and sound are saved at the end of each piece. A crash loses one piece at most.",
                    range: 5...180, suffix: .text("s"), default: 30),
            flag(raw, smaller, "Make the pictures smaller",
                 "After a recording has its screen text, each picture is saved again as a smaller file. Its size in pixels stays.",
                 default: true),
            counter(raw, "\(capture).frameCompression.maxKb", "Size of a picture",
                    "The quality goes down until a picture fits. One that never fits keeps the lowest quality.",
                    range: 20...10_000, suffix: .text("KB"), default: 400).requiring(smaller, [.flag(true)], off),
            counter(raw, "\(capture).frameCompression.afterMinutes", "Wait after the recording",
                    "The pictures are made smaller this long after the last file of the meeting.",
                    range: 0...525_600, suffix: .text("min"), default: 60).requiring(smaller, [.flag(true)], off),
        ], footnote: "Applies from the next recording.")
    }

    /// `audio.sources` is a list, and a menu offers the three lists that hold sound.
    private static func sounds(_ raw: JSONValue) -> SidePanelRow {
        let path = "\(native).audio.sources"
        let saved: Set<String>
        if case .array(let list) = raw.at(SidePanelCatalog.segments(path)) {
            saved = Set(list.compactMap { if case .string(let name) = $0 { return name } else { return nil } })
        } else {
            saved = ["mic", "system"]
        }
        let offered: [(raw: String, title: String, sources: [String])] = [
            ("both", "Your microphone and the call", ["mic", "system"]),
            ("mic", "Only your microphone", ["mic"]),
            ("system", "Only the sound of the Mac", ["system"]),
        ]
        let value = offered.first { Set($0.sources) == saved }?.raw ?? "none"
        var choices = offered.map { SidePanelChoice(value: .text($0.raw), title: $0.title) }
        if value == "none" { choices.append(SidePanelChoice(value: .text(value), title: "No sound")) }
        var row = SidePanelRow(store: .engine(path: path), title: "Sound",
                               detail: "What a recording keeps beside the pictures. Without the call's sound the engine cannot name the people in it.",
                               choices: choices, value: .text(value), defaultValue: .text("both"))
        row.choiceJSON = Dictionary(uniqueKeysWithValues: offered.map { ($0.raw, .array($0.sources.map { .string($0) })) })
        return row
    }

    /// What our own recorder reads from the window of a call.
    static func callWindow(_ raw: JSONValue) -> SidePanelSection {
        let enabled = "\(observe).enabled"
        return SidePanelSection(id: "callWindow", title: "The window of a call", rows: [
            flag(raw, enabled, "Read who speaks",
                 "While a recording runs, the window of the call says who speaks and who is muted. It needs Accessibility.",
                 default: true),
            flag(raw, "\(observe).keepShape", "Keep the shape of the window",
                 "A few copies of its layout with every text replaced, so a mark that was not read can be found after the call.",
                 default: true).requiring(enabled, [.flag(true)], "Off while the window is not read."),
        ])
    }

    /// `neverCapture`: what a recording does about an app whose window no recorder may capture.
    static func neverCapture(_ raw: JSONValue) -> SidePanelSection {
        let action = "\(neverCapturePath).action"
        return SidePanelSection(id: "neverCapture", title: "Apps that slow a recording down", rows: [
            choice(raw, action, "When a screen dimmer runs",
                   "An app like HazeOver keeps a window that may not be captured. Every recording of that display then makes the whole Mac slower.",
                   [("fallback", "Take screenshots there", "The app keeps running. The sound comes another way."),
                    ("quit", "Quit the app while it records", "Only the apps of the list below are quit."),
                    ("ignore", "Record as usual", "The Mac can feel slow during the recording.")], default: "fallback"),
            flag(raw, "\(neverCapturePath).relaunch", "Open it again after the recording",
                 "The apps that the recording quit start again when it ends.", default: true)
                .requiring(action, [.text("quit")], "Off while no app is quit."),
        ])
    }

    static func neverCaptureApps(_ raw: JSONValue) -> [String] {
        guard case .array(let list) = raw.at(SidePanelCatalog.segments("\(neverCapturePath).quitApps")) else { return [] }
        return list.compactMap { if case .string(let id) = $0 { return id } else { return nil } }
    }

    static func quitsApps(_ raw: JSONValue) -> Bool {
        raw.at(SidePanelCatalog.segments("\(neverCapturePath).action")) == .string("quit")
    }

    /// The languages: of the meetings, and of a recording that only our own recorder has. `known`: the languages the
    /// config has a block for; the engine refuses any other one.
    static func language(_ raw: JSONValue, known: [String]) -> SidePanelSection {
        let codes = known.sorted { MeetingsLanguage.name($0) < MeetingsLanguage.name($1) }
        let named = codes.map { (raw: $0, title: MeetingsLanguage.name($0), note: String?.none) }
        // `sources.recorder.words.language` takes a two- or three-letter code only (config.ts), so a block such as
        // `en-US` is a meeting language and no spoken one.
        let spoken = named.filter { $0.raw.range(of: "^[a-z]{2,3}$", options: .regularExpression) != nil }
        return SidePanelSection(id: "language", title: "Language", rows: [
            choice(raw, "global.language", "Meetings are held in",
                   "Sets the labels of a transcript, the filler words and what is read on the screen.", named, default: "cs"),
            choice(raw, "sources.recorder.words.language", "Write our own recordings down in",
                   "For a meeting that no other app wrote down.",
                   [("", "The language above", "While that one is unchanged, each part is written down as it sounds."),
                    ("auto", "As each part sounds", "Best for a meeting in several languages.")] + spoken, default: nil),
        ])
    }

    // MARK: Speakers

    static func labelers(_ raw: JSONValue) -> SidePanelSection {
        SidePanelSection(id: "labelers", title: "What names a line", rows: [
            flag(raw, "global.speakerLabels.seat.enabled", "The seat",
                 "A line heard at your microphone belongs to the room, any other line to the call.", default: true),
            flag(raw, "\(voice).enabled", "The voice",
                 "Compares the sound of a line with the saved voice samples. When off, the voice cards below change nothing.", default: true),
        ], footnote: "Applies from the next pass.")
    }

    /// What a guess by voice may learn from.
    static func learning(_ raw: JSONValue) -> SidePanelSection {
        SidePanelSection(id: "voiceLearning", title: "What teaches a voice", rows: [
            choice(raw, "meetings.voices.guessFrom", "A guess learns from",
                   "Your answers always teach. The other two never give a name that counts as confirmed.",
                   [("answers", "Your answers", nil),
                    ("enrolments", "Also samples added by hand", nil),
                    ("assignments", "Also lines you gave to a person", "It includes the samples added by hand.")], default: "answers"),
            choice(raw, "meetings.voices.wholeVoices", "Your answer also teaches the whole voice",
                   "Everything that voice says in the meeting then helps to guess in other meetings.",
                   [("", "Only where nothing else does", "In a meeting without a project, and for a voice of several meetings."),
                    ("answers", "Always", "From 30 seconds of speech on."),
                    ("off", "Never", nil)], default: nil),
        ])
    }

    // MARK: Dictionary

    static func wordSuggestions(_ raw: JSONValue) -> SidePanelSection {
        SidePanelSection(id: "wordSuggestions", title: "Suggested words", rows: [
            flag(raw, "global.suggest.fixedBefore", "Propose earlier corrections again",
                 "A spelling you fixed everywhere in one meeting is proposed in the next meetings of the project.", default: true),
            choice(raw, "global.suggest.restatedIdentifiers", "Code names that repeat their words",
                   "“entity data” and “EntityData” say the same, so the meaning after the words adds nothing.",
                   [("skip", "Leave the meaning out", nil), ("mark", "Show it", nil)], default: "skip"),
        ])
    }

    // MARK: Listening

    /// `tools meetings play` and `listen`; the track also decides what this window's clips play.
    static func listening(_ raw: JSONValue) -> SidePanelSection {
        let listen = "\(playback).listen"
        let repeats = "\(listen).repeat.enabled"
        func seconds(_ path: String, _ title: String, _ detail: String, _ choices: [Double], _ fallback: Double) -> SidePanelRow {
            SidePanelCatalog.numberRow(key: path, title: title, detail: detail, choices: choices,
                                       value: number(raw, path) ?? fallback, defaultValue: fallback, store: .engine(path: path))
        }
        return SidePanelSection(id: "listening", title: "Sound and terminal", rows: [
            choice(raw, "\(playback).tracks", "A clip plays", "Here and in the terminal.",
                   [("best", "The clearest track", "The microphone's own track when the recorder kept it."),
                    ("source", "The sound of the source app", nil)], default: "best"),
            choice(raw, "\(playback).player", "The terminal opens a meeting in", "For tools meetings play. The other one is used when this one is missing.",
                   [("vlc", "VLC", nil), ("ffplay", "ffplay", nil)], default: "vlc"),
            seconds("\(playback).beforeSec", "It starts before the asked time", "So a sentence is heard from its start.", [0, 2, 5, 10], 5),
            choice(raw, "\(listen).player", "A round in the terminal plays with", "For tools meetings listen.",
                   [("afplay", "afplay", "Part of macOS."), ("vlc", "VLC", nil), ("ffplay", "ffplay", nil)], default: "afplay"),
            counter(raw, "\(listen).roundCap", "Questions in one round", "The next round asks the rest.",
                    range: 1...500, suffix: .counted("question"), default: 12),
            seconds("\(listen).delaySec", "Pause before a clip", "Time to read the question before its sound starts.", [0, 1, 2, 3, 5], 2),
            flag(raw, repeats, "Repeat a clip until the answer", "In the terminal. This window has its own setting under Playback.", default: true),
            seconds("\(listen).repeat.gapSec", "Pause between two plays", "Only for a repeated clip.", [0, 0.5, 1, 2, 3], 1)
                .requiring(repeats, [.flag(true)], "Off while a clip plays once."),
        ])
    }

    // MARK: Rows

    static func number(_ raw: JSONValue, _ path: String) -> Double? {
        if case .number(let value) = raw.at(SidePanelCatalog.segments(path)) { return value } else { return nil }
    }

    /// A saved number as the count a field shows: whole, and within what a `Double` holds exactly, so no huge value traps.
    static func count(_ value: Double) -> Int {
        let limit = 9_007_199_254_740_992.0
        return Int(min(limit, max(-limit, value.rounded())))
    }

    /// A number picker's range with the saved value in it. A field that cannot show a value writes the end of its range
    /// over it as soon as it loses the keyboard.
    static func pickerRange(_ offered: Range<Int>, showing saved: Int) -> Range<Int> {
        min(offered.lowerBound, saved)..<max(offered.upperBound, saved + 1)
    }

    static func flag(_ raw: JSONValue, _ path: String, _ title: String, _ detail: String, default fallback: Bool) -> SidePanelRow {
        var on = fallback
        if case .bool(let saved) = raw.at(SidePanelCatalog.segments(path)) { on = saved }
        return SidePanelRow(store: .engine(path: path), title: title, detail: detail, choices: [], value: .flag(on),
                            defaultValue: .flag(fallback))
    }

    static func counter(_ raw: JSONValue, _ path: String, _ title: String, _ detail: String, range: ClosedRange<Int>,
                        suffix: KitNumberAdornment, default fallback: Int) -> SidePanelRow {
        // Clamped as a Double first: `Int(_:)` traps on a hand-written 1e300 in the config.
        let saved = number(raw, path).map { min(max($0.rounded(), Double(range.lowerBound)), Double(range.upperBound)) }
        var row = SidePanelRow(store: .engine(path: path), title: title, detail: detail, choices: [],
                               value: .number(saved ?? Double(fallback)), defaultValue: .number(Double(fallback)))
        row.counter = .init(range: range, suffix: suffix)
        return row
    }

    /// `default` nil: the config has no default for the key, and its empty choice takes the key out. A value of a newer
    /// engine that the menu does not know shows as it is written.
    static func choice(_ raw: JSONValue, _ path: String, _ title: String, _ detail: String,
                       _ offered: [(raw: String, title: String, note: String?)], default fallback: String?) -> SidePanelRow {
        var saved = fallback ?? ""
        if case .string(let text) = raw.at(SidePanelCatalog.segments(path)) { saved = text }
        var choices = offered.map { SidePanelChoice(value: .text($0.raw), title: $0.title, note: $0.note) }
        if !offered.contains(where: { $0.raw == saved }) { choices.append(SidePanelChoice(value: .text(saved), title: saved)) }
        return SidePanelRow(store: .engine(path: path), title: title, detail: detail, choices: choices, value: .text(saved),
                            defaultValue: fallback.map { .text($0) })
    }
}

extension MeetingsSettingsModel {
    /// A card's row changed: its one config write. "Sound file…" asks for the file first.
    func change(_ row: SidePanelRow, _ value: SidePanelValue) {
        guard case .engine(let path) = row.store else { return }
        SidePanelCatalog.applyEngine(value, for: row) { [self] json in
            if let json {
                set(SidePanelCatalog.segments(path), json.foundation)
            } else {
                unset(SidePanelCatalog.segments(path))
            }
        }
    }

    func reset(_ section: SidePanelSection) {
        for path in section.enginePaths { unset(SidePanelCatalog.segments(path)) }
    }
}

/// One card of `MeetingsConfigCatalog` on a settings page, with the section's id as its link anchor.
struct MeetingsConfigCard: View {
    let model: MeetingsSettingsModel
    let section: SidePanelSection

    var body: some View {
        MeetingsCatalogCard(section: section, change: model.change, reset: model.reset)
            .nativeSettingsAnchor(section.id)
    }
}

/// The apps a recording may quit (`neverCapture.quitApps`), by name, with the bundle id the config holds.
struct NeverCaptureAppsCard: View {
    let apps: [String]
    let write: ([String]) -> Void
    /// Names from Launch Services, read once per list and never in a body.
    @State private var names: [String: String] = [:]

    var body: some View {
        NativeSettingsCard("Apps to quit", subtitle: "A recording never quits an app that is not in this list.") {
            ForEach(apps, id: \.self) { id in
                HStack {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(names[id] ?? id).font(.system(size: 12.5))
                        if names[id] != nil { Text(id).font(.system(size: 11)).foregroundStyle(.secondary) }
                    }
                    Spacer()
                    IconButton(systemName: "minus.circle", tooltip: "Never quit \(names[id] ?? id)") { write(Self.removing(id, from: apps)) }
                }
                Divider()
            }
            if apps.isEmpty {
                Text("No app is quit.").font(.system(size: 12)).foregroundStyle(.secondary)
            }
            HStack {
                Button("Add an app…", action: add)
                    .buttonStyle(.bordered).nativeSettingsPointer()
                    .accessibilityIdentifier("meetings.neverCapture.addApp")
                Spacer()
            }
        }
        .task(id: apps) {
            for id in apps where names[id] == nil {
                guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) else { continue }
                names[id] = FileManager.default.displayName(atPath: url.path)
            }
        }
    }

    static func removing(_ id: String, from apps: [String]) -> [String] { apps.filter { $0 != id } }
    static func adding(_ ids: [String], to apps: [String]) -> [String] { apps + ids.filter { !apps.contains($0) } }

    private func add() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.application]
        panel.directoryURL = URL(fileURLWithPath: "/Applications")
        panel.allowsMultipleSelection = true
        panel.prompt = "Add"
        panel.message = "Choose the apps a recording may quit"
        guard panel.runModal() == .OK else { return }
        let next = Self.adding(panel.urls.compactMap { Bundle(url: $0)?.bundleIdentifier }, to: apps)
        if next != apps { write(next) }
    }
}
