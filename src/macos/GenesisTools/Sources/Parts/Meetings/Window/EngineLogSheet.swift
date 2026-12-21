import AppKit
import GenesisToolsHost
import SwiftUI

/// The log of a run and the model calls of its meeting. The lines arrive while the sheet is open; a call opens in place
/// with the whole text that was sent and the whole answer.
struct EngineLogSheet: View {
    let log: EngineLogModel
    /// The runs of the meeting, the newest first.
    let runs: [EngineJob]
    let meetingTitle: String
    var isCancelling = false
    var cancel: (EngineJob) -> Void = { _ in }
    let close: () -> Void

    private var job: EngineJob? { runs.first { $0.id == log.job } }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header.padding(.horizontal, 18).padding(.top, 16).padding(.bottom, 10)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    lines
                    Divider()
                    calls
                }
                .padding(18)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(width: 680, height: 560)
        .closesOnEscape(close)
        .accessibilityIdentifier("meetings.engine.log")
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text("Engine log").font(.system(size: 15, weight: .semibold))
                Text(verbatim: meetingTitle).font(.system(size: 12)).foregroundStyle(.secondary).lineLimit(1)
                Spacer(minLength: 8)
                if runs.count > 1 { runPicker }
                Button("Done", action: close).keyboardShortcut(.defaultAction)
            }
            if let job {
                HStack(spacing: 8) {
                    EngineJobGlyph(phase: job.phase)
                    Text(verbatim: job.phase == .failed ? "Failed: \(job.sentence)" : job.sentence)
                        .font(.system(size: 12).monospacedDigit())
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)
                    if job.phase == .running { EngineJobBar(job: job) }
                    if job.isActive {
                        GhostButton(isCancelling ? "Cancelling…" : "Cancel", symbol: "xmark", tooltip: "Stop this run. What it wrote before stays",
                                    height: 24, identifier: "meetings.engine.log.cancel") { cancel(job) }
                            .disabled(isCancelling)
                    }
                }
                ForEach(job.notes, id: \.self) { note in
                    Text(verbatim: note).font(.system(size: 11.5)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true).padding(.leading, 27)
                }
            }
        }
    }

    private var runPicker: some View {
        Picker("Run", selection: Binding(get: { log.job ?? "" }, set: { log.pick(job: $0) })) {
            ForEach(runs) { run in Text(verbatim: "Run of \(MeetingsFormat.dayTime(run.queuedAt))").tag(run.id) }
        }
        .labelsHidden().controlSize(.small).fixedSize()
        .instantTooltip("Show the log of another run of this meeting")
        .accessibilityLabel("Run")
        .accessibilityIdentifier("meetings.engine.log.run")
    }

    // MARK: The lines

    @ViewBuilder
    private var lines: some View {
        let shown = log.lines.value ?? []
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                title("What it did")
                Spacer()
                if !shown.isEmpty {
                    GhostButton("Copy", symbol: "doc.on.doc", tooltip: "Copy the whole log", height: 22,
                                identifier: "meetings.engine.log.copy") {
                        Clipboard.copy(EngineLogModel.text(shown), what: "the engine log")
                    }
                }
            }
            if let failure = log.lines.failure {
                NoticePill(text: "The log did not load: \(failure.sentence)", more: failure.detail, tone: .error,
                           fixes: [.button("Retry", symbol: "arrow.clockwise") { log.readLines() },
                                   failure.detailsFix { log.readLines() }])
            }
            if log.job == nil {
                quiet("The engine did not run on this meeting yet.")
            } else if !shown.isEmpty {
                // One text, so a selection runs over many lines.
                Text(verbatim: EngineLogModel.text(shown))
                    .font(.system(size: 11.5, design: .monospaced))
                    .lineSpacing(3)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("meetings.engine.log.lines")
            } else if log.lines.isLoading {
                ProgressView().controlSize(.small)
            } else if log.lines.failure == nil {
                quiet("No line was written yet.")
            }
        }
    }

    // MARK: The model calls

    @ViewBuilder
    private var calls: some View {
        VStack(alignment: .leading, spacing: 6) {
            title("Model calls of this meeting")
            if let failure = log.calls.failure {
                NoticePill(text: "The model calls did not load: \(failure.sentence)", more: failure.detail, tone: .error,
                           fixes: [.button("Retry", symbol: "arrow.clockwise") { log.readCalls() },
                                   failure.detailsFix { log.readCalls() }])
            }
            if let answer = log.calls.value {
                if answer.calls.isEmpty { quiet("No language model was asked about this meeting.") }
                ForEach(answer.calls) { call in
                    ModelCallRow(call: call, isOpen: log.openCall == call.id, texts: log.texts[call.id],
                                 toggle: { log.toggle(call.id) }, retry: { log.readTexts(call.id) })
                    if call.id != answer.calls.last?.id { Divider() }
                }
                if let unreadable = answer.unreadable, !unreadable.isEmpty {
                    quiet("\(Plural.count(unreadable.count, "saved call")) cannot be read by this version: \(unreadable.joined(separator: ", "))")
                }
            } else if log.calls.isLoading {
                ProgressView().controlSize(.small)
            }
        }
    }

    private func title(_ text: String) -> some View {
        Text(text).font(.system(size: 12.5, weight: .semibold)).accessibilityAddTraits(.isHeader)
    }

    private func quiet(_ text: String) -> some View {
        Text(verbatim: text).font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
}

