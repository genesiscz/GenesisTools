// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatMessageView.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
//
//  ChatMessageView.swift
//
//  One question and its answer. The question is a quiet block at the right. The answer is a head, the steps that were
//  taken, the text on the ground, the sources behind it and one quiet line about the turn.
//

import GenesisKitAIBorder
import SwiftUI

public struct ChatQuestionView: View {
    @Environment(\.assistantLook) private var look
    let text: String
    var found: ChatFindMark?
    var save: (() -> Void)?

    public init(text: String, found: ChatFindMark? = nil, save: (() -> Void)? = nil) {
        self.text = text
        self.found = found
        self.save = save
    }

    public var body: some View {
        Text(ChatFind.lit(AttributedString(text), found, segment: 0, look: look))
            .font(look.font(.body, size: 14))
            .foregroundColor(look.colors.textPrimary)
            .lineSpacing(3)
            .textSelection(.enabled)
            .padding(.horizontal, look.sizes.md)
            .padding(.vertical, look.sizes.sm)
            .background(look.colors.surfaceElevated, in: RoundedRectangle(cornerRadius: look.corners.md))
            .background { if let found { Color.clear.id(ChatFindAnchor(key: found.key, segment: 0)) } }
            .contextMenu {
                Button(String(localized: "Copy")) { ChatPasteboard.copy(text) }
                if let save { Button(String(localized: "Save as Shortcut…"), action: save) }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.leading, look.sizes.xxxl)
            // The label stands on a group. On the text itself SwiftUI asks a text that can be selected for its label
            // without end, and VoiceOver ends the app.
            .accessibilityElement(children: .contain)
            .accessibilityLabel(String(localized: "You asked"))
            .accessibilityActions { if let save { Button(String(localized: "Save as Shortcut"), action: save) } }
    }
}

/// An answer, finished or growing. It is equal to itself while nothing of it changed, so it is not drawn again.
public struct ChatAnswerView: View, Equatable {
    @Environment(\.assistantLook) private var look
    /// What a person can do with an answer. A closure that is nil draws no control.
    public struct Actions {
        public init() {}

        /// Nil: the screens of the source open it.
        public var openSource: ((ChatSource) -> Void)?
        public var askAgain: (() -> Void)?
        /// Offers the other models where "Ask Again" is.
        public var askAgainWith: ((ChatChoice.ID) -> Void)?
        /// The list of the models is opened, so that it can be read again.
        public var menuOpened: (() async -> Void)?
        /// Gets the way to close the panel of "Ask Again With" with Escape, and nil when it is closed.
        public var panel: (((() -> Void)?) -> Void)?
        /// Nil where the answer cannot be saved.
        public var save: (() -> Void)?
        /// Ask this question by itself again and again.
        public var runEvery: (() -> Void)?
        /// Opens the card that keeps words of the answer. Nil in a private chat.
        public var remember: (() -> Void)?
        /// Takes back what a "Remember that" turn stored.
        public var undoRemember: (() -> Void)?
        /// Makes a new chat that ends with this answer. Nil while one is written.
        public var branch: (() -> Void)?
        /// Hands a part of the chat to one of these models, which are those that the chat does not have.
        public var handOver: (choices: [ChatChoice], choose: (ChatChoice.ID) -> Void)?
        public var readAloud: (() -> Void)?
        public var openKeptHere: () -> Void = {}
        public var openAnswers: (() -> Void)?
        /// The top of the text in the list, each time it changes.
        public var textTop: ((CGFloat) -> Void)?
    }

