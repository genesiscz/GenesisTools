// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/AssistantChat.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  AssistantChat.swift
//
//  One chat. Its id never changes: what stands on the screen is another object when another chat is open.
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import Combine
import Foundation
import SwiftUI

/// At most ten redraws of a growing answer in a second.
public nonisolated struct ChatPacer {
    public static let interval: TimeInterval = 0.1
    private var drawn: TimeInterval = -.infinity

    /// Zero: draw now. Otherwise draw what is newest after this long.
    public func wait(at now: TimeInterval) -> TimeInterval { max(0, drawn + Self.interval - now) }

    public mutating func drew(at now: TimeInterval) { drawn = now }
}

/// The answer that grows. Only its own view watches it, so the messages above are not drawn again.
@MainActor
public final class LiveAnswer: ObservableObject {
    @Published public fileprivate(set) var reply: ChatReply?
}

/// The desk tells it when something that all chats share changes, so that a view of the open chat draws again.
@MainActor
public final class AssistantChat: ObservableObject, Identifiable {
    public nonisolated let id: ChatID
    /// A private chat: nothing of it is written to disk.
    public let isPrivate: Bool
    public let desk: AssistantDesk
    @Published public var title: String
    /// Ends when the shelf knows that the chat is private.
    public var hiding: Task<Void, Never>?
    @Published public private(set) var entries: [ChatEntry] = []
    /// A stored chat is read. Its answers are shown only when their sources are known to exist.
    @Published public private(set) var isOpening = false
    /// The shape of the chat that is read. Empty when the read is quick.
    @Published public private(set) var outline: [ChatOutline] = []
    /// Answers of an earlier run are compared with their sources again.
    @Published public private(set) var isChecking = false
    /// What only a finished reply knows, such as what left the app, by the id of the stored answer.
    @Published public private(set) var extras: [UUID: ChatReply] = [:]
    @Published public var draft = ""
    @Published public var chips: [ChatChip] = []
    /// The skills that the list above the field offers, read when it opens.
    @Published public private(set) var skills: [ChatSkillRow] = []
    /// Goes with the next question only.
    @Published public private(set) var skill: ChatSkill?
    @Published public private(set) var isBusy = false
    @Published public private(set) var destination: ChatDestination?
    /// What answers the next question, with its level of thinking.
    @Published public private(set) var pick: ChatPick?
    /// The commands that were allowed for this chat on a card.
    @Published public private(set) var allowances: Set<String> = []
    /// The questions that wait for the answers before them. Only those of this chat are in it.
    @Published public private(set) var queue = ChatQueue()
    /// The fact from an answer that waits to be read and changed before it is kept.
    @Published public var factDraft: ChatFactDraft?
    /// The offer under one answer.
    @Published public var habit: ChatHabit?
    /// How many files are being read. A question waits for them.
    @Published public var readingFiles = 0
    /// Why a file did not come along.
    @Published public var attachNote: String?
    public let live = LiveAnswer()
    private var cardsOfLive: AnyCancellable?
    public let find = ChatFindModel()
    /// What is open and what is closed by hand.
    public let folds = ChatFolds()
    /// What is ticked on the cards that wait.
    public let ticks: ChatTicks
    private var pacer = ChatPacer()
    private var flush: Task<Void, Never>?
    private var newest: ChatReply?
    /// The answer that is written now. A stop of it, and the turn that takes its place, give another token.
    private var turn: Turn?
    private var turnCount = 0
    /// The turn that started last, for the tests.
    private var running: Task<Void, Never>?
    private var made: (answer: UUID, sources: [ChatSource], questions: [ReadyQuestion])?
    private var checking: Task<Void, Never>?
    /// Goes up with each read of the stored messages and when the chat is left: the newest read wins.
    private var reading = 0
    /// When each card that waits was first shown.
    private var offeredSince: [UUID: TimeInterval] = [:]
    /// Cards that were scrolled out of view.
    private var hidden: Set<UUID> = []
    /// A key that was pressed for something else must not answer a card that only just came.
    public static let settling: TimeInterval = 1

    public init(id: ChatID, desk: AssistantDesk, title: String, isPrivate: Bool) {
        self.id = id
        self.desk = desk
        self.title = title
        self.isPrivate = isPrivate
        ticks = desk.setup.ticks(desk.commandRules)
        // The list asks `isWaitingForPress`, which reads the answer that grows. Only its own view watches that one, so
        // a card that comes or goes in it says so here, else the list follows as if nothing waited.
        cardsOfLive = live.$reply
            .map { reply in
                reply.map { [$0.state == .working, $0.orders.contains { $0.targets.contains { $0.state == .offered } }] }
            }
            .removeDuplicates()
            .dropFirst()
            .sink { [weak self] _ in self?.objectWillChange.send() }
    }

    private var setup: AssistantSetup { desk.setup }
    private var talker: any ChatTalking { desk.setup.talker }
    private var doors: ChatDoors { talker.doors }

