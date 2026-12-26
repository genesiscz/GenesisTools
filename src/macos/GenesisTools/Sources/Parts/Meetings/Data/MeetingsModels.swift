import Foundation
import Observation

// The JSON the `tools meetings … --json` doors print, decoded with only the fields this part shows. The shapes live
// in TypeScript (src/meetings/lib/overview.ts, screen-timeline.ts, capture-cost.ts, match-preview.ts,
// dictionary-test.ts, export.ts, and the record schema in src/utils/meetings/record.ts).

// MARK: - Overview (`tools meetings overview --json`)

struct MeetingBadges: Decodable, Equatable, Hashable {
    let noProject: Bool
    let openQuestions: Int
    let unclearSpeakers: Int
    let recordingOnly: Bool
    let transcriptOnly: Bool
    let suggestedAboveApply: Int
    let suggested: Int
}

struct MeetingSourceAudioSummary: Decodable, Equatable, Hashable {
    let sources: [String]
    let bytes: Int64
}

struct MeetingScreenPause: Decodable, Equatable, Hashable {
    let active: Bool
    let seconds: Double
    let summary: String

    var title: String {
        let label = active ? "Screen paused" : "Screen gap"
        return "\(label) · \(MeetingsFormat.clock(seconds))"
    }
}

struct OverviewMeeting: Decodable, Equatable, Hashable, Identifiable {
    var screenPause: MeetingScreenPause? = nil
    let id: String
    let title: String
    let start: String
    let end: String?
    let durationSec: Double?
    let day: String
    let project: String?
    let labels: [String]
    let hasTranscript: Bool
    let hasRecording: Bool
    let sourceAudio: MeetingSourceAudioSummary?
    let live: Bool
    let frames: Int
    let contextCount: Int
    let badges: MeetingBadges

    var displayTitle: String { title.trimmingCharacters(in: .whitespaces).isEmpty ? "Untitled meeting" : title }
    var startDate: Date? { MeetingsFormat.date(start) }
}

struct MeetingsOverview: Decodable, Equatable {
    struct ProjectCount: Decodable, Equatable, Hashable { let name: String; let meetings: Int }
    struct Count: Decodable, Equatable, Hashable { let id: String; let count: Int }
    struct NeedsYou: Decodable, Equatable {
        let noProject: [String]
        let questions: [Count]
        let suggestions: [Count]
        let total: Int
    }

    // No `generatedAt`: it changes on every read, so an unchanged list would never compare equal and would redraw.
    let days: Int
    let applyAbove: Double
    let meetings: [OverviewMeeting]
    /// Meetings that started before the window; nil from a CLI older than this field.
    let olderMeetings: Int?
    let projects: [ProjectCount]
    let needsYou: NeedsYou
}

/// `tools meetings revisions <id> --json`: one token per part of the detail pane. An equal token means the part
/// would read the same; nil means the source cannot tell, so the part reads again.
struct MeetingRevisions: Decodable, Equatable {
    let show: String?
    let transcript: String?
    let speakers: String?
    let timeline: String?
}

// MARK: - One record (`tools meetings show <id> --json`)

struct MeetingItem: Decodable, Equatable, Hashable, Identifiable {
    let id: String
    let kind: String
    var status: String
    let confidence: Double?
    let rules: [String]?
    let label: String?
    let fromSec: Double?
    let toSec: Double?
    let atSec: Double?
    let speaker: String?
    let candidates: [String]?
    let heard: String?
    var heardStem: String? = nil
    var proposedStem: String? = nil
    /// A term's spelling, or a question's proposed answer (the CLI writes `{answer, from}` for a question).
    @ProposedText var proposed: String?
    let meaning: String?
    /// A term read aloud from a document: its exact text replaces the heard words, with the source.
    let quote: Quote?
    let joined: String?
    let about: String?
    let question: String?
    let choices: [String]?
    let answer: String?
    var comment: String? = nil
    var group: String? = nil
    var decides: [String]? = nil
    let priority: Double?
    let evidence: [String: JSONValue]?

    struct Quote: Decodable, Equatable, Hashable { let text: String; let source: String }

    /// Where the item sits on the transcript clock.
    var seconds: Double? { fromSec ?? atSec }
    /// A term with nothing to confirm yet: no spelling, meaning or quoted line (the CLI's own rule in decide.ts).
    var needsSpelling: Bool { kind == "term" && proposed == nil && meaning == nil && quote == nil }
    /// A suggestion the reader decides here; a question is answered by ear, not decided.
    var isDecidable: Bool { status == "suggested" && kind != "question" }
    /// A plain confirm applies it: a range needs its speaker and a term its spelling. The button, the accessibility
    /// action, Return and "confirm all" all ask this, so none of them sends a confirm the CLI refuses.
    var canConfirm: Bool { isDecidable && !(kind == "speaker-range" && speaker == nil) && !needsSpelling }
    var departureText: String? {
        guard case .object(let event)? = evidence?["departure"],
              case .string(let name)? = event["name"] else { return nil }
        return "\(name) said goodbye at \(MeetingsFormat.clock(fromSec ?? 0))"
    }
    /// What named this speaker range, in sentences: each rule in the engine's words (`ruleNames`, the `rules.names`
    /// read; an id it lacks is left out, as a review row leaves it), the speaking indicator it ignored, the swap's
    /// skipped lines and a goodbye. Nil for another kind or when there is nothing to say.
    func speakerEvidenceText(ruleNames: [String: String]) -> String? {
        guard kind == "speaker-range" else { return nil }
        var parts = (rules ?? []).compactMap { ruleNames[$0] }
        if case .string(let ignored)? = evidence?["indicatorIgnored"] {
            parts.append("The speaking indicator was \(TranscriptLine.Indicator.ignoredWords(ignored)).")
        }
        if case .object(let swap)? = evidence?["swap"], case .array(let skipped)? = swap["skipped"] {
            parts.append("The swap skips \(Plural.count(skipped.count, "contradictory line")).")
        }
        if let departureText { parts.append(departureText + ".") }
        return parts.isEmpty ? nil : parts.joined(separator: " ")
    }
    var reason: String? {
        if case .string(let text)? = evidence?["reason"] { return text }
        return nil
    }

