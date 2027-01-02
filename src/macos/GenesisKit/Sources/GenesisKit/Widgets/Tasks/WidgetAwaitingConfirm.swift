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
    /// The project of the rows on screen, and the number of the newest load; only that load publishes.
    private var project: String?
    private var generation = 0
    /// How long a burst of store changes is gathered before one read.
    var settle: Duration = .milliseconds(500)
    /// The rows of one read of the service; a full read can leave more behind.
    static let pageSize = 200

    init(source: WorkSource? = nil) {
        self.source = source ?? LiveWorkSource()
    }

    var mayHaveMore: Bool { rows.count >= Self.pageSize }

    /// Reads what waits for the owner in one project, or in every project when `project` is nil.
    func load(project: String?) async {
        generation += 1
        let mine = generation
        // The rows of another project are not this list's: they would be confirmed under the wrong heading.
        if project != self.project { rows = []; failure = nil; outcome = nil }
        self.project = project
        loading = true
        do {
            let read = try await source.awaitingConfirm(project: project)
            guard mine == generation else { return }
            rows = read
            failure = nil
        } catch {
            guard mine == generation, !Task.isCancelled else { return }
            failure = error.localizedDescription
        }
        loading = false
    }

    /// Reads the list again when the store changes, one read for a burst.
    func followChanges(project: String?) async {
        let source = source
        let (signals, signal) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let events = Task { @MainActor in
            for await event in source.changes() where event != .serviceDisconnected { signal.yield() }
            signal.finish()
        }
        defer { events.cancel() }
        for await _ in signals {
            do { try await Task.sleep(for: settle) } catch { return }
            await load(project: project)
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
            let done = refs.filter { !result.skipped.contains($0) }
            rows.removeAll { done.contains($0.ref) }
            result.message = done.count == 1 ? "Confirmed" : "Confirmed \(done.count) items"
            if !result.skipped.isEmpty {
                result.message += " · \(Plural.count(result.skipped.count, "item")) had changed already"
            }
        }
        outcome = result
        // A read holds one page, and a skipped row has another state now.
        if result.ok { await load(project: self.project) }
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
            if model.mayHaveMore {
                Text("These are the first \(WidgetAwaitingConfirm.pageSize); more wait behind them.")
                    .font(.caption).foregroundStyle(.secondary)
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
        .task(id: project ?? "") {
            await model.load(project: project)
            await model.followChanges(project: project)
        }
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
                if let origin = row.origin { WorkOriginLine(origin: origin) }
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
