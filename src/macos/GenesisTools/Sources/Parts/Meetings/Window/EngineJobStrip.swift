import GenesisToolsHost
import SwiftUI

extension EngineJob.Phase {
    /// The state as a glyph and a hue, never the hue alone.
    var symbol: String {
        switch self {
        case .waiting: "clock"
        case .running: "waveform"
        case .done: "checkmark.circle"
        case .cancelled: "slash.circle"
        case .failed: "exclamationmark.triangle"
        case .other: "circle.dotted"
        }
    }

    var hue: KitHue {
        switch self {
        case .waiting: .care
        case .running: .play
        case .done: .done
        case .failed: .danger
        case .cancelled, .other: .neutral
        }
    }
}

/// The glyph of a run's state, in a fixed box so a change of state moves no text beside it.
struct EngineJobGlyph: View {
    let phase: EngineJob.Phase
    var size: CGFloat = 13
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        Image(systemName: phase.symbol)
            .font(.system(size: size, weight: .medium))
            .foregroundStyle(Self.color(phase, scheme: scheme))
            .frame(width: size + 6, height: size + 4)
            .accessibilityHidden(true)
    }

    static func color(_ phase: EngineJob.Phase, scheme: ColorScheme) -> Color {
        guard phase.hue != .neutral else { return .secondary }
        return scheme == .dark ? phase.hue.ink : phase.hue.solid
    }
}

/// How far a run is: the finished steps of all steps.
struct EngineJobBar: View {
    let job: EngineJob
    var width: CGFloat? = 120

    var body: some View {
        ProgressView(value: job.fraction)
            .progressViewStyle(.linear)
            .controlSize(.small)
            .frame(width: width, height: 14)
            .accessibilityLabel("Progress of the engine")
            .accessibilityValue("Step \(job.stepNumber) of \(job.progress.total)")
    }
}

/// The status bar of the engine at the bottom of a meeting: what its run waits for, the step it is at, or how it ended.
/// It stands under the tab's content like a status bar, so when it comes or goes nothing above it moves.
struct EngineJobStrip: View {
    struct Actions {
        var cancel: () -> Void = {}
        var showLog: () -> Void = {}
        var review: () -> Void = {}
        var retry: () -> Void = {}
        var close: () -> Void = {}
    }

    let job: EngineJob
    /// The Cancel or Try Again of this run was pressed and its answer is on the way.
    var isBusy = false
    let actions: Actions
    static let shownNotes = 2

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) {
                    words(wraps: false)
                    Spacer(minLength: 8)
                    if job.phase == .running { EngineJobBar(job: job) }
                    controls
                }
                VStack(alignment: .leading, spacing: 6) {
                    words(wraps: true)
                    HStack(spacing: 8) {
                        if job.phase == .running { EngineJobBar(job: job, width: nil).frame(maxWidth: 160) }
                        Spacer(minLength: 0)
                        controls
                    }
                    .padding(.leading, Self.textInset)
                }
            }
            if !job.notes.isEmpty { notes }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.bar)
        .overlay(alignment: .top) { Divider() }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Engine")
        .accessibilityIdentifier("meetings.engine.strip")
    }

    private static let textInset: CGFloat = 27

    private func words(wraps: Bool) -> some View {
        HStack(alignment: .top, spacing: 8) {
            EngineJobGlyph(phase: job.phase)
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: job.headline).font(.system(size: 12, weight: .semibold))
                if let reason = job.reason {
                    Text(verbatim: reason).font(.system(size: 11.5)).foregroundStyle(.secondary)
                        .lineLimit(wraps ? nil : 1)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Text(verbatim: job.sentence).font(.system(size: 11.5).monospacedDigit()).foregroundStyle(.secondary)
                    .lineLimit(wraps ? nil : 1)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var notes: some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(job.notes.prefix(Self.shownNotes), id: \.self) { note in
                Text(verbatim: note).fixedSize(horizontal: false, vertical: true)
            }
            if job.notes.count > Self.shownNotes {
                Text(verbatim: "\(Plural.count(job.notes.count - Self.shownNotes, "more note")) in the log")
            }
        }
        .font(.system(size: 11)).foregroundStyle(.secondary)
        .padding(.leading, Self.textInset)
    }

    private var controls: some View {
        HStack(spacing: 6) {
            switch job.phase {
            case .done:
                if (job.result?.guesses ?? 0) + (job.result?.questions ?? 0) > 0 {
                    GhostButton("Review", symbol: "checklist", tooltip: "Open the new guesses and questions in Items",
                                height: 24, hue: .play, identifier: "meetings.engine.review", action: actions.review)
                }
            case .failed, .cancelled:
                GhostButton("Try Again", symbol: "arrow.clockwise", tooltip: "Let the engine guess on this meeting again",
                            height: 24, identifier: "meetings.engine.retry", action: actions.retry)
                    .disabled(isBusy)
            case .waiting, .running, .other:
                EmptyView()
            }
            GhostButton("Show Log", symbol: "text.alignleft", tooltip: "What the engine did, line by line, and its model calls",
                        height: 24, identifier: "meetings.engine.showLog", action: actions.showLog)
            if job.isActive {
                GhostButton(isBusy ? "Cancelling…" : "Cancel", symbol: "xmark", tooltip: "Stop this run. What it wrote before stays",
                            height: 24, identifier: "meetings.engine.cancel", action: actions.cancel)
                    .disabled(isBusy)
            } else {
                IconButton(systemName: "xmark", tooltip: "Close this result; the log keeps it", action: actions.close)
                    .accessibilityLabel("Close the engine's result")
                    .accessibilityIdentifier("meetings.engine.close")
            }
        }
        .fixedSize()
    }
}

