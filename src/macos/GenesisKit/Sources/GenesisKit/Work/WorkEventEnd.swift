import GenesisKitBase
import SwiftUI

/// "Done by its event": nobody said the item is done, a merge or a review outside ended it. The row offers the Undo
/// for a day; after that the Reopen action stays.
struct WorkEventEndRow: View {
    let model: WorkScreenModel
    let detail: WorkItemDetail

    @State private var undoing = false

    var body: some View {
        // Drawn once more at the moment the day is over, so the row goes with nothing else changing.
        TimelineView(.explicit([WorkItemDetail.eventUndoEnds(detail.eventEnded)].compactMap { $0 })) { _ in
            row
        }
    }

    @ViewBuilder private var row: some View {
        if detail.offersEventUndo(), let ended = detail.eventEnded {
            HStack(spacing: 8) {
                Image(systemName: "bolt.circle").foregroundStyle(.secondary).accessibilityHidden(true)
                Text(verbatim: "Done by its event, \(WorkWaitWords.day(ended, time: true))")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                KitButton(undoing ? "Opening" : "Undo", symbol: "arrow.uturn.backward", kind: .ghost, size: .small,
                          tooltip: WorkItemDetail.eventUndoHelp(tells: detail.reopenTells == true),
                          identifier: "work.detail.event-undo") {
                    Task {
                        undoing = true
                        await model.undoEventEnd(ref: detail.item.id, rev: detail.item.rev, project: detail.item.project)
                        undoing = false
                    }
                }
                .disabled(undoing)
            }
        }
    }
}

extension WorkScreenModel {
    func undoEventEnd(ref: String, rev: Int?, project: String?) async {
        do {
            try await source.undoEventEnd(ref: ref, rev: rev, project: project)
            noticeStack.push(.init(text: "Opened it again"))
        } catch {
            let report = FailureReport.unexpected(error.localizedDescription, outcome: "The item was not opened again",
                                                  action: "Undo an event", area: "work")
            noticeStack.push(.init(text: "The item was not opened again", tone: .error, actions: [.details(report)]))
        }
        reload()
    }
}
