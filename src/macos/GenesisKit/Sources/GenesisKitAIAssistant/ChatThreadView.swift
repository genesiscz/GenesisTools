// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatThreadView.swift at 2027-01-02T03:57:04+01:00 at commit hash 2eeb1d458093db3b4aad15eebb51e6770034df35
import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import SwiftUI

/// The chat of a session in the list: the stored messages, the answer that grows and the questions to ask next.
struct ChatThreadView: View {
    @ObservedObject var session: AssistantChat
    let live: LiveAnswer
    let openSource: (ChatSource) -> Void
    var openAnswers: () -> Void = {}
    @ObservedObject var find: ChatFindModel

    /// The head of the window has the menu that writes it.
    @AppStorage private var detail: ChatDetail

    init(session: AssistantChat, live: LiveAnswer, openSource: @escaping (ChatSource) -> Void,
         openAnswers: @escaping () -> Void = {}, find: ChatFindModel) {
        self.session = session
        self.live = live
        self.openSource = openSource
        self.openAnswers = openAnswers
        self.find = find
        _detail = AppStorage(wrappedValue: .everything, session.desk.setup.keys.detail)
    }

    var body: some View {
        ChatMessages(entries: session.entries, outline: session.outline, chat: session.id, isBusy: session.isBusy,
                     waits: session.isWaitingForPress, offers: session.offersPress, hit: find.current, share: find.share(of:)) { entry, question, textTop in
            ChatEntryView(session: session, entry: entry, question: question, detail: detail, folds: session.folds, find: find,
                          openSource: openSource, openAnswers: openAnswers, textTop: textTop)
        } live: { questionTop, textTop in
            ChatLiveView(session: session, live: live, find: find, detail: detail, folds: session.folds,
                         openSource: openSource, openAnswers: openAnswers, questionTop: questionTop, textTop: textTop)
            let next = session.nextQuestions
            if !next.isEmpty { ChatNextList(questions: next, showsTabKey: true, take: session.take) }
        }
    }
}

/// One stored message. The list of the chat and the small bar draw it alike.
struct ChatEntryView: View {
    @ObservedObject var session: AssistantChat
    let entry: ChatEntry
    let question: String?
    let detail: ChatDetail
    let folds: ChatFolds
    /// Watched, or a message would not light what was found in it.
    @ObservedObject var find: ChatFindModel
    let openSource: (ChatSource) -> Void
    let openAnswers: () -> Void
    /// The top of the text in the list, each time it changes.
    var textTop: ((CGFloat) -> Void)?

    var body: some View {
        if entry.message.role == .person {
            ChatQuestionView(text: entry.message.text, found: find.mark(of: entry.id, isQuestion: true)) {
                session.namingShortcut = entry.message.text
            }
            // The app was quit while the answer was written.
            if entry.id == session.entries.last?.id, session.live.reply == nil, session.canAskAgain {
                unanswered.equatable()
            }
        } else {
            ChatVoiceWatch(voice: session.voice) { stored(session.voice).equatable() }
                .modifier(ChatHabitUnder(session: session, answer: entry.id))
                .modifier(ChatProposalUnder(session: session, answer: entry.id))
        }
    }

    private var unanswered: ChatAnswerView {
        var actions = ChatAnswerView.Actions()
        actions.askAgain = { session.askAgain() }
        return ChatAnswerView(id: entry.id, text: "", state: .stopped,
                              note: String(localized: "This question was not answered."), folds: folds, actions: actions)
    }

