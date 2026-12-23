import GenesisToolsHost
import SwiftUI

/// The summary of a meeting: an inspector in the meeting's trailing pane slot, opened from the header. It holds what
/// came out of the meeting (decisions, asks, open questions), each point with the transcript lines it rests on, and the
/// way to a new summary: a question with everything that will be sent, then one model call.
struct MeetingSummaryPane: View {
    let detail: MeetingDetailModel
    /// Goes to a cited line in the transcript.
    let showLine: (MeetingSummary.CitedLine) -> Void
    let close: () -> Void
    @AppStorage(MeetingsPreferences.Panes.summaryLines.key) private var linesOpen = MeetingsPreferences.Panes.summaryLines.defaultValue

    private var model: MeetingSummaryModel { detail.summary }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            LoadablePane(state: model.read, reading: "Reading the summary…", retry: model.load) { read in
                if let summary = read.summary {
                    saved(summary, read: read)
                } else {
                    none
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Summary")
        .accessibilityIdentifier("meetings.summary")
    }

    private var header: some View {
        HStack(spacing: 8) {
            Text("Summary").font(.system(size: 13, weight: .semibold)).accessibilityAddTraits(.isHeader)
            Spacer(minLength: 6)
            if let read = model.read.value, let summary = read.summary {
                IconButton(systemName: "doc.on.doc", tooltip: "Copy the summary as Markdown, with owners and times") {
                    Clipboard.copy(summary.markdown(title: read.title, note: read.note), what: "summary")
                }
                .accessibilityLabel("Copy the summary")
                .accessibilityIdentifier("meetings.summary.copy")
            }
            IconButton(systemName: "xmark", tooltip: "Close the summary", action: close)
                .accessibilityLabel("Close the summary")
                .accessibilityIdentifier("meetings.summary.close")
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
    }

    // MARK: Without a summary

    private var none: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("No summary yet").font(.system(size: 13, weight: .semibold))
                    Text("A language model can read the transcript and list the decisions, who has to do what, and the open questions. Each point shows the lines it comes from.")
                        .font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                if model.stage == .idle {
                    VStack(alignment: .leading, spacing: 6) {
                        makeButton("Make a summary…", look: .tinted)
                        if blocking == nil {
                            Text("Nothing is sent before you see what, where to and the price.")
                                .font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                } else {
                    stage
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    // MARK: The saved summary

    private func saved(_ summary: MeetingSummary, read: SummaryRead) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    VStack(alignment: .leading, spacing: 10) {
                        about(summary, read: read)
                        stage
                    }
                    if summary.sections.isEmpty {
                        Text("The model found no decision, no ask and no open question in this meeting.")
                            .font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                    ForEach(summary.sections) { section in
                        Divider()
                        self.section(section, summary.points(section))
                    }
                    if summary.dropped > 0 {
                        Divider()
                        Text(verbatim: "Left out: \(Plural.count(summary.dropped, "point")) of the model's answer without a line of the transcript as proof.")
                            .font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.horizontal, 14).padding(.vertical, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .onAppear {
                guard let id = model.leftAt else { return }
                model.leftAt = nil
                DispatchQueue.main.async { proxy.scrollTo(id, anchor: .center) }
            }
        }
    }

    /// When it was made and by which model; for an old one, that it is old and the way to a new one.
    @ViewBuilder
    private func about(_ summary: MeetingSummary, read: SummaryRead) -> some View {
        let isOlder = read.state == .older
        VStack(alignment: .leading, spacing: 8) {
            if let note = read.note {
                Label {
                    Text(verbatim: note).fixedSize(horizontal: false, vertical: true)
                } icon: {
                    Image(systemName: isOlder ? "clock.badge.exclamationmark" : "questionmark.circle")
                }
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(care)
                .accessibilityIdentifier("meetings.summary.note")
            }
            WrapLayout(spacing: 8, lineSpacing: 6) {
                Text(verbatim: Self.madeText(summary)).font(.system(size: 11.5)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if model.stage == .idle {
                    makeButton("Make it again…", look: isOlder ? .tinted : .ghost)
                }
            }
        }
    }

    static func madeText(_ summary: MeetingSummary) -> String {
        "Made \(MeetingsFormat.dayTime(summary.madeAt))" + (summary.model.map { " by \($0)" } ?? "")
    }

    private func section(_ section: MeetingSummary.Section, _ points: [MeetingSummary.Point]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Text(section.title).font(.system(size: 12.5, weight: .semibold))
                Text(verbatim: "\(points.count)").font(.system(size: 11.5).monospacedDigit()).foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            ForEach(Array(points.enumerated()), id: \.offset) { index, point in
                let id = "\(section.id).\(index)"
                SummaryPointView(point: point, identifier: "meetings.summary.\(id)", isOpen: isOpen(id),
                                 play: { play($0) },
                                 show: { line in
                                     model.leftAt = id
                                     showLine(line)
                                 })
                    .id(id)
            }
        }
    }

    private func isOpen(_ id: String) -> Binding<Bool> {
        Binding(get: { linesOpen != model.toggled.contains(id) },
                set: { if $0 == linesOpen { model.toggled.remove(id) } else { model.toggled.insert(id) } })
    }

    /// Plays from a cited line. The transcript goes along when it is the tab beside the summary.
    private func play(_ line: MeetingSummary.CitedLine) {
        guard let start = line.startSec else { return }
        detail.play(at: start, from: .transcript)
        if detail.tab == .transcript { detail.showTranscript(line: line.line, following: true) }
    }

    // MARK: A new summary

    /// The run that writes this meeting's guesses now. They change the transcript, so a new summary waits for it.
    private var blocking: EngineJob? { detail.window?.jobs.blocking(detail.id) }
    @Environment(\.colorScheme) private var scheme
    private var care: Color { scheme == .dark ? KitHue.care.ink : KitHue.care.solid }

    @ViewBuilder
    private func makeButton(_ title: String, look: KitButtonKind) -> some View {
        if let blocking {
            EngineGateNote { detail.window?.jobs.showLog(meeting: detail.id, job: blocking.id) }
        } else {
            Button(title) { model.prepare() }
                .buttonStyle(.kit(look, hue: look == .ghost ? .neutral : .play, size: .small))
                .instantTooltip("Shows what will be sent, to which account and model, and the highest price. Then it asks you")
                .accessibilityIdentifier("meetings.summary.make")
        }
    }

    @ViewBuilder
    private var stage: some View {
        switch model.stage {
        case .idle:
            EmptyView()
        case .previewing:
            running("Counting what would be sent…", hint: "Nothing is sent yet.", cancel: model.dismiss)
        case .asking(let preview):
            SummaryQuestion(preview: preview, send: model.make, cancel: model.dismiss)
        case .making(let preview):
            running(preview.model.map { "\($0) reads the transcript…" } ?? "The model reads the transcript…",
                    hint: model.saved == nil ? "This can take up to three minutes."
                        : "This can take up to three minutes. The summary below stays until the new one is here.",
                    cancel: model.cancelMake)
        case .failed(let trouble):
            NoticePill(text: trouble.text, more: trouble.detail, tone: trouble.isSetting ? .warning : .error, fixes: fixes(trouble),
                       dismiss: model.dismiss)
                .accessibilityIdentifier("meetings.summary.trouble")
        }
    }

    func fixes(_ trouble: MeetingSummaryModel.Trouble) -> [NoticeFix] {
        let again = NoticeFix.button("Try again", symbol: "arrow.clockwise") { model.prepare() }
        let details = trouble.failure.map {
            NoticeFix.details($0.report(outcome: "The summary was not made", action: "Make a summary"), retry: model.prepare)
        }
        guard trouble.isSetting else { return [again] + [details].compactMap { $0 } }
        return [.button("Open the setting", symbol: "gearshape") {
            FeatureSettingsLaunch.open(pageID: MeetingsSettingsPages.enginePage + "#models", context: detail.id)
        }, again]
    }

    private func running(_ text: String, hint: String, cancel: @escaping () -> Void) -> some View {
        HStack(alignment: .top, spacing: 8) {
            ProgressView().controlSize(.small).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: text).font(.system(size: 12, weight: .medium)).fixedSize(horizontal: false, vertical: true)
                    Text(verbatim: hint).font(.system(size: 11)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
                Button("Cancel", action: cancel)
                    .buttonStyle(.kit(.ghost, size: .small))
                    .instantTooltip("Stop. No new summary is saved")
                    .accessibilityIdentifier("meetings.summary.cancel")
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("meetings.summary.running")
    }
}

/// The question before a model call: what goes where, which model reads it, and the most it can cost.
struct SummaryQuestion: View {
    let preview: SummaryPreview
    let send: () -> Void
    let cancel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Send the transcript to a language model?").font(.system(size: 12.5, weight: .semibold))
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 10, verticalSpacing: 6) {
                ForEach(Self.rows(preview), id: \.title) { row in
                    GridRow {
                        Text(row.title).foregroundStyle(.secondary).gridColumnAlignment(.leading)
                        Text(verbatim: row.text).fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            .font(.system(size: 12).monospacedDigit())
            HStack(spacing: 8) {
                Button(preview.replaces == nil ? "Send" : "Send and replace", action: send)
                    .buttonStyle(.kit(.primary, hue: .play, size: .small))
                    .instantTooltip("Send the transcript now, one time")
                    .accessibilityIdentifier("meetings.summary.send")
                Button("Cancel", action: cancel)
                    .buttonStyle(.kit(.ghost, size: .small))
                    .keyboardShortcut(.cancelAction)
                    .instantTooltip("Send nothing")
                    .accessibilityIdentifier("meetings.summary.dismiss")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("meetings.summary.question")
    }

    struct Row: Equatable {
        let title: String
        let text: String
    }

    static func rows(_ preview: SummaryPreview) -> [Row] {
        var rows = [Row(title: "Sends", text: "\(number(preview.lines)) lines, the whole transcript")]
        if let account = preview.account {
            rows.append(Row(title: "Account", text: "\(account.name) (\(AIProviders.meta(for: account.provider).displayName), \(account.billing))"))
        } else {
            rows.append(Row(title: "Account", text: "A server, which picks its own account"))
        }
        if let model = preview.model { rows.append(Row(title: "Model", text: model)) }
        rows.append(Row(title: "At most", text: "About \(number(preview.tokens.inputMax)) tokens in and \(number(preview.tokens.answerMax)) out"))
        rows.append(Row(title: "Price", text: price(preview)))
        if let replaces = preview.replaces {
            let same = replaces.state == "current" ? ". The transcript did not change since" : ""
            rows.append(Row(title: "Replaces", text: "The summary of \(MeetingsFormat.dayTime(replaces.madeAt))\(same)"))
        }
        return rows
    }

    static func price(_ preview: SummaryPreview) -> String {
        guard let price = preview.maxListPriceUsd else { return "Not known" }
        let text = "At most about $\(String(format: "%.4f", price)) at list price"
        return preview.account?.billing == "subscription" ? "\(text), paid by the subscription" : text
    }

    private static func number(_ value: Int) -> String {
        value.formatted(.number.locale(Locale(identifier: "en_US")))
    }
}

/// One point: who has to do it, what it says, and its proof folded into one line with the times.
struct SummaryPointView: View {
    let point: MeetingSummary.Point
    let identifier: String
    @Binding var isOpen: Bool
    let play: (MeetingSummary.CitedLine) -> Void
    let show: (MeetingSummary.CitedLine) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            if let owner = point.owner {
                SpeakerChip(speaker: owner.name, who: owner.who)
                    // The chip's menu renames a voice of the transcript, and an owner is a name a model wrote.
                    .environment(\.meetingDetail, nil)
                    .instantTooltip(owner.guess ? "A guess: no cited line shows this name as certain" : "Who has to do it")
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(owner.guess ? "\(owner.name), a guess" : owner.name)
            }
            Text(verbatim: point.text).font(.system(size: 12.5)).fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            GenDisclosure(isExpanded: $isOpen, minHeight: 22, spacing: 2, identifier: "\(identifier).lines",
                          accessibilityTitle: "\(Plural.count(point.lines.count, "line")) of proof: \(Self.times(point.lines))") {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(Array(point.lines.enumerated()), id: \.offset) { _, line in
                        SummaryCitedLine(line: line, play: { play(line) }, show: { show(line) })
                    }
                }
            } label: {
                Text(verbatim: "\(Plural.count(point.lines.count, "line")) · \(Self.times(point.lines))")
                    .font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary).lineLimit(1)
            }
            // The kit's row insets its label; the text of the point and the row's chevron share one left edge.
            .padding(.leading, -6)
        }
        // An open point is live as a whole, so the Tab key reaches its lines; a closed one keeps only its disclosure.
        .liveRow(selected: isOpen)
    }

    /// The times of the lines, once each: "00:09, 01:20".
    static func times(_ lines: [MeetingSummary.CitedLine]) -> String {
        var seen = Set<String>()
        let times = lines.map { $0.time ?? "no time" }.filter { seen.insert($0).inserted }
        return times.joined(separator: ", ")
    }
}

/// A line of the transcript as proof: its time plays from there, and the rest goes to the line.
struct SummaryCitedLine: View {
    let line: MeetingSummary.CitedLine
    let play: () -> Void
    let show: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 2) {
            if let time = line.time, line.startSec != nil {
                // lint-rules-ignore: short list (the lines of one open point)
                LiveButton(tooltip: "Play from \(time)", pressable: true, action: play) {
                    HStack(spacing: 4) {
                        Image(systemName: "play.fill").font(.system(size: 7.5))
                        Text(verbatim: time).font(.system(size: 11).monospacedDigit())
                    }
                    .foregroundStyle(.secondary)
                    .frame(minHeight: 20)
                    .contentShape(Rectangle())
                }
                .accessibilityLabel("Play from \(time)")
                .padding(.top, 3)
            }
            VStack(alignment: .leading, spacing: 1) {
                SpeakerChip(speaker: line.speaker, who: line.who).environment(\.meetingDetail, nil)
                Text(verbatim: line.text).font(.system(size: 11.5)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .multilineTextAlignment(.leading)
            }
            .padding(.horizontal, 6).padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .rowButton(cornerRadius: 7, show)
            .instantTooltip("Show this line in the transcript")
            .accessibilityLabel(Self.spoken(line))
            .accessibilityHint("Shows this line in the transcript")
        }
    }

    static func spoken(_ line: MeetingSummary.CitedLine) -> String {
        let who = switch line.who {
        case .guess(let name, let percent): "\(name), a guess\(percent.map { ", \($0) percent" } ?? "")"
        case let speaker: speaker.title
        }
        return "\(who): \(line.text)"
    }
}
