import Foundation

/// What the log of AI runs shows. The cells are filtered here; the runs are filtered by the service.
public struct AiUsageFilter: Equatable, Hashable, Sendable {
    public var kind: String?
    public var source: String?
    public var account: String?
    public var model: String?
    /// The log only: a cell does not know how its runs ended.
    public var outcome: String?

    public init(kind: String? = nil, source: String? = nil, account: String? = nil, model: String? = nil,
                outcome: String? = nil) {
        self.kind = kind
        self.source = source
        self.account = account
        self.model = model
        self.outcome = outcome
    }

    public var isEmpty: Bool { self == AiUsageFilter() }
}

public enum AiUsageMeasure: String, CaseIterable, Identifiable, Sendable {
    case tokens, listPrice, paid, time, runs

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .tokens: return "Tokens"
        case .listPrice: return "List price"
        case .paid: return "Paid"
        case .time: return "Time"
        case .runs: return "Runs"
        }
    }

    public func value(_ totals: AiUsageTotals) -> Double {
        switch self {
        case .tokens: return totals.sum.tokens.total
        case .listPrice: return totals.sum.listUsd
        case .paid: return totals.sum.paidUsd
        case .time: return totals.sum.timed > 0 ? totals.sum.ms / 1000 : 0
        case .runs: return Double(totals.runs)
        }
    }

    public func format(_ value: Double) -> String {
        switch self {
        case .tokens: return UsageFormat.tokens(value)
        case .listPrice, .paid: return UsageFormat.usd(value)
        case .time: return value > 0 ? AiUsageText.duration(ms: value * 1000) : "0"
        case .runs: return String(Int(value.rounded()))
        }
    }
}

public enum AiUsageSplit: String, CaseIterable, Identifiable, Sendable {
    case account, model, source

    public var id: String { rawValue }
    public var title: String { rawValue.prefix(1).uppercased() + rawValue.dropFirst() }
}

public struct AiUsageTotals: Equatable, Sendable {
    public var runs: Int
    public var sum: AiSum

    public init(runs: Int = 0, sum: AiSum = AiSum()) {
        self.runs = runs
        self.sum = sum
    }

    /// `filter` is the pick that kept the cell: it says which count of runs holds.
    mutating func add(_ cell: AiCell, under filter: AiUsageFilter) {
        runs += cell.runs.count(accountPicked: filter.account != nil, modelPicked: filter.model != nil)
        sum += cell.sum
    }
}

public struct AiUsageRank: Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let totals: AiUsageTotals
}

public struct AiUsagePart: Equatable, Sendable, Identifiable {
    public let bucket: String
    /// The shown name; one name is one colour.
    public let series: String
    public let value: Double

    public var id: String { bucket + "\u{1}" + series }
}

public struct AiUsageChart: Equatable, Sendable {
    /// At most this many names keep their own colour; the rest stack as `other`.
    public static let keep = 7
    /// The key of the rest. No account, model or source has it, so one that is named "Other" keeps its own series.
    public static let other = "\u{0}Other"

    /// The words of a series on screen.
    public static func title(_ series: String) -> String { series == other ? "Other" : series }

    public let parts: [AiUsagePart]
    /// The shown names, the largest first, `other` last.
    public let series: [String]
    public let colorSlots: [String: Int]
    /// The parts of a bar of runs can add up to more than the runs of that time: a run with two accounts or models
    /// stands under each of them.
    public let overlaps: Bool

    /// The parts of one bucket, the largest first.
    public func parts(in bucket: String) -> [AiUsagePart] {
        parts.filter { $0.bucket == bucket }.sorted { $0.value > $1.value }
    }

