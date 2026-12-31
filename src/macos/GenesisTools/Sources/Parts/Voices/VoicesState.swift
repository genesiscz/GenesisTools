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

    enum Way: String, Decodable { case fingerprint, codes, elevenlabs }

    struct Voice: Decodable, Equatable, Identifiable {
        let id: String
        let name: String
        let way: String
        /// The model or the service that learned it.
        let learner: String
        /// Nil from a service that is older than this window: then the voice has no menus for its cues.
        let provider: String?
        let model: String?
        let language: String
        let languageCode: Language
        let learnedAt: String
        let heldAt: String?
        let canListen: Bool
        let problem: String?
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
        var parts: [Part]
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

    var voices: [Voice]
    var ways: [WayRow]
    var models: [Model]
    var services: [Service]
    var profiles: [Profile]
    var reading: [Reading]
    var speech: Speech
    var learning: Learning?
    var loading: Loading?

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

struct VoiceSample: Decodable, Equatable {
    let path: String
    let note: String?
}
