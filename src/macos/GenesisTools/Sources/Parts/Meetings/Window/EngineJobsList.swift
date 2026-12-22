import GenesisToolsHost
import SwiftUI

/// The toolbar's item for the engine: it stands there only while a run waits or works, a failed one was not seen, or
/// the list did not load.
struct EngineJobsToolbarItem: View {
    @Bindable var window: MeetingsWindowModel
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        @Bindable var jobs = window.jobs
        Button { jobs.isListOpen.toggle() } label: {
            EngineJobsLabel(summary: jobs.summary)
        }
        .instantTooltip("The engine's runs: what works, what waits and what ended")
        .accessibilityLabel("Engine runs")
        .accessibilityValue(jobs.summary.words)
        .accessibilityIdentifier("meetings.engine.toolbar")
        .popover(isPresented: $jobs.isListOpen, arrowEdge: .bottom) {
            EngineJobsList(active: jobs.active, recent: jobs.recent, failure: jobs.failure, cancelling: jobs.cancelling,
                           title: { jobs.title(of: $0) },
                           open: { job in
                               jobs.isListOpen = false
                               window.open(meeting: job.meeting)
                           },
                           cancel: { jobs.cancel($0) }, retry: { jobs.load() })
        }
    }
}

extension EngineJobsModel.Summary {
    /// The one phase the toolbar names: work first, then a failure, then a wait, then a list that did not load.
    var phase: EngineJob.Phase { running ? .running : failed > 0 ? .failed : active > 0 ? .waiting : unread ? .failed : .done }

    var words: String {
        if running { return active > 1 ? "Engine works, \(active - 1) waiting" : "Engine works" }
        if failed > 0 { return failed == 1 ? "Engine run failed" : "\(failed) engine runs failed" }
        if active > 0 { return active > 1 ? "\(active) engine runs wait" : "Engine waits" }
        return unread ? "Engine runs did not load" : "Engine runs"
    }
}

struct EngineJobsLabel: View {
    let summary: EngineJobsModel.Summary

    var body: some View {
        HStack(spacing: 5) {
            EngineJobGlyph(phase: summary.phase, size: 12)
            Text(verbatim: summary.words).font(.system(size: 12))
        }
    }
}

/// Every run of the engine: the active ones first, then the last ones that ended. A row opens its meeting.
struct EngineJobsList: View {
    let active: [EngineJob]
    let recent: [EngineJob]
    var failure: MeetingsCLI.Failure?
    var cancelling: Set<String> = []
    let title: (EngineJob) -> String
    let open: (EngineJob) -> Void
    let cancel: (EngineJob) -> Void
    var retry: () -> Void = {}

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let failure {
                failure.inline("The runs did not load", retry: retry)
                    .padding(.horizontal, 6)
            }
            if active.isEmpty, recent.isEmpty, failure == nil {
                Text("The engine had no run yet.").font(.system(size: 12)).foregroundStyle(.secondary).padding(8)
            }
            FittedScroll(maxHeight: 420) {
                VStack(alignment: .leading, spacing: 2) {
                    section("Now", active)
                    section("Recent", recent)
                }
            }
        }
        .padding(8)
        .frame(width: 400)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Engine runs")
    }

    @ViewBuilder
    private func section(_ name: String, _ jobs: [EngineJob]) -> some View {
        if !jobs.isEmpty {
            Text(name).font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
                .padding(.horizontal, 8).padding(.top, 6).padding(.bottom, 2)
                .accessibilityAddTraits(.isHeader)
            ForEach(jobs) { job in
                EngineJobRow(job: job, title: title(job), isCancelling: cancelling.contains(job.id),
                             open: { open(job) }, cancel: { cancel(job) })
            }
        }
    }
}

private struct EngineJobRow: View {
    let job: EngineJob
    let title: String
    let isCancelling: Bool
    let open: () -> Void
    let cancel: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 4) {
            HStack(alignment: .top, spacing: 8) {
                EngineJobGlyph(phase: job.phase)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(verbatim: title).font(.system(size: 12.5, weight: .medium)).lineLimit(1)
                        Spacer(minLength: 4)
                        Text(verbatim: MeetingsFormat.dayTime(job.lastMoment))
                            .font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary)
                    }
                    if let reason = job.reason {
                        Text(verbatim: reason).font(.system(size: 11.5)).foregroundStyle(.secondary)
                            .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    }
                    Text(verbatim: job.phase == .failed ? "Failed: \(job.sentence)" : job.sentence)
                        .font(.system(size: 11.5).monospacedDigit()).foregroundStyle(.secondary)
                        .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    if job.phase == .running { EngineJobBar(job: job, width: nil) }
                }
            }
            .padding(.horizontal, 8).padding(.vertical, 6)
            .contentShape(Rectangle())
            // lint-rules-ignore: short list (the active runs and at most 12 ended ones, in a popover; Tab reaches each)
            .rowButton(cornerRadius: 7, open)
            .instantTooltip("Open \(title)")
            .accessibilityHint("Opens the meeting")
            if job.isActive {
                IconButton(systemName: "xmark", tooltip: "Cancel this run", action: cancel)
                    .disabled(isCancelling)
                    .accessibilityLabel("Cancel the run of \(title)")
            }
        }
        .accessibilityIdentifier("meetings.engine.run.\(job.id)")
    }
}
