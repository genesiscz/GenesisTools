// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatStepsView.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatStepsView.swift
//
//  Everything that was done for an answer, in order, with a thin line that joins the symbols.
//

import GenesisKitAIBorder
import SwiftUI

public struct ChatStepsView: View {
    public let answer: UUID
    public let steps: [ChatStep]
    public let sources: [ChatSource]
    public let detail: ChatDetail
    private let givenFolds: ChatFolds?
    @State private var ownFolds = ChatFolds()
    private var folds: ChatFolds { givenFolds ?? ownFolds }
    public let screens: PluginScreens
    public let catalog: CommandCatalog
    /// False: nothing left, so no step offers the text that the model got.
    public let modelGot: Bool
    public let openSource: (ChatSource) -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// Without `folds` the view remembers by itself what was opened. A list gives its own, because it forgets its rows.
    public init(answer: UUID, steps: [ChatStep], sources: [ChatSource] = [], detail: ChatDetail = .everything,
         folds: ChatFolds? = nil, screens: PluginScreens = PluginScreens(), catalog: CommandCatalog = CommandCatalog([]),
         modelGot: Bool = true, openSource: @escaping (ChatSource) -> Void = { _ in }) {
        self.answer = answer
        self.steps = steps
        self.sources = sources
        self.detail = detail
        givenFolds = folds
        self.screens = screens
        self.catalog = catalog
        self.modelGot = modelGot
        self.openSource = openSource
    }

    /// Under an opened step: the link to the text of a lookup.
    static func offersText(_ step: ChatStep, modelGot: Bool) -> Bool {
        guard case .lookup = step.kind else { return false }
        return step.state != .failed && !step.result.isEmpty && modelGot
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(steps) { step in
                ChatStepRow(answer: answer, step: step, sources: sources, detail: detail, folds: folds,
                            isLast: step.id == steps.last?.id, screens: screens, catalog: catalog, modelGot: modelGot,
                            openSource: openSource)
                    .transition(reduceMotion ? .identity : .offset(y: 4).combined(with: .opacity))
            }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: steps.count)
    }
}

private struct ChatStepRow: View {
    @Environment(\.assistantLook) private var look
    @Environment(\.assistantWords) private var words
    let answer: UUID
    let step: ChatStep
    let sources: [ChatSource]
    let detail: ChatDetail
    let folds: ChatFolds
    let isLast: Bool
    let screens: PluginScreens
    let catalog: CommandCatalog
    let modelGot: Bool
    let openSource: (ChatSource) -> Void

    @State private var isHovered = false

    private static let column: CGFloat = 18
    private static let shownCaptures = 4

    private var key: String { "\(answer)/\(step.id)" }
    private var isOpen: Bool { detail.isOpen(step, chosen: folds.chosen(key)) }
    private var found: [ChatSource] { step.found.compactMap { number in sources.first { $0.number == number } } }
    /// A lookup whose text never left has no text to open.
    private var showsResult: Bool {
        if step.state != .failed, case .lookup = step.kind { return ChatStepsView.offersText(step, modelGot: modelGot) }
        return !step.result.isEmpty
    }

