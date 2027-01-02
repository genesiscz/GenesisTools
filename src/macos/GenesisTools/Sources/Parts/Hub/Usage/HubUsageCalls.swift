import GenesisKit
import SwiftUI

/// The Tools section: what the tools of GenesisTools spent through AI accounts, one row per tool, kind of work and
/// account, then each run with the sentence the person read before it. Read from `tools ai usage calls --json`.
struct UsageCallsSelection: Equatable {
    let rows: [UsageCallsRow]
    let runs: [UsageCallsRun]
    let total: UsageCallsSum
    /// A tool in view has as many runs as one read takes, so older ones may be missing.
    let isCut: Bool

    init(_ data: UsageCallsData, tool: String?, account: String?) {
        rows = data.rows.filter { (tool == nil || $0.tool == tool) && (account == nil || $0.accountId == account) }
        runs = data.runs.filter { run in
            (tool == nil || run.tool == tool) && (account.map(run.accountIds.contains) ?? true)
        }
        isCut = Dictionary(grouping: data.runs, by: \.tool).contains { name, ofTool in
            (tool == nil || name == tool) && ofTool.count >= UsageDoor.callsRunsPerTool
        }
        total = UsageCallsSum(calls: rows.reduce(0) { $0 + $1.calls }, tokens: rows.reduce(0) { $0 + $1.tokens },
                              costUsd: rows.reduce(0) { $0 + $1.costUsd }, unpriced: rows.reduce(0) { $0 + $1.unpriced },
                              estimated: rows.reduce(0) { $0 + $1.estimated })
    }

    /// A subscription's cost is the list price of tokens the plan already covers; only a metered account is paid,
    /// and a price that its provider did not name is "about" that much.
    static func cost(_ usd: Double, costs: String, calls: Int, unpriced: Int, estimated: Int = 0) -> String {
        if calls > 0, unpriced >= calls { return "no price known" }
        let amount = UsageFormat.usd(usd)
        var text: String
        switch costs {
        case "plan": text = "in your plan, \(amount) at list price"
        case "money": text = estimated > 0 ? "about \(amount)" : amount
        default: text = "\(amount) at list price"
        }
        if unpriced > 0 { text += ", \(Plural.count(unpriced, "call")) unpriced" }
        return text
    }

    /// The total keeps paid money apart from list prices, so no sum says a plan was billed.
    var totalCost: String {
        let kinds = Dictionary(grouping: rows, by: \.costs)
        let parts = ["money", "plan", "unknown"].compactMap { kind -> String? in
            guard let group = kinds[kind] else { return nil }
            return Self.cost(group.reduce(0) { $0 + $1.costUsd }, costs: kind, calls: group.reduce(0) { $0 + $1.calls },
                             unpriced: group.reduce(0) { $0 + $1.unpriced }, estimated: group.reduce(0) { $0 + $1.estimated })
        }
        return parts.joined(separator: " + ")
    }
}

struct UsageCallsSection: View {
    @ObservedObject var usage: HubUsageModel

