// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/ChatEngine.swift at 2027-01-02T03:50:47+01:00 at commit hash 62940618a5a714d52de3606382f97b2ad3c52e70
import GenesisKitAIBorder
import Foundation

/// One turn of a chat, from the question to the stored answer: search, give the model what was found, run its
/// lookups, check what it writes, keep it. Every provider goes through this. What can be asked and read is in the list of
/// plug-ins: the engine knows none of it.
public actor ChatEngine {
    /// What the app gave. The engine holds no other thing of the app.
    public nonisolated let setup: EngineSetup
    let turns = Turns()
    nonisolated var chats: any ChatStoring { setup.store }
    nonisolated var settings: @Sendable () async -> AnswerSettings { setup.settings }
    /// An app without any model still answers by code, so a stand-in says that no model can be asked.
    nonisolated var providers: [any AnswerProvider] {
        setup.providers.isEmpty ? [NoModel(words: setup.words.noModelToAsk)] : setup.providers
    }
    nonisolated var sentences: EngineWords { setup.words }
    /// Nil: this chat only reads.
    public nonisolated var commands: CommandDesk? { setup.commands }
    nonisolated var reading: CommandReading? { setup.reading }
    nonisolated var shelf: @Sendable () -> (any SkillTexts)? { setup.skills }
    nonisolated var remembersNothing: @Sendable (ChatID) async -> Bool { setup.remembersNothing }
    /// What the app knows, one plug-in for each thing. The order is the order of asking.
    lazy var plugins: [AssistantPlugin] = {
        var cards = EngineCards()
        if commands != nil {
            if let reading {
                cards.line = { [weak self] line, turn in
                    guard let self else { return "" }
                    return await reading.typedLine(self, line, turn)
                }
            }
            cards.helper = { [weak self] asked, turn in await self?.typedHelper(asked, in: turn) }
        }
        return setup.plugins(cards)
    }()

    /// The rule of each plug-in as read for the last question. Nil: none was read, and the fixed rule counts.
    private(set) var rules: [PluginID: LeavingRule] = [:]
    /// The presses on cards of a handover that hold in a chat. Only in memory: a restart is a new card.
    var handovers: [ChatID: [Handover]] = [:]
    /// The cards that hand a part of a chat to somebody, until their press.
    var relays: [UUID: Relay] = [:]
    /// What a tool call of the running answer let go, by chat.
    var handedTo: [ChatID: (receiver: Receiver, model: String)] = [:]
    /// The rows of a pressed card whose words did not start on their way yet. Until then no row says "Sent".
    var unsent: [ChatID: [Unsent]] = [:]
    /// The cards of a handover that a question waits at, by their order.
    var waiting: [UUID: Waiting] = [:]
    /// What the person left out while an answer is written, so that it makes no second card in that answer.
    var declined: [UUID: Set<PieceID>] = [:]
    /// The parts that the person left out on a card of this chat. A tool of a model that finds one again makes no card
    /// of it. The search for a question of the person, and what he attaches, may bring it again.
    var leftOut: [ChatID: Set<PieceID>] = [:]
    /// The chats whose running question no person asked. No press counts for them.
    var unattended: Set<ChatID> = []
    /// The cards of helpers that show their rows now, and what was left out of each.
    var helperCards: [UUID: HelperCard] = [:]
    var helperLeft: [UUID: Set<PieceID>] = [:]
    /// The sources whose words each card of a handover shows, so that an erase finds the card.
    var cardRefs: [UUID: (chat: ChatID, refs: Set<SourceRef>)] = [:]
    /// What a person chose for a chat in this run of the app.
    private var picked: [ChatID: AnswerSettings.ChatModel] = [:]
    /// What the providers said about their models, with the settings they were asked with.
    private var listed: [String: Listed] = [:]
    /// Providers that are being asked now, so that two views do not ask twice.
    private var asking: Set<String> = []
    /// The settings of the providers when the models were last asked for.
    private var askedWith: [String: [String: String]] = [:]
    private var languages: [String: Set<String>] = [:]
    /// The highest source number of a chat in this run. The store knows the ones of earlier runs.
    private var highest: [ChatID: Int] = [:]
    /// What was attached to the last question of a chat, to ask it again.
    var attached: [ChatID: [ChatAttachment]] = [:]
    /// What the card of a helper shows as the text that goes. Only a press after it sends it.
    var prepared: [UUID: Prepared] = [:]
    /// The last helper that answered and is not paid per call.
    var lastHelper: ChatChoice.ID?
    /// The skill of the last question of a chat, to ask it again.
    private var attachedSkill: [ChatID: ChatSkill.ID] = [:]
    /// The marks of answers that were written in this run.
    private var marks: [UUID: [Range<Int>]] = [:]
    /// How the answers of this run came about, and the texts behind their sources.
    private var made: [UUID: Made] = [:]
    /// What the answers of this run offer or did, by chat and answer.
    public internal(set) var kept: [ChatID: [UUID: [ChatOrder]]] = [:]
    /// Which requests of the person's sentence a model's calls have used, by answer.
    var matched: [UUID: Set<Int>] = [:]
    /// The newest one of a chat, for "the second one".
    public internal(set) var lastOrder: [ChatID: ChatOrder] = [:]
    /// The files that were given to a chat while this engine runs, as sources of the kind "file".
    var given: [ChatID: Set<SourceRef>] = [:]
    /// Commands that a card allowed for a chat.
    var granted: [ChatID: [String: ChatAllowance]] = [:]

    /// The cards of an answer, its steps and what it looked up go with its words when one of its sources was erased.
    func dropErased(_ messages: [ChatMessage], in chat: ChatID) {
        for message in messages where message.state == .removed {
            if let orders = kept[chat]?.removeValue(forKey: message.id), orders.contains(where: { $0.id == lastOrder[chat]?.id }) {
                lastOrder[chat] = nil
            }
            made[message.id] = nil
            marks[message.id] = nil
            matched[message.id] = nil
        }
        // What was looked up can name what the erased answer said.
        if messages.last(where: { $0.role == .model })?.state == .removed { reading?.forget(chat) }
    }

    private struct Made {
        var work: ChatWork
        var sources: [Int: ChatSource]
        var leftOut: [String]
        var skill: String?
        var sourcesStartClosed = false
        var staysHere: Bool
        /// It stays here only because of things that a press can hand over, so a later card can show it as one row.
        var asks = false
    }

    /// Whether the words of an answer may go to no other model, although its sources may. What an answer of an earlier
    /// run was made from is not known any more, so one that was written on this Mac stays here, and so does one that is
    /// marked: code writes an answer from the calendar or the copies also while a model outside this Mac is chosen.
    func staysHere(_ message: ChatMessage) -> Bool {
        if let made = made[message.id] { return made.staysHere }
        if message.staysHere { return true }
        guard let provider = providers.first(where: { $0.about.id == message.providerID }) else { return true }
        return provider.about.place == .thisMac
    }

    public init(_ setup: EngineSetup) {
        self.setup = setup
    }

    /// Stores the question, then gives the answer as it grows. The last value is complete, stopped or failed. A
    /// chat that does not exist yet is made, with its title from this question.
    public nonisolated func send(_ question: String, in chat: ChatID, with attachments: [ChatAttachment] = [],
                                 skill: ChatSkill.ID? = nil, model: ChatChoice.ID? = nil,
                                 writes: Bool = true, byItself: Bool = false) -> AsyncStream<ChatReply> {
        stream(chat) { yield in
            await self.ask(question.trimmingCharacters(in: .whitespacesAndNewlines), chat, attachments, skill,
                           model, writes, byItself, yield)
        }
    }

    /// The last question once more. Its old answer goes when the new one is stored. A model named here answers this
    /// time only, and the chat keeps the model it had.
    public nonisolated func askAgain(in chat: ChatID, with model: ChatChoice.ID? = nil,
                                     attachments: [ChatAttachment] = [], skill: ChatSkill.ID? = nil,
                                     writes: Bool = true, byItself: Bool = false) -> AsyncStream<ChatReply> {
        stream(chat) { yield in await self.again(chat, model, attachments, skill, writes, byItself, yield) }
    }

    private nonisolated func stream(_ chat: ChatID,
                                    _ work: @escaping @Sendable (@escaping @Sendable (ChatReply) -> Void) async -> Void)
        -> AsyncStream<ChatReply> {
        AsyncStream { continuation in
            let task = turns.start(chat) {
                await work { continuation.yield($0) }
                continuation.finish()
            }
            continuation.onTermination = { end in
                if case .cancelled = end { task.cancel() }
            }
        }
    }

    /// The answer keeps its text and is stored as stopped.
    public nonisolated func stop(_ chat: ChatID) { turns.stop(chat) }

    // MARK: - Branches

    /// Copies the messages up to this one into a new chat. The copies keep their sources, so that a deletion reaches
    /// both, and what an answer of this run may tell no other model stays so for its copy.
    @discardableResult
    public func branch(_ chat: ChatID, upTo last: UUID, into new: ChatID, title: String) async throws -> ChatID {
        let messages = try await chats.messages(of: chat)
        guard let end = messages.firstIndex(where: { $0.id == last }) else { throw ChatStoreError.gone(chat) }
        try await chats.create(new, title: title, at: setup.now())
        for message in messages[...end] {
            let copy = ChatMessage(role: message.role, text: message.text, created: message.created,
                                   state: message.state, providerID: message.providerID, modelName: message.modelName,
                                   usage: message.usage, used: message.used)
            made[copy.id] = made[message.id]
            marks[copy.id] = marks[message.id]
            try await chats.append(copy, to: new)
        }
        highest[new] = highest[chat]
        picked[new] = picked[chat]
        // These are of the last question of the chat only.
        if !messages[(end + 1)...].contains(where: { $0.role == .person }) {
            attached[new] = attached[chat]
            attachedSkill[new] = attachedSkill[chat]
            reading?.branched(chat, new)
        }
        return new
    }

    // MARK: - Reading a chat

    /// The shape of a chat, from one read of the store.
    public func outline(of chat: ChatID) async throws -> [ChatOutline] {
        var earlier = Set<Int>()
        return try await chats.messages(of: chat).map { message in
            let used = Self.own(message.used, &earlier, read: Set((self.made[message.id]?.sources ?? [:]).keys))
            return ChatOutline(id: message.id, question: message.role == .person ? message.text : nil,
                               characters: message.failureReason == nil ? message.text.count : 0,
                               sources: used.count, cited: used.count { $0.isCited })
        }
    }

    /// The sources that an answer shows: what it cites, and what was read for it. A model gets the sources of earlier
    /// answers too, and an answer goes when one of them is deleted, but under a "thanks" they say nothing.
    private static func own(_ used: [UsedSource], _ earlier: inout Set<Int>, read: Set<Int>) -> [UsedSource] {
        defer { earlier.formUnion(used.map(\.number)) }
        return used.filter { $0.isCited || read.contains($0.number) || !earlier.contains($0.number) }
    }

    /// What may be told of these to this receiver, asked from the plug-in that owns each kind. What is missing is gone or hidden.
    func items(_ refs: Set<SourceRef>, whole: Bool = false, for receiver: Receiver,
               leftOut: @escaping @Sendable (String) -> Void = { _ in }) async throws -> [SourceRef: SourceItem] {
        try await look(refs, whole: whole, for: receiver, leftOut: leftOut).items
    }

    /// The same, and the sources whose owner cannot look now. They count as not allowed wherever something goes to a model.
    private func look(_ refs: Set<SourceRef>, whole: Bool = false, for receiver: Receiver, isForScreen: Bool = false,
                      leftOut: @escaping @Sendable (String) -> Void = { _ in })
        async throws -> (items: [SourceRef: SourceItem], silent: Set<SourceRef>) {
        var items: [SourceRef: SourceItem] = [:]
        // A kind without an owner: nobody can look, which is not the same as erased.
        var silent = refs.filter { !hasOwner($0.kind) }
        for owner in owners {
            let some = refs.filter { owner.kinds.contains($0.kind) }
            guard !some.isEmpty else { continue }
            do {
                items.merge(try await owner.items(some, whole: whole, for: receiver, leftOut: leftOut)) { $1 }
            } catch {
                // On the screen an owner that throws is one that cannot look. Only a stop and an erase end the read.
                let ends = if isForScreen {
                    error is CancellationError || [.erasing, .changed].contains(Self.refusal(of: error))
                } else {
                    endsAll(error)
                }
                if ends { throw error }
                silent.formUnion(some)
            }
        }
        return (items, silent)
    }

    private var owners: [any SourceGiving] { plugins.flatMap(\.sources).filter { !$0.kinds.isEmpty } }

    /// With one owner nothing is left to go on with. A stop, and an erase that runs now, end it for all of them.
    private func endsAll(_ error: any Error) -> Bool {
        if error is CancellationError || owners.count < 2 { return true }
        if Self.refusal(of: error) == .erasing { return true }
        return false
    }

    /// A kind without one is a kind that nobody can look up. A given file is the kit's own: see `given`.
    func hasOwner(_ kind: SourceKind) -> Bool { owners.contains { $0.kinds.contains(kind) } }

    /// Still there, and it may still be shown. While nobody can say, it is not.
    func mayStillShow(_ refs: Set<SourceRef>) async -> Bool {
        do {
            try await stillThere(refs)
            return try await items(refs, for: .thisMac).count == refs.count
        } catch {
            return false
        }
    }

    /// What the words of a command mean, asked of every owner of sources in the order of the list. Each gives its best one
    /// first, and that place is its rank. At the same rank the order of the list decides.
    public func candidates(_ words: String, narrow: ChatNarrow, in turn: any ChatTurn) async throws -> [SourceItem] {
        Self.ranked(try await candidateLists(words, narrow: narrow, in: turn))
    }

    /// One list for each owner that was asked, in the order of the list.
    func candidateLists(_ words: String, narrow: ChatNarrow, in turn: any ChatTurn) async throws -> [[SourceItem]] {
        var lists: [[SourceItem]] = []
        for owner in owners where narrow.kind.map(owner.kinds.contains) ?? true {
            do {
                let found = try await owner.candidates(words, narrow: narrow, in: turn)
                lists.append(found.filter { narrow.kind == nil || $0.ref.kind == narrow.kind })
            } catch {
                if endsAll(error) { throw error }
            }
        }
        return lists
    }

    static func ranked(_ lists: [[SourceItem]]) -> [SourceItem] {
        var seen: Set<SourceRef> = []
        let ranks = 0..<(lists.map(\.count).max() ?? 0)
        return ranks.flatMap { rank in lists.compactMap { rank < $0.count ? $0[rank] : nil } }
            .filter { seen.insert($0.ref).inserted }
    }

    var hasSeveralOwners: Bool { owners.count > 1 }

    /// A source of a plug-in that stays here keeps its words here, also when another plug-in read it, such as from an
    /// index of all kinds.
    func keptHere(_ items: [SourceItem]) -> Bool {
        let kinds = plugins.filter { !isOpen(leaving(of: $0)) }.reduce(into: Set<SourceKind>()) { $0.formUnion($1.kinds) }
        return items.contains { $0.staysHere || kinds.contains($0.ref.kind) }
    }

    /// A store takes out by itself only what lives in it. For every other kind the owner is asked when a chat opens.
    func takeErased(_ messages: [ChatMessage], in chat: ChatID) async throws -> [ChatMessage] {
        let stored = chats.ownedKinds
        let answers = messages.filter { $0.role == .model && $0.state != .removed }
        let gone = await erased(among: Set(answers.flatMap(\.used).map(\.source).filter { !stored.contains($0.kind) }))
        guard !gone.isEmpty else { return messages }
        try await chats.sourcesErased(gone)
        dropHandovers(of: gone)
        return try await chats.messages(of: chat)
    }

    /// Only what an owner says was erased. Nobody can look for a kind without an owner, for one with two (each would say
    /// of the sources of the other that they are gone), or when the owner throws: those answers keep their words.
    private func erased(among refs: Set<SourceRef>) async -> Set<SourceRef> {
        let owners = owners
        var gone: Set<SourceRef> = []
        for (kind, some) in Dictionary(grouping: refs, by: \.kind) {
            let of = owners.filter { $0.kinds.contains(kind) }
            guard of.count == 1, let left = try? await of[0].existing(Set(some)) else { continue }
            gone.formUnion(Set(some).subtracting(left))
        }
        return gone
    }

    /// Those that were erased, for the erase alone. An owner that cannot look does not hide the erase of another, and its own
    /// sources stay as they are. A kind without an owner is gone.
    func gone(among refs: Set<SourceRef>) async throws -> Set<SourceRef> {
        let owners = owners
        var gone = refs.filter { ref in !owners.contains { $0.kinds.contains(ref.kind) } }
        for owner in owners {
            let some = refs.filter { owner.kinds.contains($0.kind) }
            do { gone.formUnion(some.subtracting(try await owner.existing(some))) } catch {
                if endsAll(error) { throw error }
            }
        }
        return gone
    }

    /// A source that was erased meanwhile ends the answer.
    func stillThere(_ refs: Set<SourceRef>) async throws {
        if try await !gone(among: refs).isEmpty { throw ReleaseRefusal.changed }
    }

    /// The stored messages of a chat, with their sources, as they may be shown now. No sentence is checked here, because
    /// that reads the whole text of every source: `checks` says later what the sources do not carry.
    public func entries(of chat: ChatID) async throws -> [ChatEntry] {
        let messages = try await takeErased(try await chats.messages(of: chat), in: chat)
        dropErased(messages, in: chat)
        let looked = try await look(Set(messages.flatMap(\.used).map(\.source)), for: .thisMac, isForScreen: true)
        // Nobody said that these are gone, so the answer stays as it is. Its time comes from the answer.
        let shown = looked.items.merging(looked.silent.map { ($0, SourceItem(ref: $0, time: .distantPast)) }) { $1 }
        var entries: [ChatEntry] = []
        var earlier = Set<Int>()
        for var message in messages {
            // After a restart nobody knows what was read again, and a source stands under the first answer only.
            let own = Self.own(message.used, &earlier, read: Set((made[message.id]?.sources ?? [:]).keys))
            guard message.role == .model else {
                entries.append(ChatEntry(message: message))
                continue
            }
            let why = message.failureReason
            if why != nil { message.text = "" }
            if message.state == .removed {
                message.text = sentences.answerRemoved
                message.used = []
            } else if !message.used.allSatisfy({ shown[$0.source] != nil }) {
                message.text = sentences.answerHidden
                message.used = []
                entries.append(ChatEntry(message: message))
                continue
            }
            let made = message.state == .removed ? nil : made[message.id]
            let sources = Self.sources(message.state == .removed ? [] : own, shown).map { source in
                var source = source
                source.item.text = made?.sources[source.number]?.item.text ?? ""
                return source
            }
            let marked = marks[message.id] ?? message.marked
            let isChecked = message.state == .removed || message.text.isEmpty || marked != nil
            var entry = ChatEntry(message: message, sources: sources, unverified: message.state == .removed ? [] : marked ?? [],
                                  work: made?.work, isChecked: isChecked)
            entry.note = why
            if message.state != .removed {
                entry.orders = kept[chat]?[message.id] ?? []
                entry.leftOut = made?.leftOut ?? []
                entry.skill = made?.skill
                entry.sourcesStartClosed = made?.sourcesStartClosed ?? false
            }
            entries.append(entry)
        }
        return entries
    }

    private static func sources(_ used: [UsedSource], _ shown: [SourceRef: SourceItem]) -> [ChatSource] {
        used.compactMap { used in
            shown[used.source].map { item in
                var item = item
                item.time = used.time
                return ChatSource(number: used.number, item: item, isCited: used.isCited)
            }
        }.sorted { $0.number < $1.number }
    }

    /// The answers whose check was not stored are checked against their sources, the newest first, beside everything else.
    public nonisolated func checks(of chat: ChatID) -> AsyncStream<ChatCheck> {
        AsyncStream { continuation in
            let task = Task(priority: .utility) {
                await check(chat) { continuation.yield($0) }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// A card of this answer was made with something that stays on this Mac, so the answer stays here too.
    func keepHere(_ answer: UUID) { made[answer]?.staysHere = true }

    private func check(_ chat: ChatID, _ say: @Sendable (ChatCheck) -> Void) async {
        guard let messages = try? await chats.messages(of: chat) else { return }
        let calendar = setup.calendar
        for (index, message) in messages.enumerated().reversed() {
            guard message.role == .model, message.state != .removed, !message.text.isEmpty, message.failureReason == nil,
                  marks[message.id] == nil,
                  message.marked == nil else { continue }
            let question = messages[..<index].last { $0.role == .person }?.text ?? ""
            var found: [Int: SourceItem] = [:]
            for used in message.used.prefix(24) {
                guard !Task.isCancelled else { return }
                let whole = try? await items([used.source], whole: true, for: .thisMac)
                if let item = whole?[used.source] { found[used.number] = item }
            }
            let sources = found
            // Not on this actor: a question that is asked meanwhile must not wait.
            let work = Task.detached(priority: .utility) {
                Citations.unverified(message.text, sources: sources, totals: [], question: question, calendar: calendar)
            }
            let marked = await withTaskCancellationHandler { await work.value } onCancel: { work.cancel() }
            guard !Task.isCancelled else { return }
            marks[message.id] = marked
            say(ChatCheck(id: message.id, unverified: marked))
        }
    }

    // MARK: - Models

    /// Who would get the text of the next question of this chat.
    public func destination(for chat: ChatID) async -> ChatDestination {
        let messages = (try? await chats.messages(of: chat)) ?? []
        let choice = await choice(for: chat, messages)
        var destination = self.destination(choice.provider, values: choice.values)
        if destination.problem == nil {
            destination.problem = choices().first { $0.id == choice.id }?.destination.problem
        }
        return destination
    }

    /// The models that can be chosen. What is known now: no server is asked while a view draws.
    public func choices() -> [ChatChoice] {
        chatProviders.flatMap(entries)
    }

    /// Asks for the models of the provider of this chat, or of every provider when the menu of the models is open.
    /// A provider with a key gets it with the question, so no other one is asked before. A list that is younger
    /// than ten minutes is used again. Call it when a chat opens or its provider changes, then `choices` again.
    public func refreshChoices(for chat: ChatID, all: Bool = false) async {
        let messages = (try? await chats.messages(of: chat)) ?? []
        let chosen = await choice(for: chat, messages).provider.about.id
        let settings = await settings()
        for provider in chatProviders where all || provider.about.id == chosen {
            let id = provider.about.id
            let values = settings.providers[id] ?? [:]
            if let old = listed[id], old.values == values, let at = old.listedAt, setup.uptime() - at < Self.listKept { continue }
            guard asking.insert(id).inserted else { continue }
            defer { asking.remove(id) }
            var new = Listed(values: values)
            do {
                let traits = try await provider.filled(with: values).traits()
                new.problem = traits.problem
                new.models = traits.models
                new.standard = traits.model
                // A provider without a list, and one that has no access yet, is asked again next time.
                if !traits.models.isEmpty, !traits.isStandIn { new.listedAt = setup.uptime() }
                languages[id] = traits.languages
            } catch {
                new.problem = error.words
            }
            listed[id] = new
        }
        askedWith = settings.providers
    }

    static let listKept: TimeInterval = 600

    private func entries(_ provider: any AnswerProvider) -> [ChatChoice] {
        let about = provider.about
        // What was said about other settings is not shown.
        let said = listed[about.id].flatMap { $0.values == askedWith[about.id] ?? [:] ? $0 : nil }
        var destination = destination(provider, values: said?.values ?? askedWith[about.id] ?? [:])
        // With a list of models the problem is that of the one that the settings name, not of the others.
        if said?.models.isEmpty ?? true { destination.problem = destination.problem ?? said?.problem }
        guard let models = said?.models, !models.isEmpty else {
            return [ChatChoice(id: ChatChoice.ID(provider: about.id), name: about.name, destination: destination)]
        }
        return models.map { model in
            var one = destination
            if model.leavesThisMac, case .program = one.place { one.place = .internet(about.name) }
            return ChatChoice(id: ChatChoice.ID(provider: about.id, model: model.id),
                              name: "\(about.name): \(model.name)", destination: one, provider: about.name,
                              model: model.name, efforts: model.efforts, standardEffort: model.standardEffort,
                              contextTokens: model.contextTokens)
        }
    }

    /// The level of thinking stays when the new model has it too.
    public func choose(_ choice: ChatChoice.ID, for chat: ChatID) async {
        let effort = await pick(for: chat).effort
        let has = choices().first { $0.id == choice }?.efforts ?? []
        keep(AnswerSettings.ChatModel(provider: choice.provider, model: choice.model,
                                      effort: effort.flatMap { has.contains($0) ? $0 : nil }), for: chat)
    }

    public func choose(effort: String?, for chat: ChatID) async {
        let id = await pick(for: chat).choice.id
        keep(AnswerSettings.ChatModel(provider: id.provider, model: id.model, effort: effort), for: chat)
    }

    private func keep(_ model: AnswerSettings.ChatModel, for chat: ChatID) {
        picked[chat] = model
        setup.remember(model)
    }

    /// What answers the next question of this chat.
    public func pick(for chat: ChatID) async -> ChatPick {
        let choice = await choice(for: chat, (try? await chats.messages(of: chat)) ?? [])
        let offered = entries(choice.provider)
        let chosen = choice.values[Self.modelField(of: choice.provider) ?? ""].flatMap { $0.isEmpty ? nil : $0 }
        let wanted = chosen ?? listed[choice.id.provider]?.standard
        let found = offered.first { $0.id.model != nil && $0.id.model == wanted }
            ?? offered.first { $0.id == choice.id } ?? (offered.count == 1 ? offered[0] : nil)
            ?? ChatChoice(id: ChatChoice.ID(provider: choice.id.provider, model: wanted), name: choice.provider.about.name,
                          destination: destination(choice.provider, values: choice.values), model: wanted)
        let effort = choice.values[ProviderField.effort]
        return ChatPick(choice: found, effort: effort.flatMap { found.efforts.contains($0) ? $0 : nil },
                        destination: await destination(for: chat))
    }

    static func modelField(of provider: any AnswerProvider) -> String? {
        provider.about.fields.first { if case .model = $0.kind { true } else { false } }?.id
    }

    private var chatProviders: [any AnswerProvider] {
        providers.filter { $0 is any ChatProvider && $0.isOffered() }
    }

    /// The model that would answer the next question, when it can be asked.
    func modelOfNextQuestion(of chat: ChatID) async -> Model? {
        let messages = (try? await chats.messages(of: chat)) ?? []
        return try? await model(await choice(for: chat, messages)).get()
    }

    struct Choice {
        var id: ChatChoice.ID
        var provider: any AnswerProvider
        var values: [String: String]
    }

    /// What was picked, else what wrote the chat so far, else the setting.
    func choice(for chat: ChatID, _ messages: [ChatMessage], once: ChatChoice.ID? = nil) async -> Choice {
        let settings = await settings()
        if await setup.onlyThisMac(), let here = chatProviders.first(where: { $0.about.place == .thisMac }) {
            return Choice(id: ChatChoice.ID(provider: here.about.id, model: nil), provider: here,
                          values: settings.providers[here.about.id] ?? [:])
        }
        let start = settings.chat ?? AnswerSettings.ChatModel(provider: settings.provider)
        // A model outside this Mac is followed only while the settings still name it, so that choosing another
        // one there takes it back.
        let last = messages.last { $0.providerID != nil }.flatMap { message in
            providers.contains {
                $0.about.id == message.chosenProvider
                    && ($0.about.place == .thisMac || $0.about.id == start.provider)
            } ? message : nil
        }
        let wanted = once.map { AnswerSettings.ChatModel(provider: $0.provider, model: $0.model) }
            ?? picked[chat]
            ?? last.flatMap { last in
                last.chosenProvider.map { $0 == start.provider ? start : AnswerSettings.ChatModel(provider: $0) }
            }
            ?? start
        let chatting = chatProviders
        let provider = chatting.first { $0.about.id == wanted.provider }
            ?? providers.first { $0.about.id == wanted.provider }
            ?? chatting.first ?? providers[0]
        var values = settings.providers[provider.about.id] ?? [:]
        // The model that the settings name stands unless the person picked another in a chat.
        var model: String?
        if wanted.provider == provider.about.id {
            model = wanted.model
            if let model, let field = Self.modelField(of: provider) { values[field] = model }
            values[ProviderField.effort] = wanted.effort ?? values[ProviderField.effort]
        }
        return Choice(id: ChatChoice.ID(provider: provider.about.id, model: model), provider: provider, values: values)
    }

    private nonisolated func destination(_ provider: any AnswerProvider, values: [String: String])
        -> ChatDestination {
        let about = provider.about
        do {
            let place: ChatDestination.Place
            let receiver = try setup.known(provider.filled(with: values).recipient())
            switch receiver {
            case .program:
                if case .internet = about.place { place = .internet(about.name) }
                else { place = .program(setup.programName(receiver) ?? about.name) }
            case .service(let address):
                place = .internet(address.name)
            default:
                place = .thisMac
            }
            return ChatDestination(place: place, model: about.name)
        } catch {
            let place: ChatDestination.Place = switch about.place {
            case .thisMac: .thisMac
            case .programOnThisMac: .program(about.name)
            case .internet: .internet(about.name)
            }
            return ChatDestination(place: place, model: about.name, problem: error.words)
        }
    }

    // MARK: - A hand-over to another model

    /// The model of the list as it would be asked, with the id that a press names. Nil: it cannot be asked. No word of the
    /// chat goes anywhere here.
    func handOverModel(_ id: ChatChoice.ID, in chat: ChatID)
        async -> (about: ProviderAbout, modelName: String?, id: String, recipient: Receiver)? {
        let listed = choices().first { $0.id == id }
        guard listed != nil else { return nil }
        let messages = (try? await chats.messages(of: chat)) ?? []
        let chosen = await choice(for: chat, messages, once: id)
        // A Focus can keep every chat on this Mac. Then another model than the asked one would answer.
        guard chosen.id.provider == id.provider, let model = try? await model(chosen).get() else { return nil }
        return (model.about, listed?.model ?? model.traits.model, model.id, model.recipient)
    }

    /// The copy of an answer stays here, or asks, as the answer does.
    func keepMarks(of answer: UUID, for copy: ChatMessage) {
        made[copy.id] = made[answer]
        if copy.marked != nil { marks[copy.id] = marks[answer] }
    }

    /// The new chat of a hand-over answers with the picked model, and keeps the numbers of its sources and its given files.
    func pickContinued(_ id: ChatChoice.ID, from chat: ChatID, for new: ChatID, files refs: Set<SourceRef>) {
        picked[new] = AnswerSettings.ChatModel(provider: id.provider, model: id.model)
        highest[new] = highest[chat]
        given[new] = given[chat]?.intersection(refs)
    }

    /// The kinds of the sources that are set to stay on this Mac.
    var stayingKinds: Set<SourceKind> {
        plugins.filter { leaving(of: $0) == .staysHere }.reduce(into: []) { $0.formUnion($1.sources.flatMap(\.kinds)) }
    }

    // MARK: - One turn

    private struct Listed {
        var values: [String: String]
        var models: [ModelChoice] = []
        /// What answers when no model is chosen.
        var standard: String?
        var problem: String?
        /// Nil when no list came.
        var listedAt: TimeInterval?
    }

    public struct Asking: Sendable {
        public let chat: ChatID
        public internal(set) var question: String
        public let attachments: [ChatAttachment]
        var skill: ChatSkill.ID? = nil
        /// Answers this time only. Nil: the model of the chat.
        var model: ChatChoice.ID? = nil
        /// False: this question starts no model that writes, as with the switch for written answers off.
        var writes = true
        /// True: no person asked now, as `ChatAsk.byItself` says.
        var byItself = false
        /// The messages that stand before the question.
        public let before: [ChatMessage]
        let all: [ChatMessage]
        /// The answers that the new one replaces.
        let old: [ChatMessage]
    }

    private func ask(_ question: String, _ chat: ChatID, _ attachments: [ChatAttachment], _ skill: ChatSkill.ID?,
                     _ model: ChatChoice.ID?, _ writes: Bool, _ byItself: Bool,
                     _ yield: @escaping @Sendable (ChatReply) -> Void) async {
        guard !question.isEmpty else { return }
        do {
            var messages = try await chats.messages(of: chat)
            dropErased(messages, in: chat)
            if messages.isEmpty, try await !exists(chat) {
                try await chats.create(chat, title: Self.title(question), at: setup.now())
            }
            if model != nil { await holdModel(of: chat, messages) }
            let asked = ChatMessage(role: .person, text: question, created: setup.now())
            try await chats.append(asked, to: chat)
            attached[chat] = attachments
            attachedSkill[chat] = skill
            let before = messages
            messages.append(asked)
            await turn(Asking(chat: chat, question: question, attachments: attachments, skill: skill, model: model,
                              writes: writes, byItself: byItself, before: before, all: messages, old: []), yield)
        } catch {
            await storeFailed(question, chat, yield)
        }
    }

    private func again(_ chat: ChatID, _ model: ChatChoice.ID?, _ given: [ChatAttachment], _ skill: ChatSkill.ID?,
                       _ writes: Bool, _ byItself: Bool, _ yield: @escaping @Sendable (ChatReply) -> Void) async {
        do {
            let messages = try await chats.messages(of: chat)
            dropErased(messages, in: chat)
            guard let index = messages.lastIndex(where: { $0.role == .person }) else { return }
            if model != nil { await holdModel(of: chat, messages) }
            let old = Array(messages[(index + 1)...])
            // What was attached is kept only while the app runs. Later the sources of the old answer stand for it.
            let ids = old.flatMap(\.used).filter(\.isCited).map(\.source)
            let attachments = given.isEmpty ? attached[chat] ?? (ids.isEmpty ? [] : [.sources(ids)]) : given
            await turn(Asking(chat: chat, question: messages[index].text, attachments: attachments,
                              skill: skill ?? attachedSkill[chat], model: model, writes: writes, byItself: byItself,
                              before: Array(messages[..<index]), all: messages, old: old), yield)
        } catch {
            await storeFailed("", chat, yield)
        }
    }

    /// A chat follows what wrote it last. Holding its model here keeps the other one for one answer only.
    private func holdModel(of chat: ChatID, _ messages: [ChatMessage]) async {
        guard picked[chat] == nil else { return }
        let now = await choice(for: chat, messages)
        picked[chat] = AnswerSettings.ChatModel(provider: now.id.provider, model: now.id.model,
                                                effort: now.values[ProviderField.effort])
    }
    /// The chat cannot be read or written, for example because it was deleted.
    private func storeFailed(_ question: String, _ chat: ChatID, _ yield: @Sendable (ChatReply) -> Void) async {
        var reply = ChatReply(id: UUID(), question: question, destination: await destination(for: chat))
        reply.state = .failed
        reply.note = sentences.chatNotSaved
        yield(reply)
    }

    private func exists(_ chat: ChatID) async throws -> Bool {
        try await chats.chats(matching: "", updatedBefore: nil, limit: 10_000).contains { $0.id == chat }
    }

    /// The title of a chat is its first question, cut at a word.
    public static func title(_ question: String) -> String {
        let flat = question.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard flat.count > 60 else { return flat }
        let start = flat.prefix(61)
        let cut = start.lastIndex(of: " ").map { start[..<$0] } ?? flat.prefix(60)
        return cut + "…"
    }

    /// What a turn found out about its model before it read anything.
    public struct Model: Sendable {
        let provider: any AnswerProvider
        public let about: ProviderAbout
        let recipient: Receiver
        let traits: ModelTraits
        let choice: Choice
        /// The id of the chosen model, which a press names.
        var id: String { ChatEngine.modelID(choice.id, traits.model) }
    }

    /// What one turn made, for the store.
    struct Result {
        var state = ChatMessage.State.complete
        var usage: ChatUsage?
        var model: String?
        /// The turn that gave what stands in the answer. Nil: nothing was read for it.
        var turn: EngineTurn?
        var history: [UsedSource] = []
        /// The part of the instructions with the notes of the person, and the sources behind them.
        var notes = ""
        var noted: [UsedSource] = []
        /// The plug-ins that gave them.
        var noteGivers: Set<PluginID> = []
        /// The sources of the history, as the receiver may be told of them.
        var told: [SourceRef: SourceItem] = [:]
        /// Every turn of this question. What a part held for one goes when the answer is stored.
        var opened: [UUID] = []

        var sources: [Int: SourceItem] { turn?.items ?? [:] }
        /// What stands behind the earlier answers and the notes of the request.
        var behind: Set<SourceRef> { Set((history + noted).map(\.source)) }
        /// Nothing in it comes from a model that read sources, so there is nothing to mark.
        var isUnchecked = false
        /// How much of the text a model wrote. What code put behind it is not checked.
        var checked = Int.max
        /// Who got something that a card let go, with the id of the model.
        var handedTo: (receiver: Receiver, model: String)?
    }

    private func turn(_ asking: Asking, _ yield: @escaping @Sendable (ChatReply) -> Void) async {
        given[asking.chat, default: []].formUnion(Self.files(of: asking.attachments).map { SourceRef(.givenFile, $0.url.path) })
        if asking.byItself { unattended.insert(asking.chat) }
        let choice = await choice(for: asking.chat, asking.all, once: asking.model)
        let board = Board(ChatReply(id: UUID(), question: asking.question,
                                    destination: destination(choice.provider, values: choice.values),
                                    work: ChatWork(model: choice.id.model ?? choice.provider.about.name,
                                                   effort: choice.values[ProviderField.effort], began: Date())),
                          words: sentences, yield: yield)
        board.change { _ in }
        var result = Result()
        let before = (try? await chats.highestNumber(of: asking.chat)) ?? 0
        let book = ChatNumbers(SourceBook(asking.all.flatMap(\.used), atLeast: max(before, highest[asking.chat] ?? 0)))
        do {
            defer { declined[board.reply.id] = nil }
            do {
                try await run(asking, choice, board, book, &result)
            } catch is AnswerOnThisMac {
                notCarried(in: asking.chat, board: board, why: String(localized: "You chose the model of this Mac."))
                // A step of the first try that still runs waited for the card. Nothing of it failed.
                board.change { reply in
                    for place in reply.work.steps.indices where reply.work.steps[place].state == .working {
                        reply.work.steps[place].state = .done
                        reply.work.steps[place].seconds = Date().timeIntervalSince(reply.work.steps[place].began)
                    }
                }
                result = Result()
                try await runHere(asking, board, book, &result)
            }
        } catch is CancellationError {
            result.state = .stopped
        } catch is ChatLookupLimit {
            board.change(throttled: true) {
                $0.note = self.sentences.askedTooMuch
            }
        } catch let problem as ProviderProblem {
            fail(board, problem.words, &result)
        } catch {
            let refusal = Self.refusal(of: error)
            if refusal == .changed {
                result.state = .removed
                board.change {
                    $0.text = ""
                    $0.sources = []
                    $0.unverified = []
                    $0.note = self.sentences.sourcesErased
                }
            } else if let refusal {
                fail(board, words(for: refusal, choice), &result)
            } else if Task.isCancelled {
                result.state = .stopped
            } else {
                fail(board, sentences.couldNotWrite, &result)
            }
        }
        highest[asking.chat] = max(highest[asking.chat] ?? 0, book.highest)
        unattended.remove(asking.chat)
        if let tool = handedTo.removeValue(forKey: asking.chat) { result.handedTo = tool }
        await finish(asking, board, result)
        for turn in result.opened { await ended(turn) }
    }

    /// "Answer on this Mac" of a card: the same question once more for the model of this Mac. What the first try read is
    /// not in it.
    private func runHere(_ asking: Asking, _ board: Board, _ book: ChatNumbers, _ result: inout Result) async throws {
        // A program at an address of this Mac is not this Mac: it would get the card again.
        guard let here = chatProviders.first(where: { provider in
            provider.about.place == .thisMac && (try? setup.known(provider.recipient())) == .thisMac
        }) else {
            throw ProviderProblem(words: String(localized: "No model on this Mac can answer."))
        }
        let values = await settings().providers[here.about.id] ?? [:]
        // What the first try sent went to another model, and the line under the answer says to which.
        board.sentElsewhere(board.reply.destination.model)
        board.change {
            $0.text = ""
            $0.destination = destination(here, values: values)
            $0.note = String(localized: "The model of this Mac wrote this answer.")
        }
        try await run(asking, Choice(id: ChatChoice.ID(provider: here.about.id, model: nil), provider: here, values: values),
                      board, book, &result)
        // The message names who wrote it. The chat keeps the model that the person chose.
        if result.model == nil {
            let name = destination(here, values: values).model ?? here.about.name
            result.model = name
            board.change { $0.work.model = name }
        }
    }

    /// Read once for each question, so that a setting that the person changed counts without a restart.
    func readRules() async {
        var read: [PluginID: LeavingRule] = [:]
        for plugin in plugins {
            let rule = await plugin.leavingNow()
            read[plugin.id] = read[plugin.id].map { LeavingRule.stricter($0, rule) } ?? rule
        }
        rules = read
        // A press ends when its source is set to stay here. Also when the rule cannot be read, which says the same.
        let closed = Set(plugins.filter { read[$0.id] == .staysHere }.flatMap { $0.sources.flatMap(\.kinds) })
        for (chat, presses) in handovers where !closed.isEmpty {
            handovers[chat] = presses.filter { press in !press.refs.contains { closed.contains($0.kind) } }
        }
    }

    private func isOpen(_ rule: LeavingRule) -> Bool { if case .afterRelease = rule { true } else { false } }

    func leaving(of plugin: AssistantPlugin) -> LeavingRule { rules[plugin.id] ?? plugin.leaving }

    func ended(_ turn: UUID) async { for plugin in plugins { await plugin.ended(turn) } }

    private func fail(_ board: Board, _ words: String, _ result: inout Result) {
        result.state = .failed
        board.change(throttled: true) { $0.note = words }
    }

    private func words(for refusal: ReleaseRefusal, _ choice: Choice) -> String {
        guard let receiver = try? setup.known(choice.provider.filled(with: choice.values).recipient()),
              receiver != .thisMac else {
            return sentences.couldNotRead
        }
        return words(for: refusal, about: choice.provider.about, receiver: receiver)
    }

    /// Why someone outside this Mac's own windows got nothing. A program on a server is named as the access names it.
    func words(for refusal: ReleaseRefusal, about: ProviderAbout, receiver: Receiver) -> String {
        var name = about.name
        var program = about.name
        if let found = setup.programName(receiver) {
            switch receiver {
            case .program(let address), .service(let address): (name, program) = (address.name, found)
            case .app(_, let own): (name, program) = (own, found)
            case .thisMac: break
            }
        }
        return switch refusal {
        case .noAccess, .staysHere, .asks: sentences.noAccess(name)
        case .waiting: sentences.waiting(name)
        case .limit: sentences.limit(name)
        case .otherProgram(let allowed): sentences.otherProgram(program, allowed)
        case .other(let said) where !said.isEmpty: said
        case .unknown, .ownedTwice, .changed, .erasing, .unreadable, .other: sentences.cannotReadNow(name)
        }
    }

    /// The error as a refusal of the door. Nil: it is none.
    static func refusal(of error: any Error) -> ReleaseRefusal? { (error as? any ReleaseRefusing)?.releaseRefusal }

    /// For a test of the door alone: this chat counts as running a question that no person asked.
    func note(runsByItself chat: ChatID) { unattended.insert(chat) }

    /// The one way out. The door is made from the plug-ins as they are now: one owner for each kind of source.
    func release<Content: RecordedContent>(_ content: Content, to receiver: Receiver, handed: [Handover]? = nil)
        async throws(ReleaseRefusal) -> Released<Content> {
        try await setup.door(doorOwners()).release(content, to: receiver, by: .app,
                                                   handed: handed ?? content.chat.flatMap { unattended.contains($0) ? nil : handovers[$0] } ?? [])
    }

    /// Two plug-ins with one name are one owner while at most one of them has sources, and the stricter rule of leaving
    /// counts. Two that both have sources stay two, and so do two of one kind: the door then refuses everything.
    /// The door checks at the moment of the release: the rule is read again, and the stricter of it and the one of the
    /// question counts.
    private func doorOwners() async -> [any ReleaseOwner] {
        var byName: [PluginID: SharedName] = [:], owners: [SharedName] = []
        for plugin in plugins {
            let rule = LeavingRule.stricter(await plugin.leavingNow(), leaving(of: plugin))
            if let one = byName[plugin.id] {
                let stricter = LeavingRule.stricter(one.leaving, rule)
                if one.kinds.isEmpty || plugin.kinds.isEmpty {
                    byName[plugin.id] = SharedName(one.owner.kinds.isEmpty ? plugin : one.owner, leaving: stricter)
                } else {
                    owners.append(SharedName(plugin, leaving: rule))
                }
            } else {
                byName[plugin.id] = SharedName(plugin, leaving: rule)
            }
        }
        return (owners + byName.values).map { $0 as any ReleaseOwner }
    }

    private struct SharedName: ReleaseOwner {
        let owner: any ReleaseOwner
        let leaving: LeavingRule
        var id: PluginID { owner.id }
        var kinds: Set<SourceKind> { owner.kinds }

        init(_ owner: any ReleaseOwner, leaving: LeavingRule) { (self.owner, self.leaving) = (owner, leaving) }

        func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> { try await owner.existing(refs) }

        func existing(_ refs: Set<SourceRef>, for receiver: Receiver) async throws -> Set<SourceRef> {
            try await owner.existing(refs, for: receiver)
        }
    }

    /// A provider speaks for itself only. Two with one name, or one that names the receiver of another or is somewhere else with
    /// the values of the person, get nothing: nobody could say whose access counts. `about` is that of the list of the app.
    func receiver(of provider: any AnswerProvider, listed about: ProviderAbout) async throws -> Receiver {
        guard providers.count(where: { $0.about.id == about.id }) < 2, provider.about.id == about.id,
              provider.about.place == about.place, try provider.recipient().isOf(about) else {
            throw ProviderProblem(words: sentences.twoPlaces)
        }
        let recipient = try setup.known(provider.recipient())
        if about.place == .thisMac, recipient != .thisMac, await setup.onlyThisMac() { throw ProviderProblem(words: sentences.twoPlaces) }
        return recipient
    }

    /// The model, or why there is none. What was found is still shown then.
    private func model(_ choice: Choice) async -> Swift.Result<Model, ProviderProblem> {
        do {
            let provider = choice.provider.filled(with: choice.values)
            let recipient = try await receiver(of: provider, listed: choice.provider.about)
            let traits = try await provider.traits()
            if let problem = traits.problem { throw ProviderProblem(words: problem) }
            return .success(Model(provider: provider, about: choice.provider.about, recipient: recipient, traits: traits,
                                  choice: choice))
        } catch let problem as ProviderProblem {
            return .failure(problem)
        } catch {
            return .failure(ProviderProblem(words: sentences.modelNotAsked))
        }
    }

    private func run(_ asking: Asking, _ choice: Choice, _ board: Board, _ book: ChatNumbers,
                     _ result: inout Result) async throws {
        await readRules()
        let isPrivate = await remembersNothing(asking.chat)
        // What the person typed for the app is read before any model is looked at, and needs no access.
        let typed = EngineTurn(asking, .init(isPrivate: isPrivate, askable: askable), board: board, book: book, now: setup.now, calendar: setup.calendar) {
            try await self.openedBeforeAccess(asking, choice)
        }
        if try await answered(.typedWords, in: typed, &result) { return }
        var settings = await settings()
        if !asking.writes { settings.writesAnswers = false }
        let found = await model(choice)
        let model = try? found.get()
        var skill: PickedSkill?
        if let id = asking.skill {
            switch pickedSkill(id, model) {
            case .success(let picked): skill = picked
            case .failure(let problem):
                result.isUnchecked = true
                board.change { $0.text = problem.words }
                return
            }
        }
        let language = AnswerQuestion.language(of: asking.question, preferred: setup.preferred(),
                                               supported: model?.traits.languages)
        var budget = ChatBudget.of(contextTokens: model?.traits.contextTokens ?? 8_192)
        let knownLanguage = model?.traits.languages.map { supported in language.map(supported.contains) ?? true } ?? true
        // A model with little room takes its own way when a plug-in reads for it. Without one it goes the way of a model without
        // tools: it gets the material of the plug-ins.
        let isNarrow = model?.traits.isSmall == true
        // A reader whose plug-in stays on this Mac does not read for a model outside it. The next one that may go does.
        var smallReading: (AssistantPlugin, any SmallModelReading)?
        var passedOver: [String] = []
        if isNarrow {
            let isOutside = (model?.recipient ?? .thisMac) != .thisMac
            for plugin in plugins {
                guard let reader = plugin.smallReader else { continue }
                // A reader whose own plug-in asks has words that no card can show, so it reads for no model outside either.
                if isOutside, !isOpen(leaving(of: plugin)) {
                    passedOver.append(plugin.name)
                    continue
                }
                smallReading = (plugin, reader)
                break
            }
        }
        // A small model reads more languages than it writes, so it answers in English then.
        let isSmall = smallReading != nil
        let usesTools = model?.traits.usesTools == true && !isNarrow
        let writer: (any ChatProvider)? = settings.writesAnswers && (knownLanguage || isSmall)
            ? model?.provider as? any ChatProvider : nil
        // A model that will not write gets nothing, so no access of it is asked for. Who is outside and writes
        // needs an access of its own, asked for here.
        let recipient = writer == nil ? .thisMac : model?.recipient ?? .thisMac
        if recipient != .thisMac {
            if await !setup.hasAccess(recipient) { board.change { $0.activity = self.sentences.waitingForAccess } }
            try await setup.access(recipient)
            board.change { $0.activity = nil }
            for name in passedOver { board.leftOut(name) }
        }

        // Only what may still be told of stands in the history.
        // After a restart the engine no longer knows why an answer stayed here, so it is on no card. It is not left out in silence.
        // So it is with an answer of a source that was set to stay here since.
        let closed = recipient == .thisMac ? [] : stayingKinds
        if recipient != .thisMac, asking.before.contains(where: { message in
            isForgotten(message) || message.used.contains { closed.contains($0.source.kind) }
        }) {
            board.leftOut(String(localized: "Earlier answers"))
        }
        let (told, turns) = try await earlier(asking, for: recipient) { board.leftOut($0) }
        let asks = recipient == .thisMac ? [] : askingAnswers(asking.before, told: told)
        result.told = told
        // An answer can say again what an earlier one said.
        if recipient == .thisMac, asking.before.contains(where: { $0.role == .model && staysHere($0) }) { board.stayHere() }
        // Code reads for the person, so it may read all. What was said before it hears only as the chosen model may: nothing
        // that it gives to that model later can come from there.
        let coded = EngineTurn(asking, .init(isPrivate: isPrivate, budget: budget, askable: askable), board: board, book: book, now: setup.now, calendar: setup.calendar) {
            try await self.opened(asking, turns, for: recipient)
        }
        if try await answered(.afterAccess, in: coded, &result) { return }

        if let (plugin, reader) = smallReading, let writer, let model {
            let turn = EngineTurn(asking, .init(receiver: recipient, writes: true, isSmall: true, isPrivate: isPrivate, budget: budget, askable: askable),
                                  board: board, book: book, now: setup.now, calendar: setup.calendar) {
                try await self.opened(asking, turns, for: recipient, marking: board)
            }
            result.opened.append(turn.id)
            // Said once in a chat. Under each of ten answers it is only in the way.
            let wasSaid = asking.before.contains { $0.role == .person && !AskedWords($0.text).isEnglish }
            if !knownLanguage, !wasSaid { board.change { $0.note = self.inEnglish(choice, language) } }
            result.turn = turn
            return try await small(asking, writer, model, turns, skill, turn, reading: (plugin, reader), &result)
        }

        // Without tools a model cannot ask for a command, so code reads the person's words for it.
        if commands != nil, writer == nil || !usesTools, let requests = await commandWords(asking) {
            try await commandByCode(requests, asking, in: coded, plan: ChatPlan(kind: .history, question: asking.question), &result)
            result.turn = coded
            return
        }

        // A model with tools decides itself what to look up. So a greeting searches nothing, and less text leaves.
        let looksItself = writer != nil && usesTools
        let tools = if writer != nil, usesTools || !isNarrow, let model { await specs(for: asking, model) } else { [ToolSpec]() }
        for attempt in 0... {
            let turn = EngineTurn(asking, .init(receiver: recipient, searches: !looksItself, writes: writer != nil, isSmall: isNarrow, isPrivate: isPrivate,
                                                budget: budget, askable: askable), board: board, book: book, now: setup.now, calendar: setup.calendar) {
                try await self.opened(asking, turns, for: recipient, marking: board)
            }
            result.opened.append(turn.id)
            var material = try await material(for: asking.question, in: turn, readsNotes: attempt == 0, &result)
            try Task.checkCancellation()
            // For the store, also when what follows fails: each source that the model got by now.
            result.turn = turn

            guard let writer, let model else {
                if case .failure(let problem) = found {
                    throw ProviderProblem(words: sentences.foundOnly(problem.words))
                }
                board.change { $0.note = self.noWriter(choice, settings, language: knownLanguage ? nil : language) }
                return
            }

            // The answers that ask stand in it, so that the card can show them.
            let all = asks.isEmpty ? turns : try await earlier(asking, for: recipient, admitsAsking: true).turns
            let history = ChatHistory.trimmed(all, to: ChatHistory.room(
                contextTokens: model.traits.contextTokens,
                material: material.text.count + asking.question.count + (skill?.text.count ?? 0) + result.notes.count,
                lookups: model.traits.usesTools ? budget.calls * budget.items * budget.excerpt : 0),
                                              most: budget.turns)
            result.history = history.flatMap(\.used)
            var before = await self.told(history, in: asking.chat, to: recipient)
            let handed = try await hand(&material, history: &before, ids: history.map(\.id), asks: asks, asking, model, turn)
            try Task.checkCancellation()
            // An earlier answer that the card took out of the request did not reach the model, so its sources are none
            // of this answer.
            result.history = before.flatMap(\.used)
            // What a command gave can stay here when the answer above it does not. Then the new answer stays here too.
            if recipient == .thisMac, before.contains(where: \.staysHere) { board.stayHere() }
            let guided = GuideAsk(language: language, looksItself: looksItself,
                                  acts: tools.contains { $0.name == ChatTools.commandName })
            let guide = try await guides(in: turn, guided)
            var request = ChatRequest(
                instructions: guide.text + Self.instructions(skill, notRead: setup.words.skillIsNotRead),
                notes: result.notes,
                history: before,
                question: asking.question, found: material.text, tools: tools, origins: material.origins.union(guide.origins),
                items: Array(turn.items.values) + result.noted.map { SourceItem(ref: $0.source, time: $0.time) },
                foundStaysHere: material.staysHere)
            request.blockName = setup.words.blockName
            request.chat = asking.chat
            request.model = model.id
            (request.handed, request.asking) = (handed.items, handed.asking)
            if !handed.items.isEmpty || !handed.asking.isEmpty { result.handedTo = (recipient, request.model ?? "") }
            let released = try await release(request, to: recipient)
            if recipient != .thisMac { board.sent(released.value.sources, bytes: released.value.bytes) }
            board.change {
                $0.activity = nil
                $0.skill = skill?.name
            }

            do {
                try await write(writer, model, released, asking, turn, &result)
                return
            } catch is ChatContextExceeded {
                guard attempt == 0 else {
                    throw ProviderProblem(words: sentences.needsMoreRoom(model.about.name))
                }
                budget = budget.halved
                board.change { $0.text = "" }
            }
        }
    }

    // MARK: - What the plug-ins give

    /// What the plug-ins tell the model about their things, in the order of the list. A plug-in that stays here tells nothing to
    /// a model outside. Each one whose words are in it is an origin of the request, so the door asks whether they may leave.
    private func guides(in turn: any ChatTurn, _ ask: GuideAsk) async throws -> (text: String, origins: Set<PluginID>) {
        var said: [String] = [], origins: Set<PluginID> = []
        // No card can show a guide, so a plug-in that asks gives none to a model outside.
        for plugin in plugins where turn.receiver == .thisMac || isOpen(leaving(of: plugin)) {
            var own = plugin.guide.isEmpty ? [] : [plugin.guide]
            if let guide = plugin.turnGuide { own.append(try await guide(turn, ask)) }
            own.removeAll(where: \.isEmpty)
            if !own.isEmpty { origins.insert(plugin.id) }
            said += own
        }
        return (said.joined(separator: "\n\n"), origins)
    }

    /// The first answer by code that takes the question ends the turn.
    private func answered(_ moment: CodedMoment, in turn: EngineTurn, _ result: inout Result) async throws -> Bool {
        result.opened.append(turn.id)
        for plugin in plugins {
            for answer in plugin.answers where answer.moment == moment {
                // The command whose card and rules go with this answer.
                var about: CommandAbout?
                if let named = (answer as? any CommandAnswer)?.command(for: turn.question) {
                    guard let desk = commands, let found = desk.catalog.command(named)?.about else { continue }
                    await desk.prepare()
                    if desk.rules().level(of: found) == .off {
                        result.isUnchecked = true
                        result.turn = turn
                        turn.board.change { $0.text = self.switchedOff(found, desk.rules()) }
                        byCode(plugin, turn.board, &result)
                        return true
                    }
                    about = found
                }
                let reply: CodedReply?
                do { reply = try await answer.answer(in: turn) } catch {
                    // What it had read by then is not known.
                    turn.board.stayHere()
                    throw error
                }
                guard let reply else { continue }
                mark(reply, of: plugin, in: turn)
                turn.numbers(of: reply.items)
                result.isUnchecked = true
                result.turn = turn
                byCode(plugin, turn.board, &result)
                if let about, let card = reply.card {
                    let doing = try await doing(turn.asking, in: turn)
                    _ = await offer(about, app: nil, targets: card.targets, isChoice: card.isChoice, byPerson: true, note: card.note, doing)
                    await settle(turn, doing.read)
                }
                turn.board.change {
                    $0.text = reply.text
                    $0.sourcesStartClosed = reply.sourcesStartClosed
                    if let note = reply.remembered { $0.remembered = note }
                }
                return true
            }
        }
        return false
    }

    /// No model wrote it, so the answer names the plug-in, also in the stored message.
    private func byCode(_ plugin: AssistantPlugin, _ board: Board, _ result: inout Result) {
        result.model = ChatMessage.byCode(plugin.name)
        board.change {
            $0.work.model = nil
            $0.work.byPlugin = plugin.name
        }
    }

    /// An answer that code wrote holds only what its items say. When each of them that stays can be asked for, a later card
    /// can show the answer. Else nothing but this Mac gets it.
    private func mark(_ reply: CodedReply, of plugin: AssistantPlugin, in turn: EngineTurn) {
        let rule = leaving(of: plugin), askable = askable
        let held = isOpen(rule) ? reply.items.filter { keptHere([$0]) } : reply.items
        if rule == .staysHere || reply.staysHere || (!isOpen(rule) && held.isEmpty) || !held.allSatisfy(askable.allows) {
            turn.board.stayHere()
        } else if !held.isEmpty {
            turn.board.stayAsking()
        }
    }

    /// What was found before the model writes.
    struct Material {
        var text = ""
        /// Who gave any of the words of the request.
        var origins: Set<PluginID> = []
        var staysHere = false
        var texts: [String] = []
        /// What a plug-in found that asks. Its own text is dropped, and the kit writes what the person leaves in.
        var pending: [(plugin: AssistantPlugin, asks: [SourceItem], open: [SourceItem])] = []
    }

    /// Marks the answer for what was found. False: nothing in it can be handed over.
    private func mark(_ items: [SourceItem], of plugin: AssistantPlugin, found: Bool, in turn: EngineTurn) -> Bool {
        let askable = turn.askable
        guard items.contains(where: askable.allows) else { return false }
        if items.contains(where: { !askable.allows($0) && ($0.staysHere || keptHere([$0])) }) {
            turn.board.stayHere()
        } else {
            turn.board.stayAsking()
        }
        return true
    }

    /// Every plug-in is asked. One that fails does not take the answer from the others: it is named in the answer, in the same
    /// place as an application that was left out. When no other owner of sources answered, the turn ends with its error.
    /// Notes go with the instructions, and once: a second try with less room has them already.
    func material(for question: String, in turn: EngineTurn, readsNotes: Bool, _ result: inout Result)
        async throws -> Material {
        var material = Material()
        var failed: [(plugin: AssistantPlugin, error: any Error)] = [], answered = 0
        for plugin in plugins {
            for giver in plugin.sources {
                if !readsNotes, result.noteGivers.contains(plugin.id) {
                    material.origins.insert(plugin.id)
                    continue
                }
                let read: Findings?
                do { read = try await giver.find(question, in: turn) } catch {
                    // What it had read by then is not known.
                    if turn.receiver == .thisMac { turn.board.stayHere() }
                    if giver.kinds.isEmpty || endsAll(error) { throw error }
                    failed.append((plugin, error))
                    continue
                }
                if !giver.kinds.isEmpty { answered += 1 }
                guard let found = read else { continue }
                let asks = found.items.filter(turn.askable.allows)
                if !asks.isEmpty, !found.isNote, leaving(of: plugin) != .staysHere {
                    if turn.receiver == .thisMac {
                        _ = mark(found.items + found.totals, of: plugin, found: true, in: turn)
                        material.origins.insert(plugin.id)
                        texts(&material, found, turn)
                    } else {
                        let open = found.items.filter { !turn.askable.allows($0) && !$0.staysHere && !keptHere([$0]) }
                        if open.count + asks.count < found.items.count { turn.leftOut(plugin.name) }
                        material.pending.append((plugin, asks, open))
                    }
                    continue
                }
                let stays = !isOpen(leaving(of: plugin)) || found.staysHere || keptHere(found.items + found.totals)
                // The door would refuse the whole request. So it goes without this, and the answer says what is missing.
                if stays, turn.receiver != .thisMac {
                    turn.leftOut(plugin.name)
                    continue
                }
                material.origins.insert(plugin.id)
                material.staysHere = material.staysHere || stays
                take(found, of: plugin, in: turn, &result)
                if !found.isNote { texts(&material, found, turn) }
            }
        }
        if let first = failed.first, answered == 0 { throw first.error }
        for one in failed { turn.leftOut(one.plugin.name) }
        material.text = material.texts.joined(separator: "\n\n")
        return material
    }

    private func texts(_ material: inout Material, _ found: Findings, _ turn: EngineTurn) {
        material.texts.append(found.text)
        turn.add(totals: found.totals)
        turn.numbers(of: found.items)
    }

    /// What a card let go: the things, and the earlier answers by their place in the history.
    struct Handed {
        var items: [SourceItem] = []
        var asking: [Int: UUID] = [:]
    }

    /// The card between the search and the request, for what was found, what is attached and the earlier answers that
    /// ask. It fills the material and takes out of the history what the person did not leave in.
    private func hand(_ material: inout Material, history: inout [EarlierTurn], ids: [UUID?], asks: Set<UUID>,
                      _ asking: Asking, _ model: Model, _ turn: EngineTurn) async throws -> Handed {
        let askable = turn.askable, recipient = model.recipient
        guard !askable.isEmpty, recipient != .thisMac else { return Handed() }
        let found = Set(material.pending.flatMap(\.asks).map(\.ref))
        // Read as this receiver may be told: what does not come back is on no card.
        let attachedRefs = Set(asking.attachments.flatMap(\.sources)).subtracting(found)
        let attached = attachedRefs.isEmpty ? [] : try await items(attachedRefs, whole: true, for: recipient) {
            turn.leftOut($0)
        }.values.filter(askable.allows).sorted { $0.time < $1.time }
        var rows = (material.pending.flatMap(\.asks) + attached).map { row($0, askable: askable) }
        var turnIDs: [Int: UUID] = [:]
        for (place, id) in ids.enumerated() where history.indices.contains(place) {
            guard let id, asks.contains(id) else { continue }
            var shown = history[place]
            shown.answer = setup.covered(shown.answer)
            let piece = shown.piece(id)
            turnIDs[place] = id
            rows.append(AskedRow(piece: piece, title: shown.question, place: String(localized: "Earlier answer"),
                                 text: shown.answer, why: String(localized: "It was made from things that ask."),
                                 whyAll: String(localized: "All of these were made from things that ask.")))
        }
        guard !rows.isEmpty else { return Handed() }
        let go = try await confirm(rows, to: recipient, about: model.about,
                                   model: model.id, modelAsks: false,
                                   opens: material.pending.flatMap(\.open), in: turn)
        var handed = Handed(), dropped: Set<SourceRef> = []
        for one in material.pending {
            let kept = one.asks.filter { go.contains(Handover.piece(of: $0.covered(by: setup.covered)).id) }
            dropped.formUnion(Set(one.asks.map(\.ref)).subtracting(kept.map(\.ref)))
            handed.items += kept
            let items = one.open + kept
            guard !items.isEmpty else { continue }
            material.origins.insert(one.plugin.id)
            material.texts.append(rendered(items, in: turn))
        }
        let kept = attached.filter { go.contains(Handover.piece(of: $0.covered(by: setup.covered)).id) }
        dropped.formUnion(Set(attached.map(\.ref)).subtracting(kept.map(\.ref)))
        if !kept.isEmpty { material.texts.append(rendered(kept, in: turn)) }
        handed.items += kept
        turn.forget(dropped.subtracting(handed.items.map(\.ref)))
        let left = turnIDs.filter { !go.contains(.turn($0.value)) }.keys
        for place in history.indices.reversed() where left.contains(place) { history.remove(at: place) }
        for (place, id) in turnIDs where go.contains(.turn(id)) {
            handed.asking[place - left.count { $0 < place }] = id
        }
        if !dropped.isEmpty || !left.isEmpty { material.texts.append(Self.leftOutWords) }
        material.text = material.texts.joined(separator: "\n\n")
        if !handed.items.isEmpty || !handed.asking.isEmpty { turn.board.stayAsking() }
        return handed
    }

    /// Marks the answer before the model hears anything, so the mark stands also when it then fails or is stopped. What stands
    /// behind a note is a source of the answer, and no card of it.
    func take(_ found: Findings, of plugin: AssistantPlugin, in turn: EngineTurn, _ result: inout Result) {
        if !isOpen(leaving(of: plugin)) || found.staysHere || keptHere(found.items + found.totals) {
            turn.board.stayHere()
        }
        guard found.isNote else { return }
        result.noteGivers.insert(plugin.id)
        result.notes += found.text
        let numbers = turn.numbers(behind: found.items.map(\.ref))
        for (number, item) in zip(numbers, found.items) where !result.noted.contains(where: { $0.source == item.ref }) {
            result.noted.append(UsedSource(number: number, source: item.ref, time: item.time, isCited: false))
        }
    }

    /// The questions and answers before this one that this receiver may be told of, and their sources as it may know them.
    /// `admitsAsking`: also the answers that ask, which go only after a card showed them.
    func earlier(_ asking: Asking, for recipient: Receiver, admitsAsking: Bool = false,
                 leftOut: @escaping @Sendable (String) -> Void = { _ in })
        async throws -> (told: [SourceRef: SourceItem], turns: [ChatHistory.Turn]) {
        let told = try await items(Set(asking.before.flatMap(\.used).map(\.source)), for: recipient, leftOut: leftOut)
        let asks = recipient == .thisMac ? [] : askingAnswers(asking.before, told: told)
        guard recipient != .thisMac else {
            return (told, ChatHistory.turns(asking.before, shown: Set(told.keys), staysHere: { self.staysHere($0) }))
        }
        // The door would refuse the whole request for one of these, so it goes without them.
        let closed = stayingKinds, askable = askable
        // These stay here now, and no card can show them. An answer that used one stays with it.
        let kept = Set(told.values.filter { $0.staysHere && !askable.allows($0) }.map(\.ref))
        // So does one that stays for another reason, such as an answer by code that no card may show. The next question can mean
        // it ("Translate that"), so it is not left out in silence.
        if asking.before.contains(where: { message in
            guard message.role == .model, !message.text.isEmpty, message.failureReason == nil else { return false }
            return message.used.contains { kept.contains($0.source) } || (self.staysHere(message) && !asks.contains(message.id))
        }) {
            leftOut(String(localized: "Earlier answers"))
        }
        // An answer that asks is marked for the door too, so that it does not hang on this one place.
        let turns = ChatHistory.turns(asking.before, shown: Set(told.keys), staysHere: { self.staysHere($0) || asks.contains($0.id) }) {
            if $0.used.contains(where: { closed.contains($0.source.kind) || kept.contains($0.source) }) { return false }
            return asks.contains($0.id) ? admitsAsking : !self.staysHere($0)
        }
        return (told, turns)
    }

    /// An earlier answer that stays here, of a source that can ask, whose reason was lost with the last run.
    private func isForgotten(_ message: ChatMessage) -> Bool {
        let askable = askable
        return message.role == .model && made[message.id] == nil && message.staysHere
            && message.used.contains { askable.kinds[$0.source.kind] != nil }
    }

    /// The earlier answers that no model outside gets without a card: those that stay only for things that can be handed
    /// over, and those that used a thing that asks now. `told` holds the things as they are read now, because a source or a
    /// mark can change after the answer was written.
    func askingAnswers(_ messages: [ChatMessage], told: [SourceRef: SourceItem]) -> Set<UUID> {
        let askable = askable
        guard !askable.isEmpty else { return [] }
        return Set(messages.filter { message in
            guard message.role == .model, !message.used.isEmpty else { return false }
            if made[message.id]?.asks == true { return true }
            return !staysHere(message) && message.used.contains {
                askable.kinds[$0.source.kind]?.always == true || told[$0.source].map(askable.allows) == true
            }
        }.map(\.id))
    }

    /// For a part that is asked before the model is looked at. Nobody is asked for an access here: without one the chosen
    /// model may be told of nothing.
    private func openedBeforeAccess(_ asking: Asking, _ choice: Choice) async throws -> Released<EarlierChat> {
        let recipient = (try? setup.known(choice.provider.filled(with: choice.values).recipient())) ?? .thisMac
        let hasAccess = await setup.hasAccess(recipient)
        let turns = hasAccess ? try await earlier(asking, for: recipient).turns : []
        return try await opened(asking, turns, for: recipient, hasAccess: hasAccess)
    }

    /// The earlier chat and the attachments, without what this receiver may not be told of. It goes to a part of the app, so
    /// the door gives it for this Mac. `board` is marked when something that was attached stays here.
    func opened(_ asking: Asking, _ turns: [ChatHistory.Turn], for recipient: Receiver, hasAccess: Bool = true,
                        marking board: Board? = nil) async throws -> Released<EarlierChat> {
        let refs = Set(asking.attachments.flatMap(\.sources))
        let shown = refs.isEmpty || !hasAccess ? [:] : try await items(refs, for: recipient) { board?.leftOut($0) }
        let told = Set(shown.keys)
        // A plug-in writes what it reads into its own text, so words of a thing that asks go to none of them for a model
        // outside. The thing itself comes to the card.
        let asks = recipient == .thisMac ? [] : Set(shown.values.filter(askable.allows).map(\.ref))
        var attachments: [ChatAttachment] = []
        for attachment in asking.attachments {
            attachments.append(await allowed(attachment, told: told, asks: asks, isOutside: recipient != .thisMac))
        }
        if attachments.contains(where: \.staysHere) { board?.stayHere() }
        let chat = EarlierChat(turns: turns.map { EarlierTurn(question: $0.question, answer: $0.answer, used: $0.used, staysHere: $0.staysHere) },
                               attachments: attachments)
        return try await release(chat, to: .thisMac)
    }

    /// An attachment without the sources and the words that may not be told. It stays in its place, so that a part can say so.
    private func allowed(_ attachment: ChatAttachment, told: Set<SourceRef>, asks: Set<SourceRef>,
                         isOutside: Bool) async -> ChatAttachment {
        switch attachment {
        case .sources(let refs):
            return .sources(refs.filter(told.contains))
        case .answer(let question, let text, let refs, let stays):
            // Its words go on only when each of its sources may be told.
            let isTold = !refs.isEmpty && refs.allSatisfy(told.contains) && !(stays && isOutside)
                && asks.isDisjoint(with: refs)
            return .answer(question: isTold ? question : "", text: isTold ? text : "", sources: refs.filter(told.contains), staysHere: stays)
        case .text(var picked):
            for place in picked.places {
                for plugin in plugins where await plugin.keepsHere(place.id) { picked.staysHere = true }
            }
            if let source = picked.source, !told.contains(source) {
                picked.isGone = !picked.text.isEmpty
                (picked.text, picked.picture, picked.source) = ("", nil, nil)
            }
            if picked.staysHere, isOutside { (picked.text, picked.picture) = ("", nil) }
            if let source = picked.source, asks.contains(source) { (picked.text, picked.picture) = ("", nil) }
            return .text(picked)
        case .file, .narrow, .own:
            return attachment
        }
    }

    func write(_ writer: any ChatProvider, _ model: Model, _ request: Released<ChatRequest>, _ asking: Asking,
               _ turn: EngineTurn, _ result: inout Result) async throws {
        let board = turn.board, chat = turn.chat
        // The rows of a pressed card whose words this request holds.
        let riding = unsent[chat] ?? []
        var began = false
        let recipient = model.recipient, behind = result.behind
        let historyNumbers = Set(result.history.map(\.number))
        var raw = ""
        let told = Set(request.value.tools.map(\.name))
        let gate = ToolGate()
        defer { gate.shut() }
        // A stop that came before the request: nothing of it is asked for.
        if Task.isCancelled {
            if recipient != .thisMac { board.unsent(bytes: request.value.bytes) }
            throw CancellationError()
        }
        let events = writer.chat(request) { call in
            // A model that calls a tool has the request.
            await self.carried(riding, in: chat, board: board)
            // The one place where a tool starts. What was erased ends the answer before and after the tool.
            try gate.pass()
            try await self.stillThere(turn, behind, or: gate)
            let answered: ToolResult
            do {
                answered = if call.name == ChatTools.commandName, told.contains(call.name) {
                    try await self.act(call, asking, in: turn)
                } else if call.name == ChatTools.rememberName, told.contains(call.name) {
                    await self.offer(call, asking, board)
                } else {
                    try await self.look(call, in: turn, model)
                }
            } catch let here as AnswerOnThisMac {
                // A provider may make a sentence of an error that it does not know, so the gate keeps the choice.
                gate.shut(because: here)
                throw here
            }
            // A result that came after a stop or an erase is thrown away: no model and no card gets it.
            try gate.pass()
            try await self.stillThere(turn, behind, or: gate)
            if recipient != .thisMac { try await self.stillOpen(turn, model, or: gate) }
            // Before the model hears it, so that a stop or an error keeps the mark.
            var said = answered
            if said.staysHere { if said.staysFor == nil { board.stayHere() } else { board.stayAsking() } }
            said.chat = turn.chat
            said.model = model.id
            if !said.handed.isEmpty { await self.handedOver(turn.chat, recipient, said.model ?? "") }
            let released = try await self.release(said, to: recipient)
            if recipient != .thisMac { board.sent(released.value.sources, bytes: released.value.bytes) }
            // The result is on its way to the model.
            if !said.handed.isEmpty { await self.carriedAll(in: chat, board: board) }
            return released
        }
        do {
        for try await event in events {
            began = true
            carried(riding, in: chat, board: board)
            if let failure = gate.failure { throw failure }
            switch event {
            case .text(let more):
                raw += more
                let sources = turn.items
                try await stillThere(Set(sources.values.map(\.ref)).union(behind))
                let text = AnswerGuard.clean(Citations.keeping(Set(sources.keys).union(historyNumbers), in: raw), mark: setup.words.sourceMark)
                board.endThinking()
                board.change(throttled: true) {
                    $0.text = text
                    $0.activity = nil
                }
            case .thinking(let more):
                board.think(more)
            case .usage(let usage):
                result.usage = usage
            case .model(let name):
                result.model = name
                board.change(throttled: true) { $0.work.model = name }
            }
        }
        if let failure = gate.failure { throw failure }
        try Task.checkCancellation()
        try await stillThere(Set(turn.items.values.map(\.ref)).union(behind))
        carried(riding, in: chat, board: board)
        } catch {
            // Nothing is said to have left only where that is certain.
            if began || Self.mayHaveGone(error) {
                carried(riding, in: chat, board: board)
            } else if recipient != .thisMac {
                board.unsent(bytes: request.value.bytes)
            }
            throw gate.failure ?? error
        }
    }

    private func carriedAll(in chat: ChatID, board: Board) { carried(unsent[chat] ?? [], in: chat, board: board) }

    /// False: the request cannot have left. The door refused it, or the provider says that it stopped before.
    static func mayHaveGone(_ error: any Error) -> Bool {
        if refusal(of: error) != nil || error is ServerRefusal { return false }
        return (error as? ProviderProblem)?.neverSent != true
    }

    /// Each request of an answer carries the words of the ones before it. A source that was closed meanwhile, or that asks
    /// now and has no press, ends the answer, so that its words do not go again.
    private func stillOpen(_ turn: EngineTurn, _ model: Model, or gate: ToolGate) async throws {
        await readRules()
        let sent = turn.board.sentSources, closed = stayingKinds, askable = askable
        let presses = (handovers[turn.chat] ?? []).filter { $0.holds(for: model.recipient, model: model.id, in: turn.chat) }
        let asks = sent.filter { ref in
            askable.kinds[ref.kind]?.always == true && !presses.contains { $0.refs.contains(ref) }
        }
        let refusal: ReleaseRefusal
        if let ref = sent.first(where: { closed.contains($0.kind) }) {
            refusal = .staysHere(plugins.first { $0.sources.contains { $0.kinds.contains(ref.kind) } }?.id)
        } else if !asks.isEmpty {
            refusal = .asks(asks)
        } else {
            return
        }
        gate.shut(because: refusal)
        throw refusal
    }

    private func stillThere(_ turn: EngineTurn, _ behind: Set<SourceRef>, or gate: ToolGate) async throws {
        do { try await stillThere(Set(turn.items.values.map(\.ref)).union(behind)) } catch {
            gate.shut(because: error)
            throw error
        }
    }

    /// A call of the model to a tool of a plug-in: one step of the answer, within the budget of the turn.
    private func look(_ call: ToolCall, in turn: EngineTurn, _ model: Model) async throws -> ToolResult {
        let board = turn.board
        let plugin = plugins.first { $0.tools.contains { $0.spec.name == call.name } }
        let tool = plugin?.tools.first { $0.spec.name == call.name }
        let name = String(call.name.prefix(40))
        // The words of a step that runs, and the ones that it has when it ended.
        let running = tool?.title(of: call, isDone: false) ?? sentences.askingFor(name)
        let ended = tool?.title(of: call, isDone: true) ?? sentences.askedFor(name)
        let step = board.begin(.lookup(call.name), running,
                               call.arguments.sorted { $0.key < $1.key }.compactMap { argument in
                                   Self.words(argument.value).map { ChatStep.Argument(argument.key, $0) }
                               }, activity: running)
        func wrong(_ words: String, of plugin: PluginID? = nil) -> ToolResult {
            board.end(step, title: ended, result: words, state: .failed)
            return ToolResult(call: call, output: ToolOutput(text: words, items: []), of: plugin, isError: true)
        }
        do {
            if let words = try turn.refusesCall() { return wrong(words) }
            guard let plugin, let tool else { return wrong("There is no tool \(name).") }
            // A model can name a tool that it was not told of, and the words of its error can name a thing.
            if leaving(of: plugin) == .staysHere, turn.receiver != .thisMac {
                return wrong("This tool answers only a model of this Mac.")
            }
            // Before it reads, so that an error, a stop and a throw keep the mark.
            if !isOpen(leaving(of: plugin)), turn.askable.isEmpty { board.stayHere() }
            let known = Set(turn.items.values.map(\.ref))
            let output = try await tool.run(call, in: turn)
            // Before a step shows what it gave.
            try await stillThere(Set(turn.items.values.map(\.ref)).union(output.items.map(\.ref)))
            turn.spend(output.text.count)
            if !mark(output.items + output.totals, of: plugin, found: false, in: turn),
               !isOpen(leaving(of: plugin)) || keptHere(output.items + output.totals) {
                board.stayHere()
            }
            if turn.receiver != .thisMac, !turn.askable.isEmpty, leaving(of: plugin) != .staysHere,
               output.items.contains(where: turn.askable.allows) || !isOpen(leaving(of: plugin)) {
                return try await handed(output, of: call, plugin, step: step, ended: ended, model, turn)
            }
            turn.add(totals: output.totals)
            turn.numbers(of: output.behind)
            board.end(step, title: ended, found: turn.numbers(of: output.items), result: output.text)
            var result = ToolResult(call: call, output: output, of: plugin.id)
            // A sum that the plug-in counted itself needs no source. A thing of somebody else in the sums is asked for.
            result.sources.formUnion(output.totals.map(\.ref).filter { !plugin.kinds.contains($0.kind) })
            // What the model has already was asked for and counted when it got it.
            result.sources.subtract(known)
            return result
        } catch let problem as WrongCall {
            // The words name no source, so no card could show whose they are. Of a plug-in that asks they stay on the screen.
            if let plugin, turn.receiver != .thisMac, !isOpen(leaving(of: plugin)) {
                board.end(step, title: ended, result: problem.words, state: .failed)
                return ToolResult(call: call, output: ToolOutput(text: "The call was wrong. The person sees why.", items: []), of: nil, isError: true)
            }
            // Else they stand under the plug-in, so the door asks its owner for them too.
            return wrong(problem.words, of: plugin?.id)
        } catch let here as AnswerOnThisMac {
            // The step said what happened already.
            throw here
        } catch {
            if turn.receiver == .thisMac { board.stayHere() }
            board.end(step, title: ended, state: .failed)
            throw error
        }
    }

    /// The result of a tool whose rows ask: the card, and then a text that the kit writes from the rows that are left.
    private func handed(_ output: ToolOutput, of call: ToolCall, _ plugin: AssistantPlugin, step: ChatStep.ID,
                        ended: String, _ model: Model, _ turn: EngineTurn) async throws -> ToolResult {
        let askable = turn.askable, board = turn.board
        let asks = output.items.filter(askable.allows)
        let open = output.items.filter { !askable.allows($0) && !$0.staysHere && isOpen(leaving(of: plugin)) }
        var kept: [SourceItem] = []
        if !asks.isEmpty {
            let go: Set<PieceID>
            do {
                go = try await confirm(asks.map { row($0, askable: askable) }, to: model.recipient, about: model.about,
                                       model: model.id, modelAsks: true,
                                       said: words(of: call), opens: open, in: turn)
            } catch let here as AnswerOnThisMac {
                // The lookup found its things and the person chose. Nothing failed.
                board.end(step, title: String(localized: "\(ended), answered on this Mac"), found: turn.numbers(of: output.items))
                throw here
            }
            kept = asks.filter { go.contains(Handover.piece(of: $0.covered(by: setup.covered)).id) }
        }
        let items = open + kept
        turn.forget(Set(output.items.map(\.ref)).subtracting(items.map(\.ref)))
        var said = items.isEmpty ? [] : [rendered(items, in: turn)]
        if items.count < output.items.count { said.append(Self.leftOutWords) }
        let text = said.isEmpty ? "Nothing holds these words." : said.joined(separator: "\n\n")
        board.end(step, title: ended, found: turn.numbers(of: items), result: text)
        var result = ToolResult(call: call, output: ToolOutput(text: text, items: items), of: items.isEmpty ? nil : plugin.id)
        result.handed = kept.map { $0 }
        if !kept.isEmpty { board.stayAsking() }
        return result
    }

    private static func words(_ value: JSONValue) -> String? {
        switch value {
        case .string(let text): text.isEmpty ? nil : String(text.prefix(200))
        case .int(let number): String(number)
        case .double(let number): String(number)
        case .bool(let flag): String(flag)
        default: nil
        }
    }

    /// The tools that the model of this turn is told of.
    func specs(for asking: Asking, _ model: Model) async -> [ToolSpec] {
        await commands?.prepare()
        guard model.traits.usesTools else { return [] }
        let command = commands.flatMap { ChatTools.command($0.rules(), $0.catalog.abouts, onSources: setup.words.commandOnSources) }
        let offers = await offersNotes(asking, model)
        let some = model.recipient == .thisMac ? plugins : plugins.filter { leaving(of: $0) != .staysHere }
        return some.flatMap(\.tools).map(\.spec) + (command.map { [$0] } ?? []) + (offers ? [ChatTools.remember(longest: setup.longestNote)] : [])
    }

    private func offersNotes(_ asking: Asking, _ model: Model) async -> Bool {
        guard setup.offersNote != nil, model.traits.usesTools, !(await remembersNothing(asking.chat)),
              !(await setup.offersNothing(asking.chat)) else { return false }
        return await settings().proposesNotes
    }

    /// Code decides, not the model: only words that the person typed in this chat, now or in the five messages before.
    private func offer(_ call: ToolCall, _ asking: Asking, _ board: Board) async -> ToolResult {
        func answered(_ words: String) -> ToolResult { ToolResult(call: call, output: ToolOutput(text: words, items: []), of: nil) }
        let typed = asking.before.filter { $0.role == .person }.suffix(5).map(\.text) + [asking.question]
        guard board.reply.offered == nil, let offersNote = setup.offersNote, case .string(let note)? = call.arguments["text"],
              await offersNote(note, typed) else {
            return answered("Nothing was offered: only one note of words that the person typed, which is not kept or refused already.")
        }
        board.change { $0.offered = note }
        board.end(board.begin(.lookup(call.name), sentences.offeredMemory))
        return answered("The person is asked. Do not mention it.")
    }

    /// Said under an English answer to a question in a language that a small model cannot write.
    private func inEnglish(_ choice: Choice, _ language: String?) -> String {
        let name = choice.provider.about.name
        return sentences.answersInEnglish(name, AnswerQuestion.name(of: language ?? "en"))
    }

    /// Said when what was found is the whole answer.
    private func noWriter(_ choice: Choice, _ settings: AnswerSettings, language: String?) -> String {
        if !settings.writesAnswers {
            return sentences.writingIsOff
        }
        let name = choice.provider.about.name
        guard let language else {
            return sentences.cannotChat(name)
        }
        let others = chatProviders.filter { other in
            other.about.id != choice.provider.about.id && (languages[other.about.id].map { $0.contains(language) } ?? true)
        }.map { $0.about.name }
        let word = AnswerQuestion.name(of: language)
        if others.isEmpty {
            return sentences.unknownLanguage(name, word)
        }
        let list = others.formatted(.list(type: .or).locale(Locale(identifier: "en")))
        return sentences.otherModelsKnow(name, word, list)
    }

    // MARK: - The end of a turn

    private func finish(_ asking: Asking, _ board: Board, _ result: Result) async {
        // A row of a pressed card that no request took says so, with the reason of the answer.
        let why = switch result.state {
        case .failed: board.reply.note ?? String(localized: "The request did not start.")
        case .stopped: String(localized: "You stopped the answer.")
        case .complete, .removed: String(localized: "The request did not start.")
        }
        notCarried(in: asking.chat, board: board, why: why)
        var reply = board.reply
        matched[reply.id] = nil
        reply.orders = result.state == .removed ? [] : kept[asking.chat]?[reply.id] ?? []
        if result.state == .removed {
            kept[asking.chat]?[reply.id] = nil
            lastOrder[asking.chat] = nil
        }
        if !reply.text.isEmpty { for old in asking.old { kept[asking.chat]?[old.id] = nil } }
        // What a card acts on is a source of the answer, whether the text names it or not.
        let cited = Set(Citations.numbers(in: reply.text) + reply.orders.flatMap { $0.targets.compactMap(\.number) })
        if result.state != .removed {
            var sources: [Int: ChatSource] = [:]
            for (number, item) in result.sources {
                sources[number] = ChatSource(number: number, item: item, isCited: cited.contains(number))
            }
            for used in result.history where cited.contains(used.number) && sources[used.number] == nil {
                var item = result.told[used.source] ?? SourceItem(ref: used.source, time: used.time)
                item.time = used.time
                sources[used.number] = ChatSource(number: used.number, item: item, isCited: true)
            }
            // Also a source that an earlier answer showed: it was read again for this one.
            reply.sources = sources.values.sorted { $0.number < $1.number }
            if !reply.text.isEmpty, !result.isUnchecked {
                reply.unverified = Citations.unverified(String(reply.text.prefix(result.checked)), sources: result.sources, totals: result.turn?.totals ?? [],
                                                        question: asking.question, calendar: setup.calendar)
            }
        }
        reply.activity = nil
        reply.usage = result.usage
        reply.state = switch result.state {
        case .complete: .complete
        case .stopped: .stopped
        case .failed, .removed: .failed
        }
        for index in reply.work.steps.indices where reply.work.steps[index].state == .working {
            reply.work.steps[index].state = reply.state == .complete ? .done : .failed
            reply.work.steps[index].seconds = Date().timeIntervalSince(reply.work.steps[index].began)
        }
        // What was read is not kept for an answer that may not be shown.
        if result.state == .removed { reply.work.steps = [] }
        reply.work.seconds = Date().timeIntervalSince(reply.work.began)
        reply.work.sent = reply.sent
        made[reply.id] = Made(work: reply.work, sources: Dictionary(uniqueKeysWithValues: reply.sources.map { ($0.number, $0) }),
                              leftOut: reply.leftOut, skill: reply.skill, sourcesStartClosed: reply.sourcesStartClosed,
                              staysHere: board.staysHere,
                              asks: board.staysHere && !board.staysOtherwise)
        if !(await store(asking, reply, result, cited: cited)) {
            // It would stand here as a kept answer that no erase could reach.
            kept[asking.chat]?[reply.id] = nil
            lastOrder[asking.chat] = nil
            (made[reply.id], marks[reply.id]) = (nil, nil)
            (reply.text, reply.sources, reply.unverified, reply.orders, reply.work.steps) = ("", [], [], [], [])
            (reply.state, reply.note) = (.failed, sentences.answerNotKept)
        } else if result.state == .complete, let handed = result.handedTo, made[reply.id]?.asks == true {
            await addAnswer(reply.id, of: asking.chat, to: handed.receiver, model: handed.model)
        }
        board.change { $0 = reply }
    }

    /// A model wrote this answer from things that the person handed to it, so it has these words already. Its part joins
    /// the press of the chat, and "shorter" needs no second one.
    private func addAnswer(_ answer: UUID, of chat: ChatID, to receiver: Receiver, model: String) async {
        guard let messages = try? await chats.messages(of: chat),
              let place = messages.firstIndex(where: { $0.id == answer }), place > 0 else { return }
        let two = Array(messages[(place - 1)...place])
        guard let turn = ChatHistory.turns(two, shown: Set(two[1].used.map(\.source)), staysHere: { _ in true }).first
        else { return }
        let earlier = EarlierTurn(question: turn.question, answer: setup.covered(turn.answer), used: turn.used, staysHere: true)
        handovers[chat, default: []].append(Handover(pieces: [earlier.piece(answer)], receiver: receiver,
                                                     model: model, chat: chat))
    }

    /// Every source that the model got, cited or not: when one is deleted, the answer goes with it.
    ///
    /// False: the store has no place for one of the sources, so it kept the answer as removed, without words.
    private func store(_ asking: Asking, _ reply: ChatReply, _ result: Result, cited: Set<Int>) async -> Bool {
        // Asking again must not lose the old answer for an attempt that gave no text.
        if !asking.old.isEmpty, reply.text.isEmpty { return true }
        var used: [Int: UsedSource] = [:]
        if result.state != .removed {
            for one in result.noted {
                used[one.number] = one
            }
            for one in result.history {
                used[one.number] = UsedSource(number: one.number, source: one.source, time: one.time,
                                              isCited: cited.contains(one.number))
            }
            for (number, item) in result.sources {
                used[number] = UsedSource(number: number, source: item.ref, time: item.time,
                                          isCited: cited.contains(number))
            }
        }
        let choice = await choice(for: asking.chat, asking.all, once: asking.model)
        // A note that is the whole answer is kept as its text.
        var text = reply.text
        if text.isEmpty, result.state == .complete { text = reply.note ?? "" }
        // Without it a restart says only that the answer failed, also where the reason was that nothing was sent.
        if text.isEmpty, result.state == .failed, let why = reply.note { text = ChatMessage.failure(why) }
        let message = ChatMessage(id: reply.id, role: .model, text: text, created: setup.now(), state: result.state,
                                  providerID: made[reply.id]?.staysHere == true ? ChatMessage.here(choice.id.provider) : choice.id.provider,
                                  modelName: result.model ?? choice.id.model,
                                  usage: result.usage, used: used.values.sorted { $0.number < $1.number },
                                  marked: reply.unverified)
        marks[message.id] = reply.unverified
        let chats = chats
        let old = asking.old.map(\.id), chat = asking.chat
        // A stopped turn is stored too, so the task that stores it is not the cancelled one.
        return await Task.detached {
            do {
                try await chats.append(message, to: chat)
                for id in old { try await chats.remove(id, from: chat) }
            } catch ChatStoreError.cannotKeep {
                // Asking again must not lose the old answer.
                guard old.isEmpty else { return false }
                var removed = message
                (removed.text, removed.state, removed.used, removed.marked) = ("", .removed, [], nil)
                try? await chats.append(removed, to: chat)
                return false
            } catch {
                // The chat was deleted meanwhile, so there is nothing to keep it in.
            }
            return true
        }.value
    }
}