    /// Whether the desk shows this chat. What the person is not looking at is not said aloud.
    private var isOpen: Bool { desk.open === self }

    /// Why a question cannot be asked now.
    public var blocker: String? {
        if !desk.isWritingOn { return String(localized: "Written answers are turned off.") }
        return destination?.problem
    }

    // MARK: - What all chats share, for the field and the messages

    public var voice: ChatVoice { desk.voice }
    public var dictation: ChatDictation { desk.dictation }
    public var finder: ChatFinder { desk.finder }
    public var commandRules: CommandRulesModel { desk.commandRules }
    public var rules: CommandRules { desk.rules }
    public var choices: [ChatChoice] { desk.choices }
    public var mentions: [NamedThing] { desk.mentions }
    public var proposals: [UUID: ChatOffer] { desk.proposals }
    public var savedAnswers: Set<UUID> { desk.savedAnswers }
    public var focusRequest: Int { desk.focusRequest }
    public var commandsRequest: Int { desk.commandsRequest }
    public var namingShortcut: String? {
        get { desk.namingShortcut }
        set { desk.namingShortcut = newValue }
    }
    public var closePanel: (() -> Void)? {
        get { desk.closePanel }
        set { desk.closePanel = newValue }
    }
    public func lookForTools() async { await setup.looksForTools?(commandRules) }
    public var framePart: (() -> Void)? { setup.framePart }
    public func screens(_ openSource: @escaping (ChatSource) -> Void) -> PluginScreens { setup.screens(self, openSource) }
    public func dateRows(_ attach: @escaping (Date) -> Void, pickDate: @escaping () -> Void) -> [ScreenAction] { setup.dateRows(attach, pickDate) }
    public func datePanel(_ attach: @escaping (Date) -> Void) -> AnyView { setup.datePanel(attach) }
    public var catalog: CommandCatalog { setup.catalog }
    public func isToRemember(_ question: String) -> Bool { setup.isToRemember(question) }
    public var runEvery: ((String) -> Void)? { setup.runEvery }
    public var hasStarterSubject: Bool { desk.hasStarterSubject }

    // MARK: - Asking

    private struct Turn {
        let token: Int
        var reply: ChatReply
    }


    private var typed: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// While an answer is written the question waits.
    public func send() {
        let question = typed
        guard !question.isEmpty else { return }
        guard readingFiles == 0 else { return attachNote = String(localized: "Still reading the file.") }
        if isBusy { return enqueue(question) }
        // What is only to be remembered is read by code, so it needs no model.
        guard canSend() || !isOpening && setup.isToRemember(question) else { return }
        start(takeField(question))
    }

    /// A question of another window of the app. It waits for a running answer, and it stands in the field, after what
    /// is there, when it cannot be asked.
    public func askFromElsewhere(_ question: String) {
        guard isBusy || blocker != nil else { return ask(question) }
        if blocker == nil, queue.add(ChatWaiting(question: question), to: id) {
            setup.announce(String(localized: "Waiting."))
        } else {
            putIntoField(question)
        }
    }

    /// Behind what the person typed there.
    public func putIntoField(_ question: String) {
        draft = [typed, question].filter { !$0.isEmpty }.joined(separator: "\n")
    }

    /// What is in the field and above it, as one question.
    private func takeField(_ question: String) -> ChatWaiting {
        let item = ChatWaiting(question: question, chips: chips, skill: skill)
        draft = ""
        chips = []
        if attachNote != nil { attachNote = nil }
        // Publishing also an unchanged nil would draw the messages again.
        if skill != nil { skill = nil }
        return item
    }

    private func start(_ item: ChatWaiting) {
        let attachments = item.chips.map(\.attachment)
        let skill = item.skill?.id
        run(item.question, isBare: attachments.isEmpty && skill == nil) { [talker, id] in
            talker.send(ChatAsk(item.question, attachments: attachments, skill: skill), in: id)
        }
    }

    // MARK: - The queue

    /// The waiting questions.
    public var waiting: [ChatWaiting] { queue[id] }

    private func enqueue(_ question: String) {
        guard setup.writesAnswers() else { return }
        guard waiting.count < ChatQueue.room else {
            return setup.announce(String(localized: "Three questions are already waiting."))
        }
        _ = queue.add(takeField(question), to: id)
        setup.announce(String(localized: "Waiting."))
    }

    /// Command-Return: what is typed goes now, else the first waiting question, else the newest card runs.
    public func commandReturn() {
        let question = typed
        if !question.isEmpty {
            guard isBusy else { return send() }
            guard setup.writesAnswers() else { return }
            queue.jump(takeField(question), in: id)
            stop()
        } else if let first = waiting.first {
            sendNow(first.id)
        } else {
            runNewestOffered()
        }
    }

    /// Stops the answer that runs and sends this waiting question.
    public func sendNow(_ waiting: ChatWaiting.ID) {
        guard isBusy || canSend(), let item = queue.take(waiting, from: id) else { return }
        guard isBusy else { return start(item) }
        queue.jump(item, in: id)
        stop()
    }

