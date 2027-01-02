import Charts
import GenesisKit
import SwiftUI

/// The colour of each place `AiUsageChart.colorSlots` gives, and the one of the rest.
enum AiRunsPalette {
    static let colors: [Color] = [
        Color(red: 0.22, green: 0.53, blue: 0.90), Color(red: 0.85, green: 0.35, blue: 0.15),
        Color(red: 0.10, green: 0.62, blue: 0.44), Color(red: 0.79, green: 0.52, blue: 0.00),
        Color(red: 0.84, green: 0.33, blue: 0.51), Color(red: 0.00, green: 0.51, blue: 0.00),
        Color(red: 0.56, green: 0.52, blue: 0.91), Color(red: 0.90, green: 0.40, blue: 0.40),
    ]
    static let other = Color.white.opacity(0.28)

    static func color(_ series: String, in chart: AiUsageChart) -> Color {
        chart.colorSlots[series].map { colors[$0 % colors.count] } ?? other
    }
}

struct AiRunsChartBlock: View {
    @ObservedObject var usage: HubUsageModel
    let data: AiUsageData
    let chart: AiUsageChart

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            WrapLayout(spacing: 14, lineSpacing: 8) {
                UsageSegments(options: AiUsageMeasure.allCases,
                              selection: Binding(get: { usage.runs.measure }, set: { usage.setCallsMeasure($0) }),
                              title: \.title, tooltip: { "Show \($0.title.lowercased())" })
                HStack(spacing: 8) {
                    Text("Split by").font(.system(size: 11.5)).foregroundColor(ReviewPalette.dim)
                    UsageSegments(options: AiUsageSplit.allCases,
                                  selection: Binding(get: { usage.runs.split }, set: { usage.setCallsSplit($0) }),
                                  title: \.title, tooltip: { "Split the bars by \($0.rawValue)" })
                }
            }
            if usage.runs.bars.isEmpty {
                Text(verbatim: Self.emptyText(usage.runs.measure))
                    .font(.system(size: 12)).foregroundColor(ReviewPalette.dim)
                    .frame(maxWidth: .infinity, minHeight: 190)
            } else {
                AiRunsChartPlot(bars: usage.runs.bars, dates: usage.runs.bucketDates, chart: chart,
                                measure: usage.runs.measure, grain: data.window.grain, timeZone: data.window.tz)
                legend
                if chart.overlaps {
                    Text(verbatim: "The parts do not add up to the sum. A run counts once in the sum, when it began, "
                        + "and once under each \(usage.runs.split.title.lowercased()) that it used.")
                        .font(.system(size: 11)).foregroundColor(ReviewPalette.dim)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    static func emptyText(_ measure: AiUsageMeasure) -> String {
        switch measure {
        case .paid: return "Nothing was paid in this time."
        case .time: return "No call says how long it took."
        case .listPrice: return "No call with a list price in this time."
        case .tokens: return "No tokens in this time."
        case .runs: return "No runs in this time."
        }
    }

    private var legend: some View {
        WrapLayout(spacing: 12, lineSpacing: 5) {
            ForEach(chart.series, id: \.self) { name in
                HStack(spacing: 5) {
                    RoundedRectangle(cornerRadius: 2).fill(AiRunsPalette.color(name, in: chart)).frame(width: 9, height: 9)
                    Text(verbatim: AiUsageChart.title(name)).font(.system(size: 11)).foregroundColor(Color.white.opacity(0.78)).lineLimit(1)
                }
            }
        }
    }
}

/// The bars. The hover lives here, so a pointer move draws this view only.
private struct AiRunsChartPlot: View {
    let bars: [AiRunBar]
    let dates: [String: Date]
    let chart: AiUsageChart
    let measure: AiUsageMeasure
    let grain: String
    let timeZone: String

    @State private var hovered: String?
    @State private var pointerOnRight = false

    private var unit: Calendar.Component {
        grain == "day" ? .day : grain == "week" ? .weekOfYear : .hour
    }

    var body: some View {
        let first = dates.values.min() ?? Date()
        let last = dates.values.max() ?? first
        let end = Calendar.current.date(byAdding: unit, value: 1, to: last) ?? last
        Chart(bars) { bar in
            BarMark(x: .value("Time", bar.date, unit: unit), y: .value(measure.title, bar.value))
                .foregroundStyle(AiRunsPalette.color(bar.series, in: chart))
                .opacity(hovered == nil || hovered == bar.bucket ? 1 : 0.4)
        }
        .chartXScale(domain: first...end)
        .chartYAxis {
            AxisMarks { value in
                AxisGridLine().foregroundStyle(Color.white.opacity(0.06))
                AxisValueLabel {
                    Text(verbatim: measure.format(value.as(Double.self) ?? 0))
                        .font(.system(size: 9.5)).foregroundColor(ReviewPalette.dim)
                }
            }
        }
        .chartXAxis {
            AxisMarks { value in
                AxisGridLine().foregroundStyle(Color.white.opacity(0.04))
                AxisValueLabel {
                    if let date = value.as(Date.self) {
                        Text(verbatim: label(date, short: true)).font(.system(size: 9.5)).foregroundColor(ReviewPalette.dim)
                    }
                }
            }
        }
        .chartLegend(.hidden)
        .chartOverlay { proxy in
            GeometryReader { geometry in
                Rectangle().fill(.clear).contentShape(Rectangle())
                    .onContinuousHover { phase in
                        guard case .active(let point) = phase, let frame = proxy.plotFrame else {
                            hovered = nil
                            return
                        }
                        let x = point.x - geometry[frame].minX
                        pointerOnRight = x > geometry[frame].width / 2
                        guard let date = proxy.value(atX: x, as: Date.self) else {
                            hovered = nil
                            return
                        }
                        hovered = dates.filter { $0.value <= date }.max { $0.value < $1.value }?.key
                    }
            }
        }
        .overlay(alignment: pointerOnRight ? .topLeading : .topTrailing) {
            if let hovered, let date = dates[hovered] {
                tooltip(hovered, date: date)
                    .padding(.horizontal, 44)
                    .allowsHitTesting(false)
            }
        }
        .frame(height: 190)
        .accessibilityLabel("\(measure.title) over time")
    }

    private func label(_ date: Date, short: Bool) -> String {
        let text = AiRunClock.of(timeZone).bar(date, hourly: grain == "hour", short: short)
        return grain == "week" && !short ? "Week of " + text : text
    }

    private func tooltip(_ bucket: String, date: Date) -> some View {
        let parts = chart.parts(in: bucket)
        return VStack(alignment: .leading, spacing: 3) {
            Text(verbatim: label(date, short: false)).font(.system(size: 11, weight: .semibold))
            if parts.isEmpty {
                Text("Nothing").font(.system(size: 11)).foregroundColor(ReviewPalette.dim)
            }
            ForEach(parts) { part in
                HStack(spacing: 6) {
                    RoundedRectangle(cornerRadius: 2).fill(AiRunsPalette.color(part.series, in: chart))
                        .frame(width: 8, height: 8)
                    Text(verbatim: AiUsageChart.title(part.series)).lineLimit(1)
                    Spacer(minLength: 10)
                    Text(verbatim: measure.format(part.value)).monospacedDigit()
                }
                .font(.system(size: 11))
            }
        }
        .foregroundColor(Color.white.opacity(0.9))
        .padding(8)
        .frame(width: 210)
        .background(RoundedRectangle(cornerRadius: 7).fill(Color(red: 0.13, green: 0.13, blue: 0.14)))
        .overlay(RoundedRectangle(cornerRadius: 7).stroke(ReviewPalette.hairline))
    }
}

/// The three ranked lists. A click filters, a second click takes the filter away.
struct AiRunsRanks: View {
    @ObservedObject var usage: HubUsageModel
    let summary: AiUsageSummary

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: 24) { lists(width: 230) }
            VStack(alignment: .leading, spacing: 16) { lists(width: 280) }
        }
    }

    @ViewBuilder
    private func lists(width: CGFloat) -> some View {
        AiRunsRankList(title: "By account", ranks: summary.accounts, measure: usage.runs.measure,
                       selected: usage.runs.filter.account) { pick(\.account, $0) }
            .frame(minWidth: width, maxWidth: .infinity, alignment: .leading)
        AiRunsRankList(title: "By model", ranks: summary.models, measure: usage.runs.measure,
                       selected: usage.runs.filter.model) { pick(\.model, $0) }
            .frame(minWidth: width, maxWidth: .infinity, alignment: .leading)
        AiRunsRankList(title: "By source", ranks: summary.sources, measure: usage.runs.measure,
                       selected: usage.runs.filter.source) { pick(\.source, $0) }
            .frame(minWidth: width, maxWidth: .infinity, alignment: .leading)
    }

    private func pick(_ key: WritableKeyPath<AiUsageFilter, String?>, _ id: String) {
        var filter = usage.runs.filter
        filter[keyPath: key] = filter[keyPath: key] == id ? nil : id
        usage.setCallsFilter(filter)
    }
}