    var dictionaryTarget: String? {
        guard about == "dictionary", case .string(let item)? = evidence?["item"] else { return nil }
        return item
    }

    func dictionaryQuestion(in items: [MeetingItem]) -> MeetingItem? {
        items.last {
            guard (decides ?? []).contains($0.dictionaryTarget ?? ""),
                  case .string(let fixed)? = $0.evidence?["fixed"] else { return false }
            return fixed == answer
        }
    }

    var wordSuggestion: String? { about == "term" ? choices?.first : nil }
}

/// `proposed` on a meeting item: a string for a term, an object `{answer, from}` for a question (findings.ts). Both read
/// as text, so one shape the window does not use never stops the whole record from decoding.
@propertyWrapper
struct ProposedText: Decodable, Equatable, Hashable {
    var wrappedValue: String?

    init(wrappedValue: String?) { self.wrappedValue = wrappedValue }

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() {
            wrappedValue = nil
        } else if let text = try? value.decode(String.self) {
            wrappedValue = text
        } else {
            wrappedValue = try value.decode(Answer.self).answer
        }
    }

    private struct Answer: Decodable { let answer: String }
}

extension KeyedDecodingContainer {
    /// An absent `proposed` key is nil, as it was for the plain `String?` field.
    func decode(_ type: ProposedText.Type, forKey key: Key) throws -> ProposedText {
        try decodeIfPresent(type, forKey: key) ?? ProposedText(wrappedValue: nil)
    }
}

struct MeetingContextRef: Decodable, Equatable, Hashable, Identifiable {
    struct File: Decodable, Equatable, Hashable {
        struct Revision: Decodable, Equatable, Hashable { let commit: String; let text: String }
        let revision: Revision
    }
    var file: File? = nil
    let id: String
    let kind: String
    let ref: String
    let title: String?
    let note: String?
    let addedAt: String
}

struct MeetingRecordView: Decodable, Equatable {
    struct HistoryEntry: Decodable, Equatable { let at: String; let command: String; let change: String }
    var history: [HistoryEntry]? = nil
    struct Speakers: Decodable, Equatable { var labels: [String: String] }
    struct Recording: Decodable, Equatable {
        struct Display: Decodable, Equatable, Hashable { let id: Int; let name: String?; let frames: Int? }
        let frames: Int?
        let status: String?
        let displays: [Display]?
        /// Why a stopped recording stopped: "requested", "paused", "failed" or "error".
        let stopReason: String?
    }

    let id: String
    var title: String
    var seats: MeetingSeats? = nil
    var project: String?
    /// The engine mode saved on this meeting (`meeting.mode`); nil: its project's, else each command's default.
    var mode: String? = nil
    var labels: [String]
    let start: String
    let end: String?
    var items: [MeetingItem]
    let context: [MeetingContextRef]
    struct Review: Decodable, Equatable {
        struct Listen: Decodable, Equatable {
            struct SpotCheck: Decodable, Equatable { let at: String; let answered: Int; let changed: Int; let questionIds: [String] }
            var spotChecks: [SpotCheck]?
        }
        var listen: Listen?
    }
    var review: Review? = nil
    var speakers: Speakers
    struct Person: Decodable, Equatable {
        struct Stay: Decodable, Equatable { var fromSec: Double; var toSec: Double?; var source: String; var confidence: Double?; var leaveSource: String? = nil }
        var name: String; var from: [String]?
        var isSelf: Bool? = nil
        var firstSeenSec: Double? = nil
        var stays: [Stay]? = nil
        private enum CodingKeys: String, CodingKey { case name, from, isSelf = "self", firstSeenSec, stays }
    }
    struct Evidence: Decodable, Equatable {
        struct Indicator: Decodable, Equatable { var tSec: Double; var validUntilSec: Double?; var speaking: [String]; var speakingUnknown: Bool?; var reason: String?; var muted: [String]? }
        var indicator: [Indicator]?
        struct Voice: Decodable, Equatable {
            struct Match: Decodable, Equatable {
                struct Candidate: Decodable, Equatable { let person: String; let score: Double }
                let model: String; let candidates: [Candidate]; let person: String?; let quality: String; let reason: String
            }
            let lines: [String: Match]
        }
        var voice: Voice?
        /// How the sound's two channels hold the voices (`calibrateChannels`, src/utils/meetings/energy.ts):
        /// "left-mic" or "right-mic", or "unknown" when the channels do not separate them.
        struct Channels: Decodable, Equatable { var layout: String? }
        var channels: Channels?
    }
    var evidence: Evidence? = nil
    struct Stay: Decodable, Equatable { var name: String; var fromSec: Double; var toSec: Double }
    struct Attendance: Decodable, Equatable { var from: String; var people: [Stay] }
    var participants: [Person]? = nil
    var attendance: Attendance? = nil
    let recording: Recording?
    let sources: [String: JSONValue]
    var copySource: String? {
        guard let entry = history?.first, entry.command == "duplicate" else { return nil }
        return entry.change.replacingOccurrences(of: "duplicated from ", with: "").replacingOccurrences(of: " without items", with: "")
    }

