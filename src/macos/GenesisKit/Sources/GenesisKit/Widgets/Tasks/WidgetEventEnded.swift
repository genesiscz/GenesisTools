import SwiftUI

/// The Tasks module's "Done by an event": the items a merge or a review outside ended in the last day, each with where
/// it came from and an Undo. The store says which they are; the section shows only while there is one.
@MainActor
final class WidgetEventEnded: ObservableObject {
    @Published private(set) var rows: [WorkRowValue] = []
    /// Why the list could not be read.
    @Published private(set) var failure: String?
    /// Why the Undo of a row did nothing, by ref: it stays through a read, until that row's next good action.
    @Published private(set) var undoFailures: [String: String] = [:]
    @Published private(set) var pending: Set<String> = []
    private let source: WorkSource
    private var project: String?
    private var generation = 0
    /// How long a burst of store changes is gathered before one read.
    var settle: Duration = .milliseconds(500)
    var now: () -> Date = { Date() }
    /// Waits until the next row's day is over.
    var wait: @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    private var expiry: Task<Void, Never>?

    init(source: WorkSource? = nil) {
        self.source = source ?? LiveWorkSource()
    }

    func load(project: String?) async {
        generation += 1
        let mine = generation
        if project != self.project { rows = []; failure = nil; undoFailures = [:] }
        self.project = project
        do {
            let read = try await source.endedByEvent(
                project: project, since: now().addingTimeInterval(-WorkItemDetail.eventUndoWindow))
            guard mine == generation else { return }
            rows = read
            failure = nil
            dropEnded()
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
            undoFailures[row.ref] = nil
        } catch {
            undoFailures[row.ref] = error.localizedDescription
        }
        await load(project: self.project)
    }

    /// A row whose time the read does not give stays: the read asked for the last day only.
    static func offered(_ row: WorkRowValue, at moment: Date) -> Bool {
        WorkItemDetail.eventUndoEnds(row.eventEnded).map { moment < $0 } ?? true
    }

    /// Drops the rows whose day is over and waits once for the next one, then reads again.
    private func dropEnded() {
        expiry?.cancel()
        let moment = now()
        rows = rows.filter { Self.offered($0, at: moment) }
        guard let next = rows.compactMap({ WorkItemDetail.eventUndoEnds($0.eventEnded) }).min() else { return }
        let wait = wait
        let seconds = next.timeIntervalSince(moment)
        expiry = Task { [weak self] in
            do { try await wait(.seconds(seconds)) } catch { return }
            guard !Task.isCancelled, let self else { return }
            self.dropEnded()
            // The read gives a bounded page: a row that ended leaves room for one it did not give. A task of its own,
            // because the read sets the next timer and cancels this one.
            Task { await self.load(project: self.project) }
        }
    }
}

struct WidgetEventEndedList: View {
    @ObservedObject var model: WidgetEventEnded
    let project: String?
    @Environment(\.openURL) private var openURL

    /// Checked again at each draw: the timer of the model can be late after a sleep.
    private var shown: [WorkRowValue] {
        let moment = model.now()
        return model.rows.filter { WidgetEventEnded.offered($0, at: moment) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let failure = model.failure {
                FailureInline(.unexpected(failure, outcome: "Could not read or open what an event ended",
                                          action: "Read the work items", area: "work"),
                              form: .compact, identifier: "tasks.event-ended.failure") {
                    Task { await model.load(project: project) }
                }
            }
            if !shown.isEmpty {
                Text("Done by an event").font(.system(size: 12, weight: .semibold))
                // A few rows, and the rest is in Work: this section sits above the to-dos.
                ForEach(shown.prefix(5)) { row in self.row(row) }
                if shown.count > 5 {
                    Text("\(shown.count - 5) more in Work").font(.caption).foregroundStyle(.secondary)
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
        VStack(alignment: .leading, spacing: 4) {
            line(row)
            if let reason = model.undoFailures[row.ref] {
                Text(verbatim: "Not opened again: \(reason)").font(.caption).foregroundStyle(.red)
                    .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                    .accessibilityIdentifier("tasks.event-ended.undo-failure.\(row.ref)")
            }
        }
    }

    private func line(_ row: WorkRowValue) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "bolt.circle").foregroundStyle(.secondary).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: row.title).font(.system(size: 12)).lineLimit(2)
                if let origin = row.origin { WorkOriginLine(origin: origin) }
            }
            Spacer(minLength: 4)
            KitButton("Undo", symbol: "arrow.uturn.backward", kind: .ghost, size: .small,
                      tooltip: WorkItemDetail.eventUndoHelp(tells: row.reopenTells == true)) {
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