private struct AiRunsRankList: View {
    static let shortCount = 6

    let title: String
    let ranks: [AiUsageRank]
    let measure: AiUsageMeasure
    let selected: String?
    let pick: (String) -> Void

    @State private var showsAll = false
    @GenReduceMotion private var reduceMotion

    var body: some View {
        let largest = ranks.map { measure.value($0.totals) }.max() ?? 0
        VStack(alignment: .leading, spacing: 2) {
            UsageSectionTitle(text: title, detail: measure.title.lowercased())
            ForEach(ranks.prefix(Self.shortCount)) { rank in
                row(rank, largest: largest)
            }
            if showsAll {
                ForEach(ranks.dropFirst(Self.shortCount)) { rank in
                    row(rank, largest: largest)
                        .transition(.genReveal)
                }
            }
            if ranks.count > Self.shortCount {
                KitButton(showsAll ? "Show fewer" : "Show \(ranks.count - Self.shortCount) more", kind: .ghost, size: .small,
                          tooltip: showsAll ? "Show the largest only" : "Show every row") {
                    GenMotion.perform(expanding: !showsAll, reduceMotion: reduceMotion) { showsAll.toggle() }
                }
            }
        }
        // While the list closes, it closes over its rows; the slack keeps a focus ring whole.
        .clipShape(Rectangle().inset(by: -3))
    }

    private func row(_ rank: AiUsageRank, largest: Double) -> some View {
        let value = measure.value(rank.totals)
        let text = measure == .time && rank.totals.sum.timed == 0 ? "-" : measure.format(value)
        return Button {
            pick(rank.id)
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    Text(verbatim: rank.name).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 8)
                    Text(verbatim: text).monospacedDigit().foregroundColor(ReviewPalette.dim)
                }
                GeometryReader { geometry in
                    Capsule().fill(Color.white.opacity(0.22))
                        .frame(width: largest > 0 ? max(2, geometry.size.width * value / largest) : 0)
                }
                .frame(height: 3)
            }
            .font(.system(size: 11.5))
            .foregroundColor(Color.white.opacity(0.86))
            .padding(.horizontal, 6)
            .padding(.vertical, 4)
            .background(RoundedRectangle(cornerRadius: 5).fill(Color.white.opacity(selected == rank.id ? 0.12 : 0)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.genHoverPlain())
        .instantTooltip(selected == rank.id ? "Take this filter away" : "Show \(rank.name) only")
        .accessibilityAddTraits(selected == rank.id ? .isSelected : [])
    }
}
