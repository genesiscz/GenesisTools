import GenesisKitEditing
import Observation
import SwiftUI

/// The transitions of the style library, once for all windows of the editor.
@MainActor
@Observable
final class TransitionLibrary {
    struct Row: Identifiable, Equatable, Decodable {
        let id: String
        let title: String
        var about: String?
        let owner: String
        let revision: Int
        let transition: EditProject.TransitionShape

        /// A cut plays nothing, so it has no numbers.
        var plays: Bool { transition.ms > 0 }
        var isOwn: Bool { owner == "own" }

        /// The numbers with the name of this row on them, so that an edit knows where its copy came from.
        var copy: EditProject.TransitionShape {
            var shape = transition
            shape.from = .init(style: id, revision: revision)
            return shape
        }

        /// The numbers alone, without a title or an origin, are the same.
        func has(_ shape: EditProject.TransitionShape?) -> Bool {
            guard var one = shape else { return !plays }
            var other = transition
            (one.from, other.from, one.title, other.title) = (nil, nil, nil, nil)
            return one == other
        }

        /// How an op names it. An edit with changed numbers under the same id gets this row's own numbers back.
        func choice(in project: EditProject) -> EditOp.TransitionLookChoice {
            if isOwn { return .own(copy) }
            guard let kept = project.transitions?.looks?[id], !has(kept) else { return .id(id) }
            return .own(copy)
        }
    }

    private struct Answer: Decodable { let styles: [Row] }

    static let shared = TransitionLibrary()
    private(set) var rows: [Row] = []
    /// Why there is none, in words; the page shows it with a way to ask again.
    private(set) var problem: String?
    @ObservationIgnored private var isLoading = false
    /// Saves and forgets so far. A list that was asked for before one of them is older than what is shown, so it is asked again.
    @ObservationIgnored private var changes = 0
    @ObservationIgnored private let commands: RecorderCommands

    init(commands: RecorderCommands? = nil) { self.commands = commands ?? RecorderCommands() }

    /// Asks again each time a page opens: another window or an agent can save a transition of its own at any time.
    func load() {
        guard !isLoading else { return }
        isLoading = true
        let asked = changes
        commands.run("styles.list", params: ["kind": "transition"], argv: ["recorder", "styles", "list", "--kind", "transition", "--json"], json: true) { [self] result in
            isLoading = false
            guard asked == changes else { return load() }
            do {
                let answer = try HubPerf.measure("recorder.transitions.decode") {
                    try JSONDecoder().decode(Answer.self, from: JSONSerialization.data(withJSONObject: try result.get() ?? [:]))
                }
                if answer.styles != rows { rows = answer.styles }
                problem = nil
            } catch {
                problem = (error as? EditorModel.ApplyFailure)?.reason ?? "The library of transitions cannot be read."
                HubPerf.log("recorder.transitions.library failed: \(error)")
            }
        }
    }

    /// Saves numbers as an own transition; with `over`, it replaces that one. nil: `problem` says why.
    func save(_ shape: EditProject.TransitionShape, ms: Int, as title: String, over: Row? = nil) async -> Row? {
        var numbers = shape
        (numbers.ms, numbers.title, numbers.from) = (ms, nil, nil)
        return await write(numbers, as: title, id: over?.id, basedOn: over == nil ? shape.from?.style : nil)
    }

    /// Another name; the numbers stay as they were saved.
    func rename(_ row: Row, as title: String) async -> Row? {
        var numbers = row.transition
        (numbers.title, numbers.from) = (nil, nil)
        return await write(numbers, as: title, id: row.id, basedOn: nil)
    }

    /// Takes an own transition out of the list. An edit that plays it keeps its copy.
    func forget(_ row: Row) async -> Bool {
        do {
            _ = try await commands.ask("styles.forget", ["id": .text(row.id)])
            changes += 1
            rows.removeAll { $0.id == row.id }
            problem = nil
            load()
            return true
        } catch {
            failed(error)
            return false
        }
    }

    private func write(_ numbers: EditProject.TransitionShape, as title: String, id: String?, basedOn: String?) async -> Row? {
        do {
            var params: LookValue = ["kind": "transition", "title": .text(title), "transition": try LookValue(numbers)]
            if let id { params = params.setting("id", to: .text(id)) }
            if let basedOn { params = params.setting("basedOn", to: .text(basedOn)) }
            let answer = try await commands.ask("styles.save", params)
            guard let style = answer["style"] else { throw EditorModel.ApplyFailure(reason: "The library did not answer with a style.") }
            let row = try JSONDecoder().decode(Row.self, from: JSONEncoder().encode(style))
            changes += 1
            rows = rows.filter { $0.id != row.id } + [row]
            problem = nil
            return row
        } catch {
            failed(error)
            return nil
        }
    }

    private func failed(_ error: Error) {
        problem = (error as? EditorModel.ApplyFailure)?.reason ?? EditorSession.reason(error)
        HubPerf.log("recorder.transitions.library failed: \(error)")
    }

    /// His own ones first, then the ready ones.
    var ordered: [Row] { rows.filter(\.isOwn) + rows.filter { !$0.isOwn } }

    /// The row that a look came from.
    func row(of transition: EditProject.Transition, _ shape: EditProject.TransitionShape?) -> Row? {
        let id = shape?.from?.style ?? transition.lookID
        return rows.first { $0.id == id }
    }

    /// "Whip", or "Whip, changed" with other numbers than the library has.
    func name(of transition: EditProject.Transition, _ shape: EditProject.TransitionShape?) -> String {
        guard let row = row(of: transition, shape) else { return shape?.title ?? (transition.lookID.prefix(1).uppercased() + transition.lookID.dropFirst()).replacingOccurrences(of: "-", with: " ") }
        return row.has(shape) ? row.title : "\(row.title), changed"
    }
}
