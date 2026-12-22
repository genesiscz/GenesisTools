import Foundation

// MARK: - The summary of a meeting: the Swift mirror of `meeting.summary*` (src/meetings/lib/summary-schema.ts).

/// A saved summary: what a model wrote about one version of the transcript, each point with the lines it rests on.
struct MeetingSummary: Decodable, Equatable {
    struct CitedLine: Decodable, Equatable {
        /// The line's index in the source transcript, the same number the transcript's `sourceIndex` holds.
        let line: Int
        var startSec: Double?
        /// `startSec` as the engine prints it.
        var at: String?
        /// As the transcript showed it to the model, with its marks: `[Name: 60 %]` is a guess.
        let speaker: String
        let text: String

        /// "00:09", or nil for a line without a time.
        var time: String? { at ?? startSec.map(MeetingsFormat.clock) }
        var who: TranscriptSpeaker { TranscriptSpeaker(marked: speaker) }
    }

    struct Owner: Decodable, Equatable {
        let name: String
        /// No cited line shows the name, or shows it only as a guess.
        let guess: Bool

        var who: TranscriptSpeaker { guess ? .guess(name, percent: nil) : .name(name) }
    }

    struct Point: Decodable, Equatable {
        let text: String
        let lines: [CitedLine]
        /// Who has to do it; only an ask has one.
        var owner: Owner?
    }

    struct Read: Decodable, Equatable {
        let revision: String
        let lines: Int
    }

    enum Section: String, CaseIterable, Identifiable {
        case decisions, asks, questions
        var id: String { rawValue }

        var title: String {
            switch self {
            case .decisions: "Decisions"
            case .asks: "Asks"
            case .questions: "Open questions"
            }
        }
    }

    let madeAt: String
    let transcript: Read
    var model: String?
    let decisions: [Point]
    let asks: [Point]
    let questions: [Point]
    /// Points of the model's answer that cited no line or a line that does not exist.
    let dropped: Int

    func points(_ section: Section) -> [Point] {
        switch section {
        case .decisions: decisions
        case .asks: asks
        case .questions: questions
        }
    }

    /// The sections with a point, in reading order; an empty one is not shown.
    var sections: [Section] { Section.allCases.filter { !points($0).isEmpty } }

    var hasGuess: Bool {
        sections.flatMap(points).contains { $0.owner?.guess == true || $0.lines.contains { $0.who.isGuess } }
    }
}

extension TranscriptSpeaker {
    /// A speaker with the marks an exported transcript carries (`guessMarker` and `unclearMarker`,
    /// src/utils/transcribe/apply.ts): `[Name: 60 %]` and `[Name]` are guesses, `[unclear: "Speaker 5"; 1) … 2) …]` is
    /// an open question. The word before the quote depends on the language, so the quote tells them apart.
    init(marked text: String) {
        guard text.hasPrefix("["), text.hasSuffix("]"), text.count > 2 else {
            self = .name(text)
            return
        }
        let inner = String(text.dropFirst().dropLast())
        if let open = inner.wholeMatch(of: #/[^":]+: "([^"]*)"(?:; (.*))?/#) {
            let candidates = open.2.map { $0.split(separator: #/(?:^| )\d+\) /#).map(String.init) } ?? []
            self = .open(label: String(open.1), candidates: candidates)
        } else if let guess = inner.wholeMatch(of: #/(.+): (\d+) %/#) {
            self = .guess(String(guess.1), percent: Int(guess.2))
        } else {
            self = .guess(inner, percent: nil)
        }
    }

    /// The name with the mark a plain text needs, the way the command line writes it.
    var markedText: String {
        switch self {
        case .name, .voice: title
        case .guess(let name, let percent): percent.map { "[\(name): \($0) %]" } ?? "[\(name)]"
        case .open: "[\(title)]"
        }
    }
}

/// What the window knows about a meeting's summary, and whether the transcript changed since.
struct SummaryRead: Decodable, Equatable {
    enum State: Equatable {
        case none, current, older
        /// A summary exists, and the transcript cannot be read now to compare; also a state of a newer service.
        case unknown
    }

    let title: String
    let state: State
    /// What the state means to a reader; absent for `current`.
    var note: String?
    var summary: MeetingSummary?

    init(title: String, state: State, note: String? = nil, summary: MeetingSummary? = nil) {
        self.title = title
        self.state = state
        self.note = note
        self.summary = summary
    }

    private enum Key: CodingKey { case title, state, note, summary }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Key.self)
        title = try fields.decode(String.self, forKey: .title)
        note = try fields.decodeIfPresent(String.self, forKey: .note)
        summary = try fields.decodeIfPresent(MeetingSummary.self, forKey: .summary)
        switch try fields.decode(String.self, forKey: .state) {
        case "none": state = .none
        case "current": state = .current
        case "older": state = .older
        default: state = .unknown
        }
    }
}

/// What a new summary would send, where to, and what it may cost. The preview itself sends nothing.
struct SummaryPreview: Decodable, Equatable {
    struct Account: Decodable, Equatable {
        let name: String
        let provider: String
        let billing: String
    }

    struct Tokens: Decodable, Equatable {
        let inputMax: Int
        let answerMax: Int
    }

    struct Replaced: Decodable, Equatable {
        let madeAt: String
        let state: String
    }

    struct Refusal: Decodable, Equatable {
        let code: String
        let text: String
    }

    let lines: Int
    /// `here`, or `server`, which picks its own account.
    let runs: String
    var account: Account?
    var model: String?
    let tokens: Tokens
    var maxListPriceUsd: Double?
    var replaces: Replaced?
    /// Why the model would not be asked as the settings are now.
    var refusal: Refusal?
}

/// The answer to a request for a new summary: the summary, or why there is none.
enum SummaryMade: Decodable, Equatable {
    case made(MeetingSummary)
    case refused(SummaryPreview.Refusal)

    private enum Key: CodingKey { case made, summary }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Key.self)
        if try fields.decode(Bool.self, forKey: .made) {
            self = .made(try fields.decode(MeetingSummary.self, forKey: .summary))
        } else {
            self = .refused(try SummaryPreview.Refusal(from: decoder))
        }
    }
}

extension MeetingsAPI {
    /// `meeting.summary`: the saved summary and whether it is of this transcript. It asks no model.
    enum Summary: MeetingsServiceMethod {
        static let name = "meeting.summary"
        struct Params: Codable, Equatable { var meeting: String }
        typealias Result = SummaryRead
    }

    /// `meeting.summary.preview`: what `meeting.summary.make` would send. It sends nothing.
    enum SummaryPreviewed: MeetingsServiceMethod {
        static let name = "meeting.summary.preview"
        struct Params: Codable, Equatable { var meeting: String }
        typealias Result = SummaryPreview
    }

    /// `meeting.summary.make`: one model call, and the saved summary.
    enum SummaryMake: MeetingsServiceMethod {
        static let name = "meeting.summary.make"
        struct Params: Codable, Equatable {
            var meeting: String
            /// Must be true when a summary is saved already.
            var replace: Bool?
        }
        typealias Result = SummaryMade
    }
}
