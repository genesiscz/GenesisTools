import Foundation
import Observation

/// The settings of the engine and its language model on one level: every project, or one project. The rows, their words
/// and their choices come from the service (`jobs.settings`, `models.settings`); a save answers the rows again.
@Observable
@MainActor
final class EngineSettingsModel {
    /// The two reports: when the engine runs, and what it may ask a language model.
    enum Source: String, CaseIterable { case jobs, models }

    typealias Read = @MainActor (Source, String?) async throws -> EngineSettingsReport
    typealias Write = @MainActor (Source, EngineSettingChange) async throws -> EngineSettingsReport

    /// A pick that waits for a yes, because its calls cost money.
    struct CostQuestion: Equatable {
        let source: Source
        let row: EngineSettingRow
        let value: String?
    }

    /// Posted after a level saved; the sections of the projects read again then, because they name the global values.
    static let saved = Notification.Name("meetings.engine.settingsSaved")

    /// The project; nil for the level of every project.
    let project: String?
    private(set) var reports: [Source: Loadable<EngineSettingsReport>] = [:]
    /// The rows being saved, with the value each control shows meanwhile (nil: cleared).
    private(set) var pending: [String: String?] = [:]
    /// Why a row was not saved, by its key.
    private(set) var failures: [String: MeetingsCLI.Failure] = [:]
    /// The pick on screen as a question; nil when none waits.
    var costQuestion: CostQuestion?
    @ObservationIgnored private let read: Read
    @ObservationIgnored private let write: Write
    /// Bumped by every read and save of a report: a read that began earlier is dropped. One count for each report, so a
    /// save of the one never drops the read of the other.
    @ObservationIgnored private var generations: [Source: Int] = [:]

    init(project: String?, read: @escaping Read, write: @escaping Write) {
        self.project = project
        self.read = read
        self.write = write
    }

    /// The model on the settings window's service, or the commands when none answers.
    convenience init(project: String?, settings: MeetingsSettingsModel) {
        self.init(project: project, read: { [weak settings] source, project in
            guard let settings else { throw CancellationError() }
            let scope = EngineSettingsScope(project: project)
            let level = project.map { ["--project", $0] } ?? []
            switch source {
            case .jobs:
                return try await settings.readLibrary(MeetingsAPI.JobsSettings.self, scope, orRun: ["jobs", "settings"] + level + ["--json"])
            case .models:
                return try await settings.readLibrary(MeetingsAPI.ModelsSettings.self, scope, orRun: ["models", "show"] + level + ["--json"])
            }
        }, write: { [weak settings] source, change in
            guard let settings, settings.writes else { throw CancellationError() }
            let args = Self.setArgs(source, change)
            let answer: EngineSettingsReport?
            switch source {
            case .jobs: answer = try await settings.writeLibrary(MeetingsAPI.JobsSet.self, change, orRun: args, resultFromCommand: true)
            case .models: answer = try await settings.writeLibrary(MeetingsAPI.ModelsSet.self, change, orRun: args, resultFromCommand: true)
            }
            guard let answer else { throw CancellationError() }
            return answer
        })
    }

    static func setArgs(_ source: Source, _ change: EngineSettingChange) -> [String] {
        [source.rawValue, "set", change.key] + (change.value.map { [$0] } ?? ["--clear"])
            + (change.project.map { ["--project", $0] } ?? []) + ["--json"]
    }

    /// Both reports answered or failed: a picture of the page can be taken.
    var isSettled: Bool {
        Source.allCases.allSatisfy { source in
            guard let report = reports[source] else { return false }
            return !report.isLoading && report != .idle
        }
    }

    func rows(_ source: Source) -> [EngineSettingRow] { reports[source]?.value?.settings ?? [] }

    func load() async {
        for source in Source.allCases {
            generations[source, default: 0] += 1
            reports[source] = .loading(previous: reports[source]?.value)
        }
        let current = generations
        for source in Source.allCases {
            guard current[source] == generations[source] else { continue }
            let next: Loadable<EngineSettingsReport>
            do {
                next = .loaded(try await read(source, project))
            } catch {
                next = .failed(asFailure(error), previous: reports[source]?.value)
            }
            guard current[source] == generations[source] else { continue }
            reports[source] = next
        }
    }

    /// What this level saves for a row: the value being saved, else the saved one; nil when the level saves none.
    func saved(_ row: EngineSettingRow) -> String? {
        if let waiting = pending[row.key] { return waiting }
        return project == nil ? row.saved?.global : row.saved?.project
    }

    func isSaving(_ row: EngineSettingRow) -> Bool { pending.keys.contains(row.key) }

    /// What the row runs when this level saves nothing.
    func inherited(_ row: EngineSettingRow) -> String? {
        project == nil ? row.fallback : row.saved?.global ?? row.fallback
    }

    /// A pick on the page: it saves at once, or waits in `costQuestion` for a yes when it lets calls cost money.
    func pick(_ row: EngineSettingRow, _ value: String?, in source: Source) async {
        guard value != saved(row) else { return }
        if costsMoney(row, value) {
            costQuestion = CostQuestion(source: source, row: row, value: value)
        } else {
            await save(row, value, in: source)
        }
    }

    /// Saves `value` on this level, or clears the level with nil. A refusal keeps the saved value and says why.
    func save(_ row: EngineSettingRow, _ value: String?, in source: Source) async {
        guard !isSaving(row), value != saved(row) else { return }
        pending.updateValue(value, forKey: row.key)
        failures[row.key] = nil
        defer { pending.removeValue(forKey: row.key) }
        do {
            let answer = try await write(source, EngineSettingChange(key: row.key, value: value, clear: value == nil ? true : nil,
                                                                     project: project))
            generations[source, default: 0] += 1
            reports[source] = .loaded(answer)
            NotificationCenter.default.post(name: Self.saved, object: self)
        } catch is CancellationError {
            return
        } catch {
            failures[row.key] = asFailure(error)
        }
    }

    // MARK: Words

    /// Whether a pick lets the engine use an account that charges money for each call: the page asks first. A cleared
    /// level runs what it inherits, so that value decides.
    func costsMoney(_ row: EngineSettingRow, _ value: String?) -> Bool {
        row.key == "models.access" && (value ?? inherited(row)) == "all"
    }

    static let costTitle = "Let the engine use API accounts?"
    static let costText = "A call through an API account costs money each time. Subscriptions do not charge for a call. "
        + "The engine uses an API account only when you name it as the account."

    /// The words of the choice that saves nothing here: "Default (Subscriptions only)", "Same as every project (…)".
    func inheritTitle(_ row: EngineSettingRow) -> String {
        let value = inherited(row).map(row.title(of:))
        if project == nil { return value.map { "Default (\($0))" } ?? "Default" }
        return value.map { "Same as every project (\($0))" } ?? "Same as every project"
    }

    /// Which level the value comes from, in one sentence.
    func source(_ row: EngineSettingRow) -> String {
        let value = row.value.map(row.title(of:)) ?? "the model the account picks"
        if let unknown = row.unknown {
            return "The saved value \u{201C}\(unknown)\u{201D} is unknown to this version, so \(value) runs."
        }
        switch row.from {
        case "project": return "Saved on this project."
        case "global": return project == nil ? "Saved for every project." : "From the setting for every project: \(value)."
        case "default": return "The default: \(value)."
        default: return "From \(row.from): \(value)."
        }
    }
}
