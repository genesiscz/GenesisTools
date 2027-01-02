import GenesisKit
import SwiftUI

/// The AI runs section: every AI run that worked for the owner. Read from `tools work ai-usage --json`.
struct UsageCallsSection: View {
    @ObservedObject var usage: HubUsageModel
    var openItem: (String) -> Void = { _ in }

    static let emptyText = "No AI run in this time."

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            if let error = usage.errors[.calls] {
                FailureInline(message: error, outcome: "The AI runs could not be read", action: "Read the AI runs",
                              area: "hub", identifier: "usage.calls.failure") { usage.reload() }
            }
            if let data = usage.runs.data {
                content(data)
            } else if usage.errors[.calls] == nil {
                UsageEmpty(loading: true, symbol: "list.bullet.rectangle", text: Self.emptyText)
            }
        }
    }

    @ViewBuilder
    private func content(_ data: AiUsageData) -> some View {
        AiRunsPauses(usage: usage, data: data)
        AiRunsFilters(usage: usage)
        if let summary = usage.runs.summary {
            // A time in which an integration only stood still has no call and so no cell; its row still says why.
            if data.cells.isEmpty, data.sources.isEmpty {
                UsageEmpty(loading: usage.loading.contains(.calls), symbol: "list.bullet.rectangle", text: Self.emptyText)
            } else if data.cells.isEmpty {
                Text("No model was called in this time, so there is nothing to sum or to draw.")
                    .font(.system(size: 11.5)).foregroundColor(ReviewPalette.dim)
                AiRunsLog(usage: usage, openItem: openItem)
            } else {
                AiRunsFigures(totals: summary.totals, windowLabel: UsageRange.heading(windowLabel: data.window.label),
                              outcomeFiltered: usage.runs.filter.outcome != nil)
                AiRunsChartBlock(usage: usage, data: data, chart: summary.chart)
                AiRunsRanks(usage: usage, summary: summary)
                AiRunsLog(usage: usage, openItem: openItem)
            }
        }
        if !data.notes.isEmpty {
            UsageFootnote(lines: data.notes)
        }
    }
}

/// The integrations that stand still, and the ones a run reads now.
private struct AiRunsPauses: View {
    @ObservedObject var usage: HubUsageModel
    let data: AiUsageData

    var body: some View {
        if !data.pauses.isEmpty || !data.held.isEmpty {
            TimelineView(.periodic(from: .now, by: 60)) { context in
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(data.pauses) { pause in
                        notice(pause, now: context.date)
                    }
                    ForEach(data.held) { held in
                        Label(AiRunsPauses.heldText(held, timeZone: data.window.tz, now: context.date), systemImage: "hourglass")
                            .font(.system(size: 11.5)).foregroundColor(ReviewPalette.dim)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    static func heldText(_ held: AiHeld, timeZone: String, now: Date = Date()) -> String {
        let clock = AiRunClock.of(timeZone)
        let end = UsageTime.date(held.until).map { clock.moment($0, now: now) } ?? "a time not known"
        return "\(held.label) is being read now. If that read was killed, its lock ends at \(end)."
    }

    /// "5 min", "10 h", "3 d".
    static func age(_ seconds: TimeInterval) -> String {
        let minutes = Int(max(0, seconds) / 60)
        if minutes < 60 { return "\(minutes) min" }
        if minutes < 48 * 60 { return "\(minutes / 60) h" }
        return "\(minutes / 1440) d"
    }

    static func title(_ pause: AiPause, timeZone: String, now: Date) -> String {
        let failed = pause.outcome == "failed"
        let state = failed ? "The last read of \(pause.label) broke" : "\(pause.label) is waiting"
        guard let since = UsageTime.date(pause.since) else { return state }
        let moment = AiRunClock.of(timeZone).dayAndTime(since)
        return "\(state)\(failed ? "," : "") since \(moment) (\(age(now.timeIntervalSince(since))))"
    }

    private func notice(_ pause: AiPause, now: Date) -> some View {
        let clock = AiRunClock.of(data.window.tz)
        let lastRead = UsageTime.date(pause.lastRead).map { "Last read at \(clock.moment($0, now: now))." } ?? "Never read."
        let held = data.held.first { $0.integration == pause.integration }
        let busy = usage.runs.reading.contains(pause.integration)
        let tone = pause.outcome == "failed" ? ReviewPalette.removed : ReviewPalette.modified
        return HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundColor(tone).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: Self.title(pause, timeZone: data.window.tz, now: now))
                    .font(.system(size: 12, weight: .medium))
                Text(verbatim: "\(pause.why)\n\(lastRead) \(pause.fix.sentence)")
                    .font(.system(size: 11.5)).foregroundColor(ReviewPalette.dim)
                if pause.fix.reads {
                    HStack(spacing: 8) {
                        KitButton(busy ? "Reading now" : "Read now", symbol: "arrow.clockwise", size: .small,
                                  tooltip: held.map { Self.heldText($0, timeZone: data.window.tz, now: now) }
                                      ?? "Read \(pause.label) now",
                                  identifier: "usage.calls.read.\(pause.integration)") {
                            usage.readNow(pause.integration)
                        }
                        .disabled(busy || held != nil)
                        if busy {
                            ProgressView().controlSize(.small)
                        }
                    }
                    .padding(.top, 4)
                } else {
                    HStack(spacing: 8) {
                        Text(verbatim: pause.fix.command)
                            .font(.system(size: 11, design: .monospaced))
                            .padding(.horizontal, 7).padding(.vertical, 3)
                            .background(RoundedRectangle(cornerRadius: 5).fill(Color.black.opacity(0.28)))
                        IconButton(systemName: "doc.on.doc", tooltip: "Copy this command, then run it in a terminal") {
                            Clipboard.copy(pause.fix.command, what: "command")
                        }
                    }
                    .padding(.top, 4)
                }
                if let error = usage.runs.readErrors[pause.integration] {
                    FailureInline(message: error, outcome: "\(pause.label) was not read", action: "Read \(pause.label) now",
                                  area: "hub", identifier: "usage.calls.read.failure.\(pause.integration)") {
                        usage.readNow(pause.integration)
                    }
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
            Spacer(minLength: 0)
        }
        .foregroundColor(Color.white.opacity(0.9))
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(Color.white.opacity(0.06)))
        .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(Color.white.opacity(0.1)))
    }
}

private struct AiRunsFilters: View {
    @ObservedObject var usage: HubUsageModel