    var displayTitle: String { title.trimmingCharacters(in: .whitespaces).isEmpty ? "Untitled meeting" : title }
}

// MARK: - Transcript (`tools meetings transcript <id> --format json`)

struct TranscriptWord: Decodable, Equatable, Hashable {
    struct Range: Decodable, Equatable, Hashable { let location: Int; let length: Int }
    let range: Range
    let startSec: Double
    let endSec: Double
    let sourceId: String

    func heardRange(at position: Double, in text: String) -> NSRange? {
        let count = (text as NSString).length
        guard startSec.isFinite, endSec.isFinite, startSec >= 0, endSec > startSec,
              position >= startSec, position < endSec, range.location >= 0, range.length > 0,
              range.length <= count, range.location <= count - range.length else { return nil }
        return NSRange(location: range.location, length: range.length)
    }
}

struct TranscriptWordTimingStatus: Decodable, Equatable {
    struct Source: Decodable, Equatable { let modelId: String; let kind: String }
    let state: String
    let revision: String
    let sources: [Source]
}

struct TranscriptLine: Decodable, Equatable, Hashable, Identifiable {
    struct Indicator: Decodable, Equatable, Hashable {
        let names: [String]
        let ignored: String?
        var text: String {
            let names = names.isEmpty ? "No named indicator" : names.joined(separator: ", ")
            return ignored.map { "\(names) · stuck, ignored (\($0))" } ?? names
        }
    }
    var indicator: Indicator? = nil
    let id: String?
    let startSec: Double?
    let speaker: String
    let text: String
    /// When the line stops being heard: the next timed line's start (G-TR-1). `meeting.transcript` sends it; the
    /// command `transcript --format json` leaves it out, and the transcript blocks compute it then.
    var endSec: Double? = nil
    var words: [TranscriptWord]? = nil
    var confidence: Double? = nil
    var suggestedSpeaker: String? = nil
    /// `voice` when the line's suggested name comes from the voice model; `nameScore` is that match's cosine.
    var nameSource: String? = nil
    var nameScore: Double? = nil
    var sourceIndex: Int? = nil
    var questioned: Bool? = nil
    var speakerReviewOnly: Bool? = nil
    var guess: Bool? = nil
    var band: String? = nil
    /// The open speaker question on the line: the source label it is about and the answers on offer. `speaker` holds
    /// the export's mark (`[unclear: "<label>"; 1) … 2) …]`), which is never drawn as a name.
    struct Unclear: Decodable, Equatable, Hashable {
        let label: String
        let readings: [String]
    }
    var unclear: Unclear? = nil
    /// The voices a confirmed answer heard together on the line ("several voices").
    var voices: [String]? = nil
    /// A person said that several people speak on this line, and nobody named them.
    var several: Bool? = nil
    var rowID: String { id ?? "\(startSec ?? -1)-\(speaker)-\(text.prefix(24))" }

    /// Who said the line, as the window draws it (window audit H2a): a name, a guess with its percent, or an open
    /// question with the answers on offer. Read from the typed fields, never from the marks in `speaker`.
    var who: TranscriptSpeaker {
        if let voices, !voices.isEmpty { return .name(voices.joined(separator: " + ")) }
        if several == true { return .name("Several voices") }
        // The source of a score cannot turn a tentative result into a named line.
        if band != "confirmed", guess == true || band == "guess" || speakerReviewOnly == true, let name = suggestedSpeaker {
            return .guess(name, percent: confidence.map { Int(($0 * 100).rounded()) })
        }
        if nameSource == "voice", band == "applied", let name = suggestedSpeaker { return .voice(name) }
        if band == "applied", let name = suggestedSpeaker { return .name(name) }
        if let unclear { return .open(label: unclear.label, candidates: unclear.readings) }
        if band == "open" { return .open(label: nil, candidates: []) }
        return .name(speaker)
    }
}

/// Who said a transcript line, in one of three states that look different (ux genesiscz.md 12a): a name, a guess (the
/// name with its percent, in the tentative hue), or an open question ("Who is this?" in the ask hue, the candidates as
/// answers).
enum TranscriptSpeaker: Hashable {
    case name(String)
    case guess(String, percent: Int?)
    /// A name the voice model gave: a suggestion until a person confirms it (the waveform mark, the tentative hue).
    case voice(String)
    /// `label`: the source label the question is about, nil when the engine did not send it.
    case open(label: String?, candidates: [String])

    /// The words a chip shows: the name, the guessed name, or "Who is this?".
    var title: String {
        switch self {
        case .name(let name): return name.isEmpty ? "Unknown voice" : name
        case .guess(let name, _), .voice(let name): return name
        case .open: return "Who is this?"
        }
    }

    /// The name the person colour and the initials come from; empty for an open question, which takes the neutral "?".
    var personName: String {
        switch self {
        case .name(let name), .guess(let name, _), .voice(let name): return name
        case .open: return ""
        }
    }

    var isGuess: Bool { if case .guess = self { return true } else { return false } }
    var isVoice: Bool { if case .voice = self { return true } else { return false } }
    var isOpen: Bool { if case .open = self { return true } else { return false } }
}

struct MeetingTranscript: Decodable, Equatable {
    struct Preview: Decodable, Equatable { let threshold: Double; let entries: [TranscriptLine] }
    var previews: [Preview]? = nil
    let meeting: String
    let entries: [TranscriptLine]
    var wordTimings: TranscriptWordTimingStatus? = nil
}

// MARK: - Speakers (`tools meetings speakers stats <id> --json`)