/// The open meeting's strip on the window's jobs model.
struct MeetingEngineStrip: View {
    let detail: MeetingDetailModel
    let window: MeetingsWindowModel
    @AppStorage(MeetingsPreferences.Panes.engineResult.key) private var engineResult = MeetingsPreferences.Panes.engineResult.defaultValue
    @GenReduceMotion private var reduceMotion

    var body: some View {
        let jobs = window.jobs
        let job = jobs.strip(of: detail.id, showsResult: engineResult)
        Group {
            if let job {
                EngineJobStrip(job: job, isBusy: jobs.cancelling.contains(job.id) || jobs.starting.contains(detail.id), actions: .init(
                    cancel: { jobs.cancel(job) },
                    showLog: { jobs.showLog(meeting: detail.id, job: job.id) },
                    review: {
                        detail.itemsFilter = .all
                        detail.show(.items)
                        jobs.close(job)
                    },
                    retry: { jobs.start(detail.id) },
                    close: { jobs.close(job) }))
                    .transition(.opacity)
                    .onChange(of: job, initial: true) { _, shown in
                        // A failure on screen is seen: the toolbar stops pointing at it.
                        if shown.phase == .failed, window.windowVisible { jobs.markSeen([shown]) }
                    }
            }
        }
        .animation(GenMotion.animation(expanding: job != nil, reduceMotion: reduceMotion), value: job == nil)
    }
}

/// Why an action that writes a meeting's items waits, and the way to the run it waits for.
struct EngineGateNote: View {
    let showProgress: () -> Void

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            EngineJobGlyph(phase: .running, size: 11)
            VStack(alignment: .leading, spacing: 2) {
                Text(EngineJobsModel.gateText).font(.system(size: 11.5)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Button("Show Progress", action: showProgress)
                    .buttonStyle(.genHoverPlain()).foregroundStyle(Color(nsColor: .linkColor)).font(.system(size: 11.5))
                    .instantTooltip("Open the log of the run")
                    .accessibilityIdentifier("meetings.engine.gate.progress")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("meetings.engine.gate")
    }
}

/// The mark of a meeting whose run waits or works, on its row in the library.
struct EngineJobMark: View {
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        Image(systemName: EngineJob.Phase.running.symbol)
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(EngineJobGlyph.color(.running, scheme: scheme))
            .instantTooltip("The engine works on this meeting, or waits to")
            .accessibilityLabel("The engine works on this meeting, or waits to")
    }
}