    static let emptyText = "No tool used an AI account in this time."
    static let sessionsWarning = "sessions-under-spend"

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if let error = usage.errors[.calls] {
                FailureInline(message: error, outcome: "The usage of the tools could not be read", action: "Read the usage of the tools",
                              area: "hub", identifier: "usage.calls.failure") { usage.reload() }
            }
            if let envelope = usage.calls {
                content(envelope)
            } else if usage.errors[.calls] == nil {
                UsageEmpty(loading: true, symbol: "wrench.and.screwdriver", text: Self.emptyText)
            }
        }
    }

    @ViewBuilder
    private func content(_ envelope: UsageEnvelope<UsageCallsData>) -> some View {
        let selection = UsageCallsSelection(envelope.data, tool: usage.callsTool, account: usage.callsAccount)
        filters(envelope.data, selection: selection)
        if selection.rows.isEmpty {
            UsageEmpty(loading: usage.loading.contains(.calls), symbol: "wrench.and.screwdriver", text: Self.emptyText,
                       detail: envelope.data.rows.isEmpty ? nil : "Other tools or accounts did. Take the filter away to see them.")
        } else {
            table(selection.rows)
            if !selection.runs.isEmpty || selection.isCut {
                let older = selection.isCut ? ". Only the newest \(UsageDoor.callsRunsPerTool) of each tool are read; a shorter time shows all of them." : ""
                UsageSectionTitle(text: "Runs", detail: Plural.count(selection.runs.count, "run") + older)
                LazyVStack(alignment: .leading, spacing: 8) {
                    ForEach(selection.runs) { run in runLine(run) }
                }
            }
        }
        if envelope.warnings.contains(where: { $0.code == Self.sessionsWarning }) {
            HStack(spacing: 8) {
                ForEach(envelope.warnings.filter { $0.code == Self.sessionsWarning }) { warning in
                    Text(verbatim: warning.message)
                        .font(.system(size: 11)).foregroundColor(ReviewPalette.dim)
                        .fixedSize(horizontal: false, vertical: true)
                }
                KitButton("Open Spend", symbol: "chart.bar.xaxis", kind: .ghost, size: .small,
                          tooltip: "The sessions of the coding agents are listed there", identifier: "usage.calls.spend") {
                    usage.section = .spend
                }
            }
        }
    }

    private func filters(_ data: UsageCallsData, selection: UsageCallsSelection) -> some View {
        let tools = Set(data.rows.map(\.tool) + [usage.callsTool].compactMap { $0 }).sorted()
        var accounts: [String: String] = [:]
        for row in data.rows { accounts[row.accountId] = row.accountName }
        return HStack(spacing: 10) {
            Picker("Tool", selection: $usage.callsTool) {
                Text("Every tool").tag(String?.none)
                ForEach(tools, id: \.self) { Text(verbatim: $0).tag(String?.some($0)) }
            }
            .fixedSize()
            .accessibilityIdentifier("usage.calls.tool")
            Picker("Account", selection: $usage.callsAccount) {
                Text("Every account").tag(String?.none)
                ForEach(accounts.sorted { $0.value < $1.value }, id: \.key) { Text(verbatim: $0.value).tag(String?.some($0.key)) }
            }
            .fixedSize()
            .accessibilityIdentifier("usage.calls.account")
            if usage.callsTool != nil || usage.callsAccount != nil {
                KitButton("Show everything", symbol: "xmark.circle", kind: .ghost, size: .small,
                          tooltip: "Take the filters away", identifier: "usage.calls.clear") {
                    usage.callsTool = nil
                    usage.callsAccount = nil
                }
            }
            Spacer(minLength: 8)
            if !selection.rows.isEmpty {
                Text(verbatim: "\(Plural.count(selection.total.calls, "call")), \(UsageFormat.tokens(selection.total.tokens)) tokens, \(selection.totalCost)")
                    .font(.system(size: 11)).foregroundColor(ReviewPalette.dim).lineLimit(1)
            }
            KitButton("AI accounts", symbol: "person.badge.key", size: .small,
                      tooltip: "Which accounts each tool may use", identifier: "usage.calls.accounts") {
                FeatureSettingsLaunch.open(pageID: UsageSettingsPages.accountsPageID)
            }
        }
    }

    private func table(_ rows: [UsageCallsRow]) -> some View {
        Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 7) {
            GridRow {
                ForEach(["Tool", "Work", "Account", "Tokens", "Cost", "Runs", "Last"], id: \.self) {
                    Text($0).kicker(size: 9.5)
                }
            }
            Divider()
            ForEach(rows) { row in
                GridRow {
                    Text(verbatim: row.tool)
                    Text(verbatim: row.use ?? "not said").foregroundColor(row.use == nil ? ReviewPalette.dim : Color.white.opacity(0.85))
                    HStack(spacing: 6) {
                        AIProviderGlyph(meta: AIProviders.meta(for: row.provider), size: 13)
                        Text(verbatim: row.accountName).lineLimit(1)
                    }
                    Text(verbatim: UsageFormat.tokens(row.tokens)).monospacedDigit()
                    Text(verbatim: UsageCallsSelection.cost(row.costUsd, costs: row.costs, calls: row.calls, unpriced: row.unpriced, estimated: row.estimated))
                    Text(verbatim: String(row.runs)).monospacedDigit()
                    Text(verbatim: UsageFormat.clock(UsageTime.date(row.lastAt)))
                }
                .font(.system(size: 12))
                .foregroundColor(Color.white.opacity(0.85))
            }
        }
        .textSelection(.enabled)
    }

    private func runLine(_ run: UsageCallsRun) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: run.about.isEmpty ? run.use : run.about)
                .font(.system(size: 12)).foregroundColor(Color.white.opacity(0.88))
                .fixedSize(horizontal: false, vertical: true)
            Text(verbatim: [UsageFormat.clock(UsageTime.date(run.at)), run.tool, run.use, run.accountNames.joined(separator: ", "),
                            Plural.count(run.calls, "call"), "\(UsageFormat.tokens(run.tokens)) tokens"].joined(separator: " · "))
                .font(.system(size: 10.5)).foregroundColor(ReviewPalette.dim)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}