    private var hasContent: Bool { !step.arguments.isEmpty || showsResult || !found.isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: look.sizes.xs) {
            head
            if isOpen, hasContent { content }
        }
        .padding(.leading, Self.column + look.sizes.sm)
        .padding(.bottom, isLast ? 0 : look.sizes.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .topLeading) { rail }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(ChatWords.stepSentence(step))
    }

    private var rail: some View {
        VStack(spacing: 0) {
            symbol.frame(width: Self.column, height: 20)
            if !isLast {
                Rectangle()
                    .fill(look.colors.glassBorder)
                    .frame(width: 1)
                    .frame(maxHeight: .infinity)
            }
        }
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private var symbol: some View {
        switch step.state {
        case .working:
            ProgressView().controlSize(.mini)
        case .failed:
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 11))
                .foregroundColor(look.colors.error)
        case .done:
            Image(systemName: ChatWords.symbol(step.kind, catalog: catalog, carried: step.command?.symbol))
                .font(.system(size: 12))
                .foregroundColor(look.colors.textSecondary)
        }
    }

    /// A step with nothing under it is no button: a button that is off draws its words pale, also the reason of a failure.
    @ViewBuilder private var head: some View {
        if hasContent {
            // lint-rules-ignore: short list (the steps of one answer)
            Button {
                folds.set(key, !isOpen)
            } label: {
                headLine
            }
            .buttonStyle(.plain)
            .onHover { isHovered = $0 }
            .accessibilityLabel(isOpen ? String(localized: "Hide details of \(step.title)")
                                       : String(localized: "Show details of \(step.title)"))
        } else {
            headLine.accessibilityElement(children: .combine)
        }
    }

    private var headLine: some View {
        HStack(alignment: .firstTextBaseline, spacing: look.sizes.sm) {
                Text(verbatim: step.title)
                    .font(look.font(.caption, size: 13))
                    .foregroundColor(step.state == .failed ? look.colors.error : look.colors.textPrimary)
                    // The title of a command ends with the name of the thing, which has to stay readable.
                    .lineLimit(isOpen ? 3 : step.command == nil ? 1 : 2)
                    .truncationMode(step.command == nil ? .tail : .middle)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    // The space that one line has in the height of the row, so that several lines have it too.
                    .padding(.vertical, 2)
                Spacer(minLength: look.sizes.xs)
                Text(verbatim: ChatWords.stepMeta(step))
                    .font(look.font(.caption, size: 11, weight: .regular))
                    .monospacedDigit()
                    .foregroundColor(look.colors.textTertiary)
                    .lineLimit(1)
                    .fixedSize()
                Image(systemName: "chevron.right")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundColor(isHovered ? look.colors.textSecondary : look.colors.textTertiary)
                    .rotationEffect(.degrees(isOpen ? 90 : 0))
                    .frame(width: 10)
                    .opacity(hasContent ? 1 : 0)
            }
            .frame(minHeight: 20)
            .contentShape(Rectangle())
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: look.sizes.sm) {
            if !step.arguments.isEmpty { arguments }
            if step.kind == .thinking {
                thought
            } else {
                if !found.isEmpty { foundSources }
                if showsResult { result }
            }
        }
        .padding(.bottom, look.sizes.xs)
    }

    private var arguments: some View {
        ChatFlow(spacing: look.sizes.xs) {
            ForEach(Array(step.arguments.enumerated()), id: \.offset) { _, argument in
                HStack(alignment: .firstTextBaseline, spacing: look.sizes.xs) {
                    Text(verbatim: argument.name)
                        .font(look.font(.caption, size: 11, weight: .regular))
                        .foregroundColor(look.colors.textTertiary)
                    Text(verbatim: argument.value)
                        .font(look.font(.mono, size: 11, weight: .regular))
                        .foregroundColor(look.colors.textPrimary)
                        .lineLimit(2)
                }
                .padding(.horizontal, look.sizes.sm)
                .padding(.vertical, 3)
                .background(look.colors.surface, in: RoundedRectangle(cornerRadius: look.corners.sm))
                .overlay(RoundedRectangle(cornerRadius: look.corners.sm).stroke(look.colors.glassBorder, lineWidth: 1))
                .accessibilityElement(children: .combine)
            }
        }
    }

    private var thought: some View {
        ChatLongText(text: step.result, key: key + "/lines", folds: folds,
                     font: look.font(.body, size: 12.5), isCut: step.state != .working)
            .padding(.leading, look.sizes.md)
            .overlay(alignment: .leading) {
                RoundedRectangle(cornerRadius: 1).fill(look.colors.glassHighlight).frame(width: 2)
            }
    }

    private var foundSources: some View {
        let showsAll = folds.isOpen(key + "/sources") || found.count <= Self.shownCaptures + 1
        return VStack(alignment: .leading, spacing: look.sizes.xxs) {
            ForEach(showsAll ? found : Array(found.prefix(Self.shownCaptures))) { source in
                ChatFoundRow(source: source, screens: screens) { openSource(source) }
            }
            if !showsAll {
                ChatLinkButton(title: words.moreSources(found.count - Self.shownCaptures)) {
                    folds.set(key + "/sources", true)
                }
            }
        }
    }

    /// The reason of a failed step is shown at once. So are the few words of a plan and of a check. What the model got
    /// back from a lookup can be long, so that opens by itself only when asked.
    @ViewBuilder
    private var result: some View {
        if step.state != .failed, case .lookup = step.kind {
            let open = folds.isOpen(key + "/text")
            VStack(alignment: .leading, spacing: look.sizes.xs) {
                ChatLinkButton(title: open ? String(localized: "Hide the text that the model got")
                                           : String(localized: "Show the text that the model got")) {
                    folds.set(key + "/text", !open)
                }
                if open {
                    ChatLongText(text: step.result, key: key + "/lines", folds: folds,
                                 font: look.font(.mono, size: 11, weight: .regular))
                        .padding(look.sizes.sm)
                        .background(look.colors.surface, in: RoundedRectangle(cornerRadius: look.corners.sm))
                }
            }
        } else {
            ChatLongText(text: step.result, key: key + "/lines", folds: folds, font: look.font(.body, size: 12.5))
        }
    }
}