    /// The id of the stored answer. What was opened by hand is kept under it.
    let id: UUID
    let text: String
    let sources: [ChatSource]
    let unverified: [Range<Int>]
    var question: String?
    /// Nil for an answer of an earlier run.
    var work: ChatWork?
    var detail: ChatDetail
    /// Nil when it is not known any more.
    var destination: ChatDestination?
    var providerID: String?
    var modelName: String?
    var usage: ChatUsage?
    var sent: ChatSent?
    /// Said while the turn runs.
    var activity: String?
    var state: ChatReply.State
    var note: String?
    /// It is compared with its sources again, and what they do not carry is marked after that.
    var isChecking: Bool
    /// The answer to "Remember that …". Code stored it, so no model is named and there is nothing to ask again.
    var isStoring: Bool
    var isSaved: Bool
    var isSpeaking: Bool
    /// Why Read Aloud cannot read this answer.
    var readAloudMissing: String?
    /// What the answer offers to do, or did.
    var orders: [ChatOrder]
    /// The id of the card that takes Command-Return.
    var newestOrder: UUID?
    /// What the turn had to leave out for its receiver, as names of applications.
    var leftOut: [String]
    /// The name of the skill that the person picked for the question.
    var skill: String?
    /// The list of sources starts closed, also with no card.
    var sourcesStartClosed: Bool
    var choices: [ChatChoice]
    var chosen: ChatChoice.ID?
    /// What Command-F lights in the text.
    var found: ChatFindMark?
    private let givenFolds: ChatFolds?
    private let givenTicks: ChatTicks?
    @State private var ownFolds = ChatFolds()
    private var folds: ChatFolds { givenFolds ?? ownFolds }
    // lint-rules-ignore: the plug-ins of the app, which are made once when it starts
    var screens: PluginScreens
    /// The commands of the app, for the names on the cards and the steps.
    // lint-rules-ignore: made once when the app starts
    var catalog: CommandCatalog
    // lint-rules-ignore: closures only, and the orders that they act on are compared
    var orderActions: ChatOrderActions
    // lint-rules-ignore: closures only, and `present` compares which of them there are
    var actions: Actions

    public init(id: UUID, text: String, sources: [ChatSource] = [], unverified: [Range<Int>] = [], question: String? = nil,
         work: ChatWork? = nil, detail: ChatDetail = .everything, destination: ChatDestination? = nil,
         providerID: String? = nil, modelName: String? = nil, usage: ChatUsage? = nil, sent: ChatSent? = nil,
         activity: String? = nil, state: ChatReply.State = .complete, note: String? = nil, isChecking: Bool = false,
         isStoring: Bool = false, isSaved: Bool = false, isSpeaking: Bool = false, readAloudMissing: String? = nil,
         orders: [ChatOrder] = [], newestOrder: UUID? = nil, leftOut: [String] = [], skill: String? = nil,
         sourcesStartClosed: Bool = false, choices: [ChatChoice] = [], chosen: ChatChoice.ID? = nil, found: ChatFindMark? = nil, folds: ChatFolds? = nil,
         ticks: ChatTicks? = nil, screens: PluginScreens = PluginScreens(), catalog: CommandCatalog = CommandCatalog([]),
         orderActions: ChatOrderActions = ChatOrderActions(), actions: Actions = Actions()) {
        self.id = id
        self.text = text
        self.sources = sources
        self.unverified = unverified
        self.question = question
        self.work = work
        self.detail = detail
        self.destination = destination
        self.providerID = providerID
        self.modelName = modelName
        self.usage = usage
        self.sent = sent
        self.activity = activity
        self.state = state
        self.note = note
        self.isChecking = isChecking
        self.isStoring = isStoring
        self.isSaved = isSaved
        self.isSpeaking = isSpeaking
        self.readAloudMissing = readAloudMissing
        self.orders = orders
        self.newestOrder = newestOrder
        self.leftOut = leftOut
        self.skill = skill
        self.sourcesStartClosed = sourcesStartClosed
        self.choices = choices
        self.chosen = chosen
        self.found = found
        givenFolds = folds
        givenTicks = ticks
        self.screens = screens
        self.catalog = catalog
        self.orderActions = orderActions
        self.actions = actions
    }