    /// Nothing that is in the field gets lost: the waiting question goes before it.
    public func backToField(_ item: ChatWaiting.ID) {
        guard let item = queue.take(item, from: id) else { return }
        draft = [item.question, draft].filter { !$0.isEmpty }.joined(separator: "\n")
        // A part of a window that the app does not keep moves the words to a private chat.
        var chat = self
        for chip in item.chips { chat = chat.attach(chip.attachment, label: chip.label) }
        if chat.skill == nil, item.skill != nil { chat.skill = item.skill }
        focus()
    }

    /// The key is first for a panel over the chat. Then it drops what is dictated or read. Else it takes the last waiting question
    /// back, else it stops the answer. False: there is nothing to leave but the chat.
    public func escape() -> Bool {
        if let closePanel {
            self.closePanel = nil
            closePanel()
            return true
        }
        if dictation.cancel() || voice.stop() { return true }
        if find.isOpen {
            find.close()
        } else if let last = waiting.last {
            backToField(last.id)
        } else if isBusy {
            stop()
        } else {
            return false
        }
        return true
    }

    private func carryOn(after state: ChatReply.State) {
        guard turn == nil, !waiting.isEmpty, setup.writesAnswers(), !isOpen || canSend(),
              let item = queue.next(for: id, after: state) else { return }
        start(item)
    }

    /// The chat goes away with all that was still to do for it.
    public func end() {
        queue.drop(id)
        guard turn != nil else { return }
        turn = nil
        Task { [talker, id] in await talker.stop(id) }
    }

    /// A starter or a press of the app: the words are ours, so nothing typed is lost.
    public func ask(_ question: String, attaching attachments: [ChatAttachment] = []) {
        guard canSend() else { return }
        let chat = goPrivate(for: attachments)
        let skill = chat.takeSkill()
        chat.run(question, isBare: attachments.isEmpty && skill == nil) { [talker, id = chat.id] in
            talker.send(ChatAsk(question, attachments: attachments, skill: skill), in: id)
        }
    }

    /// Code answers it from the text of the files, so it needs no model.
    public func askAboutFiles(_ question: String) {
        let files = fileChips
        guard !files.isEmpty, readingFiles == 0, !isBusy, !isOpening else { return }
        chips.removeAll { chip in files.contains { $0.id == chip.id } }
        let attachments = files.map(\.attachment)
        run(question, isBare: false) { [talker, id] in
            talker.send(ChatAsk(question, attachments: attachments), in: id)
        }
    }

    /// What stands in a window that the app does not keep is not kept by its chat either. Answers the chat that takes it.
    private func goPrivate(for attachments: [ChatAttachment]) -> AssistantChat {
        let holdsUnrecorded = attachments.contains {
            if case .text(let picked) = $0 { picked.staysHere } else { false }
        }
        return holdsUnrecorded && !isPrivate ? desk.newChat(isPrivate: true) : self
    }

    private func takeSkill() -> ChatSkill.ID? {
        // Publishing also an unchanged nil would draw the messages again.
        guard let taken = skill else { return nil }
        skill = nil
        return taken.id
    }

    // MARK: - Mentions

    public func loadMentions() async { await desk.loadMentions() }

    /// The "@" and what was typed after it give way to the chip.
    public func take(_ mention: NamedThing) {
        switch mention.chip?.attachment {
        case .narrow(let filter)?:
            draft = ChatMentions.removing(from: draft)
            narrow(to: filter, label: mention.label)
        case .file(let file)?:
            // The name stays in the sentence, so that "open it" and "what does it say" read as they were meant.
            draft = ChatMentions.removing(from: draft) + mention.title + " "
            if let url = file.url { addFiles([url], keepingUnread: true) }
        case let attachment?:
            draft = ChatMentions.removing(from: draft) + mention.title + " "
            attach(attachment, label: mention.label)
        case nil:
            if mention.id == NamedThing.lookInContactsID { Task { await finder.lookInContacts() } }
        }
        focus()
    }

    // MARK: - Skills

    public func loadSkills() async { skills = await doors.skills?.skills(for: id) ?? [] }

    /// From the list: one with a problem stays where it is.
    public func take(_ row: ChatSkillRow) {
        guard row.problem == nil else { return }
        skill = row.skill
        draft = ""
        focus()
    }

    public func removeSkill() { skill = nil }

    /// The switch for written answers is read at the moment of sending: a view may not have looked yet.
    private func canSend() -> Bool {
        desk.isWritingOn = setup.writesAnswers()
        return !isBusy && !isOpening && blocker == nil
    }

    public var canAskAgain: Bool { !isBusy && blocker == nil && (live.reply != nil || entries.contains { $0.message.role == .person }) }

