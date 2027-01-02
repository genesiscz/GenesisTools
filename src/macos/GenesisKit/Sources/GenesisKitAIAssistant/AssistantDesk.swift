// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/AssistantDesk.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  AssistantDesk.swift
//
//  All chats of the app: their list, the choices, the rules of commands, and what all of them share.
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import Combine
import Foundation

@MainActor
public final class AssistantDesk: ObservableObject {
    public var setup: AssistantSetup
    /// The chat that the windows show.
    @Published public private(set) var open: AssistantChat!
    @Published public private(set) var chats: [ChatSummary] = []
    @Published public var search = ""
    @Published public var privateChats: Set<ChatID> = []
    @Published public var choices: [ChatChoice] = []
    @Published public var isWritingOn = true
    /// The question that waits for the name of its shortcut.
    @Published public var namingShortcut: String?
    /// What "@" offers, read when it is typed.
    @Published public private(set) var mentions: [NamedThing] = []
    /// Closes the panel that stands open over the chat: the models, the levels, the commands or the days.
    public var closePanel: (() -> Void)?
    /// Counts up when the field should take the keys.
    @Published public private(set) var focusRequest = 0
    /// Counts up when the list of commands should open.
    @Published public var commandsRequest = 0
    /// What the person allows. A press changes it, here or in the settings.
    @Published public private(set) var rules = CommandRules()
    /// There is a thing that one more starter of an empty chat is about.
    @Published public private(set) var hasStarterSubject = false
    /// The answers that are kept on the page Saved, by their id.
    @Published public var savedAnswers: Set<UUID> = []
    /// What waits for a yes, by the answer that it stands under.
    @Published public private(set) var proposals: [UUID: ChatOffer] = [:]
    /// The deleted chat that Undo can bring back.
    @Published public private(set) var deleted: ChatDeleted?
    public let commandRules: CommandRulesModel
    /// Read Aloud.
    public let voice: ChatVoice
    /// The microphone of the field.
    public let dictation: ChatDictation
    /// The files and the contacts that "@" found.
    public let finder = ChatFinder()
    /// The chats that are in memory, the oldest first. Two who ask for one id get the same object.
    private var held: [AssistantChat] = []
    /// So many chats that nobody looks at and that do nothing stay in memory.
    private static let kept = 8
    private var erasing: Task<Void, Never>?
    private var listening: AnyCancellable?
    private var forwarding: AnyCancellable?

