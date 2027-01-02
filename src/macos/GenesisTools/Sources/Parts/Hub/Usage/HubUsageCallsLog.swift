import GenesisKit
import SwiftUI

/// One row for each run, newest first, grouped by day. A row opens to all its details.
struct AiRunsLog: View {
    @ObservedObject var usage: HubUsageModel
    let openItem: (String) -> Void

    @State private var open: Set<String> = []
    @GenReduceMotion private var reduceMotion

    var body: some View {
        let state = usage.runs
        VStack(alignment: .leading, spacing: 8) {
            UsageSectionTitle(text: "Log", detail: state.isStale ? nil : detail(state))
            if state.isStale, usage.loading.contains(.calls) {
                UsageEmpty(loading: true, symbol: "list.bullet.rectangle", text: UsageCallsSection.emptyText)
            } else if state.days.isEmpty {
                UsageEmpty(loading: false, symbol: "list.bullet.rectangle", text: "No run matches.",
                           detail: state.filter.isEmpty ? nil : "Take a filter away to see more.")
            } else {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(state.days) { day in
                        Text(verbatim: day.title)
                            .font(.system(size: 11, weight: .semibold)).foregroundColor(ReviewPalette.dim)
                            .padding(.top, 10).padding(.bottom, 4)
                        ForEach(day.rows) { row in
                            AiRunLine(row: row, isOpen: open.contains(row.id), openItem: openItem) {
                                GenMotion.perform(expanding: !open.contains(row.id), reduceMotion: reduceMotion) {
                                    if open.remove(row.id) == nil {
                                        open.insert(row.id)
                                    }
                                }
                            }
                            .equatable()
                            Divider().opacity(0.4)
                        }
                    }
                }
                more(state)
            }
        }
    }

    private func detail(_ state: AiRunsState) -> String {
        guard let data = state.data else { return "" }
        // Rows, not runs: a time in which an integration stood still has a row, and it is no run.
        return "\(state.shownRuns) of \(Plural.count(data.matching, "row"))"
    }

    @ViewBuilder
    private func more(_ state: AiRunsState) -> some View {
        if let error = state.moreError {
            FailureInline(message: error, outcome: "The older runs could not be read", action: "Read older AI runs",
                          area: "hub", identifier: "usage.calls.more.failure") { usage.showMoreRuns() }
        }
        if state.next != nil, !state.isStale {
            HStack(spacing: 8) {
                KitButton(state.loadingMore ? "Reading" : "Show more", symbol: "chevron.down", size: .small,
                          tooltip: "Read the next runs", identifier: "usage.calls.more") { usage.showMoreRuns() }
                    .disabled(state.loadingMore)
                if state.loadingMore {
                    ProgressView().controlSize(.small)
                }
            }
        }
    }
}

private struct AiRunLine: View, Equatable {
    let row: AiRunRow
    let isOpen: Bool
    let openItem: (String) -> Void
    let toggle: () -> Void