    private func stored(_ voice: ChatVoice) -> ChatAnswerView {
        let reply = session.extras[entry.id]
        let isLast = entry.id == session.entries.last?.id
        var actions = ChatAnswerView.Actions()
        actions.askAgain = isLast && session.canAskAgain ? { session.askAgain() } : nil
        actions.askAgainWith = isLast && actions.askAgain != nil ? { session.askAgain(with: $0) } : nil
        actions.menuOpened = { await session.modelMenuOpened() }
        actions.panel = { session.closePanel = $0 }
        actions.save = session.canSave && entry.message.state == .complete && question != nil
            ? { Task { await session.save(entry.id) } } : nil
        // The line under the answer offers it already.
        actions.runEvery = session.habit?.answer == entry.id
            ? nil : question.flatMap { asked in session.runEvery.map { run in { run(asked) } } }
        actions.remember = session.canRemember && entry.message.state == .complete
            ? { session.startRemember(entry.id) } : nil
        actions.undoRemember = reply?.remembered != nil ? { Task { await session.undoRemember(entry.id) } } : nil
        actions.branch = session.isBusy || entry.message.state == .removed
            ? nil : { Task { await session.branch(from: entry.id) } }
        actions.readAloud = { voice.toggle(entry.id, text: entry.message.text) }
        let models = session.isBusy || entry.message.state == .removed ? [] : session.handOverModels
        if !models.isEmpty { actions.handOver = (models, { model in Task { await session.handOver(to: model) } }) }
        actions.openKeptHere = openAnswers
        actions.openAnswers = openAnswers
        actions.textTop = textTop
        return ChatAnswerView(
            id: entry.id, text: entry.message.text, sources: entry.sources, unverified: entry.unverified,
            question: question, work: entry.work ?? reply?.work, detail: detail,
            destination: reply?.destination, providerID: entry.message.chosenProvider,
            modelName: entry.message.modelName, usage: reply?.usage ?? entry.message.usage, sent: reply?.sent,
            state: Self.state(entry.message.state), note: reply?.note ?? entry.note,
            isChecking: session.isChecking && !entry.isChecked,
            isStoring: question.map(session.isToRemember) ?? false,
            isSaved: session.savedAnswers.contains(entry.id),
            isSpeaking: voice.speaking == entry.id,
            readAloudMissing: voice.missing?.answer == entry.id ? voice.missing?.text : nil,
            orders: entry.orders, newestOrder: session.newestOffered?.id, leftOut: reply?.leftOut ?? [], skill: entry.skill,
            sourcesStartClosed: entry.sourcesStartClosed, choices: session.choices, chosen: session.pick?.choice.id,
            found: find.mark(of: entry.id, isQuestion: false), folds: folds, ticks: session.ticks,
            screens: session.screens(openSource),
            catalog: session.catalog, orderActions: session.orderActions, actions: actions)
    }

    private static func state(_ state: ChatMessage.State) -> ChatReply.State {
        switch state {
        case .stopped: .stopped
        case .failed: .failed
        case .complete, .removed: .complete
        }
    }
}

/// The empty chat, or the answer that grows. It alone watches the live answer.
struct ChatLiveView: View {
    @Environment(\.assistantLook) private var look
    @ObservedObject var session: AssistantChat
    @ObservedObject var live: LiveAnswer
    @ObservedObject var find: ChatFindModel
    @Environment(\.assistantWords) private var words
    let detail: ChatDetail
    let folds: ChatFolds
    let openSource: (ChatSource) -> Void
    let openAnswers: () -> Void
    /// The tops of the question and of the text of the answer in the list, each time they change.
    var questionTop: (CGFloat) -> Void = { _ in }
    var textTop: ((CGFloat) -> Void)?

    var body: some View {
        if let reply = live.reply {
            VStack(spacing: look.sizes.xl) {
                ChatQuestionView(text: reply.question, found: find.mark(of: reply.id, isQuestion: true)) {
                    session.namingShortcut = reply.question
                }
                .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(ChatList.space)).minY } action: { questionTop($0) }
                ChatVoiceWatch(voice: session.voice) { growing(reply, voice: session.voice) }
            }
            .id(ChatLivePlace(answer: reply.id))
        } else if session.entries.isEmpty, !session.isOpening {
            ChatStarters(starters: session.desk.setup.starters(session.hasStarterSubject), isBlocked: session.blocker != nil) {
                session.ask($0)
            }
        }
    }

    private func growing(_ reply: ChatReply, voice: ChatVoice) -> ChatAnswerView {
        var actions = ChatAnswerView.Actions()
        actions.askAgain = session.canAskAgain ? { session.askAgain() } : nil
        actions.askAgainWith = session.canAskAgain ? { session.askAgain(with: $0) } : nil
        actions.menuOpened = { await session.modelMenuOpened() }
        actions.panel = { session.closePanel = $0 }
        actions.undoRemember = reply.remembered != nil ? { Task { await session.undoRemember(reply.id) } } : nil
        actions.readAloud = { voice.toggle(reply.id, text: reply.text) }
        actions.openKeptHere = openAnswers
        actions.openAnswers = openAnswers
        actions.textTop = textTop
        return ChatAnswerView(
            id: reply.id, text: reply.text, sources: reply.sources, unverified: reply.unverified,
            question: reply.question, work: reply.work, detail: detail, destination: reply.destination,
            usage: reply.usage, sent: reply.sent, activity: ChatWords.activity(of: reply, words: words),
            state: reply.state, note: reply.note, isStoring: session.isToRemember(reply.question),
            isSpeaking: voice.speaking == reply.id,
            readAloudMissing: voice.missing?.answer == reply.id ? voice.missing?.text : nil,
            orders: reply.orders, newestOrder: session.newestOffered?.id, leftOut: reply.leftOut, skill: reply.skill,
            sourcesStartClosed: reply.sourcesStartClosed, choices: session.choices, chosen: session.pick?.choice.id,
            found: find.mark(of: reply.id, isQuestion: false), folds: folds, ticks: session.ticks,
            screens: session.screens(openSource),
            catalog: session.catalog, orderActions: session.orderActions, actions: actions)
    }
}