    /// A model named here answers this time only, and the chat keeps its own.
    public func askAgain(with model: ChatChoice.ID? = nil) {
        guard canAskAgain else { return }
        let asked = entries.lastIndex { $0.message.role == .person }
        guard let question = live.reply?.question ?? asked.map({ entries[$0].message.text }) else { return }
        // The old answer, or the question when it has none.
        guard let old = live.reply?.id ?? entries.last?.id else { return }
        // The old answer goes when the new one is stored: until then it is not shown.
        if live.reply == nil, let asked { entries.removeSubrange(asked...) }
        run(question, isBare: false) { [talker, id] in
            talker.send(ChatAsk(question, model: model, replaces: old), in: id)
        }
    }

    public func stop() {
        guard isBusy else { return }
        Task { [talker, id] in await talker.stop(id) }
    }

    /// `isBare`: the words are the whole question, without a source, a part of the screen or a skill.
    private func run(_ question: String, isBare: Bool = true, _ ask: @escaping @MainActor () -> AsyncStream<ChatReply>) {
        voice.stop()
        turnCount += 1
        let token = turnCount
        let waiting = ChatReply(id: UUID(), question: question,
                                destination: destination ?? ChatDestination(place: .thisMac, model: ""))
        turn = Turn(token: token, reply: waiting)
        isBusy = true
        pacer = ChatPacer()
        newest = nil
        let isFirst = entries.isEmpty && live.reply == nil
        if isFirst { title = question }
        live.reply = waiting
        // A private chat asks only once the shelf knows it, so that no line of it is written.
        let hiding = hiding
        let stream = hiding == nil ? ask() : nil
        running = Task { [weak self] in
            await hiding?.value
            var last: ChatReply?
            // A new chat stands in the list from its first question on: its question is stored by the first reply.
            var isUnlisted = isFirst
            for await reply in stream ?? ask() {
                guard let self, turn?.token == token else { return }
                if isUnlisted, !isPrivate {
                    isUnlisted = false
                    await desk.reloadList()
                    guard turn?.token == token else { return }
                }
                last = reply
                turn?.reply = reply
                draw(reply)
            }
            await self?.finish(last ?? waiting, token: token, isBare: isBare)
        }
    }

    private func draw(_ reply: ChatReply) {
        newest = reply
        let now = setup.clock()
        let wait = pacer.wait(at: now)
        if wait == 0 {
            pacer.drew(at: now)
            live.reply = reply
        } else if flush == nil {
            flush = Task { [weak self] in
                try? await Task.sleep(for: .seconds(wait))
                guard !Task.isCancelled, let self, let newest else { return }
                flush = nil
                pacer.drew(at: setup.clock())
                live.reply = newest
            }
        }
    }

    private func finish(_ last: ChatReply, token: Int, isBare: Bool) async {
        guard turn?.token == token else { return }
        flush?.cancel()
        flush = nil
        var final = last
        if final.state == .working {
            final.state = .failed
            final.activity = nil
            final.note = String(localized: "No answer came.")
        }
        live.reply = final
        if isOpen { noteOffered(final.orders) }
        let stored = await desk.entries(of: id)
        guard turn?.token == token else { return }
        turn = nil
        isBusy = false
        // An answer that was not stored stays where it is, with the reason.
        if stored.contains(where: { $0.id == final.id }) {
            extras[final.id] = final
            // The checks and the cards start when the chat is on screen again.
            if isOpen { show(stored) } else { entries = stored }
            live.reply = nil
        }
        if isOpen {
            switch final.state {
            case .complete: setup.announce(String(localized: "Answer finished."))
            case .stopped: setup.announce(String(localized: "Answer stopped."))
            case .failed, .working: setup.announce(final.note ?? String(localized: "The answer failed."))
            }
        }
        // "Explain this." with a picked part is another question each time.
        if isOpen, isBare { await lookForHabit(final) }
        carryOn(after: final.state)
        await desk.reloadList()
        // Words about a source, a part of the screen or a file may point at what is in front of the person.
        await propose(after: final, readsQuestion: isBare)
    }

    /// Returns when nothing is answered any more, also what waited. For the tests.
    public func settled() async {
        while let task = running {
            await task.value
            if task == running { return }
        }
    }

    // MARK: - Commands

    /// The card that Command-Return runs: the last one that waits and takes the key. A choice counts once something of
    /// it is ticked.
    public var newestOffered: ChatOrder? { finishedOrders.last { ticks.takesReturn($0) } }

    private var finishedOrders: [ChatOrder] {
        live.reply.map { $0.state == .working ? [] : $0.orders }
            ?? entries.last { $0.message.role == .model }?.orders ?? []
    }

    /// A card waits for a press at the end of the list: one of a command, or one of a hand-over.
    public var isWaitingForPress: Bool {
        let shown = live.reply?.orders ?? entries.last { $0.message.role == .model }?.orders ?? []
        // A card with a button and without the key waits too.
        return finishedOrders.contains { $0.command != HandoverCard.command && !ticks.ticked($0).isEmpty } || shown.contains { order in
            order.command == HandoverCard.command && order.targets.contains { $0.state == .offered }
        }
    }