struct SpeakerStat: Decodable, Equatable, Hashable, Identifiable {
    let label: String
    let origin: String?
    let turns: Int
    let lines: Int
    let words: Int?
    let spokenSec: Double
    let firstSec: Double?
    let lastSec: Double?
    var id: String { label }
}

extension SpeakerStat {
    /// One label of `meeting.speakers` as a speaker row shows it (its spans go to the talk-time lanes instead).
    init(_ speaker: MeetingsAPI.MeetingSpeakers.Speaker) {
        self.init(label: speaker.label, origin: speaker.origin, turns: speaker.turns, lines: speaker.lines,
                  words: speaker.words, spokenSec: speaker.spokenSec, firstSec: speaker.firstSec, lastSec: speaker.lastSec)
    }
}

struct SpeakerStats: Decodable, Equatable {
    let speakers: [SpeakerStat]
    /// Signs about single labels (`several-people`, `label-drift`); nil from a CLI older than them.
    let hints: [SpeakerHint]?
}

/// A sign about one label from `speakers stats`, with how strong it is ("weak", "normal", "strong"). The fields after
/// `strength` belong to some kinds only (`SpeakerHint` in src/utils/transcribe/speakers.ts).
struct SpeakerHint: Decodable, Equatable, Hashable {
    /// Lines in a row that break an attendance rule (`absent-speaker`, `sole-attendee`): where they are, and who was in
    /// the call meanwhile (the candidates for the voice, on `absent-speaker` ranges).
    struct Range: Decodable, Equatable, Hashable {
        let lines: Int
        var fromSec: Double? = nil
        var toSec: Double? = nil
        var present: [String]? = nil
    }
    /// A goodbye after which the label speaks again (`leave-then-continues`).
    struct Leave: Decodable, Equatable, Hashable { let atSec: Double }

    let kind: String
    let label: String?
    let share: Double?
    let strength: String?
    /// The person a `label-drift` or `sole-attendee` hint names, and whether that person is the recording user.
    let person: String?
    let isSelf: Bool?
    /// Where a `label-drift` label stayed silent while its person was in the call.
    let fromSec: Double?
    let toSec: Double?
    let ranges: [Range]?
    let leaves: [Leave]?
    /// The label beside a `split-voice` turn.
    let neighbour: String?

    enum CodingKeys: String, CodingKey {
        case kind, label, share, strength, person, fromSec, toSec, ranges, leaves, neighbour
        case isSelf = "self"
    }
}

// MARK: - Screen timeline (`tools meetings screen <id> --timeline --json`)

struct OcrBox: Decodable, Equatable, Hashable, Sendable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let text: String
    let confidence: Double
}

struct TimelineFrame: Decodable, Equatable, Hashable, Identifiable, Sendable {
    let file: String
    let path: String
    let at: String
    let meetingSec: Double
    let displayId: Int?
    let width: Double
    let height: Double
    let lineCount: Int
    var focusedDisplayId: Int? = nil
    /// Taken while the source had stopped: no second of the transcript is its time, `meetingSec` only its place.
    var inPause: Bool? = nil
    let changed: [OcrBox]
    let lines: [OcrBox]?
    var id: String { file }
    var timeText: String { inPause == true ? "in a pause" : MeetingsFormat.clock(meetingSec) }
}

struct ScreenTimeline: Decodable, Equatable {
    struct CaptureSpan: Decodable, Equatable { let fromSec: Double; let toSec: Double }
    struct DisplayCaptureSpan: Decodable, Equatable { let displayId: Int; let fromSec: Double; let toSec: Double }
    struct Display: Decodable, Equatable, Hashable { let id: Int?; let name: String?; let frames: Int }
    struct FocusSpan: Decodable, Equatable { let displayId: Int; let fromSec: Double; let toSec: Double? }
    var focusSpans: [FocusSpan]? = nil
    let meeting: String
    let folder: String
    let displays: [Display]
    let frames: [TimelineFrame]
    var recordingSpans: [CaptureSpan]? = nil
    var displaySpans: [DisplayCaptureSpan]? = nil
}

// MARK: - Project proposals (`tools meetings assign proposals <id> --json`)

struct AssignProposals: Decodable, Equatable {
    struct Project: Decodable, Equatable, Hashable {
        let project: String
        let score: Double
        /// Why it is proposed, one sentence each, the strongest first. An older tool does not send it.
        var because: [String]?
    }
    struct Label: Decodable, Equatable, Hashable { let project: String; let label: String }
    struct Body: Decodable, Equatable {
        let projects: [Project]
        /// The project the reasons point to clearly. It is a guess: only a pick sets the project.
        var likely: String?
        let labels: [Label]
    }

    let proposals: Body
}

// MARK: - Config (`tools meetings config show --json`)

/// A display policy: "all", "follow-focus", "main", or a screen index.
struct DisplayPolicy: Decodable, Equatable, Hashable {
    let value: String

    init(_ value: String) { self.value = value }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let text = try? container.decode(String.self) {
            value = text
        } else {
            value = String(try container.decode(Int.self))
        }
    }
}

struct PairedBy: Codable, Equatable, Hashable {
    let kind: String
    let entryId: String?
    let calendar: String?
    let title: String?
    let start: String?
    let meetingId: String?
    let at: String?
    let note: String?
    var from: String? = nil
}

struct PairedPerson: Decodable, Equatable, Hashable, Identifiable {
    var role: String? = nil
    var aliases: [String]? = nil
    let name: String
    let email: String?
    let pairedBy: [PairedBy]
    var id: String { email ?? name }
    var label: String { email.map { "\(name) <\($0)>" } ?? name }
}

