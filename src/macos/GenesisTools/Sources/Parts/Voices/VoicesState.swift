import Foundation

/// What the service tells about the learned voices (src/utils/ai/voices/schemas.ts, `voicesStateSchema`).
struct VoicesState: Decodable, Equatable {
    enum Language: String, Decodable, CaseIterable, Identifiable {
        case cs, sk, en

        var id: String { rawValue }

        /// The first language of the person that a voice can be learned in.
        static func preferred(_ codes: [String] = Locale.preferredLanguages) -> Language {
            codes.lazy.compactMap { Language(rawValue: String($0.prefix(2))) }.first ?? .en
        }
    }

    /// The service names its ways, so a new one shows in this window without a new app.
    struct Way: RawRepresentable, Hashable, Decodable { let rawValue: String }

    struct Voice: Decodable, Equatable, Identifiable {
        let id: String
        let name: String
        let way: String
        /// The model or the service that learned it.
        let learner: String
        let provider: String
        let model: String
        let language: String
        let languageCode: Language
        let learnedAt: String
        let heldAt: String?
        var canListen: Bool
        let problem: String?
        /// Whether a copy of it can be made for a rented GPU.
        var canCopy: Bool
        /// Set when it is such a copy.
        var rented: Rented?
    }

    /// A copy that speaks on a rented GPU, as this Mac knows it. No part of it asks the GPU.
    struct Rented: Decodable, Equatable {
        struct Wake: Decodable, Equatable {
            let sec: Double
            let usd: Double

            /// "about 65 s, about $0.19"
            var words: String { "about \(Int(sec.rounded())) s, about $\(String(format: "%.2f", usd))" }
        }

        let company: String
        /// "not-set-up", "asleep", "starts", "awake" or "limit".
        var state: String
        var words: String
        var wake: Wake?
        var awakeUntil: String?
        /// The voice of this Mac that speaks while the GPU sleeps. Nil: macOS speaks.
        let standIn: String?
        /// Why the copy cannot speak there: the GPU uses another account now.
        var otherAccount: String?

        /// The state in one or two words, for a list.
        var shortWords: String {
            switch state {
            case "asleep": "asleep"
            case "starts": "starts"
            case "awake": "awake"
            case "limit": "at its limit"
            default: "not set up"
            }
        }

        /// Only a sleeping GPU under its limit can be woken.
        var canWake: Bool { state == "asleep" && wake != nil && otherAccount == nil }
    }

    struct Size: Decodable, Equatable {
        let bytes: Double
        let size: String
    }

    struct WayRow: Decodable, Equatable, Identifiable {
        let id: Way
        let title: String
        let learner: String
        let note: String?
        let hint: String
        let sendsTo: String?
        let missing: Size?
        let why: String?
    }

    struct Service: Decodable, Equatable, Identifiable {
        let provider: String
        let title: String
        let site: String
        let on: Bool
        let why: String?

        var id: String { provider }
    }

    /// A model that learns and speaks on this Mac, with what a person wants to know before he loads a part of it.
    struct Model: Decodable, Equatable, Identifiable {
        struct Part: Decodable, Equatable, Identifiable {
            let id: String
            let title: String
            let about: String
            let size: Size
            /// What a load would bring. Nil: it is on this Mac.
            var missing: Size?
            /// Whether the voices speak with it. Nil: that is no choice.
            var inUse: Bool?
            /// Why it cannot go.
            let stays: String?
        }

        let id: String
        let title: String
        let maker: String
        let licence: String
        let parameters: String
        let languages: String
        let about: String
        let page: String
        let folder: String?
        let here: Size?
        var why: String?
        /// The line for a terminal that builds its missing program, and what that needs.
        var build: Build?
        var parts: [Part]

        struct Build: Decodable, Equatable { let command: String; let about: String }
    }

    /// The part of a model that is being loaded.
    struct Loading: Decodable, Equatable {
        let model: String
        let part: String
        let title: String
        let words: String
        let share: Double?
    }

    struct Profile: Decodable, Equatable, Identifiable {
        let app: String
        let speaksWith: String
        let voiceId: String?
        let asDefault: Bool

        var id: String { app }
        /// The profile that every other one falls back to.
        var isDefault: Bool { app == "default" }
    }

    struct Reading: Decodable, Equatable {
        let language: Language
        let title: String
        let lines: [String]
        let sample: String
    }

    /// Seconds of speech in a recording.
    struct Speech: Decodable, Equatable {
        let atLeast: Double
        let enough: Double
        let atMost: Double
    }

    struct Learning: Decodable, Equatable {
        let name: String
        let words: String
        let share: Double?
    }

    struct Send: Decodable, Equatable {
        let site: String
        let accountId: String
        /// The name of the account.
        let account: String
        let at: String
    }

    struct VoiceSends: Decodable, Equatable, Identifiable {
        let voiceId: String
        let name: String
        let sends: [Send]

        var id: String { voiceId }
    }

