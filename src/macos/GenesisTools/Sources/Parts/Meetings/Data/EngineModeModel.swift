import Foundation
import Observation

/// One level's engine mode as its picker shows it: the modes to pick from (from the service answer, never a list of
/// this side's own), the mode this level saves, what saving none means, and where the mode that runs comes from.
struct EngineModeState: Equatable {
    let choices: [MeetingsAPI.ModeChoice]
    /// The mode saved on this level; nil: the level saves none and runs what the next level up decides.
    let saved: String?
    /// The words of the "save none" choice: "Default (…)" for a project, "Same as project (…)" for a meeting.
    let inheritTitle: String
    /// What runs now and why, in one sentence ("Runs Automatic, from project shop.").
    let source: String
    /// What the mode that runs does, when suggest and finish run the same one.
    let effectiveDescription: String?
    /// What a pick does and does not do.
    let help: String

    func title(of mode: String) -> String {
        choices.first { $0.id == mode }?.title ?? mode
    }

    /// "Automatic", or "suggest Legacy, finish Automatic" when the two commands run different modes.
    func perCommand(_ modes: MeetingsAPI.ModePerCommand) -> String {
        modes.suggest == modes.finish ? title(of: modes.suggest) : "suggest \(title(of: modes.suggest)), finish \(title(of: modes.finish))"
    }

    private func description(of mode: String) -> String? {
        choices.first { $0.id == mode }?.description
    }

    static func project(_ result: MeetingsAPI.ProjectsMode.Result) -> EngineModeState {
        let base = EngineModeState(choices: result.choices, saved: result.mode, inheritTitle: "", source: "", effectiveDescription: nil, help: "")
        let defaults = base.perCommand(result.defaults)
        let source = result.mode.map { "Its meetings that save no mode of their own run \(base.title(of: $0))." }
            ?? "Nothing saved, so each command runs its default: \(defaults)."
        return EngineModeState(choices: result.choices, saved: result.mode, inheritTitle: "Default (\(defaults))", source: source,
                               effectiveDescription: result.mode.flatMap(base.description(of:)),
                               help: "A pick runs nothing now: the next suggest or finish of its meetings runs it. Pick the old value to undo.")
    }

    static func meeting(_ result: MeetingsAPI.MeetingMode.Result) -> EngineModeState {
        let base = EngineModeState(choices: result.choices, saved: result.saved.meeting, inheritTitle: "", source: "", effectiveDescription: nil, help: "")
        let defaults = base.perCommand(result.defaults)
        let inherit: String
        if let project = result.project {
            inherit = "Same as project (\(result.saved.project.map(base.title(of:)) ?? "\(project) saves none: \(defaults)"))"
        } else {
            inherit = "Default (\(defaults))"
        }
        let runs = MeetingsAPI.ModePerCommand(suggest: result.commands.suggest.mode, finish: result.commands.finish.mode)
        let source: String
        switch result.commands.suggest.from {
        case "meeting": source = "Runs \(base.title(of: runs.suggest)), saved on this meeting."
        case "project": source = "Runs \(base.title(of: runs.suggest)), saved on project \(result.project ?? "")."
        default:
            source = result.project.map { "Neither this meeting nor \($0) saves a mode, so it runs \(base.perCommand(runs))." }
                ?? "Nothing saved, so it runs \(base.perCommand(runs))."
        }
        return EngineModeState(choices: result.choices, saved: result.saved.meeting, inheritTitle: inherit, source: source,
                               effectiveDescription: runs.suggest == runs.finish ? base.description(of: runs.suggest) : nil,
                               help: "A pick runs nothing now: the next suggest or finish of this meeting runs it. Pick the old value to undo.")
    }
}

/// The engine mode picker of a project or of a meeting: it reads the level's mode, saves a pick through the Meetings
/// service (`projects.mode`, `meeting.mode`, or their commands when no service runs), and shows the answer in place. A
/// failed save keeps the saved value on the control and says why; a pick of the old value is the undo.
@Observable
@MainActor
final class EngineModeModel {
    enum Target: Hashable {
        case project(String)
        case meeting(String)
    }