struct DictionaryEntry: Decodable, Equatable, Hashable, Identifiable {
    let type: String
    let value: String
    let substitution: String?
    let spoken: [String]?
    let meaning: String?
    /// A fix that matches only the exact letter case.
    let caseSensitive: Bool?
    let level: String?
    var id: String { "\(type):\(value)" }
}

struct ProjectSettings: Decodable, Equatable {
    struct Match: Decodable, Equatable {
        struct Calendar: Decodable, Equatable { let calendars: [String] }
        struct Title: Decodable, Equatable { let words: [String] }
        let calendar: Calendar?
        let title: Title?
        let people: [PairedPerson]
    }
    struct Dictionary: Decodable, Equatable { let entries: [DictionaryEntry] }
    struct Export: Decodable, Equatable { let folder: String }

    let labels: [String]
    let match: Match?
    let dictionary: Dictionary?
    let export: Export?
}

struct MeetingsSettings: Decodable, Equatable {
    struct Global: Decodable, Equatable {
        struct Capture: Decodable, Equatable {
            let displays: DisplayPolicy
            let activeFps: Double
            let idleFps: Double
            let threshold: Double
            let retentionDays: Int
            /// `failing-and-recovered`, `failing` or `off`; absent in a config written before the key.
            let failureNotices: String?
            var soundWithoutScreen: Bool?
            /// `notify`, `store` or `off`; absent from a CLI older than the key.
            var quietMicrophone: String?
            struct Recorders: Decodable, Equatable {
                struct Native: Decodable, Equatable {
                    struct Audio: Decodable, Equatable {
                        /// `call`, `system` or `off`; absent from a CLI older than the key.
                        var follow: String?
                        var micDevice: String?
                    }
                    var audio: Audio?
                }
                var native: Native?
            }
            var recorders: Recorders?
            struct Levels: Decodable, Equatable {
                let enabled: Bool
                let intervalSec: Int
            }
            var levels: Levels?
        }
        struct Assign: Decodable, Equatable {
            let ask: Bool
            let lookbackHours: Int
            let maxProposals: Int
            let calendarSlackMin: Int
            /// Absent in a config written before these keys: the defaults of today.
            let calendarLookbehindHours: Int?
            let folderWaitDays: Int?
            let retryFailedMin: Int?

            static let defaultCalendarLookbehindHours = 3
            static let defaultFolderWaitDays = 14
            static let defaultRetryFailedMin = 10
        }
        struct Suggest: Decodable, Equatable { let applyAbove: Double }
        struct Dictionary: Decodable, Equatable { let entries: [DictionaryEntry] }
        struct Export: Decodable, Equatable {
            /// beside, refuse or replace: what an export does with a note someone edited.
            let ifEdited: String
            static let defaultIfEdited = "beside"
        }

        let language: String
        let capture: Capture
        let assign: Assign
        let suggest: Suggest
        let dictionary: Dictionary
        /// Nil from a CLI older than `global.export`.
        let export: Export?
    }
    struct Source: Decodable, Equatable {
        struct Folders: Decodable, Equatable { let folders: [String] }
        struct AutoRecord: Decodable, Equatable {
            let enabled: Bool
            let notify: Bool
            var permissionCard: Bool?
        }
        let match: [String: Folders]
        let autoRecord: AutoRecord
        let preserveAudio: Bool?
    }
    struct Language: Decodable, Equatable {
        struct Fillers: Decodable, Equatable {
            let sounds: [String]
            let words: [String]
        }
        let ocr: [String]
        /// Absent in a config written before the key, and for a custom language without a list.
        let fillers: Fillers?
    }

    let global: Global
    let projects: [String: ProjectSettings]
    let sources: [String: Source]
    let languages: [String: Language]

    var projectNames: [String] { projects.keys.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending } }
    var wispr: Source? { sources["wisprflow"] }
    /// Nil from a CLI that has no source of its own recorder.
    var recorder: Source? { sources["recorder"] }
    var meetingLanguage: Language? { languages[global.language] }
}

struct ConfigShow: Decodable, Equatable {
    let path: String
    let value: MeetingsSettings
    /// The same value as JSON, so a write can name the value it replaces (`config set --expect`).
    let raw: JSONValue

    private enum CodingKeys: String, CodingKey { case path, value }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        path = try container.decode(String.self, forKey: .path)
        value = try container.decode(MeetingsSettings.self, forKey: .value)
        raw = try container.decode(JSONValue.self, forKey: .value)
    }
}

// MARK: - Capture cost (`tools meetings record cost --json`)

struct CaptureCost: Decodable, Equatable {
    struct Observed: Decodable, Equatable {
        let meeting: String
        let displays: Int
        let minutes: Double
        let frames: Int
        let framesPerMin: Double
        let cpuSecPerMin: Double
    }
    /// One choice and its worst CPU cost: a display policy ("all", "main", a screen index) or a frame rate (0.5).
    struct Choice<Value: Decodable & Equatable>: Decodable, Equatable {
        let value: Value
        let maxCpuSecPerMin: Double
    }
    struct Threshold: Decodable, Equatable {
        let value: Double
        let keptShare: Double?
        let cpuSecPerMin: Double?
    }

    let keptFrameCpuMs: Double
    let source: String
    let observed: Observed?
    let displays: [Choice<DisplayPolicy>]
    let activeFps: [Choice<Double>]
    let idleFps: [Choice<Double>]
    let threshold: [Threshold]
    let thresholdNote: String?

    func displayCost(_ policy: String) -> Double? {
        displays.first { $0.value.value == policy }?.maxCpuSecPerMin
    }
}

