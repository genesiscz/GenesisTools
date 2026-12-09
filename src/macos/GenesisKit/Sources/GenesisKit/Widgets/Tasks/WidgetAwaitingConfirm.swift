import SwiftUI

/// The Tasks module's "Waits for me": the work items an agent fixed that wait for the owner's confirm (the state
/// fixed). It reads and confirms through the Work service, so a confirm here is the one the Work screen makes.
@MainActor
final class WidgetAwaitingConfirm: ObservableObject {
    @Published private(set) var rows: [WorkRowValue] = []
    @Published private(set) var loading = false
    @Published private(set) var failure: String?
    @Published private(set) var pending: Set<String> = []
    /// The last confirm's outcome; a refusal carries the store's own words.
    @Published private(set) var outcome: WorkActionOutcome?
    private let source: WorkSource

    init(source: WorkSource? = nil) {
        self.source = source ?? LiveWorkSource()
    }

    /// Reads what waits for the owner in one project, or in every project when `project` is nil.
    func load(project: String?) async {
        loading = true
        defer { loading = false }
        do {
            rows = try await source.awaitingConfirm(project: project)
            failure = nil
        } catch {
            guard !Task.isCancelled else { return }
            failure = error.localizedDescription
        }
    }

    /// One confirm call with every ref. The confirmed rows leave the list; a refusal keeps them and says why.
    func confirm(_ refs: [String], project: String?) async {
        guard !refs.isEmpty, pending.isDisjoint(with: refs) else { return }
        pending.formUnion(refs)
        defer { pending.subtract(refs) }
        // The call names a project for its record; with every project shown, the first item's own one.
        let context = project ?? rows.first { refs.contains($0.ref) }?.project ?? ""
        var result: WorkActionOutcome
        do {
            result = try await source.perform(.confirm(refs: refs), project: context)
        } catch {
            result = WorkActionOutcome(ok: false, message: error.localizedDescription)
        }
        if result.ok {
            rows.removeAll { refs.contains($0.ref) }
            result.message = refs.count == 1 ? "Confirmed" : "Confirmed \(refs.count) items"
        }
        outcome = result
    }
}

/// The rows of "Waits for me": Confirm on each, Confirm all, and a link to the item in Work, where Reject asks for the
/// reason.
struct WidgetAwaitingList: View {
    @ObservedObject var model: WidgetAwaitingConfirm
    let project: String?
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let failure = model.failure {
                FailureInline(.unexpected(failure, outcome: "Could not read what waits for your confirm",
                                          action: "Read the work items", area: "work"),
                              form: .compact, identifier: "tasks.awaiting.failure") {
                    Task { await model.load(project: project) }
                }
            } else if model.rows.isEmpty {
                Text(model.loading ? "Reading what waits for your confirm…" : "Nothing waits for your confirm.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let outcome = model.outcome {
                Text(verbatim: outcome.message).font(.caption)
                    .foregroundStyle(outcome.ok ? Color.secondary : Color.red)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("tasks.awaiting.outcome")
            }
            if model.rows.count > 1 {
                let refs = model.rows.map(\.ref)
                KitButton("Confirm all \(refs.count)", symbol: "checkmark.seal.fill", kind: .ghost, size: .small,
                          tooltip: "Confirm every item in this list, in one step") {
                    Task { await model.confirm(refs, project: project) }
                }
                .disabled(!model.pending.isDisjoint(with: refs))
                .accessibilityIdentifier("tasks.awaiting.confirm-all")
                .frameProbe("tasks.awaiting.confirm-all")
            }
            ForEach(model.rows) { row in self.row(row) }
        }
        .task(id: project ?? "") { await model.load(project: project) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("tasks.awaiting")
    }

    private func row(_ row: WorkRowValue) -> some View {
        HStack(spacing: 8) {
            Image(systemName: WorkStateLook.symbol(row.state)).foregroundStyle(WorkStateLook.color(row.state))
                .accessibilityLabel(WorkWords.state(row.state))
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: row.title).font(.system(size: 12)).lineLimit(2)
                Text(verbatim: [WorkWords.type(row.type), project == nil ? row.project : nil].compactMap { $0 }
                    .joined(separator: " · "))
                    .font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer(minLength: 4)
            KitButton("Confirm", symbol: "checkmark.seal.fill", kind: .ghost, size: .small,
                      tooltip: "It is done: keep the agent's proof") {
                Task { await model.confirm([row.ref], project: project) }
            }
            .disabled(model.pending.contains(row.ref))
            .accessibilityIdentifier("tasks.awaiting.confirm.\(row.ref)")
            IconButton(systemName: "arrow.up.forward", tooltip: "Open in Work, where Reject asks for the reason") {
                openURL(WidgetWorkLink.destination(row.ref))
            }
        }
        .frame(minHeight: 26)
    }
}