    /// The last answer has a card whose button nobody pressed yet, also one that no key runs. A choice under an answer does
    /// not count: its text is the answer.
    public var offersPress: Bool {
        finishedOrders.contains { order in !order.isChoice && order.targets.contains { $0.state == .offered } }
    }

    public func runNewestOffered() {
        guard draft.isEmpty, let order = newestOffered, !hidden.contains(order.id), let since = offeredSince[order.id],
              setup.clock() - since >= Self.settling else { return }
        perform(order.id, targets: ticks.ticked(order))
    }

    /// The key runs only a card that the person can see, and has seen for a moment.
    public func noteVisible(_ order: UUID, _ isVisible: Bool) {
        if !isVisible {
            hidden.insert(order)
        } else if hidden.remove(order) != nil {
            offeredSince[order] = setup.clock()
        }
    }

    public func readAllowances() async {
        let found = await doors.orders?.allowances(in: id) ?? []
        if found != allowances { allowances = found }
    }

    public func showCommands() { desk.commandsRequest += 1 }

    /// Runs the line that the card shows. A line that was changed there is read and classed again first.
    @discardableResult
    public func runLine(_ id: UUID, _ text: String, as grant: CommandGrant = .once) -> Task<Void, Never>? {
        guard let order = order(id), let first = order.targets.first, let line = setup.lineText(first.action) else { return nil }
        guard text != line else { return perform(id, targets: [0], as: grant) }
        return Task { [orders = doors.orders, chat = self.id, lineAction = setup.lineAction] in
            guard let action = lineAction(text),
                  let revised = await orders?.revise(id, target: 0, to: action, in: chat) else { return }
            replace(revised)
            ticks.edit(text: nil, of: revised)
            await perform(id, targets: [0])?.value
        }
    }

    /// Makes the text that would go to a helper. The card shows it, and a press sends exactly that.
    public func helperPackage(_ id: UUID, task: String?, model: ChatChoice.ID?) async -> HelperPackage? {
        guard let package = await setup.helperPackage?(id, task, model, self.id) else { return nil }
        replace(package.order)
        return package
    }

    /// Ends what runs for the cards of this chat, with everything that it started.
    public func stopCommands() {
        Task { [talker, id] in await talker.stop(id) }
    }

    public var orderActions: ChatOrderActions {
        var actions = ChatOrderActions()
        actions.perform = { [weak self] in _ = self?.perform($0, targets: $1, as: $2) }
        actions.refuse = { [weak self] in _ = self?.refuse($0) }
        actions.answerHere = { [weak self] in _ = self?.answerHere($0) }
        actions.openSetting = setup.openSourceSetting
        actions.open = { [desk] new in Task { await desk.openContinued(new) } }
        actions.undo = { [weak self] in _ = self?.undo($0, target: $1) }
        actions.allowAlways = { [weak self] in _ = self?.allowAlways($0, targets: $1) }
        actions.allowPreset = { [weak self] in _ = self?.allowPreset($0, targets: $1) }
        actions.visible = { [weak self] in self?.noteVisible($0, $1) }
        actions.runLine = { [weak self] in _ = self?.runLine($0, $1, as: $2) }
        actions.stop = { [weak self] in self?.stopCommands() }
        return actions
    }

    /// Only a press gets here. The engine does exactly what the card shows.
    @discardableResult
    public func perform(_ id: UUID, targets: [Int], as grant: CommandGrant = .once) -> Task<Void, Never>? {
        guard let order = order(id), targets.allSatisfy(order.targets.indices.contains),
              !targets.contains(where: { order.targets[$0].state == .running }), !targets.isEmpty else { return nil }
        var running = order
        for index in targets { running.targets[index].state = .running }
        let edited = ticks.draft(of: order)
        if let edited { running.targets[0].action = .draft(edited) }
        replace(running)
        return Task { [orders = doors.orders, chat = self.id] in
            if let edited { _ = await orders?.revise(id, target: 0, to: .draft(edited), in: chat) }
            // A hand-over makes a new chat. It is kept where this one is, and the store has to know before it makes it.
            if let new = order.continues, let shelf = setup.store as? ChatShelf {
                await hiding?.value
                await shelf.keepBranch(new, of: chat)
            }
            let done = await orders?.perform(id, targets: targets, in: chat, as: grant)
            if grant == .chat { await readAllowances() }
            guard let done else {
                var lost = order
                for index in targets {
                    lost.targets[index].state = .failed(String(localized: "This card is not there any more."))
                }
                return replace(lost)
            }
            // A press of a card of a hand-over answers with rows that still run. The answer that goes with them may
            // have settled them already, and the older copy must not take their place.
            let isOld = done.targets.contains { $0.state == .running }
                && self.order(id)?.targets.contains { $0.state == .running || $0.state == .offered } == false
            if !isOld { replace(done) }
            if isOpen { say(done, targets) }
            // The new chat opens with the cursor in its field.
            if isOpen, let new = done.continues, done.targets.contains(where: { if case .done = $0.state { true } else { false } }) {
                await desk.openContinued(new)
            }
        }
    }