// MARK: - Match preview (`tools meetings projects preview --json`)

struct MatchPreviewRow: Decodable, Equatable, Hashable, Identifiable {
    let id: String
    let title: String
    let start: String
    let project: String?
    let now: [String]
    let draft: [String]
    let changed: Bool
}

// MARK: - Dictionary (`dictionary show --json`, `dictionary test --json`)

struct DictionaryShow: Decodable, Equatable {
    let entries: [DictionaryEntry]
}

struct PhraseTest: Decodable, Equatable {
    struct Line: Decodable, Equatable {
        let index: Int
        let startSec, endSec: Double?
        let speaker, before, after: String
    }
    struct Suggestion: Decodable, Equatable, Hashable { let heard: String; let value: String; let score: Double }
    let phrase: String
    let text: String
    let fired: [DictionaryEntry]
    let suggestions: [Suggestion]
    var lines: [Line]? = nil
    /// With `lines`: every line the draft changes. A service older than the limit sends neither field.
    var totalChanged: Int? = nil
    /// True when `lines` stops at the service's limit before `totalChanged`.
    var truncated: Bool? = nil
}

// MARK: - A decision (`tools meetings confirm|reject <id> <items> --json`)

struct DecideResult: Decodable, Equatable {
    struct Skip: Decodable, Equatable { let id: String; let reason: String }
    let decided: [String]
    /// What `reopen --token` takes; nil from a CLI older than it.
    let token: String?
    let skipped: [Skip]
}

// MARK: - Export (`tools meetings export <id> --json`)

struct ExportResult: Decodable, Equatable {
    let meeting: String
    let folder: String
    let path: String
    let bytes: Int
    let replaced: Bool
    /// create, replace, beside or refuse; nil from a CLI older than it.
    let action: String?
    /// The edited note the export left as it was (`beside`).
    let kept: String?
    let written: Bool
    let warning: String?

    /// The note's words: "Exported", "Replaced", or the new note beside the edited one.
    var noticeText: String {
        let name = (path as NSString).lastPathComponent
        if action == "beside" { return "Exported \(name) beside your edited note" }
        return "\(replaced ? "Replaced" : "Exported") \(name)"
    }
}

// MARK: - Any JSON value, for the few open-ended fields

enum JSONValue: Decodable, Equatable, Hashable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case array([JSONValue])
    case object([String: JSONValue])
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else {
            self = .object(try container.decode([String: JSONValue].self))
        }
    }

    /// The value at a config path, or null where the path ends.
    func at(_ path: [String]) -> JSONValue {
        guard let first = path.first else { return self }
        guard case .object(let fields) = self, let next = fields[first] else { return .null }
        return next.at(Array(path.dropFirst()))
    }

    /// The same JSON with `value` at `path`; the objects on the way are made.
    func setting(_ path: [String], to value: JSONValue) -> JSONValue {
        guard let first = path.first else { return value }
        var fields: [String: JSONValue] = [:]
        if case .object(let existing) = self { fields = existing }
        fields[first] = (fields[first] ?? .null).setting(Array(path.dropFirst()), to: value)
        return .object(fields)
    }

    /// A value the page writes, as JSON (null when it is not JSON).
    init(foundation value: Any) {
        let text = MeetingsCLI.jsonArgument(value)
        self = (try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))) ?? .null
    }

    /// The value as Foundation objects, for `MeetingsCLI.jsonArgument`.
    var foundation: Any {
        switch self {
        case .string(let text): return text
        case .number(let number): return number
        case .bool(let flag): return flag
        case .array(let values): return values.map(\.foundation)
        case .object(let fields): return fields.mapValues(\.foundation)
        case .null: return NSNull()
        }
    }
}

// MARK: - Formatting

enum MeetingsFormat {
    private static let iso: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private static let isoPlain = ISO8601DateFormatter()

    static func date(_ text: String?) -> Date? {
        guard let text else { return nil }
        return iso.date(from: text) ?? isoPlain.date(from: text)
    }

