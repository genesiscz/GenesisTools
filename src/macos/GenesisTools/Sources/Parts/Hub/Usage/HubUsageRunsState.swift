import Foundation
import GenesisKit

struct AiRunRow: Identifiable, Equatable {
    let run: AiRun
    let time: String
    let sourceTitle: String
    let kind: String?
    let accounts: String
    let provider: String?
    let models: String
    let tokens: String
    let price: String
    let duration: String

    var id: String { run.id }
}

struct AiRunDay: Identifiable, Equatable {
    let id: String
    let title: String
    let rows: [AiRunRow]
}

struct AiRunBar: Identifiable, Equatable {
    let date: Date
    let bucket: String
    let series: String
    /// The height drawn: a part that is not zero stays visible next to a large one.
    let value: Double

    var id: String { bucket + "\u{1}" + series }
}

struct AiFilterOption: Identifiable, Equatable {
    let id: String
    let title: String
}

struct AiRunsOptions: Equatable {
    var kinds: [AiFilterOption] = []
    var sources: [AiFilterOption] = []
    var accounts: [AiFilterOption] = []
    var models: [AiFilterOption] = []
    let outcomes = [AiFilterOption(id: "failed", title: "Failed"), AiFilterOption(id: "waits", title: "Waiting")]
}

/// What the AI runs section shows. Everything a view reads is computed here, once for each change of data, filter or
/// picker.
struct AiRunsState: Equatable {
    private(set) var filter = AiUsageFilter()
    private(set) var measure = AiUsageMeasure.tokens
    private(set) var split = AiUsageSplit.account
    private(set) var data: AiUsageData?
    private(set) var readFilter = AiUsageFilter()
    private var readRange: UsageRange?
    private var older: [AiRun] = []
    /// Where the log goes on after the pages shown; nil when no older page was read, and `.some(nil)` at its end.
    private var olderNext: String??
    private(set) var summary: AiUsageSummary?
    private(set) var bars: [AiRunBar] = []
    private(set) var bucketDates: [String: Date] = [:]
    private(set) var days: [AiRunDay] = []
    private(set) var options = AiRunsOptions()
    /// A tool a link named (`--usage-tool`), until a read knows the sources.
    var pendingTool: String?
    var loadingMore = false
    var moreError: String?
    var reading: Set<String> = []
    var readErrors: [String: String] = [:]

    var next: String? {
        if let olderNext { return olderNext }
        return data?.next
    }
    var shownRuns: Int { (data?.runs.count ?? 0) + older.count }
    /// The log on screen was read under another filter.
    var isStale: Bool { data != nil && readFilter != filter }

    mutating func setFilter(_ value: AiUsageFilter) {
        guard value != filter else { return }
        // A source that he picks himself wins over one that a link still waits to set.
        if value.source != filter.source {
            pendingTool = nil
        }
        filter = value
        moreError = nil
        summarize()
    }

    mutating func setMeasure(_ value: AiUsageMeasure) {
        measure = value
        summarize()
    }

    mutating func setSplit(_ value: AiUsageSplit) {
        split = value
        summarize()
    }

    /// True when the tool a link named chose a filter, so the log has to be read again.
    mutating func apply(_ value: AiUsageData, filter read: AiUsageFilter, range: UsageRange) -> Bool {
        keepOlderPages(of: value, filter: read, range: range)
        data = value
        readFilter = read
        readRange = range
        var chose = false
        if let tool = pendingTool {
            pendingTool = nil
            let source = value.sources.first { $0.id == tool || $0.title.lowercased() == tool.lowercased() }
                ?? value.sources.first { $0.id.hasSuffix(":" + tool) }
            filter.source = source?.id ?? tool
            chose = filter != read
        }
        summarize()
        buildDays()
        buildOptions()
        return chose
    }

    /// `before` is the cursor the page was asked with. A first page read in the meantime can move it, and then the page
    /// would leave a gap.
    mutating func appendPage(_ page: AiUsageData, before: String, filter read: AiUsageFilter, range: UsageRange) {
        guard read == readFilter, range == readRange, before == next, let data else { return }
        let known = Set(data.runs.map(\.id) + older.map(\.id))
        older += page.runs.filter { !known.contains($0.id) }
        olderNext = .some(page.next)
        buildDays()
    }

    /// A read of the first page keeps the pages already shown, unless so many new runs came that a gap would open.
    private mutating func keepOlderPages(of value: AiUsageData, filter read: AiUsageFilter, range: UsageRange) {
        let fresh = Set(value.runs.map(\.id))
        guard olderNext != nil, read == readFilter, range == readRange, let data,
              data.runs.contains(where: { fresh.contains($0.id) }) else {
            older = []
            olderNext = nil
            return
        }
        older = (data.runs + older).filter { !fresh.contains($0.id) }
    }

