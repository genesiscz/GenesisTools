import SwiftUI

/// The Tasks module's "Done by an event": the items a merge or a review outside ended in the last day, each with where
/// it came from and an Undo. The store says which they are; the section shows only while there is one.
@MainActor
final class WidgetEventEnded: ObservableObject {
    @Published private(set) var rows: [WorkRowValue] = []
    @Published private(set) var failure: String?
    @Published private(set) var pending: Set<String> = []
    private let source: WorkSource
    private var project: String?
    private var generation = 0
    /// How long a burst of store changes is gathered before one read.
    var settle: Duration = .milliseconds(500)
    var now: () -> Date = { Date() }

    init(source: WorkSource? = nil) {
        self.source = source ?? LiveWorkSource()
    }

    func load(project: String?) async {
        generation += 1
        let mine = generation
        if project != self.project { rows = []; failure = nil }
        self.project = project
        do {
            let read = try await source.endedByEvent(
                project: project, since: now().addingTimeInterval(-WorkItemDetail.eventUndoWindow))
            guard mine == generation else { return }
            rows = read
            failure = nil
        } catch {
            guard mine == generation, !Task.isCancelled else { return }
            failure = error.localizedDescription
        }
    }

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

    func undo(_ row: WorkRowValue) async {
        guard !pending.contains(row.ref) else { return }
        pending.insert(row.ref)
        defer { pending.remove(row.ref) }
        do {
            try await source.undoEventEnd(ref: row.ref, rev: row.rev, project: row.project)
            rows.removeAll { $0.ref == row.ref }
            failure = nil
        } catch {
            failure = error.localizedDescription
        }
        await load(project: self.project)
    }
}

struct WidgetEventEndedList: View {
    @ObservedObject var model: WidgetEventEnded
    let project: String?
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let failure = model.failure {
                FailureInline(.unexpected(failure, outcome: "Could not read or open what an event ended",
                                          action: "Read the work items", area: "work"),
                              form: .compact, identifier: "tasks.event-ended.failure") {
                    Task { await model.load(project: project) }
                }
            }
            if !model.rows.isEmpty {
                Text("Done by an event").kicker()
                // A few rows, and the rest is in Work: this section sits above the to-dos.
                ForEach(model.rows.prefix(5)) { row in self.row(row) }
                if model.rows.count > 5 {
                    Text("\(model.rows.count - 5) more in Work").font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .task(id: project ?? "") {
            await model.load(project: project)
            await model.followChanges(project: project)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("tasks.event-ended")
    }

    private func row(_ row: WorkRowValue) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "bolt.circle").foregroundStyle(.secondary).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: row.title).font(.system(size: 12)).lineLimit(2)
                if let origin = row.origin { WorkOriginLine(origin: origin) }
            }
            Spacer(minLength: 4)
            KitButton("Undo", symbol: "arrow.uturn.backward", kind: .ghost, size: .small,
                      tooltip: "Nobody said that it is done. This opens the item again.") {
                Task { await model.undo(row) }
            }
            .disabled(model.pending.contains(row.ref))
            .accessibilityIdentifier("tasks.event-ended.undo.\(row.ref)")
            IconButton(systemName: "arrow.up.forward", tooltip: "Open in Work") {
                openURL(WidgetWorkLink.destination(row.ref))
            }
        }
        .frame(minHeight: 26)
    }
}