    public static func == (a: Self, b: Self) -> Bool {
        a.id == b.id && a.text == b.text && a.sources == b.sources && a.unverified == b.unverified
            && a.question == b.question && a.work == b.work && a.detail == b.detail && a.destination == b.destination
            && a.providerID == b.providerID && a.modelName == b.modelName && a.usage == b.usage && a.sent == b.sent
            && a.activity == b.activity && a.state == b.state && a.note == b.note && a.isChecking == b.isChecking
            && a.isStoring == b.isStoring && a.givenFolds === b.givenFolds && a.orders == b.orders
            && a.newestOrder == b.newestOrder && a.givenTicks === b.givenTicks && a.leftOut == b.leftOut && a.skill == b.skill
            && a.sourcesStartClosed == b.sourcesStartClosed
            && a.isSaved == b.isSaved && a.isSpeaking == b.isSpeaking && a.readAloudMissing == b.readAloudMissing
            && a.choices == b.choices && a.chosen == b.chosen && a.found == b.found && a.present == b.present
    }

    /// Which controls there are.
    private var present: [Bool] {
        [actions.askAgain != nil, actions.askAgainWith != nil, actions.save != nil, actions.runEvery != nil,
         actions.remember != nil, actions.undoRemember != nil, actions.branch != nil, actions.readAloud != nil,
         actions.openAnswers != nil, actions.menuOpened != nil, actions.handOver != nil]
    }

    private var openSource: (ChatSource) -> Void { actions.openSource ?? { [screens] in screens.open($0) } }

    /// The plug-in whose code wrote the answer. Then no model is named.
    private var byPlugin: String? { work?.byPlugin ?? modelName.flatMap(ChatMessage.codedBy) }

    private var model: String? { byPlugin ?? work?.model ?? modelName ?? destination.map(\.model) }

    private var place: ChatWords.Place? {
        destination.map(ChatWords.place) ?? (providerID == "apple" ? .thisMac : nil)
    }

    private var symbol: String {
        if byPlugin != nil { return "puzzlepiece.extension" }
        return switch destination?.place {
        case .thisMac: "apple.logo"
        case .program: "server.rack"
        case .internet: "cloud"
        case nil: providerID == "apple" ? "apple.logo" : "sparkles"
        }
    }

    /// A question that was never answered has nobody to name.
    private var showsHead: Bool {
        !isStoring && (model != nil || destination != nil || state == .working)
    }

    private var sentSoFar: ChatSent? { work?.sent ?? sent }

    /// The model of this Mac gets what a step gave without a request. Every other one got it only when one left.
    static func modelGotText(destination: ChatDestination?, sent: ChatSent?) -> Bool {
        destination.map { $0.place == .thisMac || sent != nil } ?? true
    }

    var listStartsClosed: Bool { sourcesStartClosed || !orders.isEmpty }

    /// What a command did is read from its card. With the steps put away, one line for each command stays.
    private var steps: [ChatStep] {
        let all = ChatCommandSteps.shown(work?.steps ?? [], orders: orders, underCard: state != .working,
                                         own: { screens.words(for: $0) })
        return detail.showsSteps ? all : all.filter { $0.command != nil }
    }

    @Environment(\.assistantWords) private var words