    /// A recording of the library of spoken recordings.
    struct Recording: Decodable, Equatable, Identifiable {
        let id: String
        let person: String
        let owner: Bool
        let language: String
        let languageCode: Language
        let recordedAt: String
        let savedAt: String
        let seconds: Double
        let from: String
        /// It holds lines of work meetings, so each service and account needs its own yes.
        let fromMeetings: Bool
        /// Where a person said it may go.
        var sends: [Send]
        /// Empty: nobody knows what is said in it.
        let text: String
        let path: String
        let voices: [String]
    }

    /// The people with a voice sample in meetings. Only the owner's voice can be taken.
    struct MeetingPeople: Decodable, Equatable {
        struct Person: Decodable, Equatable, Identifiable {
            let name: String
            let samples: Int
            let seconds: Double
            let owner: Bool
            /// Why this voice cannot be taken. Nil: it is yours.
            let closed: String?

            var id: String { name }
        }

        let people: [Person]
        let problem: String?
        var own: Person? { people.first(where: \.owner) }
    }

    var voices: [Voice]
    var recordings: [Recording]
    /// The yeses that stand with a voice, because its recording is older than the library.
    var voiceSends: [VoiceSends]
    /// Nil until somebody asks: reading them takes time.
    var meetings: MeetingPeople?
    var ways: [WayRow]
    var models: [Model]
    var services: [Service]
    var profiles: [Profile]
    var reading: [Reading]
    var speech: Speech
    var learning: Learning?
    var loading: Loading?
    /// The rented GPU that starts now; `name` is the id of the copy.
    var waking: Learning?

    func reading(in language: Language) -> Reading? { reading.first { $0.language == language } }

    /// Who can learn a voice, with the ways it has. A service that is off has none yet.
    struct Learner: Equatable, Identifiable {
        let title: String
        let site: String?
        let ways: [WayRow]
        let service: Service?

        var id: String { title }
    }

    var learners: [Learner] {
        var ready: [Learner] = []
        for way in ways where !ready.contains(where: { $0.title == way.learner }) {
            ready.append(Learner(title: way.learner, site: way.sendsTo, ways: ways.filter { $0.learner == way.learner }, service: services.first { $0.title == way.learner }))
        }
        let off = services.filter { service in !ready.contains { $0.title == service.title } }
        return ready + off.map { Learner(title: $0.title, site: $0.site, ways: [], service: $0) }
    }

    /// What somebody types after `tools say --voice`: the name, or the id when the name means another voice too. An id wins there.
    func typedName(of voice: Voice) -> String {
        let isShared = voices.contains { $0.id != voice.id && ($0.name.lowercased() == voice.name.lowercased() || $0.id == voice.name) }
        return isShared || voice.name.hasPrefix("-") ? voice.id : voice.name
    }

    /// A name can hold every sign, and the line goes into a shell, so both words are quoted for it.
    func command(for voice: Voice) -> String {
        let sentence = reading(in: voice.languageCode).map { String($0.sample.prefix { $0 != "," }) } ?? "Hello"
        return "tools say --voice \(FailureReport.shellQuoted(typedName(of: voice))) \(FailureReport.shellQuoted(sentence))"
    }
}

struct LearnedVoices: Decodable, Equatable {
    struct Made: Decodable, Equatable {
        let id: String
        let name: String
    }

    struct Failed: Decodable, Equatable {
        let way: VoicesState.Way
        let why: String
    }

    let voices: [Made]
    let failed: [Failed]
}

/// What was taken out of the meetings.
struct CollectedRecording: Decodable, Equatable {
    let id: String
    let pieces: Int
    let seconds: Double
}

struct VoiceSample: Decodable, Equatable {
    let path: String
    let note: String?
}

/// What a person is asked before a sound that needs its own yes goes: to which site, with which account.
struct SendQuestion: Decodable, Equatable {
    /// "recording" or "voice".
    let subject: String
    let id: String
    let site: String
    let accountId: String
    let title: String
    let text: String
    let confirm: String
    let decline: String
}

/// What a copy for a rented GPU would send and cost.
struct GpuCopyPlan: Decodable, Equatable {
    /// What the person is asked, in these words.
    let question: String
    /// Where the codes go, which the yes has to name.
    let site: String
    /// Asked in place of `question` when the codes need their own yes.
    var send: SendQuestion? = nil
    let company: String
    let name: String
    let wake: VoicesState.Rented.Wake?
    let usedUsd: Double?
    let limitUsd: Double?

    /// "A start costs about $0.19 and takes about 65 s. $0.00 of $30.00 used this month."
    var money: String {
        var parts: [String] = []
        if let wake { parts.append("A start takes \(wake.words).") }
        if let usedUsd, let limitUsd { parts.append(String(format: "$%.2f of $%.2f used this month.", usedUsd, limitUsd)) }
        return parts.joined(separator: " ")
    }
}

/// One sentence of a copy in a file.
struct RentedPlay: Decodable, Equatable {
    let path: String
    let note: String?
    /// Set when another voice spoke.
    let line: String?
}
