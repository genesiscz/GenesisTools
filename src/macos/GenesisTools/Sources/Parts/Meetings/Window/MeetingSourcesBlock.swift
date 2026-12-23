import GenesisKit
import SwiftUI

/// "Sources" on the Context tab: which source gave the words, and how much of the meeting each one saw and heard. Its
/// title line says it in one sentence; open, it has one line for each fact. It shows nothing until the report is there
/// (`MeetingDetailModel.loadTab` reads it).
struct MeetingSourcesSection: View {
    @Bindable var detail: MeetingDetailModel
    @AppStorage(MeetingsPreferences.Panes.sourcesOpen.key) private var setting =
        MeetingsPreferences.Panes.sourcesOpen.defaultValue.rawValue

    var body: some View {
        if let report = detail.sources.value {
            MeetingSourcesBlock(report: report, isOpen: Binding(
                get: { detail.sourcesAreOpen(report, setting: .init(rawValue: setting) ?? .auto) },
                set: { detail.sourcesOpen = $0 }
            ))
            .padding(.horizontal, 8).padding(.vertical, 4)
            Divider()
        } else if let failure = detail.sources.failure {
            NoticePill(text: "The sources did not load: \(failure.sentence)", more: failure.detail, tone: .error, fixes: [
                .button("Retry", symbol: "arrow.clockwise") { detail.readSources(quiet: false) },
                failure.detailsFix { detail.readSources(quiet: false) },
            ])
            .padding(.horizontal, 14).padding(.vertical, 8)
            Divider()
        }
    }
}

struct MeetingSourcesBlock: View {
    let report: MeetingSourcesReport
    @Binding var isOpen: Bool
    /// More than this scrolls, so the files and notes under the block keep their room.
    static let maxHeight: CGFloat = 230

    var body: some View {
        GenDisclosure(isExpanded: $isOpen, identifier: "meetings.context.sources",
                      accessibilityTitle: "Sources. \(report.summary)") {
            FittedScroll(maxHeight: Self.maxHeight) {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(report.sources) { MeetingSourceRows(source: $0) }
                    if let marks = report.marks { MeetingMarksRow(marks: marks) }
                }
                .frame(maxWidth: TranscriptBlockView.measure + 80, alignment: .leading)
                .padding(.leading, 17).padding(.bottom, 6)
            }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Sources").font(.system(size: 13))
                Text(verbatim: report.summary).font(.system(size: 11.5)).foregroundStyle(.secondary)
                    .lineLimit(1).truncationMode(.tail)
            }
        }
    }
}

/// Whether our own speaker marks can be believed, in the words of the service. A doubt stands out.
private struct MeetingMarksRow: View {
    let marks: MeetingSourcesReport.Marks

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Check of our own speaker marks").font(.system(size: 12, weight: .medium))
            Text(verbatim: marks.text)
                .font(.system(size: 11.5))
                .foregroundStyle(marks.isFine ? .secondary : .primary)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("meetings.context.marks")
    }
}

/// One source: its name, and a line for each fact. What it lacks is as quiet as what it has whole; a part stands out.
private struct MeetingSourceRows: View {
    let source: MeetingSourcesReport.Source

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(verbatim: source.label).font(.system(size: 12, weight: .medium))
                if source.ownsWords { Badge("gave the words") }
            }
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 3) {
                ForEach(source.facts) { fact in
                    GridRow {
                        Text(verbatim: fact.label).foregroundStyle(.secondary)
                        Text(verbatim: fact.text)
                            .foregroundStyle(fact.state == .part ? .primary : .secondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            .font(.system(size: 11.5))
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("meetings.context.source.\(source.id)")
    }
}