    public var body: some View {
        VStack(alignment: .leading, spacing: look.sizes.md) {
            if showsHead {
                ChatTurnHead(model: model, symbol: symbol, place: byPlugin == nil ? place : nil,
                             isByCode: byPlugin != nil, activity: activity,
                             began: state == .working ? work?.began : nil, seconds: byPlugin == nil ? work?.seconds : nil)
            }
            if !steps.isEmpty {
                ChatStepsView(answer: id, steps: steps, sources: sources, detail: detail, folds: folds,
                              screens: screens, catalog: catalog,
                              modelGot: Self.modelGotText(destination: destination, sent: sentSoFar), openSource: openSource)
            }
            if !text.isEmpty {
                ChatAnswerText(text: text, sources: sources, unverified: unverified, found: found)
                    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(ChatList.space)).minY } action: { actions.textTop?($0) }
            }
            if isChecking {
                Text(verbatim: words.checking)
                    .font(look.font(.caption, size: 11, weight: .regular))
                    .foregroundColor(look.colors.textTertiary)
                    .shimmer()
            }
            if let row = stateRow {
                ChatStateRow(symbol: row.symbol, text: row.text, tint: row.tint,
                             first: state == .failed ? screens.failedActions(of: id) : [],
                             retry: state == .failed ? actions.askAgain : nil)
            }
            // A card that holds the answer waits while the answer is made. Every other one comes with the finished answer.
            ForEach(state == .working ? orders.filter(\.holdsTheAnswer) : orders) { order in
                ChatOrderCard(order: order, about: catalog.command(order.command)?.about, screens: screens, ticks: givenTicks,
                              takesReturn: order.id == newestOrder, catalog: catalog, actions: orderActions)
                    .background { if order.id == firstWaiting { waitingPlace } }
            }
            if state != .working {
                if !sources.isEmpty {
                    ChatSourcesView(answer: id, sources: sources, screens: screens, folds: folds,
                                    isShortAnswer: text.count <= 280, startsClosed: listStartsClosed)
                }
                footer
                if state == .complete {
                    let more = screens.footers(of: id, sources: sources)
                    ForEach(more.indices, id: \.self) { more[$0] }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .environment(\.openURL, OpenURLAction { url in
            // Only our own numbers open anything.
            if let number = ChatMarkup.citation(in: url), let source = sources.first(where: { $0.number == number }) {
                openSource(source)
            }
            return .handled
        })
    }

    private var firstWaiting: UUID? {
        orders.first { order in order.targets.contains { $0.state == .offered } }?.id
    }

    private var waitingPlace: some View {
        GeometryReader { geometry in
            let frame = geometry.frame(in: .named(ChatList.space))
            Color.clear.preference(key: ChatWaitingPlace.self, value: .init(top: frame.minY, bottom: frame.maxY))
        }
    }

    private var stateRow: (symbol: String, text: String, tint: Color)? {
        switch state {
        case .failed:
            ("exclamationmark.triangle.fill", note ?? String(localized: "The answer failed."), look.colors.error)
        case .stopped:
            ("stop.circle", note ?? String(localized: "Stopped."), look.colors.textSecondary)
        case .complete, .working:
            note.map { ("info.circle", $0, look.colors.accent) }
        }
    }

    @ViewBuilder private var footer: some View {
        if isStoring { ChatTurnFooter(line: nil, text: text, undo: actions.undoRemember) } else { wholeFooter }
    }

    private var askWith: ChatAskWith? {
        actions.askAgainWith.map { choose in
            ChatAskWith(choices: choices, chosen: chosen, choose: choose, setUp: actions.openAnswers ?? actions.openKeptHere,
                        opened: actions.menuOpened, panel: actions.panel)
        }
    }

    private var handOver: ChatAskWith? {
        actions.handOver.map { offer in
            ChatAskWith(choices: offer.choices, choose: offer.choose, setUp: actions.openAnswers ?? actions.openKeptHere,
                        opened: actions.menuOpened, panel: actions.panel)
        }
    }

    private var wholeFooter: some View {
        let line = byPlugin.map {
            ChatWords.codeLine($0, sent: sentSoFar, orders: orders, catalog: catalog, isDone: state == .complete, words: words)
        }
            ?? ChatWords.footerLine(model: model, seconds: work?.seconds, usage: usage, sent: sentSoFar,
                                    destination: destination, isDone: state == .complete, words: words)
        let hasMore = !(work?.steps.isEmpty ?? true) || !sources.isEmpty
        let copyWithSteps: () -> String = { [question, text, sources, work, orders] in
            var read = work
            read?.steps = ChatCommandSteps.shown(work?.steps ?? [], orders: orders, copying: true, own: { screens.words(for: $0) })
            return ChatWords.markdown(question: question, answer: text, sources: sources, work: read)
        }
        let isDone = state == .complete
        return ChatTurnFooter(line: line, text: text, withSteps: hasMore ? copyWithSteps : nil,
                              askAgain: state != .failed ? actions.askAgain : nil,
                              leftOut: leftOut, openKeptHere: actions.openKeptHere, skill: skill,
                              save: isDone && !text.isEmpty ? actions.save : nil, isSaved: isSaved,
                              runEvery: isDone ? actions.runEvery : nil,
                              remember: isDone && !text.isEmpty && actions.undoRemember == nil ? actions.remember : nil,
                              undo: isDone ? actions.undoRemember : nil,
                              reading: isDone && !text.isEmpty ? actions.readAloud.map {
                                  ChatReading(isReading: isSpeaking, missing: readAloudMissing, toggle: $0)
                              } : nil,
                              branch: actions.branch, askWith: askWith, handOver: handOver,
                              extras: isDone ? screens.moreActions(of: id, sources: sources) : [])
    }
}

/// The provider, the model, where it runs, what happens now and the time that it takes.
private struct ChatTurnHead: View {
    @Environment(\.assistantLook) private var look
    let model: String?
    let symbol: String
    let place: ChatWords.Place?
    /// Code wrote it: the place of the words "on this Mac" says that no model did.
    var isByCode = false
    let activity: String?
    /// While it runs.
    let began: Date?
    let seconds: TimeInterval?
    @Environment(\.assistantNow) private var fixedNow