    private mutating func summarize() {
        guard let data else { return }
        let value = AiUsageSummary(data: data, filter: filter, measure: measure, split: split)
        summary = value
        let parser = UsageSpendBar.BucketParser(timeZone: data.window.tz)
        bucketDates = Dictionary(data.window.buckets.compactMap { key in parser.date(key).map { (key, $0) } },
                                 uniquingKeysWith: { first, _ in first })
        let stacks = Dictionary(value.chart.parts.map { ($0.bucket, $0.value) }, uniquingKeysWith: +)
        // The plot is about 170 points high, and its axis ends a little above the tallest stack: 3 of 170 is 2 points.
        let floor = (stacks.values.max() ?? 0) * 3 / 170
        bars = value.chart.parts.compactMap { part in
            bucketDates[part.bucket].map {
                AiRunBar(date: $0, bucket: part.bucket, series: part.series, value: max(part.value, floor))
            }
        }
    }

    private mutating func buildDays(now: Date = Date()) {
        guard let data else { return }
        let clock = AiRunClock(timeZone: data.window.tz)
        let names = AiUsageNames(data)
        let sources = Dictionary(data.sources.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let accounts = Dictionary(data.accounts.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var order: [String] = []
        var rows: [String: [AiRunRow]] = [:]
        var titles: [String: String] = [:]
        for run in data.runs + older {
            let date = UsageTime.date(run.at)
            let day = date.map(clock.day) ?? ""
            if rows[day] == nil {
                order.append(day)
                titles[day] = date.map { clock.title($0, now: now) } ?? "Day not known"
            }
            let first = run.accounts.first.flatMap { accounts[$0] }
            rows[day, default: []].append(AiRunRow(
                run: run, time: date.map(clock.time) ?? "-", sourceTitle: names.source(run.source),
                kind: sources[run.source]?.kind, accounts: run.accounts.map(names.account).joined(separator: ", "),
                provider: first?.provider, models: run.models.map(names.model).joined(separator: ", "),
                tokens: "\(UsageFormat.tokens(run.sum.tokens.total)) tokens",
                price: AiUsageText.price(run.sum, costs: first?.costs),
                duration: run.sum.timed > 0 ? AiUsageText.duration(ms: run.sum.ms) : ""))
        }
        days = order.map { AiRunDay(id: $0, title: titles[$0] ?? $0, rows: rows[$0] ?? []) }
    }

    private mutating func buildOptions() {
        guard let data else { return }
        let names = AiUsageNames(data)
        func sorted(_ values: [AiFilterOption]) -> [AiFilterOption] {
            values.sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
        }
        options = AiRunsOptions(
            kinds: sorted(Set(data.sources.map(\.kind)).map { AiFilterOption(id: $0, title: AiUsageText.kind($0)) }),
            sources: sorted(data.sources.map { AiFilterOption(id: $0.id, title: names.source($0.id)) }),
            accounts: sorted(data.accounts.map { AiFilterOption(id: $0.id, title: names.account($0.id)) }),
            models: sorted(Set(data.cells.map(\.model)).map { AiFilterOption(id: $0, title: names.model($0)) }))
    }
}

/// Times in the zone the CLI counted the window in.
struct AiRunClock {
    private let clock: DateFormatter
    private let key: DateFormatter
    private let heading: DateFormatter
    private let moment: DateFormatter
    private let barDay: DateFormatter
    private let barHourLong: DateFormatter
    private let barDayLong: DateFormatter
    private var calendar: Calendar

    init(timeZone: String?) {
        let zone = timeZone.flatMap(TimeZone.init(identifier:)) ?? .current
        func formatter(_ format: String) -> DateFormatter {
            let value = DateFormatter()
            value.locale = Locale(identifier: "en_GB")
            value.timeZone = zone
            value.dateFormat = format
            return value
        }
        clock = formatter("HH:mm")
        key = formatter("yyyy-MM-dd")
        heading = formatter("EEEE d MMMM")
        moment = formatter("d MMM HH:mm")
        barDay = formatter("d MMM")
        barHourLong = formatter("EEE HH:mm")
        barDayLong = formatter("EEE d MMM")
        calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
    }

    @MainActor private static var known: [String: AiRunClock] = [:]

    /// The clock of a zone, made once: a view asks for it on every run of its body.
    @MainActor static func of(_ timeZone: String) -> AiRunClock {
        if let clock = known[timeZone] { return clock }
        let clock = AiRunClock(timeZone: timeZone)
        known[timeZone] = clock
        return clock
    }

    /// The words of one bar: short under it, long in its hover box.
    func bar(_ date: Date, hourly: Bool, short: Bool) -> String {
        let formatter = hourly ? (short ? clock : barHourLong) : (short ? barDay : barDayLong)
        return formatter.string(from: date)
    }

    func time(_ date: Date) -> String { clock.string(from: date) }
    func dayAndTime(_ date: Date) -> String { moment.string(from: date) }
    func day(_ date: Date) -> String { key.string(from: date) }

    /// "18:14" today, "31 Dec 18:14" another day.
    func moment(_ date: Date, now: Date = Date()) -> String {
        calendar.isDate(date, inSameDayAs: now) ? time(date) : moment.string(from: date)
    }

    func title(_ date: Date, now: Date) -> String {
        if calendar.isDate(date, inSameDayAs: now) { return "Today" }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) {
            return "Yesterday"
        }
        return heading.string(from: date)
    }
}