/// One model call: when, which model and account, where it ran, tokens, cost and how it ended. A click opens its texts.
private struct ModelCallRow: View {
    let call: EngineModelCall
    let isOpen: Bool
    let texts: Loadable<EngineModelCall>?
    let toggle: () -> Void
    let retry: () -> Void
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(.secondary)
                    .rotationEffect(.degrees(isOpen ? 90 : 0))
                    .frame(width: 12, height: 16)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(verbatim: call.model ?? "No model").font(.system(size: 12.5, weight: .medium))
                        Label { Text(verbatim: call.outcomeText) } icon: { Image(systemName: phase.symbol) }
                            .font(.system(size: 11.5)).foregroundStyle(EngineJobGlyph.color(phase, scheme: scheme))
                            .labelStyle(.titleAndIcon)
                        Spacer(minLength: 6)
                        Text(verbatim: MeetingsFormat.dayTime(call.at)).font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary)
                    }
                    Text(verbatim: Self.facts(call)).font(.system(size: 11.5).monospacedDigit()).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.vertical, 5).padding(.horizontal, 6)
            .contentShape(Rectangle())
            .rowButton(cornerRadius: 6, toggle)
            .instantTooltip(isOpen ? "Hide the texts of this call" : "Show the whole system text, prompt and answer")
            .accessibilityValue(isOpen ? "Open" : "Closed")
            .accessibilityIdentifier("meetings.engine.call.\(call.id)")
            if isOpen { opened.padding(.leading, 26) }
        }
        .liveRow(selected: isOpen)
    }

    private var phase: EngineJob.Phase {
        switch call.outcome.state {
        case "ok": .done
        case "refused": .failed
        case "started": .waiting
        default: .other
        }
    }

    static func facts(_ call: EngineModelCall) -> String {
        [call.account.map { [$0.id, $0.provider].compactMap { $0 }.joined(separator: ", ") } ?? "No account",
         call.runsText, call.tokensText, call.costText, call.durationText, call.sent ? nil : "Nothing was sent"]
            .compactMap { $0 }.joined(separator: " · ")
    }

    @ViewBuilder
    private var opened: some View {
        if let failure = texts?.failure {
            NoticePill(text: "The call did not load: \(failure.sentence)", more: failure.detail, tone: .error,
                       fixes: [.button("Retry", symbol: "arrow.clockwise") { retry() }, failure.detailsFix(retry: retry)])
        } else if let whole = texts?.value {
            if let kept = whole.texts {
                ModelCallTexts(texts: kept)
            } else {
                Text("The log keeps no text of this call: \u{201C}log\u{201D} was off when it ran.")
                    .font(.system(size: 12)).foregroundStyle(.secondary)
            }
        } else {
            ProgressView().controlSize(.small)
        }
    }
}

/// The three texts of a call, one at a time, each whole and selectable.
private struct ModelCallTexts: View {
    enum Part: String, CaseIterable { case system, prompt, answer }
    let texts: EngineModelCall.Texts
    @State private var part = Part.prompt

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                GenSegmentedTabs("Text of the call", items: Part.allCases.map { .init($0, Self.title($0)) }, selection: $part,
                                 identifier: "meetings.engine.call.part")
                Spacer()
                GhostButton("Copy", symbol: "doc.on.doc", tooltip: "Copy this whole text", height: 22) {
                    Clipboard.copy(text ?? "", what: "the \(Self.title(part).lowercased())")
                }
                .disabled(text == nil)
            }
            if let text {
                ReadOnlyText(text: text)
                    .frame(height: 220)
                    .overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(.separator) }
                    .accessibilityLabel(Self.title(part))
            } else {
                Text("No answer was saved.").font(.system(size: 12)).foregroundStyle(.secondary)
            }
        }
        .padding(.bottom, 6)
    }

    static func title(_ part: Part) -> String {
        switch part {
        case .system: "System text"
        case .prompt: "Prompt"
        case .answer: "Answer"
        }
    }

    private var text: String? {
        switch part {
        case .system: texts.system
        case .prompt: texts.prompt
        case .answer: texts.answer
        }
    }
}

/// A long text to read, select, find in and copy. A prompt can hold a whole transcript: AppKit lays out only what is on
/// screen, where a SwiftUI `Text` would set all of it at once.
struct ReadOnlyText: NSViewRepresentable {
    let text: String

    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSTextView.scrollableTextView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        guard let view = scroll.documentView as? NSTextView else { return scroll }
        view.isEditable = false
        view.isSelectable = true
        view.isRichText = false
        view.drawsBackground = false
        view.usesFindBar = true
        view.font = .monospacedSystemFont(ofSize: 11.5, weight: .regular)
        view.textColor = .labelColor
        view.textContainerInset = NSSize(width: 6, height: 8)
        view.string = text
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let view = scroll.documentView as? NSTextView, view.string != text else { return }
        view.string = text
        view.scrollToBeginningOfDocument(nil)
    }
}
