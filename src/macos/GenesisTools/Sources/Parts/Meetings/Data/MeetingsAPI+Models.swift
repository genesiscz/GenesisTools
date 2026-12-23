import Foundation

// MARK: - The settings of the engine and its language model, and the log of every model call: the Swift mirror of
// `models.*` (src/meetings/lib/models/report-schema.ts, call-log.ts). A row carries its words, its level and its
// choices, so this side holds no list of settings: a new one needs no change here.

/// One setting as the service describes it: its words, what runs, where that comes from, and what each level saves.
struct EngineSettingRow: Decodable, Equatable, Identifiable {
    struct Choice: Decodable, Equatable, Identifiable {
        let id: String
        let title: String
        var description: String?
    }

    struct Saved: Decodable, Equatable {
        var project: String?
        var global: String?
    }

    let key: String
    let title: String
    let description: String
    /// What runs now; nil when nobody named one.
    var value: String?
    /// The level the value comes from: `project`, `global` or `default`.
    let from: String
    /// A saved value the service does not know; `value` runs in its place.
    var unknown: String?
    var saved: Saved?
    /// What runs when no level saves one.
    var fallback: String?
    /// The values to pick from; nil for free text.
    var choices: [Choice]?

    var id: String { key }

    func title(of value: String) -> String {
        choices?.first { $0.id == value }?.title ?? value
    }
}

struct EngineSettingsReport: Decodable, Equatable {
    var project: String?
    let settings: [EngineSettingRow]
}

/// The level a report is for: a project, the project of a meeting, or every project with neither.
struct EngineSettingsScope: Codable, Equatable {
    var meeting: String?
    var project: String?
}

/// One saved or cleared setting. Without a project it is the level of every project.
struct EngineSettingChange: Codable, Equatable {
    var key: String
    var value: String?
    var clear: Bool?
    var project: String?
}

/// What a model call was, without its texts.
struct EngineModelCall: Decodable, Equatable, Identifiable {
    struct Account: Decodable, Equatable {
        let id: String
        var provider: String?
        var billing: String?
    }

    struct Tokens: Decodable, Equatable {
        let input: Int
        let output: Int
        var cacheRead: Int?
        var cacheWrite: Int?

        /// Every token the model read, also the cached ones.
        var read: Int { input + (cacheRead ?? 0) + (cacheWrite ?? 0) }
    }

    struct Outcome: Decodable, Equatable {
        let state: String
        var named: Int?
        /// The points of a summary; a call that names voices has `named`.
        var points: Int?
        var dropped: Int?
        var code: String?
        var text: String?
    }

    /// The whole texts of a call; nil when the log keeps none.
    struct Texts: Decodable, Equatable {
        let system: String
        let prompt: String
        var answer: String?
    }

    let id: String
    let at: String
    let meeting: String
    let runs: String
    let sent: Bool
    let outcome: Outcome
    var task: String?
    var project: String?
    var job: String?
    var log: String?
    var account: Account?
    var model: String?
    var voices: Int?
    var people: Int?
    var tokens: Tokens?
    var costUsd: Double?
    var ms: Int?
    /// Only in the answer of `models.call`.
    var texts: Texts?

    /// Whether the log holds only the start of the call: it still runs, or its end was never saved.
    var isStarted: Bool { outcome.state == "started" }

    /// Whether the call ended without an answer to use.
    var isRefused: Bool { outcome.state == "refused" }

    var outcomeText: String {
        switch outcome.state {
        case "ok":
            let got = outcome.points.map { Plural.count($0, "point") } ?? Plural.count(outcome.named ?? 0, "name")
            guard let dropped = outcome.dropped, dropped > 0 else { return got }
            return "\(got), \(dropped) dropped"
        case "started": return "Started, and no answer was saved"
        default: return outcome.text ?? outcome.code ?? outcome.state
        }
    }

    var runsText: String {
        switch runs {
        case "here": "This Mac"
        case "server": "Server"
        default: runs
        }
    }

    var tokensText: String? {
        tokens.map { "\($0.read.formatted()) tokens in, \($0.output.formatted()) out" }
    }

    /// A subscription pays its own calls, so their price says that it was not charged.
    var costText: String? {
        guard let costUsd else { return nil }
        let price = "$" + String(format: costUsd < 0.01 ? "%.4f" : "%.2f", costUsd)
        return account?.billing == "subscription" ? "\(price) list price, paid by the subscription" : price
    }

    var durationText: String? {
        ms.map { String(format: "%.1f s", Double($0) / 1000) }
    }
}

extension MeetingsAPI {
    /// `models.settings`: how the engine may ask a language model.
    enum ModelsSettings: MeetingsServiceMethod {
        static let name = "models.settings"
        typealias Params = EngineSettingsScope
        typealias Result = EngineSettingsReport
    }

    /// `models.set`: saves or clears one of them.
    enum ModelsSet: MeetingsServiceMethod {
        static let name = "models.set"
        typealias Params = EngineSettingChange
        typealias Result = EngineSettingsReport
    }

    /// `models.calls`: the model calls of a meeting, newest first.
    enum ModelsCalls: MeetingsServiceMethod {
        static let name = "models.calls"

        struct Params: Codable, Equatable { var meeting: String }

        struct Result: Decodable, Equatable {
            let meeting: String
            let calls: [EngineModelCall]
            /// The files that do not read as a call of the service's version.
            var unreadable: [String]?
        }
    }

    /// `models.call`: one call with its whole texts.
    enum ModelsCall: MeetingsServiceMethod {
        static let name = "models.call"

        struct Params: Codable, Equatable {
            var meeting: String
            var id: String
        }

        typealias Result = EngineModelCall
    }
}