/// Long text without a scroll box inside the scroll view: the first 200 lines, then all of them on request.
struct ChatLongText: View {
    @Environment(\.assistantLook) private var look
    let text: String
    let key: String
    let folds: ChatFolds
    let font: Font
    /// Text that still grows is not cut: its end is what is new.
    var isCut = true

    nonisolated static let shownLines = 200

    /// What is shown, and the number of all lines when some are left out.
    nonisolated static func cut(_ text: String, showsAll: Bool) -> (shown: String, lines: Int?) {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        guard !showsAll, lines.count > shownLines else { return (text, nil) }
        return (lines.prefix(shownLines).joined(separator: "\n"), lines.count)
    }

    var body: some View {
        let part = Self.cut(text, showsAll: !isCut || folds.isOpen(key))
        VStack(alignment: .leading, spacing: look.sizes.xs) {
            Text(verbatim: part.shown)
                .font(font)
                .foregroundColor(look.colors.textSecondary)
                .lineSpacing(3)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let lines = part.lines {
                ChatLinkButton(title: String(localized: "Show all \(lines) lines")) { folds.set(key, true) }
            }
        }
    }
}

/// A source that a lookup found.
private struct ChatFoundRow: View {
    @Environment(\.assistantLook) private var look
    @Environment(\.assistantWords) private var words
    let source: ChatSource
    let screens: PluginScreens
    let open: () -> Void

    @State private var isHovered = false

    var body: some View {
        // lint-rules-ignore: short list (what one step found, 4 until the person opens it)
        Button(action: open) {
            HStack(alignment: .top, spacing: look.sizes.sm) {
                screens.picture(of: source)
                    .frame(width: 72, height: 45)
                VStack(alignment: .leading, spacing: 1) {
                    HStack(alignment: .firstTextBaseline, spacing: look.sizes.xs) {
                        Text(verbatim: "[\(source.number)]")
                            .font(look.font(.mono, size: 11, weight: .semibold))
                            .foregroundColor(look.colors.accent)
                        Text(verbatim: words.sourceLabel(source))
                            .font(look.font(.caption, size: 11, weight: .regular))
                            .foregroundColor(look.colors.textSecondary)
                            .lineLimit(1)
                    }
                    if let title = source.item.title {
                        Text(verbatim: title)
                            .font(look.font(.caption, size: 12))
                            .foregroundColor(look.colors.textPrimary)
                            .lineLimit(1)
                    }
                    if !source.item.text.isEmpty {
                        Text(verbatim: source.item.text)
                            .font(look.font(.caption, size: 11, weight: .regular))
                            .foregroundColor(look.colors.textTertiary)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(look.sizes.xs)
            .background(isHovered ? look.colors.surfaceElevated : .clear,
                        in: RoundedRectangle(cornerRadius: look.corners.sm))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .help(words.openSource)
        .accessibilityLabel(String(localized: "Source \(source.number), \(words.sourceLabel(source))"))
    }
}

/// Puts its parts side by side and goes on in the next line.
nonisolated public struct ChatFlow: Layout {
    public var spacing: CGFloat

    public init(spacing: CGFloat) { self.spacing = spacing }

    public func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let frames = frames(width: proposal.width ?? .infinity, subviews: subviews)
        return CGSize(width: frames.map(\.maxX).max() ?? 0, height: frames.map(\.maxY).max() ?? 0)
    }

    public func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (subview, frame) in zip(subviews, frames(width: bounds.width, subviews: subviews)) {
            subview.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY),
                          proposal: ProposedViewSize(frame.size))
        }
    }

    private func frames(width: CGFloat, subviews: Subviews) -> [CGRect] {
        var x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0
        return subviews.map { subview in
            let size = subview.sizeThatFits(ProposedViewSize(width: width, height: nil))
            if x > 0, x + size.width > width {
                x = 0
                y += row + spacing
                row = 0
            }
            defer { x += size.width + spacing }
            row = max(row, size.height)
            return CGRect(x: x, y: y, width: min(size.width, width), height: size.height)
        }
    }
}