    /// "Today", "Yesterday", else "Mon 2 Nov", from a `YYYY-MM-DD` day.
    static func dayTitle(_ day: String, now: Date = Date(), calendar: Calendar = .current) -> String {
        let parser = DateFormatter()
        parser.calendar = calendar
        parser.timeZone = calendar.timeZone
        parser.locale = Locale(identifier: "en_US_POSIX")
        parser.dateFormat = "yyyy-MM-dd"
        guard let date = parser.date(from: day) else { return day }
        if calendar.isDate(date, inSameDayAs: now) { return "Today" }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) {
            return "Yesterday"
        }
        let out = DateFormatter()
        out.calendar = calendar
        out.timeZone = calendar.timeZone
        out.locale = Locale(identifier: "en_GB")
        out.dateFormat = calendar.isDate(date, equalTo: now, toGranularity: .year) ? "EEE d MMM" : "EEE d MMM yyyy"
        return out.string(from: date)
    }

    /// "15:00".
    static func time(_ text: String?) -> String {
        guard let date = date(text) else { return "" }
        let out = DateFormatter()
        out.locale = Locale(identifier: "en_GB")
        out.dateFormat = "HH:mm"
        return out.string(from: date)
    }

    /// "18:32:07": when a line of a log was written, in local time.
    static func clockTime(_ text: String?) -> String {
        guard let date = date(text) else { return "" }
        let out = DateFormatter()
        out.locale = Locale(identifier: "en_GB")
        out.dateFormat = "HH:mm:ss"
        return out.string(from: date)
    }

    /// "Today 18:32", "Yesterday 09:05", "Mon 2 Nov 14:00": when a journal entry was made, in local time.
    static func dayTime(_ text: String?, now: Date = Date(), calendar: Calendar = .current) -> String {
        guard let date = date(text) else { return "" }
        let day = DateFormatter()
        day.calendar = calendar
        day.timeZone = calendar.timeZone
        day.locale = Locale(identifier: "en_US_POSIX")
        day.dateFormat = "yyyy-MM-dd"
        let clock = DateFormatter()
        clock.locale = Locale(identifier: "en_GB")
        clock.timeZone = calendar.timeZone
        clock.dateFormat = "HH:mm"
        return "\(dayTitle(day.string(from: date), now: now, calendar: calendar)) \(clock.string(from: date))"
    }

    /// "1:49:48" or "05:09": the same text the CLI and the review rows print (`formatClock`, src/utils/transcribe/
    /// render.ts; candidate 7 of the architecture review), so a time reads the same in the terminal and the window.
    static func clock(_ seconds: Double) -> String {
        let total = max(0, Int(seconds.rounded(.down)))
        let h = total / 3600, m = (total % 3600) / 60, s = total % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%02d:%02d", m, s)
    }

    /// "1 s", "0.5 s": a short setting's seconds.
    static func seconds(_ value: Double) -> String {
        value == value.rounded() ? "\(Int(value)) s" : String(format: "%.1f s", value)
    }

    /// "1 h 05 min", "42 min", "50 s".
    static func length(_ seconds: Double?) -> String? {
        guard let seconds, seconds > 0 else { return nil }
        if seconds < 60 { return "\(Int(seconds.rounded())) s" }
        let minutes = Int((seconds / 60).rounded())
        if minutes < 60 { return "\(minutes) min" }
        return String(format: "%d h %02d min", minutes / 60, minutes % 60)
    }

    /// "2.7 s CPU per minute".
    static func cpu(_ seconds: Double) -> String {
        seconds < 10 ? String(format: "%.1f s CPU per minute", seconds) : String(format: "%.0f s CPU per minute", seconds)
    }
}

struct MeetingSeats: Codable, Equatable, Hashable {
    /// Keep the representation of a whole-meeting string when another row changes.
    struct Room: Codable, Equatable, Hashable {
        var name: String
        var fromSec: Double?
        var toSec: Double?
        private var wasString: Bool

        init(_ name: String) {
            self.name = name
            wasString = true
        }

        enum CodingKeys: String, CodingKey { case name, fromSec, toSec }

        init(from decoder: Decoder) throws {
            if let value = try? decoder.singleValueContainer().decode(String.self) {
                self.init(value)
            } else {
                let row = try decoder.container(keyedBy: CodingKeys.self)
                self.init(try row.decode(String.self, forKey: .name))
                fromSec = try row.decodeIfPresent(Double.self, forKey: .fromSec)
                toSec = try row.decodeIfPresent(Double.self, forKey: .toSec)
                wasString = false
            }
        }

        func encode(to encoder: Encoder) throws {
            if wasString && fromSec == nil && toSec == nil {
                var value = encoder.singleValueContainer()
                try value.encode(name)
            } else {
                var row = encoder.container(keyedBy: CodingKeys.self)
                try row.encode(name, forKey: .name)
                try row.encodeIfPresent(fromSec, forKey: .fromSec)
                try row.encodeIfPresent(toSec, forKey: .toSec)
            }
        }
    }

    struct Remote: Codable, Equatable, Hashable {
        var name: String = ""
        var label: String? = nil
        var fromSec: Double? = nil
        var toSec: Double? = nil
    }
    struct Microphone: Codable, Equatable, Hashable {
        var id: String = "self"
        var label: String? = nil
        var people: [String] = []
        var deviceId: String? = nil
    }
    var roomRows: [Room]
    var remote: [Remote]
    var microphones: [Microphone]?

    enum CodingKeys: String, CodingKey { case roomRows = "room", remote, microphones }

    init(room: [String] = [], remote: [Remote] = [], microphones: [Microphone]? = nil) {
        self.roomRows = room.map(Room.init)
        self.remote = remote
        self.microphones = microphones
    }

    init(from decoder: Decoder) throws {
        let rows = try decoder.container(keyedBy: CodingKeys.self)
        roomRows = try rows.decodeIfPresent([Room].self, forKey: .roomRows) ?? []
        remote = try rows.decodeIfPresent([Remote].self, forKey: .remote) ?? []
        microphones = try rows.decodeIfPresent([Microphone].self, forKey: .microphones)
        if let problem = intervalProblem(allowEmptyRemote: true) {
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: problem))
        }
    }

    func intervalProblem(allowEmptyRemote: Bool = false) -> String? {
        var intervals: [String: [(start: Double, end: Double)]] = [:]
        func check(_ name: String, _ from: Double?, _ to: Double?, allowEmpty: Bool) -> String? {
            let start = from ?? 0
            let end = to ?? .infinity
            guard start.isFinite, start >= 0, to?.isFinite != false, end >= start else {
                return "\(name): Enter finite, nonnegative seat times with the leave after the join."
            }
            if end == start { return allowEmpty ? nil : "\(name): Enter a leave time after the join." }
            let key = PeopleText.personKey(name)
            if intervals[key]?.contains(where: { $0.start < end && start < $0.end }) == true {
                return "\(name): Two seat intervals overlap."
            }
            intervals[key, default: []].append((start, end))
            return nil
        }
        for row in roomRows {
            if let issue = check(row.name, row.fromSec, row.toSec, allowEmpty: false) { return issue }
        }
        for row in remote {
            if let issue = check(row.name, row.fromSec, row.toSec, allowEmpty: allowEmptyRemote) { return issue }
        }
        return nil
    }

    /// Name-only callers edit membership. Retain all intervals of each name they keep.
    var room: [String] {
        get { Self.names(roomRows.map(\.name)) }
        set {
            let existing = Dictionary(grouping: roomRows, by: { PeopleText.personKey($0.name) })
            roomRows = Self.names(newValue).flatMap { existing[PeopleText.personKey($0)] ?? [Room($0)] }
        }
    }

    static func names(_ names: [String]) -> [String] {
        var seen = Set<String>()
        return names.filter { seen.insert(PeopleText.personKey($0)).inserted }
    }
}