    var body: some View {
        // In a narrow column what happens now has a line of its own.
        ViewThatFits(in: .horizontal) {
            row(withActivity: true)
            VStack(alignment: .leading, spacing: look.sizes.xs) {
                row(withActivity: false)
                if let activity { running(activity).padding(.leading, 30) }
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func row(withActivity: Bool) -> some View {
        HStack(spacing: look.sizes.sm) {
            Image(systemName: symbol)
                .font(.system(size: 11, weight: .semibold))
                .foregroundColor(look.colors.textPrimary)
                .frame(width: 22, height: 22)
                .background(look.colors.surfaceElevated, in: Circle())
                .overlay(Circle().stroke(look.colors.glassBorder, lineWidth: 1))
                .accessibilityHidden(true)
            Text(verbatim: model ?? String(localized: "Answer"))
                .font(look.font(.headline, size: 12.5))
                .foregroundColor(look.colors.textPrimary)
                .lineLimit(1)
                .layoutPriority(2)
            if isByCode {
                Text(verbatim: ChatWords.noModel)
                    .font(look.font(.caption, size: 12, weight: .regular))
                    .foregroundColor(look.colors.textSecondary)
                    .fixedSize()
                    .layoutPriority(1)
            }
            if let place {
                Text(verbatim: ChatWords.placeWords(place))
                    .font(look.font(.caption, size: 12, weight: .regular))
                    .foregroundColor(place == .internet ? look.colors.accent : look.colors.textSecondary)
                    .lineLimit(1)
                    .fixedSize()
                    .layoutPriority(1)
            }
            Spacer(minLength: look.sizes.xs)
            if withActivity, let activity { running(activity) }
            timer
        }
        .frame(height: 22)
    }

    private func running(_ activity: String) -> some View {
        HStack(spacing: look.sizes.sm) {
            ProgressView().controlSize(.small).scaleEffect(0.8).frame(width: 14, height: 14)
            Text(verbatim: activity)
                .font(look.font(.caption, size: 12, weight: .regular))
                .foregroundColor(look.colors.textSecondary)
                .lineLimit(1)
        }
    }

    @ViewBuilder
    private var timer: some View {
        if let began {
            // Only this text is drawn again while the turn runs.
            TimelineView(.periodic(from: began, by: 0.1)) { context in
                time((fixedNow ?? context.date).timeIntervalSince(began))
            }
            .accessibilityHidden(true)
        } else if let seconds {
            time(seconds)
        }
    }

    private func time(_ seconds: TimeInterval) -> some View {
        Text(verbatim: ChatWords.duration(seconds))
            .font(look.font(.caption, size: 12, weight: .regular))
            .monospacedDigit()
            .foregroundColor(look.colors.textTertiary)
            .lineLimit(1)
            .fixedSize()
    }
}

/// The text of an answer.
private struct ChatAnswerText: View {
    @Environment(\.assistantLook) private var look
    @Environment(\.assistantWords) private var words
    let text: String
    let sources: [ChatSource]
    let unverified: [Range<Int>]
    var found: ChatFindMark?

    var body: some View {
        let blocks = ChatMarkup.blocks(text, sources: Set(sources.map(\.number)))
        // Where the pieces of each block begin, for the finder.
        let starts = blocks.reduce(into: [0]) { $0.append($0[$0.count - 1] + ChatFind.segments(of: $1).count) }
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                draw(block, at: starts[index])
                    .padding(.top, index == 0 ? 0 : Self.space(before: block, after: blocks[index - 1]))
            }
            if !unverified.isEmpty {
                Text(verbatim: words.dottedNotFound)
                    .font(look.font(.caption, size: 11, weight: .regular))
                    .foregroundColor(look.colors.textTertiary)
                    .padding(.top, look.sizes.sm)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private static func space(before block: ChatBlock, after previous: ChatBlock) -> CGFloat {
        switch (previous, block) {
        case (.item, .item): 4
        case (_, .heading): 16
        case (.heading, _): 6
        default: 10
        }
    }

    @ViewBuilder
    private func draw(_ block: ChatBlock, at segment: Int) -> some View {
        switch block {
        case .paragraph(let spans):
            line(spans, segment: segment)
        case .heading(let spans):
            line(spans, segment: segment, font: look.font(.headline, size: 15)).accessibilityAddTraits(.isHeader)
        case .item(let marker, let level, let spans):
            HStack(alignment: .firstTextBaseline, spacing: look.sizes.sm) {
                Text(verbatim: marker)
                    .font(look.font(.body, size: 14))
                    .monospacedDigit()
                    .foregroundColor(look.colors.textSecondary)
                    .frame(minWidth: 14, alignment: .trailing)
                line(spans, segment: segment)
            }
            .padding(.leading, CGFloat(level) * 22)
        case .code(let language, let spans):
            ChatCodeBlock(language: language, code: spans.map(\.text).joined(), found: found, segment: segment)
        case .table(let table):
            ChatTableView(table: table, unverified: unverified, found: found, segment: segment)
        case .quote(let spans):
            line(spans, segment: segment, color: look.colors.textSecondary)
                .padding(.leading, look.sizes.md)
                .overlay(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 1).fill(look.colors.accent.opacity(0.5)).frame(width: 2)
                }
        case .rule:
            Rectangle().fill(look.colors.glassBorder).frame(height: 1).accessibilityHidden(true)
        }
    }

    private func line(_ spans: [ChatSpan], segment: Int, font: Font? = nil, color: Color? = nil) -> some View {
        Text(ChatFind.lit(ChatMarkup.attributed(spans, unverified: unverified, look: look), found, segment: segment, look: look))
            .font(font ?? look.font(.body, size: 14))
            .foregroundColor(color ?? look.colors.textPrimary)
            .tint(look.colors.accent)
            .lineSpacing(4)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .help(ChatMarkup.isFlagged(spans, unverified: unverified)
                  ? words.notFound : "")
            .background { if let found { Color.clear.id(ChatFindAnchor(key: found.key, segment: segment)) } }
    }
}

private struct ChatCodeBlock: View {
    @Environment(\.assistantLook) private var look
    let language: String?
    let code: String
    var found: ChatFindMark?
    var segment = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(verbatim: language ?? String(localized: "Code"))
                    .font(look.font(.mono, size: 10.5, weight: .medium))
                    .foregroundColor(look.colors.textTertiary)
                Spacer()
                ChatCopyButton(title: String(localized: "Copy")) { code }
            }
            .padding(.horizontal, look.sizes.md)
            .padding(.vertical, look.sizes.xs)
            .background(look.colors.surfaceElevated)
            ViewThatFits(in: .horizontal) {
                text
                ScrollView(.horizontal) { text }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(look.colors.surface)
        .clipShape(RoundedRectangle(cornerRadius: look.corners.sm))
        .overlay(RoundedRectangle(cornerRadius: look.corners.sm).stroke(look.colors.glassBorder, lineWidth: 1))
        .background { if let found { Color.clear.id(ChatFindAnchor(key: found.key, segment: segment)) } }
    }

    private var text: some View {
        Text(ChatFind.lit(AttributedString(code), found, segment: segment, look: look))
            .font(look.font(.mono, size: 12, weight: .regular))
            .foregroundColor(look.colors.textPrimary)
            .lineSpacing(3)
            .textSelection(.enabled)
            .fixedSize()
            .padding(look.sizes.md)
    }
}

private struct ChatTableView: View {
    @Environment(\.assistantLook) private var look
    let table: ChatTable
    let unverified: [Range<Int>]
    var found: ChatFindMark?
    /// Of the first cell.
    var segment = 0

    var body: some View {
        ViewThatFits(in: .horizontal) {
            grid
            ScrollView(.horizontal) { grid }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var grid: some View {
        Grid(alignment: .topLeading, horizontalSpacing: 0, verticalSpacing: 0) {
            GridRow {
                ForEach(Array(table.header.enumerated()), id: \.offset) { column, spans in
                    cell(spans, column: column, isHeader: true, segment: segment + column)
                        .gridColumnAlignment(Self.alignment(table.alignments[column]))
                        .background(look.colors.surfaceElevated)
                }
            }
            ForEach(Array(table.rows.enumerated()), id: \.offset) { number, row in
                rule
                GridRow {
                    ForEach(Array(row.enumerated()), id: \.offset) { column, spans in
                        cell(spans, column: column, isHeader: false,
                             segment: segment + table.header.count * (number + 1) + column)
                    }
                }
            }
        }
        .fixedSize(horizontal: true, vertical: true)
        .background(look.colors.surface)
        .clipShape(RoundedRectangle(cornerRadius: look.corners.sm))
        .overlay(RoundedRectangle(cornerRadius: look.corners.sm).stroke(look.colors.glassBorder, lineWidth: 1))
    }

    private var rule: some View {
        Rectangle()
            .fill(look.colors.glassBorder)
            .frame(height: 1)
            .gridCellUnsizedAxes(.horizontal)
            .gridCellColumns(table.header.count)
    }

    private static func alignment(_ alignment: ChatColumnAlignment) -> HorizontalAlignment {
        switch alignment {
        case .leading: .leading
        case .center: .center
        case .trailing: .trailing
        }
    }

    private func cell(_ spans: [ChatSpan], column: Int, isHeader: Bool, segment: Int) -> some View {
        let alignment = table.alignments[column]
        return ChatCapped(width: 260) {
            Text(ChatFind.lit(ChatMarkup.attributed(spans, unverified: unverified, look: look), found, segment: segment, look: look))
                .font(isHeader ? look.font(.headline, size: 12.5) : look.font(.body, size: 12.5))
                .monospacedDigit()
                .foregroundColor(look.colors.textPrimary)
                .tint(look.colors.accent)
                .lineSpacing(3)
                .multilineTextAlignment(alignment == .trailing ? .trailing : alignment == .center ? .center : .leading)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, look.sizes.md)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: Alignment(horizontal: Self.alignment(alignment), vertical: .top))
        .background { if let found { Color.clear.id(ChatFindAnchor(key: found.key, segment: segment)) } }
    }
}

/// Lets its one part be as wide as it needs, up to a limit, and then wrap. A plain limit of the frame does not
/// wrap a text in a view that asks for its ideal size.
private nonisolated struct ChatCapped: Layout {
    let width: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        subviews.first?.sizeThatFits(ProposedViewSize(width: min(proposal.width ?? width, width), height: nil))
            ?? .zero
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}