    private func about(of card: UUID) -> CommandAbout? {
        order(card).flatMap { catalog.command($0.command)?.about }
    }

    /// Writes the rule, then does it.
    @discardableResult
    public func allowAlways(_ id: UUID, targets: [Int]) -> Task<Void, Never>? {
        guard let about = about(of: id), about.ceiling == .always else { return nil }
        commandRules.set(.always, of: about)
        return perform(id, targets: targets, as: .always)
    }

    /// Allows the preset of the command, shows the list with it, and does what the card shows for `targets`.
    @discardableResult
    public func allowPreset(_ id: UUID, targets: [Int]) -> Task<Void, Never>? {
        guard let about = about(of: id), let preset = catalog.presets.first(where: { $0.id == about.preset })
        else { return nil }
        commandRules.add(preset)
        showCommands()
        // Several pages at once are asked about every time.
        return perform(id, targets: targets, as: about.ceiling == .always && targets.count < 2 ? .always : .once)
    }

    @discardableResult
    public func refuse(_ id: UUID) -> Task<Void, Never>? {
        guard order(id) != nil else { return nil }
        return Task { [orders = doors.orders, chat = self.id] in
            let refused = await orders?.refuse(id, in: chat)
            guard let refused else { return }
            replace(refused)
            if isOpen { setup.announce(String(localized: "Not done.")) }
        }
    }

    /// A card that hands a part of this chat to another model or an agent. The app gives the receiver. Only a press of
    /// the card sends. False: there is nothing that may go.
    @discardableResult
    public func relay(to receiver: RelayReceiver) async -> Bool {
        guard !isBusy, let card = await doors.orders?.offerRelay(to: receiver, in: id),
              let place = entries.firstIndex(where: { $0.message.id == card.message }) else { return false }
        entries[place].orders.append(card.order)
        noteOffered([card.order])
        return true
    }

    /// The models that this chat can be handed to: those of the list but its own. Empty: there is nothing to offer.
    public var handOverModels: [ChatChoice] {
        guard setup.offersHandOver, doors.orders != nil, desk.choices.count >= 2 else { return [] }
        return desk.choices.filter { $0.id != pick?.choice.id }
    }

    /// The card that hands a part of this chat to another model of the list. Its press makes a new chat, and nothing is
    /// sent before the first question there.
    @discardableResult
    public func handOver(to model: ChatChoice.ID) async -> Bool {
        guard !isBusy, let card = await doors.orders?.offerHandOver(to: model, in: id),
              let place = entries.firstIndex(where: { $0.message.id == card.message }) else {
            attachNote = String(localized: "Nothing of this chat can go to that model.")
            return false
        }
        entries[place].orders.append(card.order)
        noteOffered([card.order])
        return true
    }

    /// "Answer on this Mac" on the card of a handover.
    @discardableResult
    public func answerHere(_ id: UUID) -> Task<Void, Never>? {
        guard order(id) != nil else { return nil }
        return Task { [orders = doors.orders, chat = self.id] in
            guard let card = await orders?.answerHere(id, in: chat) else { return }
            replace(card)
        }
    }

    @discardableResult
    public func undo(_ id: UUID, target: Int) -> Task<Void, Never>? {
        guard order(id) != nil else { return nil }
        return Task { [orders = doors.orders, chat = self.id] in
            let undone = await orders?.undo(id, target: target, in: chat)
            guard let undone else { return }
            replace(undone)
            if isOpen { say(undone, [target]) }
        }
    }

    private func say(_ order: ChatOrder, _ targets: [Int]) {
        let words = targets.filter(order.targets.indices.contains)
            .compactMap { ChatOrderWords.announcement(order.targets[$0], own: setup.actionWords(order.targets[$0].action)) }
        guard let first = words.first else { return }
        let same = words.count { $0 == first }
        setup.announce(same > 1 ? "\(first) (\(same))" : words.count > 1 ? words.joined(separator: ". ") : first)
    }

    private func order(_ id: UUID) -> ChatOrder? {
        live.reply?.orders.first { $0.id == id } ?? entries.lazy.flatMap(\.orders).first { $0.id == id }
    }

    /// Internal, so that a test can put a card into a chat.
    func replace(_ order: ChatOrder) {
        if let index = live.reply?.orders.firstIndex(where: { $0.id == order.id }) { live.reply?.orders[index] = order }
        for entry in entries.indices {
            if let index = entries[entry].orders.firstIndex(where: { $0.id == order.id }) {
                entries[entry].orders[index] = order
            }
        }
    }

    private func noteOffered(_ orders: [ChatOrder]) {
        for order in orders where offeredSince[order.id] == nil { offeredSince[order.id] = setup.clock() }
    }

    // MARK: - Chips and keys

    /// Answers the chat that took it: this one, or a new private one.
    @discardableResult
    public func attach(_ attachment: ChatAttachment, label: String) -> AssistantChat {
        let chat = goPrivate(for: [attachment])
        if !chat.chips.contains(where: { $0.attachment == attachment }) {
            chat.chips.append(ChatChip(attachment, label: label, symbol: "paperclip"))
        }
        return chat
    }