extension MeetingSeats.Remote {
    init(from decoder: Decoder) throws {
        if let name = try? decoder.singleValueContainer().decode(String.self) {
            self.init(name: name)
        } else {
            let row = try decoder.container(keyedBy: CodingKeys.self)
            self.init(name: try row.decode(String.self, forKey: .name),
                      label: try row.decodeIfPresent(String.self, forKey: .label),
                      fromSec: try row.decodeIfPresent(Double.self, forKey: .fromSec),
                      toSec: try row.decodeIfPresent(Double.self, forKey: .toSec))
        }
    }
}

/// One saved engine threshold for the transcript and both settings surfaces. No window copy is written.
@Observable @MainActor
final class MeetingsApplyThreshold {
    static let path = "global.suggest.applyAbove"
    static let segments = ["global", "suggest", "applyAbove"]
    static let legacyKey = "meetings.transcript.applyAbove"
    static let shared: MeetingsApplyThreshold = {
        let model = MeetingsApplyThreshold(migrates: !CommandLine.arguments.contains("--snapshot"))
        if MeetingsService.shared != nil { Task { await model.load() } }
        return model
    }()
    private(set) var percent: Double?
    private var saved: Double?
    private(set) var busy = false
    private(set) var failure: Error?
    private let defaults: UserDefaults
    private let migrates: Bool
    @ObservationIgnored private var watcher: DirectoryWatcher?
    @ObservationIgnored private var reloadPending = false
    @ObservationIgnored var read: () async throws -> MeetingsAPI.ConfigRead.Result
    @ObservationIgnored var write: (Double, Double) async throws -> Double
    @ObservationIgnored var stored: (String) async throws -> JSONValue = { file in
        try await Task.detached {
            let decoder = JSONDecoder(); decoder.allowsJSON5 = true
            do { return try decoder.decode(JSONValue.self, from: Data(contentsOf: URL(fileURLWithPath: file))) }
            catch CocoaError.fileReadNoSuchFile { return .null }
        }.value
    }

    init(defaults: UserDefaults = .standard, migrates: Bool = true,
         read: @escaping () async throws -> MeetingsAPI.ConfigRead.Result = {
             guard let service = MeetingsService.shared else { throw MeetingsService.Unavailable(reason: "The Meetings service is unavailable") }
             return try await service.call(MeetingsAPI.ConfigRead.self, .init(path: nil))
         }, write: @escaping (Double, Double) async throws -> Double = { value, previous in
             guard let service = MeetingsService.shared else { throw MeetingsService.Unavailable(reason: "The Meetings service is unavailable") }
             let result = try await service.call(MeetingsAPI.ConfigSet.self, .init(path: path, value: .number(value), expect: .number(previous)))
             guard case .number(let saved) = result.value else { throw MeetingsService.Unavailable(reason: "The saved threshold was missing") }
             return saved
         }) {
        self.defaults = defaults; self.migrates = migrates; self.read = read; self.write = write
    }

    func load(clearFailure: Bool = true) async {
        // A file event that lands while a read or write is in flight may name a value that operation never saw.
        guard !busy else { reloadPending = true; return }
        busy = true
        await readSaved(clearFailure: clearFailure)
        busy = false
        await reloadIfPending()
    }

    /// Runs the one refresh that arrived while the threshold was busy, after that operation finished.
    private func reloadIfPending() async {
        guard reloadPending else { return }
        reloadPending = false
        await load(clearFailure: false)
    }

    private func readSaved(clearFailure: Bool) async {
        do {
            let config = try await read()
            guard case .number(var value) = config.value.at(Self.segments) else { return }
            if migrates, let old = defaults.object(forKey: Self.legacyKey) as? NSNumber {
                // Only a genuinely absent saved engine key accepts the old window value, even if both equal 70%.
                let raw = try await stored(config.path)
                if raw.at(Self.segments) == .null {
                    value = try await write(min(1, max(0, old.doubleValue / 100)), value)
                }
                defaults.removeObject(forKey: Self.legacyKey)
            }
            saved = value; percent = value * 100
            if clearFailure { failure = nil }
            if watcher == nil, config.path.hasPrefix("/") {
                let file = DirectoryWatcher.normalizedEventPath(config.path)
                watcher = DirectoryWatcher(paths: [URL(fileURLWithPath: file).deletingLastPathComponent().path], latency: 0.3,
                                           accepts: { $0 == file }) { [weak self] _ in
                    Task { @MainActor in await self?.load(clearFailure: false) }
                }
            }
        } catch { failure = error }
    }

    func set(_ next: Double) async {
        guard !busy, let previous = saved else { return }
        busy = true; failure = nil
        do { let value = try await write(next / 100, previous); saved = value; percent = value * 100 }
        catch {
            failure = error
            // A stale refusal may name another editor's saved value. Show that, or retain our last saved value.
            if let config = try? await read(), case .number(let value) = config.value.at(Self.segments) {
                saved = value; percent = value * 100
            }
        }
        busy = false
        await reloadIfPending()
    }
}