    var body: some View {
        let options = usage.runs.options
        WrapLayout(spacing: 10, lineSpacing: 8) {
            picker("Kind", every: "Every kind", options: options.kinds, key: \.kind)
            picker("Source", every: "Every source", options: options.sources, key: \.source)
            picker("Account", every: "Every account", options: options.accounts, key: \.account)
            picker("Model", every: "Every model", options: options.models, key: \.model)
            picker("Outcome", every: "Any outcome", options: options.outcomes, key: \.outcome)
            if !usage.runs.filter.isEmpty {
                KitButton("Show everything", symbol: "xmark.circle", kind: .ghost, size: .small,
                          tooltip: "Take the filters away", identifier: "usage.calls.clear") {
                    usage.setCallsFilter(AiUsageFilter())
                }
            }
            KitButton("AI accounts", symbol: "person.badge.key", size: .small,
                      tooltip: "Which accounts each tool may use", identifier: "usage.calls.accounts") {
                FeatureSettingsLaunch.open(pageID: UsageSettingsPages.accountsPageID)
            }
        }
    }

    private func picker(_ title: String, every: String, options: [AiFilterOption],
                        key: WritableKeyPath<AiUsageFilter, String?>) -> some View {
        let picked = usage.runs.filter[keyPath: key]
        let selection = Binding<String?>(get: { usage.runs.filter[keyPath: key] }, set: { value in
            var filter = usage.runs.filter
            filter[keyPath: key] = value
            usage.setCallsFilter(filter)
        })
        return Picker(title, selection: selection) {
            Text(every).tag(String?.none)
            ForEach(options) { Text(verbatim: $0.title).tag(String?.some($0.id)) }
            // A link can name one the read does not list.
            if let picked, !options.contains(where: { $0.id == picked }) {
                Text(verbatim: picked).tag(String?.some(picked))
            }
        }
        .labelsHidden()
        .fixedSize()
        .accessibilityIdentifier("usage.calls.\(title.lowercased())")
    }
}

private struct AiRunsFigures: View {
    let totals: AiUsageTotals
    let windowLabel: String
    let outcomeFiltered: Bool

    var body: some View {
        let sum = totals.sum
        VStack(alignment: .leading, spacing: 8) {
            UsageSectionTitle(text: windowLabel,
                              detail: outcomeFiltered ? "The outcome filter changes the log only." : nil)
            WrapLayout(spacing: 30, lineSpacing: 12) {
                figure("Runs", String(totals.runs), "\(Plural.count(sum.calls, "call"))")
                figure("Tokens", UsageFormat.tokens(sum.tokens.total),
                       "in \(UsageFormat.tokens(sum.tokens.input)), out \(UsageFormat.tokens(sum.tokens.output)), "
                           + "cache \(UsageFormat.tokens(sum.tokens.cacheRead + sum.tokens.cacheWrite))")
                figure("At list price", UsageFormat.usd(sum.listUsd),
                       sum.unpriced > 0 ? "\(Plural.count(sum.unpriced, "call")) unpriced" : "nobody was charged it")
                figure("Paid", UsageFormat.usd(sum.paidUsd), "real money")
                figure("Time", AiUsageText.time(sum),
                       sum.timed > 0 ? "\(sum.timed) of \(Plural.count(sum.calls, "call")) timed" : "no call says it")
                figure("Failed calls", String(sum.failed), "of \(Plural.count(sum.calls, "call"))")
            }
        }
    }

    private func figure(_ title: String, _ value: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: title).font(.system(size: 11)).foregroundColor(ReviewPalette.dim)
            Text(verbatim: value).font(.system(size: 19, weight: .semibold)).monospacedDigit()
                .foregroundColor(Color.white.opacity(0.92))
            Text(verbatim: detail).font(.system(size: 10.5)).foregroundColor(ReviewPalette.dim)
        }
        .textSelection(.enabled)
        .accessibilityElement(children: .combine)
    }
}