    /// A filter for the next question. A new one of a kind takes the place of the old one.
    public func narrow(to filter: ChatNarrow, label: String) {
        chips.removeAll { chip in
            guard case .narrow(let old) = chip.attachment else { return false }
            return filter.time != nil && old.time != nil || filter.place != nil && old.place != nil
                || filter.group != nil && old.group != nil
        }
        attach(.narrow(filter), label: label)
    }

    public func remove(_ chip: ChatChip) { chips.removeAll { $0.id == chip.id } }

    /// Under the last answer, made from its sources.
    public var nextQuestions: [ReadyQuestion] {
        guard !isBusy, !isOpening, waiting.isEmpty, live.reply == nil, blocker == nil, let last = entries.last,
              last.message.role == .model, last.message.state == .complete else { return [] }
        // The field asks at each key, so they are made once for each answer.
        if let made, made.answer == last.id, made.sources == last.sources { return made.questions }
        let questions = setup.nextQuestions(last.sources)
        made = (last.id, last.sources, questions)
        return questions
    }

    /// Into the field: the person reads it and presses Return.
    public func take(_ next: ReadyQuestion) {
        draft = next.text
        focus()
    }

    // MARK: - Branches

    /// A new chat with the messages up to this answer. A private chat gives a private one.
    public func branch(from answer: UUID) async {
        guard !isBusy, !isOpening, let chats = doors.chats else { return }
        var new = ChatID()
        let name = String(localized: "Branch of \(title)")
        if let shelf = setup.store as? ChatShelf {
            await hiding?.value
            await shelf.keepBranch(new, of: id)
        }
        var isPrivateBranch = false
        do {
            let proposed = new
            new = try await chats.branch(id, upTo: answer, into: proposed, title: name)
            if let shelf = setup.store as? ChatShelf { isPrivateBranch = await shelf.isPrivate(proposed) }
        } catch {
            return setup.announce(String(localized: "The branch could not be made."))
        }
        if isPrivateBranch { desk.privateChats.insert(new) }
        await desk.reloadList()
        guard isOpen, let summary = desk.chats.first(where: { $0.id == new }) else { return }
        await desk.open(summary)
        setup.announce(String(localized: "Branched into a new chat."))
    }

    // MARK: - Saved answers

    /// A private chat keeps nothing, so nothing of it is saved.
    public var canSave: Bool { setup.notes != nil && !isPrivate }

    /// The question that an answer of the open chat answers.
    public func question(of answer: UUID) -> String? {
        guard let index = entries.firstIndex(where: { $0.id == answer }) else { return nil }
        return entries[..<index].last { $0.message.role == .person }?.message.text
    }

    public func save(_ answer: UUID) async {
        guard let notes = setup.notes, canSave, !savedAnswers.contains(answer), let question = question(of: answer),
              let message = entries.first(where: { $0.id == answer })?.message,
              message.role == .model, message.state == .complete, !message.text.isEmpty else { return }
        do {
            try await notes.save(question, message)
            desk.savedAnswers.insert(answer)
            setup.announce(String(localized: "Saved."))
        } catch {
            setup.announce(String(localized: "The answer could not be saved."))
        }
    }

    // MARK: - Remembering

    public var canRemember: Bool { setup.notes != nil && !isPrivate }

    /// Opens the card with the words of an answer. Nothing is stored yet.
    public func startRemember(_ answer: UUID) {
        guard let notes = setup.notes, canRemember, let entry = entries.first(where: { $0.id == answer }), entry.message.role == .model,
              entry.message.state == .complete else { return }
        let text = notes.plain(entry.message.text)
        guard !text.isEmpty else { return }
        let cited = entry.sources.filter(\.isCited)
        let projects = (cited.isEmpty ? entry.sources : cited).compactMap(\.item.group)
        let project = Dictionary(grouping: projects, by: { $0 }).max { $0.value.count < $1.value.count }?.key
        factDraft = ChatFactDraft(answer: answer, text: text, project: project ?? "", used: entry.message.used,
                                  problem: text.count > notes.limit ? String(localized: "Keep it under 1,000 characters.") : nil)
    }

    private static func tooLong(_ most: Int) -> String {
        String(localized: "Keep it under \(most.formatted(.number.locale(Locale(identifier: "en_US")))) characters.")
    }

    /// The press on the card.
    public func keepFact() async {
        guard let notes = setup.notes, canRemember, let draft = factDraft else { return }
        do {
            let leftOut = try await notes.keep(draft)
            if draft.offer != nil { await desk.readProposals() }
            guard factDraft?.answer == draft.answer else { return }
            factDraft = nil
            setup.announce(leftOut ? String(localized: "Remembered. A key, a password or a card number was left out.")
                : String(localized: "Remembered."))
        } catch MemoryProblem.tooLong {
            factDraft?.problem = Self.tooLong(notes.limit)
        } catch MemoryProblem.sourceGone {
            factDraft?.problem = setup.words.sourceGone
        } catch {
            factDraft?.problem = String(localized: "It could not be stored.")
        }
    }