    /// A place in a palette of `count` colours that a name keeps from one read to the next: a hash of the name, moved on
    /// only when another shown name already holds it.
    public static func colorSlots(_ names: [String], count: Int = 8) -> [String: Int] {
        var taken: Set<Int> = []
        var slots: [String: Int] = [:]
        for name in names.filter({ $0 != other }).sorted() {
            var hash: UInt64 = 14_695_981_039_346_656_037
            for byte in name.utf8 { hash = (hash ^ UInt64(byte)) &* 1_099_511_628_211 }
            var slot = Int(hash % UInt64(count))
            if taken.count < count {
                while taken.contains(slot) { slot = (slot + 1) % count }
            }
            taken.insert(slot)
            slots[name] = slot
        }
        return slots
    }
}

/// Every figure, rank and bar of the log, summed from the cells once for each change of data, filter or picker.
public struct AiUsageSummary: Equatable, Sendable {
    public let totals: AiUsageTotals
    public let accounts: [AiUsageRank]
    public let models: [AiUsageRank]
    public let sources: [AiUsageRank]
    public let chart: AiUsageChart

    private enum Dimension { case source, account, model }

    public init(data: AiUsageData, filter: AiUsageFilter, measure: AiUsageMeasure, split: AiUsageSplit) {
        let sources = Dictionary(data.sources.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let names = AiUsageNames(data)

        func passes(_ cell: AiCell, ignoring: Dimension?) -> Bool {
            if let kind = filter.kind, sources[cell.source]?.kind != kind { return false }
            if ignoring != .source, let source = filter.source, cell.source != source { return false }
            if ignoring != .account, let account = filter.account, cell.account != account { return false }
            if ignoring != .model, let model = filter.model, cell.model != model { return false }
            return true
        }

        let shown = data.cells.filter { passes($0, ignoring: nil) }
        var totals = AiUsageTotals()
        for cell in shown { totals.add(cell, under: filter) }
        self.totals = totals

        // A ranked list keeps every row of its own dimension, so a second click can pick another one.
        // A row and a bar part count what a pick of it would show.
        func picking(_ dimension: Dimension, of cell: AiCell) -> AiUsageFilter {
            var picked = filter
            switch dimension {
            case .account: picked.account = cell.account
            case .model: picked.model = cell.model
            case .source: break
            }
            return picked
        }

        func ranked(_ dimension: Dimension, id: (AiCell) -> String, name: (String) -> String) -> [AiUsageRank] {
            var byId: [String: AiUsageTotals] = [:]
            for cell in data.cells where passes(cell, ignoring: dimension) {
                byId[id(cell), default: AiUsageTotals()].add(cell, under: picking(dimension, of: cell))
            }
            return byId.map { AiUsageRank(id: $0.key, name: name($0.key), totals: $0.value) }.sorted {
                let left = measure.value($0.totals)
                let right = measure.value($1.totals)
                return left == right ? $0.name < $1.name : left > right
            }
        }
        accounts = ranked(.account, id: \.account, name: names.account)
        models = ranked(.model, id: \.model, name: names.model)
        self.sources = ranked(.source, id: \.source, name: names.source)

        var bySeries: [String: [String: AiUsageTotals]] = [:]
        var whole: [String: AiUsageTotals] = [:]
        for cell in shown {
            let series: String
            let dimension: Dimension
            switch split {
            case .account: (series, dimension) = (names.account(cell.account), .account)
            case .model: (series, dimension) = (names.model(cell.model), .model)
            case .source: (series, dimension) = (names.source(cell.source), .source)
            }
            bySeries[series, default: [:]][cell.t, default: AiUsageTotals()].add(cell, under: picking(dimension, of: cell))
            whole[cell.t, default: AiUsageTotals()].add(cell, under: filter)
        }
        let weights = bySeries.mapValues { buckets in buckets.values.reduce(0) { $0 + measure.value($1) } }
        let order = weights.filter { $0.value > 0 }
            .sorted { $0.value == $1.value ? $0.key < $1.key : $0.value > $1.value }
            .map(\.key)
        let kept = Array(order.prefix(AiUsageChart.keep))
        var values: [String: AiUsagePart] = [:]
        for name in order {
            let series = kept.contains(name) ? name : AiUsageChart.other
            for (bucket, sum) in bySeries[name] ?? [:] where measure.value(sum) > 0 {
                let key = bucket + "\u{1}" + series
                let value = (values[key]?.value ?? 0) + measure.value(sum)
                values[key] = AiUsagePart(bucket: bucket, series: series, value: value)
            }
        }
        let shownSeries = order.count > kept.count ? kept + [AiUsageChart.other] : kept
        let stacked = Dictionary(values.values.map { ($0.bucket, $0.value) }, uniquingKeysWith: +)
        let overlaps = measure == .runs && whole.contains { stacked[$0.key, default: 0] != measure.value($0.value) }
        chart = AiUsageChart(parts: values.values.sorted { $0.id < $1.id }, series: shownSeries,
                             colorSlots: AiUsageChart.colorSlots(shownSeries), overlaps: overlaps)
    }
}

/// The shown name of each id. Two accounts with one name say their provider, so they stay two rows and two colours.
public struct AiUsageNames: Sendable {
    private let accounts: [String: String]
    private let sources: [String: String]