    typealias Call = @MainActor (Target, MeetingsAPI.ModeChange) async throws -> EngineModeState

    /// Posted after a project saved or cleared its mode; `object` is the project name. The picker of an open meeting
    /// of that project reads again then, because its "Same as project (…)" and the mode it runs name the old one.
    static let projectModeSaved = Notification.Name("meetings.project.modeSaved")

    private(set) var target: Target?
    private(set) var state: Loadable<EngineModeState> = .idle
    /// True while a pick is being saved; `pending` is what the control shows meanwhile.
    private(set) var isSaving = false
    private(set) var pending: String?
    /// Why the last pick was not saved; cleared by the next pick or read.
    private(set) var saveFailure: MeetingsCLI.Failure?
    @ObservationIgnored private let call: Call
    /// Bumped by every read and every pick: an answer for an earlier target, or a read that a pick overtook, is dropped.
    @ObservationIgnored private var generation = 0

    init(call: @escaping Call = EngineModeModel.service) {
        self.call = call
    }

    /// The value the control shows: the pick while it is saved, else the saved mode (nil: the level saves none).
    var shown: String? { isSaving ? pending : state.value?.saved }

    /// The words of what the control shows, for its accessibility value.
    var shownTitle: String {
        guard let state = state.value else { return "" }
        return shown.map(state.title(of:)) ?? state.inheritTitle
    }

    func load(_ target: Target) async {
        generation += 1
        let current = generation
        let previous = self.target == target ? state.value : nil
        self.target = target
        isSaving = false
        pending = nil
        saveFailure = nil
        state = .loading(previous: previous)
        do {
            let next = try await call(target, .read)
            guard current == generation else { return }
            state = .loaded(next)
        } catch {
            guard current == generation, !(error is CancellationError) else { return }
            state = .failed(asFailure(error), previous: previous)
        }
    }

    /// Saves `mode` on the level (nil: saves none, so the next level decides). The control shows the pick until the
    /// answer, then the saved state; a refusal puts the saved value back and keeps the reason in `saveFailure`.
    func pick(_ mode: String?) async {
        guard let target, let saved = state.value, !isSaving, mode != saved.saved else { return }
        generation += 1
        let current = generation
        isSaving = true
        pending = mode
        saveFailure = nil
        do {
            let next = try await call(target, mode.map { .save($0) } ?? .clear)
            // The mode is saved even when this picker shows another project by now, so its open meetings hear of it first.
            if case .project(let project) = target {
                NotificationCenter.default.post(name: Self.projectModeSaved, object: project)
            }
            guard current == generation else { return }
            state = .loaded(next)
        } catch {
            guard current == generation else { return }
            // A read that ran beside the pick was dropped, so what was saved before is what the control shows again.
            state = .loaded(saved)
            saveFailure = asFailure(error)
        }
        isSaving = false
        pending = nil
    }

    /// Reads and writes through the window's Meetings service, or `tools meetings … --json` when none answers.
    static func service(_ target: Target, _ change: MeetingsAPI.ModeChange) async throws -> EngineModeState {
        switch target {
        case .project(let project):
            let params = MeetingsAPI.ProjectsMode.Params(project: project, mode: change.mode, clear: change.clears)
            let args = ["projects", "mode", project] + change.args + ["--json"]
            let result = change == .read
                ? try await MeetingsRead.service(MeetingsAPI.ProjectsMode.self, params, orRun: args).run()
                : try await MeetingsService.write(MeetingsAPI.ProjectsMode.self, params, service: MeetingsService.shared, orRun: args)
            return .project(result)
        case .meeting(let meeting):
            let params = MeetingsAPI.MeetingMode.Params(meeting: meeting, mode: change.mode, clear: change.clears)
            let args = ["mode", meeting] + change.args + ["--json"]
            let result = change == .read
                ? try await MeetingsRead.service(MeetingsAPI.MeetingMode.self, params, orRun: args).run()
                : try await MeetingsService.write(MeetingsAPI.MeetingMode.self, params, service: MeetingsService.shared, orRun: args)
            return .meeting(result)
        }
    }
}