    /// Takes back the fact that a "Remember that" turn stored.
    public func undoRemember(_ answer: UUID) async {
        guard let notes = setup.notes, let fact = extras[answer]?.remembered ?? live.reply?.remembered else { return }
        do {
            try await notes.forget(fact)
        } catch {
            return setup.announce(String(localized: "It could not be forgotten."))
        }
        let note = String(localized: "Forgotten.")
        extras[answer]?.remembered = nil
        extras[answer]?.note = note
        if live.reply?.id == answer {
            live.reply?.remembered = nil
            live.reply?.note = note
        }
        setup.announce(note)
    }

    /// The up arrow in an empty field.
    public func recallQuestion() {
        guard draft.isEmpty else { return }
        draft = live.reply?.question ?? entries.last { $0.message.role == .person }?.message.text ?? ""
    }

    public func focus() { desk.focus() }

    // MARK: - Who answers

    /// The menu of the models opens: now every provider is asked what it has.
    public func modelMenuOpened() async { await refreshChoices(all: true) }

    public func refreshChoices(all: Bool = false) async {
        await doors.models?.refresh(for: id, all: all)
        desk.choices = await doors.models?.choices() ?? []
        await readPick()
    }

    public func readPick() async {
        let pick = await doors.models?.pick(for: id)
        destination = pick?.destination
        self.pick = pick
    }

    /// What a chat shows until it has read who answers it: what the chat before it showed.
    public func takeOver(from left: AssistantChat) {
        destination = left.destination
        pick = left.pick
    }

    public func choose(_ choice: ChatChoice.ID) async {
        await doors.models?.choose(choice, for: id)
        await readPick()
        await refreshChoices()
    }

    /// Nil takes the standard level of the model.
    public func choose(effort: String?) async {
        await doors.models?.choose(effort: effort, for: id)
        await readPick()
    }

    // MARK: - Leaving and coming back

    /// The desk shows another chat. With questions waiting this one goes on by itself.
    public func leave() {
        find.close()
        factDraft = nil
        desk.dictation.cancel()
        desk.voice.stop()
        if waiting.isEmpty {
            stop()
            // Also what a press on a card started, when no answer is written.
            stopCommands()
            turn = nil
            flush?.cancel()
            flush = nil
            isBusy = false
            live.reply = nil
        }
        reading += 1
        checking?.cancel()
        checking = nil
        isChecking = false
        isOpening = false
        outline = []
        chips = []
        attachNote = nil
        (skill, skills) = (nil, [])
    }

    /// The desk shows it again: the messages are read anew, and an answer that still grows stands under them.
    public func reopen(title: String) async {
        self.title = title
        extras = [:]
        entries = []
        allowances = []
        // An answer that was not stored goes when its chat is left.
        if turn == nil { live.reply = nil }
        isOpening = true
        reading += 1
        let mine = reading
        let wasAnswering = turn != nil
        let shape = Task { [weak self, chats = doors.chats, id, patience = setup.patience] in
            async let read = chats?.outline(of: id)
            try? await Task.sleep(for: patience)
            let outline = (try? await read) ?? []
            guard let self, mine == reading, isOpening else { return }
            self.outline = outline
        }
        var stored = await desk.entries(of: id)
        shape.cancel()
        guard mine == reading else { return }
        isOpening = false
        outline = []
        if let turn {
            // The question is stored already, and the answer that grows shows it.
            if stored.last?.message.role == .person { stored.removeLast() }
            show(stored)
            live.reply = turn.reply
        } else if !wasAnswering || entries.isEmpty {
            // Else the answer ended during the read and is shown already.
            show(stored)
        }
        await readAllowances()
        // Another chat can have been written by another provider.
        await refreshChoices()
    }

    /// Shows stored messages. The answers that were not checked in this run are checked while they can be read.
    public func show(_ stored: [ChatEntry]) {
        entries = stored
        noteOffered(stored.flatMap(\.orders))
        checking?.cancel()
        let isNeeded = stored.contains { !$0.isChecked }
        // Setting it draws the messages again, also to the same value.
        if isChecking != isNeeded { isChecking = isNeeded }
        guard isNeeded else { return checking = nil }
        guard let chats = doors.chats else { return checking = nil }
        checking = Task { [weak self, id] in
            for await check in chats.checks(of: id) {
                guard let self, !Task.isCancelled else { return }
                guard let index = entries.firstIndex(where: { $0.id == check.id }) else { continue }
                entries[index].unverified = check.unverified
                entries[index].isChecked = true
            }
            if !Task.isCancelled { self?.isChecking = false }
        }
    }

    /// Returns when the answers are checked. For the tests.
    public func checked() async { await checking?.value }

    /// The source that a number in an answer stands for.
    public static func source(_ number: Int, among sources: [ChatSource]) -> ChatSource? {
        sources.first { $0.number == number }
    }
}