    public init(_ data: AiUsageData) {
        let counts = Dictionary(data.accounts.map { ($0.name, 1) }, uniquingKeysWith: +)
        accounts = Dictionary(data.accounts.map { account in
            (account.id, (counts[account.name] ?? 0) > 1 ? "\(account.name) (\(account.provider))" : account.name)
        }, uniquingKeysWith: { first, _ in first })
        let titles = Dictionary(data.sources.map { ($0.title, 1) }, uniquingKeysWith: +)
        sources = Dictionary(data.sources.map { source in
            (source.id, (titles[source.title] ?? 0) > 1 ? "\(source.title) (\(source.id))" : source.title)
        }, uniquingKeysWith: { first, _ in first })
    }

    public func account(_ id: String) -> String { accounts[id] ?? (id.isEmpty ? "No account named" : id) }
    public func source(_ id: String) -> String { sources[id] ?? id }
    public func model(_ id: String) -> String { id.isEmpty ? "Model not named" : id }
}

/// The words of a run, a figure and a pause.
public enum AiUsageText {
    /// "850 ms" reads as "<1s"; "42s", "12m", "3h 5m".
    public static func duration(ms: Double) -> String {
        if ms < 1000 { return "<1s" }
        if ms < 60000 { return "\(Int((ms / 1000).rounded()))s" }
        return UsageFormat.duration(ms / 1000)
    }

    /// A dash when no call said how long it took, never a zero.
    public static func time(_ sum: AiSum) -> String {
        sum.timed > 0 ? duration(ms: sum.ms) : "-"
    }

    /// "$0.42 at list price", "$0.05 paid", both, or that no price is known.
    public static func price(_ sum: AiSum, costs: String?) -> String {
        if sum.calls > 0, sum.unpriced >= sum.calls { return "no price known" }
        var parts: [String] = []
        if sum.paidUsd > 0 { parts.append("\(UsageFormat.usd(sum.paidUsd)) paid") }
        if sum.listUsd > 0 { parts.append("\(UsageFormat.usd(sum.listUsd)) at list price") }
        if parts.isEmpty { parts.append(costs == "money" ? "$0.00 paid" : "$0.00 at list price") }
        var text = parts.joined(separator: " + ")
        if sum.unpriced > 0 { text += ", \(Plural.count(sum.unpriced, "call")) unpriced" }
        return text
    }

    public static func kind(_ kind: String) -> String {
        switch kind {
        case "integration": return "Integration"
        case "agent": return "Agent"
        case "answer": return "Answer"
        case "tool": return "Tool"
        default: return kind
        }
    }

    public static func symbol(kind: String?) -> String {
        switch kind {
        case "integration": return "tray.and.arrow.down"
        case "agent": return "terminal"
        case "answer": return "text.bubble"
        default: return "wrench.and.screwdriver"
        }
    }

    public static func outcome(_ outcome: String) -> String {
        switch outcome {
        case "done": return "Done"
        case "running": return "Running"
        case "failed": return "Failed"
        case "waits": return "Waiting"
        default: return outcome
        }
    }
}