    private var run: AiRun { row.run }

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool { lhs.row == rhs.row && lhs.isOpen == rhs.isOpen }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            LiveButton(tooltip: nil, pressable: true, action: toggle) { summary }
                .accessibilityValue(isOpen ? "Expanded" : "Collapsed")
            if !run.items.isEmpty {
                items(isOpen ? run.items : Array(run.items.prefix(3)))
                    .padding(.leading, 54)
            }
            if isOpen {
                details.padding(.leading, 54)
                    .transition(.genReveal)
            }
        }
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .clipped()
        .liveRow()
    }

    private var summary: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(verbatim: row.time).font(.system(size: 11)).monospacedDigit()
                .foregroundColor(ReviewPalette.dim).frame(width: 44, alignment: .leading)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Label(row.sourceTitle, systemImage: AiUsageText.symbol(kind: row.kind))
                        .font(.system(size: 11)).foregroundColor(ReviewPalette.dim).lineLimit(1)
                    Spacer(minLength: 8)
                    outcome
                }
                Text(verbatim: run.about)
                    .font(.system(size: 12)).foregroundColor(Color.white.opacity(0.9))
                    .lineLimit(isOpen ? nil : 2)
                    .fixedSize(horizontal: false, vertical: true)
                // A row that only says why an integration stood still called no model: no account, tokens or price.
                if run.sum.calls > 0 {
                    facts
                }
                if let why = run.why {
                    Text(verbatim: why).font(.system(size: 11))
                        .foregroundColor(run.outcome == "failed" ? ReviewPalette.removed : ReviewPalette.modified)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var facts: some View {
        WrapLayout(spacing: 12, lineSpacing: 3) {
            HStack(spacing: 5) {
                if let provider = row.provider {
                    AIProviderGlyph(meta: AIProviders.meta(for: provider), size: 13)
                }
                Text(verbatim: row.accounts.isEmpty ? "No account named" : row.accounts)
            }
            Text(verbatim: row.models.isEmpty ? "Model not named" : row.models)
            Text(verbatim: row.tokens)
            Text(verbatim: row.price)
            if !row.duration.isEmpty {
                Text(verbatim: row.duration).instantTooltip("How long it took")
            }
        }
        .font(.system(size: 11)).foregroundColor(ReviewPalette.dim)
    }

    private var outcome: some View {
        HStack(spacing: 4) {
            Image(systemName: Self.symbol(run.outcome))
            Text(verbatim: AiUsageText.outcome(run.outcome))
        }
        .font(.system(size: 11))
        .foregroundColor(Self.color(run.outcome))
    }

    private static func symbol(_ outcome: String) -> String {
        switch outcome {
        case "failed": return "xmark.octagon"
        case "waits": return "pause.circle"
        case "running": return "circle.dotted"
        default: return "checkmark.circle"
        }
    }

    private static func color(_ outcome: String) -> Color {
        switch outcome {
        case "failed": return ReviewPalette.removed
        case "waits": return ReviewPalette.modified
        case "running": return ReviewPalette.renamed
        default: return ReviewPalette.dim
        }
    }

    private func items(_ shown: [AiItem]) -> some View {
        WrapLayout(spacing: 10, lineSpacing: 4) {
            ForEach(shown) { item in
                let spotted = item.unaccepted == true
                LiveButton(tooltip: spotted
                    ? "Spotted, not accepted yet. The title is text from outside. Open in Work: \(item.project)"
                    : "Open in Work: \(item.project), \(item.state)", pressable: true) {
                    openItem(item.id)
                } label: {
                    Label(item.title, systemImage: spotted ? "eye.circle" : "checklist")
                        .font(.system(size: 11)).lineLimit(1)
                        .foregroundColor(spotted ? KitPalette.modified : ReviewPalette.renamed)
                }
                .accessibilityLabel(Text(verbatim: spotted ? "Spotted, not accepted: \(item.title)" : item.title))
            }
            if run.itemCount > shown.count {
                Text(verbatim: "+\(run.itemCount - shown.count) more")
                    .font(.system(size: 11)).foregroundColor(ReviewPalette.dim)
            }
        }
    }

    private var details: some View {
        Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 3) {
            if let startedBy = run.startedBy { detail("Started by", startedBy) }
            if let reads = run.reads { detail("It read", reads) }
            if run.sum.calls > 0 { calls }
            detail(run.sum.calls > 0 ? "First call" : "Since", UsageFormat.clock(UsageTime.date(run.at)))
            detail(run.sum.calls > 0 ? "Last call" : "Last look", UsageFormat.clock(UsageTime.date(run.endedAt)))
            if let session = run.session {
                detail("Session", "\(session.title ?? session.id) (\(session.harness))")
            }
        }
        .font(.system(size: 11))
        .textSelection(.enabled)
    }

    @ViewBuilder private var calls: some View {
        detail("Calls", "\(run.sum.calls), \(run.sum.failed) failed")
        detail("Tokens", "in \(UsageFormat.tokens(run.sum.tokens.input)), out \(UsageFormat.tokens(run.sum.tokens.output)), "
            + "cache read \(UsageFormat.tokens(run.sum.tokens.cacheRead)), "
            + "cache written \(UsageFormat.tokens(run.sum.tokens.cacheWrite))")
        detail("Price", row.price)
        if run.sum.timed > 0 {
            detail("Time", "\(row.duration), \(run.sum.timed) of \(Plural.count(run.sum.calls, "call")) timed")
        }
    }

    private func detail(_ name: String, _ value: String) -> some View {
        GridRow(alignment: .firstTextBaseline) {
            Text(verbatim: name).foregroundColor(ReviewPalette.dim)
            Text(verbatim: value).foregroundColor(Color.white.opacity(0.84))
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}