    public init(_ setup: AssistantSetup) {
        var setup = setup
        let commandRules = setup.commandRules ?? CommandRulesModel(CommandRules(), catalog: setup.catalog)
        setup.commandRules = commandRules
        self.setup = setup
        self.commandRules = commandRules
        voice = setup.voice ?? ChatVoice()
        dictation = setup.dictation
        finder.sources = setup.findSources
        open = make(ChatID(), title: String(localized: "New Chat"), isPrivate: false)
        commandRules.$rules.assign(to: &$rules)
        dictation.append = { [weak self] words in
            guard let chat = self?.open else { return }
            chat.draft = [chat.draft, words].filter { !$0.isEmpty }.joined(separator: " ")
        }
        // A change of the rules can end an allowance of a chat.
        listening = commandRules.$rules.dropFirst().sink { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                for chat in self.held where chat === self.open || chat.isBusy { await chat.readAllowances() }
            }
        }
        // What stands here is read by the views of the open chat too.
        forwarding = objectWillChange.sink { [weak self] in self?.open.objectWillChange.send() }
    }

    // MARK: - The chats

    /// The same object for the same id, as long as it is held.
    public func chat(_ id: ChatID) -> AssistantChat {
        held.first { $0.id == id }
            ?? make(id, title: chats.first { $0.id == id }?.title ?? String(localized: "New Chat"),
                    isPrivate: privateChats.contains(id))
    }

    private func make(_ id: ChatID, title: String, isPrivate: Bool) -> AssistantChat {
        let chat = AssistantChat(id: id, desk: self, title: title, isPrivate: isPrivate)
        held.append(chat)
        return chat
    }

    private func forget(_ id: ChatID) { held.removeAll { $0.id == id } }

    /// Whether nothing is lost when the chat is read again from the store.
    private func isIdle(_ chat: AssistantChat) -> Bool {
        chat !== open && !chat.isBusy && chat.waiting.isEmpty && chat.draft.isEmpty
    }

    /// What was typed stays in the field, whichever chat is shown.
    private func show(_ chat: AssistantChat) {
        let left = open!
        guard chat !== left else { return }
        left.leave()
        chat.takeOver(from: left)
        if !left.draft.isEmpty {
            chat.draft = left.draft
            left.draft = ""
        }
        open = chat
        held.removeAll { $0 === chat }
        held.append(chat)
        var spare = held.count(where: isIdle) - Self.kept
        held.removeAll {
            guard spare > 0, isIdle($0) else { return false }
            spare -= 1
            return true
        }
    }

    @discardableResult
    public func newChat(isPrivate: Bool = false) -> AssistantChat {
        let chat = make(ChatID(), title: isPrivate ? String(localized: "Private Chat") : String(localized: "New Chat"),
                        isPrivate: isPrivate)
        if isPrivate { privateChats.insert(chat.id) }
        show(chat)
        if isPrivate, let shelf = setup.store as? ChatShelf {
            chat.hiding = Task { [id = chat.id] in await shelf.keepInMemory(id) }
        }
        focus()
        Task { await chat.readPick() }
        return chat
    }

    /// The chat that a hand-over made: it opens with the cursor in its field.
    public func openContinued(_ id: ChatID) async {
        if let shelf = setup.store as? ChatShelf, await shelf.isPrivate(id) { privateChats.insert(id) }
        await reloadList()
        // A search in the list can hide it.
        var summary = chats.first { $0.id == id }
        if summary == nil { summary = await allChats().first { $0.id == id } }
        guard let summary else { return setup.announce(String(localized: "That chat is not there any more.")) }
        await open(summary)
        focus()
    }

    public func open(_ summary: ChatSummary) async {
        guard summary.id != open.id else { return }
        let chat = chat(summary.id)
        show(chat)
        await chat.reopen(title: summary.title)
    }

    /// A question about another thing, from another view, a frame or another window, begins its own chat. One that is on
    /// the screen, that is busy or that holds words goes on.
    public func makeRoom(isShown: Bool) {
        let chat = open!
        guard !isShown, !chat.isBusy, !chat.isOpening, !chat.entries.isEmpty,
              chat.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, chat.chips.isEmpty else { return }
        newChat()
    }

    /// Returns when no chat is answering any more, also what waited. For the tests.
    public func settled() async {
        for chat in held { await chat.settled() }
    }

    public func focus() { focusRequest += 1 }

    public func loadMentions() async {
        let places = setup.places
        async let projects = places.projects()
        async let apps = places.apps()
        async let calls = places.calls()
        mentions = await setup.mentionRows(projects, apps, calls)
    }

    // MARK: - What a view needs

    /// A view came on screen.
    public func appeared() async {
        isWritingOn = setup.writesAnswers()
        await open.refreshChoices()
        await reloadList()
        await readSaved()
        await readProposals()
        if open.entries.isEmpty { hasStarterSubject = await setup.findsStarterSubject() }
    }

    /// Something outside the chat changed who answers, so the name over the field is read again.
    public func answerRuleChanged() async { await open.readPick() }

    public func readProposals() async {
        guard let waiting = await setup.notes?.offers() else { return }
        let byAnswer = Dictionary(waiting.compactMap { one in one.answer.map { ($0, one) } },
                                  uniquingKeysWith: { first, _ in first })
        // Publishing an unchanged value would draw the messages again.
        if byAnswer != proposals { proposals = byAnswer }
    }

    public func savedTitles() async -> [String] {
        await setup.notes?.savedTitles() ?? []
    }

    /// Also those that the search of the list of chats hides now.
    public func allChats() async -> [ChatSummary] {
        await list(matching: "")
    }

    private func list(matching words: String) async -> [ChatSummary] {
        let page = try? await setup.talker.doors.chats?.chats(matching: words, archived: false, after: nil, limit: 500)
        return page?.chats ?? []
    }

    /// The stored messages of a chat. An engine that stores none gives none.
    public func entries(of chat: ChatID) async -> [ChatEntry] {
        (try? await setup.talker.doors.chats?.entries(of: chat)) ?? []
    }

    public func readSaved() async {
        guard let ids = await setup.notes?.savedAnswers() else { return }
        if ids != savedAnswers { savedAnswers = ids }
    }

    // MARK: - The list

    /// The chat that is open, when the list shows it: what a key in the list may act on.
    public var openChat: ChatSummary? { chats.first { $0.id == open.id } }

    /// A question that waits at the card of a handover ends when its window closes, and nothing leaves.
    public func endHandovers() {
        Task { [talker = setup.talker] in await talker.doors.orders?.endHandovers(in: nil) }
    }

    /// The window of the chat closed. The next one starts with the whole list, and not with the words that were looked for.
    public func listCloses() {
        guard !search.isEmpty else { return }
        search = ""
        Task { await reloadList() }
    }

    public func reloadList() async {
        let words = search
        let found = await list(matching: words)
        guard words == search else { return }
        chats = found
        if let current = found.first(where: { $0.id == open.id }) { open.title = current.title }
    }

    public func rename(_ chat: ChatID, to name: String) async {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        try? await setup.talker.doors.chats?.rename(chat, to: name)
        held.first { $0.id == chat }?.title = name
        await reloadList()
    }

    // MARK: - Deleting

    /// The shelf hides it first, and erases it when the time for Undo is over.
    public func delete(_ chat: ChatID) async {
        let name = chats.first { $0.id == chat }?.title ?? open.title
        let wasOpen = chat == open.id
        held.first { $0.id == chat }?.end()
        if wasOpen { newChat() }
        forget(chat)
        // Only one can be taken back: an earlier one goes now.
        await eraseDeleted()
        if let shelf = setup.store as? ChatShelf {
            await shelf.hide(chat)
            deleted = ChatDeleted(chat: chat, title: name, wasOpen: wasOpen)
            setup.announce(String(localized: "Chat deleted. Undo is offered for ten seconds."))
            erasing = Task { [weak self, undoTime = setup.undoTime] in
                try? await Task.sleep(for: undoTime)
                guard !Task.isCancelled else { return }
                // Else the erase would cancel the task that it runs in, and the store would refuse it.
                self?.erasing = nil
                await self?.eraseDeleted()
            }
        } else {
            try? await setup.talker.doors.chats?.delete([chat])
            privateChats.remove(chat)
        }
        await reloadList()
    }

    public func undoDelete() async {
        guard let taken = deleted, let shelf = setup.store as? ChatShelf else { return }
        forgetDeleted()
        await shelf.bringBack(taken.chat)
        await reloadList()
        // Only when the person has not gone on to something else.
        if taken.wasOpen, open.entries.isEmpty, !open.isBusy, let summary = chats.first(where: { $0.id == taken.chat }) {
            await open(summary)
        }
    }

    public func eraseDeleted() async {
        guard let gone = deleted else { return }
        forgetDeleted()
        // One that cannot be erased now stays hidden and written down, and goes at the next start.
        try? await setup.store.delete(gone.chat)
        privateChats.remove(gone.chat)
    }

    private func forgetDeleted() {
        erasing?.cancel()
        erasing = nil
        deleted = nil
    }

    public func deleteAll() async {
        for chat in held { chat.end() }
        newChat()
        held.removeAll { $0 !== open }
        forgetDeleted()
        try? await setup.store.deleteAllChats()
        privateChats = []
        await reloadList()
    }

    // MARK: - Erasing

    /// Sources were deleted: an answer may hold their text. The store takes those words out of its chats. Chats
    /// that are only in memory cannot be reached that way, so all of those go, also those that no window shows.
    public func historyErased() async {
        guard let shelf = setup.store as? ChatShelf else { return await deleteAll() }
        let shown = open!
        let isGone = await shelf.holds(shown.id)
        if let deleted, await shelf.holds(deleted.chat) { forgetDeleted() }
        // Also a chat that is not saved and goes on by itself: what waits would write it again.
        for chat in held where chat !== open {
            if await shelf.holds(chat.id) {
                chat.end()
                forget(chat.id)
            }
        }
        await shelf.forgetUnsaved()
        privateChats = []
        // Also while an answer is written: the chat is gone, so nothing of it stays on screen.
        if isGone {
            open.end()
            let gone = open.id
            newChat()
            forget(gone)
        }
        await reloadChat()
    }

    /// The store changed a chat: an erase or a mask took words out.
    public func reloadChat() async {
        await reloadList()
        // Those that nobody looks at are read again when they are opened.
        held.removeAll(where: isIdle)
        let chat = open!
        guard !chat.isBusy, !chat.isOpening else { return }
        let stored = await entries(of: chat.id)
        guard open === chat, !chat.isBusy else { return }
        if stored.isEmpty, !chat.entries.isEmpty, !chats.contains(where: { $0.id == chat.id }) {
            chat.end()
            newChat()
            return forget(chat.id)
        }
        chat.show(stored)
    }

    public func export(_ chat: ChatSummary) async -> String {
        ChatWords.export(title: chat.title, entries: await entries(of: chat.id))
    }
}
