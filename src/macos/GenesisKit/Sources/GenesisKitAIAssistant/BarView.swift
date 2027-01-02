// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/Bar/BarView.swift at 2027-01-02T03:57:04+01:00 at commit hash 2eeb1d458093db3b4aad15eebb51e6770034df35
//
//  BarView.swift
//
//  The small bar: the field of the chat, and the answer that grows under it.
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import SwiftUI

/// The bar shows the chat that the desk shows.
public struct BarView: View {
    let model: BarModel
    @ObservedObject var desk: AssistantDesk
    /// Six tenths of the screen.
    let tallest: CGFloat
    /// The panel follows what the view needs.
    var onHeight: (CGFloat) -> Void = { _ in }

    public init(model: BarModel, desk: AssistantDesk, tallest: CGFloat, onHeight: @escaping (CGFloat) -> Void = { _ in }) {
        self.model = model
        self.desk = desk
        self.tallest = tallest
        self.onHeight = onHeight
    }

    public var body: some View {
        BarColumn(model: model, session: desk.open, tallest: tallest, onHeight: onHeight)
    }
}

private struct BarColumn: View {
    @Environment(\.assistantLook) private var look
    @ObservedObject var model: BarModel
    @ObservedObject var session: AssistantChat
    /// Six tenths of the screen.
    let tallest: CGFloat
    /// The panel follows what the view needs.
    var onHeight: (CGFloat) -> Void = { _ in }

    @AppStorage private var detail: ChatDetail
    @State private var topHeight: CGFloat = 0
    @State private var answerHeight: CGFloat = 0
    @Environment(\.assistantWords) private var words

    init(model: BarModel, session: AssistantChat, tallest: CGFloat, onHeight: @escaping (CGFloat) -> Void) {
        self.model = model
        self.session = session
        self.tallest = tallest
        self.onHeight = onHeight
        _detail = AppStorage(wrappedValue: .everything, session.desk.setup.keys.detail)
    }

    private var hasExchange: Bool { session.live.reply != nil || !session.entries.isEmpty }

    var body: some View {
        VStack(spacing: 0) {
            top.onGeometryChange(for: CGFloat.self, of: \.size.height) { topHeight = $0 }
            ScrollView {
                BarAnswer(session: session, live: session.live, detail: detail, folds: session.folds,
                          openSource: { model.open($0) }, openAnswers: { model.openAnswersSettings() })
                    .onGeometryChange(for: CGFloat.self, of: \.size.height) { answerHeight = $0 }
            }
            .modifier(FollowsTheEnd())
            .frame(height: max(0, min(answerHeight, tallest - topHeight)))
        }
        .background(look.colors.background)
        .clipShape(RoundedRectangle(cornerRadius: look.corners.lg))
        .overlay(RoundedRectangle(cornerRadius: look.corners.lg).stroke(look.colors.glassBorder))
        .onChange(of: topHeight + min(answerHeight, max(0, tallest - topHeight)), initial: true) { _, height in
            if height > 0 { onHeight(height) }
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .preferredColorScheme(look.scheme)
        .task { await session.desk.appeared() }
    }

    private var top: some View {
        VStack(spacing: 0) {
            HStack(spacing: look.sizes.sm) {
                Text(verbatim: words.barTitle)
                    .font(look.font(.headline, size: 13))
                    .foregroundColor(look.colors.textSecondary)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                if hasExchange, !session.isBusy {
                    Button(String(localized: "New Question")) { session.desk.newChat() }
                        .keyboardShortcut("n", modifiers: .command)
                }
                Button(String(localized: "Open in Window")) { model.openInWindow() }
                    .help(String(localized: "Command-Return"))
                ChatIcon("xmark", String(localized: "Close (Esc)")) { model.close() }
            }
            .controlSize(.small)
            .padding(.horizontal, look.sizes.md)
            .padding(.top, look.sizes.sm)
            ChatComposerOfSession(session: session, openAnswers: { model.openAnswersSettings() }, close: { model.close() },
                         inWindow: { model.openInWindow() })
            offer
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private var offer: some View {
        if model.front != nil || model.note != nil {
            HStack(spacing: look.sizes.sm) {
                if let front = model.front {
                    Button { model.askAboutFront() } label: {
                        Label(String(localized: "Ask about \(front.name ?? String(localized: "the front window"))"),
                              systemImage: "macwindow")
                    }
                    .controlSize(.small)
                    .disabled(model.isReadingFront)
                    if model.isReadingFront { ProgressView().controlSize(.small) }
                }
                if let note = model.note {
                    Text(verbatim: note)
                        .font(look.font(.caption, size: 12))
                        .foregroundColor(look.colors.textSecondary)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, look.sizes.md)
            .padding(.bottom, look.sizes.sm)
        }
    }
}

/// The answer grows downward and its end stays in view. macOS 14 can only anchor all of the scroll.
private struct FollowsTheEnd: ViewModifier {
    func body(content: Content) -> some View {
        if #available(macOS 15, *) {
            content.defaultScrollAnchor(.bottom, for: .sizeChanges)
        } else {
            content.defaultScrollAnchor(.bottom)
        }
    }
}

/// The last question and its answer, with its steps and sources. The whole chat is in the window.
private struct BarAnswer: View {
    @Environment(\.assistantLook) private var look
    @ObservedObject var session: AssistantChat
    @ObservedObject var live: LiveAnswer
    let detail: ChatDetail
    let folds: ChatFolds
    let openSource: (ChatSource) -> Void
    let openAnswers: () -> Void

    var body: some View {
        VStack(spacing: look.sizes.xl) {
            if live.reply != nil {
                ChatLiveView(session: session, live: live, find: session.find, detail: detail, folds: folds,
                             openSource: openSource, openAnswers: openAnswers)
            } else if let asked = session.entries.lastIndex(where: { $0.message.role == .person }) {
                let questions = ChatList.questions(session.entries)
                ForEach(session.entries[asked...]) { entry in
                    ChatEntryView(session: session, entry: entry, question: questions[entry.id], detail: detail,
                                  folds: folds, find: session.find, openSource: openSource, openAnswers: openAnswers)
                }
                let next = session.nextQuestions
                if !next.isEmpty { ChatNextList(questions: next, showsTabKey: true, take: session.take) }
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, look.sizes.md)
        .padding(.bottom, live.reply != nil || !session.entries.isEmpty ? look.sizes.md : 0)
    }
}
