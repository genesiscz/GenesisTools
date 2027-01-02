// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantTestHelpers/ChatScript.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
//
//  ChatScript.swift
//  AssistantTestHelpers
//
//  A chat that plays a script, with its steps, and asks no model, so that a screen can be looked at without one. A
//  question with the word "fail" fails. One with the word "open" offers a page: "open all" offers several, "which" a
//  choice, and "sign in" a flagged address. "draft" offers a mail. What it shows stands in `ScriptedChat.Script`.
//

import GenesisKitAIBorder
import Foundation
import os

public actor ScriptedChat {
    /// Every word, address and model that the chat shows. The defaults name nothing of one app, so an app whose tests
    /// or pictures compare the words gives its own. The sources come from the app too, through `init`.
    public struct Script: Sendable {
        /// The models of the picker, at least one. The first one answers until another is chosen.
        public var models: [ChatChoice] = [
            Script.model("apple", nil, "Apple Intelligence", .thisMac, context: 4_096),
            Script.model("local", "general", "A model server on this Mac", .program("Ollama"),
                         problem: "Ollama does not answer.", context: 32_000),
            Script.model("cloud", "large", "Claude (Anthropic)", .internet("Anthropic"), name: "Claude Large",
                         efforts: ["low", "medium", "high", "xhigh", "max"], standard: "high", context: 1_000_000),
            Script.model("cloud", "small", "Claude (Anthropic)", .internet("Anthropic"), name: "Claude Small",
                         context: 200_000),
            Script.model("openai", "large", "GPT (OpenAI)", .internet("OpenAI"), name: "GPT Large",
                         efforts: ["low", "medium", "high"], standard: "medium", context: 400_000),
            Script.model("router", nil, "OpenRouter", .internet("OpenRouter"),
                         problem: "Add your OpenRouter API key under the settings of the app."),
        ]

        /// For a source that comes without a text or without an address.
        public var sourceText = "Invoice 2041, total 4,200 crowns, due on Friday."
        public var sourceAddress = "https://example.com/pay"
        /// For a source without a title.
        public var sourceTitle = "Source"

        /// The page of a source is at this address and its number.
        public var pageAddress = "https://example.com/pay"
        public var signInAddress = "https://example.com/login?token=\u{2022}\u{2022}\u{2022}"
        public var signInWarning = "This address signs you in, so it is always asked about."
        /// Where a page opens. Nil: the standard browser.
        public var browser: String?
        public var draft = Draft(kind: .mail, to: "alex@example.com", subject: "Lanterna", body: "Hello,",
                                 readFrom: ["alex@example.com": "Read from source [1]: “alex@example.com”"])

        public var activity: @Sendable (_ topic: String) -> String = { "Searching for \($0)" }
        public var planTitle = "Read the question"
        public var planAbout = "sources"
        public var planResult: @Sendable (_ topic: String) -> String = { "Look for \($0)." }
        public var thinkingTitle = "Thinking"
        public var thought: @Sendable (_ topic: String) -> String = {
            "The question asks about \($0). I search for it, then read what matches."
        }
        public var searchTitle: @Sendable (_ topic: String) -> String = { "Searched for \($0)" }
        /// When the search looked, such as "last week".
        public var searchTime = "any time"

        /// The first sentence of the answer. `cited` are the marks of the sources, such as "[1]".
        public var checked: @Sendable (_ cited: [String]) -> String = {
            "You looked at **three sources** about this \($0.first ?? "")."
        }
        /// The sentence that the check does not find in the sources.
        public var doubtful = "The total was 4,200 crowns."
        /// The rest of the answer, with every form that a screen draws.
        public var rest: @Sendable (_ cited: [String]) -> String = { cited in
            """
            - First the message \(cited.dropFirst().first ?? "")
            - Then the `invoice.pdf` file \(cited.dropFirst(2).first ?? "")
                - It was *not* paid yet

            | Item | Due | Total |
            |---|---|--:|
            | Paper | Friday | 4,200 |
            | Ink | Monday | 310 |

            ```sql
            SELECT total FROM invoice ORDER BY due_on;
            ```

            The page https://example.com/pay was open. [Not a link](https://example.com)
            """
        }
        public var checkTitle = "Checked the sentences against the sources"
        public var checkResult = "One sentence was not found in them."
        public var failure = "The model stopped with an error."
        public var offerTitle = "Offered to open a page"

        public init() {}

        private static func model(_ provider: String, _ id: String?, _ providerName: String,
                                  _ place: ChatDestination.Place, name: String? = nil, problem: String? = nil,
                                  efforts: [String] = [], standard: String? = nil, context: Int? = nil) -> ChatChoice {
            let name = name ?? id
            return ChatChoice(
                id: .init(provider: provider, model: id),
                name: name.map { "\(providerName): \($0)" } ?? providerName,
                destination: ChatDestination(place: place, model: providerName, problem: problem),
                provider: providerName, model: name, efforts: efforts, standardEffort: standard, contextTokens: context)
        }
    }

    private let script: Script
    let store: any ChatStoring
    /// The sources that answers point at.
    private let given: @Sendable () async -> [ChatSource]
    private let step: Duration
    /// Times the turn and its steps. A test of pictures stands it still.
    private let clock: @Sendable () -> Date
    /// Behind a lock, as in the real one: a stop right after the question counts for its answer.
    private let stopped = OSAllocatedUnfairLock(initialState: Set<ChatID>())
    private var chosen: [ChatID: ChatChoice.ID] = [:]
    private var efforts: [ChatID: String] = [:]
    /// Commands that were allowed for the chat.
    private var allowed: Set<String> = []
    private var kept: [UUID: (sources: [ChatSource], unverified: [Range<Int>], work: ChatWork,
                               orders: [ChatOrder])] = [:]
    /// Does what a card showed. Without one it only says that it did.
    private let runner: any CommandRunner
    private let offered: [ChatSkillRow]
    /// The skill of the last question of a chat, and the name under each answer that had one.
    private var lastSkill: [ChatID: ChatSkill.ID] = [:]
    private var named: [UUID: String] = [:]

    private struct Pretends: CommandRunner {
        func run(_ action: CommandAction) async -> CommandOutcome { .done(undo: nil) }
    }

    public init(store: any ChatStoring, step: Duration = .milliseconds(60), runner: (any CommandRunner)? = nil,
                skills: [ChatSkillRow] = [], script: Script = Script(), clock: @escaping @Sendable () -> Date = { Date() },
                sources: @escaping @Sendable () async -> [ChatSource]) {
        self.script = script
        self.store = store
        self.step = step
        self.clock = clock
        self.runner = runner ?? Pretends()
        offered = skills
        given = sources
    }

    private func page(_ source: ChatSource, flagged: Bool) -> CommandTarget {
        let address = "\(script.pageAddress)/\(source.number)"
        return CommandTarget(
            number: source.number, source: source.item.ref, seen: source.item.time, place: source.item.place,
            title: source.item.title ?? script.sourceTitle, detail: flagged ? script.signInAddress : address,
            action: .openPage(URL(string: address)!, browser: script.browser),
            warning: flagged ? script.signInWarning : nil)
    }

    private func order(for question: String, among sources: [ChatSource]) -> ChatOrder? {
        let words = question.lowercased()
        if words.contains("draft") {
            let draft = script.draft
            return ChatOrder(command: "mail.draft", targets: [CommandTarget(title: draft.name, detail: draft.summary,
                                                                            action: .draft(draft))])
        }
        guard words.contains("open"), let first = sources.first else { return nil }
        if words.contains("open all") {
            return ChatOrder(command: "page.openSeveral", targets: sources.map { page($0, flagged: false) })
        }
        if words.contains("which") {
            return ChatOrder(command: "page.open", targets: sources.map { page($0, flagged: false) }, isChoice: true)
        }
        return ChatOrder(command: "page.open", targets: [page(first, flagged: words.contains("sign in"))])
    }

    public func perform(_ order: UUID, targets: [Int], in chat: ChatID, as grant: CommandGrant) async -> ChatOrder? {
        guard var found = find(order) else { return nil }
        if grant == .chat { allowed.insert(found.order.command) }
        for index in targets where found.order.targets.indices.contains(index) {
            switch await runner.run(found.order.targets[index].action) {
            case .done(let undo): found.order.targets[index].state = .done(Date(), grant, undo: undo)
            case .failed(let reason): found.order.targets[index].state = .failed(reason)
            case .said(let text, let problem):
                found.order.targets[index].said = CommandSaid(text: text)
                found.order.targets[index].state = problem.map { .failed($0) } ?? .done(Date(), grant, undo: nil)
            }
        }
        return keep(found)
    }

    public func allowances(in chat: ChatID) -> Set<String> { allowed }

    public func revise(_ order: UUID, draft: Draft, in chat: ChatID) -> ChatOrder? {
        guard var found = find(order) else { return nil }
        found.order.targets[0].action = .draft(draft)
        found.order.targets[0].title = draft.name
        found.order.targets[0].detail = draft.summary
        return keep(found)
    }

    public func refuse(_ order: UUID, in chat: ChatID) -> ChatOrder? {
        guard var found = find(order) else { return nil }
        for index in found.order.targets.indices where found.order.targets[index].state == .offered {
            found.order.targets[index].state = .refused
        }
        return keep(found)
    }

    public func undo(_ order: UUID, target: Int, in chat: ChatID) async -> ChatOrder? {
        guard var found = find(order), found.order.targets.indices.contains(target),
              case .done(_, _, let undo?) = found.order.targets[target].state else { return nil }
        switch await runner.run(undo) {
        case .done, .said: found.order.targets[target].state = .undone
        case .failed(let reason): found.order.targets[target].state = .failed(reason)
        }
        return keep(found)
    }

    private func find(_ order: UUID) -> (answer: UUID, order: ChatOrder)? {
        for (answer, turn) in kept {
            if let found = turn.orders.first(where: { $0.id == order }) { return (answer, found) }
        }
        return nil
    }

    private func keep(_ found: (answer: UUID, order: ChatOrder)) -> ChatOrder {
        if let index = kept[found.answer]?.orders.firstIndex(where: { $0.id == found.order.id }) {
            kept[found.answer]?.orders[index] = found.order
        }
        return found.order
    }

    public func choices() -> [ChatChoice] { script.models }
    public func refreshChoices(for chat: ChatID, all: Bool) {}

    /// The level of thinking stays when the new model has it too.
    public func choose(_ choice: ChatChoice.ID, for chat: ChatID) {
        chosen[chat] = choice
        if let effort = efforts[chat], !pick(for: chat).choice.efforts.contains(effort) { efforts[chat] = nil }
    }

    public func choose(effort: String?, for chat: ChatID) { efforts[chat] = effort }

    public func pick(for chat: ChatID) -> ChatPick {
        ChatPick(choice: script.models.first { $0.id == chosen[chat] } ?? script.models[0], effort: efforts[chat])
    }

    public func destination(for chat: ChatID) -> ChatDestination {
        pick(for: chat).choice.destination
    }

    public nonisolated func stop(_ chat: ChatID) { stopped.withLock { _ = $0.insert(chat) } }
    private nonisolated func begins(_ chat: ChatID) { stopped.withLock { _ = $0.remove(chat) } }
    private nonisolated func isStopped(_ chat: ChatID) -> Bool { stopped.withLock { $0.contains(chat) } }

    public func outline(of chat: ChatID) async throws -> [ChatOutline] {
        try await store.messages(of: chat).map { message in
            ChatOutline(id: message.id, question: message.role == .person ? message.text : nil,
                        characters: message.text.count, sources: kept[message.id]?.sources.count ?? 0,
                        cited: kept[message.id]?.sources.count { $0.isCited } ?? 0)
        }
    }

    public nonisolated func checks(of chat: ChatID) -> AsyncStream<ChatCheck> { AsyncStream { $0.finish() } }

    public func entries(of chat: ChatID) async throws -> [ChatEntry] {
        try await store.messages(of: chat).map { message in
            var entry = ChatEntry(message: message, sources: kept[message.id]?.sources ?? [],
                                  unverified: kept[message.id]?.unverified ?? [], work: kept[message.id]?.work)
            entry.orders = kept[message.id]?.orders ?? []
            entry.skill = named[message.id]
            return entry
        }
    }

    public func skills(for chat: ChatID) -> [ChatSkillRow] { offered }

    public nonisolated func send(_ question: String, in chat: ChatID, with attachments: [ChatAttachment],
                                 skill: ChatSkill.ID?, model: ChatChoice.ID? = nil,
                                 writes: Bool = true) -> AsyncStream<ChatReply> {
        begins(chat)
        return AsyncStream { continuation in
            Task {
                await self.remember(skill, in: chat)
                if let model { await self.noteOnce(model) }
                await self.play(question, chat, storesQuestion: true, writes: writes, continuation)
                continuation.finish()
            }
        }
    }

    public nonisolated func askAgain(in chat: ChatID, with model: ChatChoice.ID?, skill: ChatSkill.ID? = nil,
                                     writes: Bool = true) -> AsyncStream<ChatReply> {
        begins(chat)
        return AsyncStream { continuation in
            Task {
                await self.noteOnce(model)
                if let skill { await self.remember(skill, in: chat) }
                await self.replay(chat, writes: writes, continuation)
                continuation.finish()
            }
        }
    }

    @discardableResult
    public func branch(_ chat: ChatID, upTo message: UUID, into new: ChatID, title: String) async throws -> ChatID {
        let messages = try await store.messages(of: chat)
        guard let end = messages.firstIndex(where: { $0.id == message }) else { throw ChatStoreError.gone(chat) }
        try await store.create(new, title: title, at: Date())
        for one in messages[...end] {
            let copy = ChatMessage(role: one.role, text: one.text, created: one.created, state: one.state,
                                   providerID: one.providerID, modelName: one.modelName, used: one.used)
            kept[copy.id] = kept[one.id]
            try await store.append(copy, to: new)
        }
        return new
    }

    private func remember(_ skill: ChatSkill.ID?, in chat: ChatID) { lastSkill[chat] = skill }

    /// What the last "Ask Again With" named, for the tests.
    public private(set) var askedWith: ChatChoice.ID?
    private func noteOnce(_ model: ChatChoice.ID?) { askedWith = model }

    private func replay(_ chat: ChatID, writes: Bool, _ out: AsyncStream<ChatReply>.Continuation) async {
        let messages = (try? await store.messages(of: chat)) ?? []
        guard let asked = messages.lastIndex(where: { $0.role == .person }) else { return }
        for message in messages[(asked + 1)...] { try? await store.remove(message.id, from: chat) }
        await play(messages[asked].text, chat, storesQuestion: false, writes: writes, out)
    }

    private func play(_ question: String, _ chat: ChatID, storesQuestion: Bool, writes: Bool,
                      _ out: AsyncStream<ChatReply>.Continuation) async {
        if storesQuestion {
            if (try? await store.messages(of: chat))?.isEmpty ?? true {
                try? await store.create(chat, title: String(question.prefix(60)), at: Date())
            }
            try? await store.append(ChatMessage(role: .person, text: question, created: Date()), to: chat)
        }
        let destination = destination(for: chat)
        var reply = ChatReply(id: UUID(), question: question, destination: destination)
        reply.skill = offered.first { $0.id == lastSkill[chat] }?.skill.name
        named[reply.id] = reply.skill
        reply.work = ChatWork(model: destination.model, effort: efforts[chat], began: clock())
        let topic = question.split(separator: " ").last.map(String.init) ?? question
        reply.activity = script.activity(topic)
        out.yield(reply)

        let sources = Array(await given().prefix(3)).map { source in
            var source = source
            if source.item.text.isEmpty { source.item.text = script.sourceText }
            source.item.address = source.item.address ?? URL(string: script.sourceAddress)
            source.isCited = false
            return source
        }
        await work(&reply, .plan, script.planTitle, [.init("about", script.planAbout), .init("words", topic)],
                   result: script.planResult(topic), out)
        await think(&reply, chat, script.thought(topic), out)
        reply.sources = sources
        await work(&reply, .lookup("search"), script.searchTitle(topic),
                   [.init("words", topic), .init("when", script.searchTime)], found: sources.map(\.number),
                   result: sources.map { "[\($0.number)] \($0.item.title ?? script.sourceTitle)\n\($0.item.text)" }
                       .joined(separator: "\n\n"), out)

        let cited = sources.map { "[\($0.number)]" }
        let doubtful = script.doubtful
        let text = "\(script.checked(cited)) \(doubtful)\n\n\(script.rest(cited))"
        let fails = question.localizedCaseInsensitiveContains("fail")
        reply.activity = nil
        // No model writes: what was found is the whole answer.
        let words = writes ? text.split(separator: " ", omittingEmptySubsequences: false) : []
        if !writes { reply.note = "Writing answers is off. These sources were found." }
        for (index, word) in words.enumerated() {
            if isStopped(chat) || (fails && index == 6) { break }
            reply.text += (index == 0 ? "" : " ") + word
            out.yield(reply)
            try? await Task.sleep(for: step)
        }
        if !isStopped(chat), !fails {
            await work(&reply, .check, script.checkTitle, [], result: script.checkResult, out)
        }
        reply.sources = sources.map { var source = $0; source.isCited = true; return source }
        if let range = reply.text.range(of: doubtful) {
            let start = reply.text.distance(from: reply.text.startIndex, to: range.lowerBound)
            reply.unverified = [start..<(start + doubtful.count)]
        }
        if isStopped(chat) {
            reply.state = .stopped
        } else if fails {
            reply.state = .failed
            reply.note = script.failure
        } else {
            reply.state = .complete
        }
        if destination.place != .thisMac {
            reply.sent = ChatSent(sources: sources.count, bytes: 4_100)
            reply.usage = ChatUsage(inputTokens: 1_240, outputTokens: 180, cost: 7_000)
            reply.work.sent = reply.sent
        }
        if reply.state == .complete, let order = order(for: question, among: reply.sources) {
            await work(&reply, .command(order.command), script.offerTitle,
                       order.targets.map { .init("address", $0.detail) }, result: "", out)
            reply.orders = [order]
        }
        reply.work.seconds = clock().timeIntervalSince(reply.work.began)
        kept[reply.id] = (reply.sources, reply.unverified, reply.work, reply.orders)
        let state: ChatMessage.State = switch reply.state {
        case .stopped: .stopped
        case .failed: .failed
        case .working, .complete: .complete
        }
        try? await store.append(ChatMessage(
            id: reply.id, role: .model, text: reply.text, created: Date(), state: state, modelName: destination.model,
            used: reply.sources.map { UsedSource(number: $0.number, source: $0.item.ref, time: $0.item.time, isCited: true) }),
            to: chat)
        out.yield(reply)
    }

    /// A step that runs for a moment and then has its result.
    private func work(_ reply: inout ChatReply, _ kind: ChatStep.Kind, _ title: String,
                      _ arguments: [ChatStep.Argument], found: [Int] = [], result: String,
                      _ out: AsyncStream<ChatReply>.Continuation) async {
        let began = clock()
        reply.work.steps.append(ChatStep(id: String(reply.work.steps.count), kind: kind, title: title, arguments: arguments,
                                         began: began))
        out.yield(reply)
        try? await Task.sleep(for: step * 4)
        let index = reply.work.steps.count - 1
        reply.work.steps[index].found = found
        reply.work.steps[index].result = result
        reply.work.steps[index].state = .done
        reply.work.steps[index].seconds = clock().timeIntervalSince(began)
        out.yield(reply)
    }

    /// The thinking grows word by word.
    private func think(_ reply: inout ChatReply, _ chat: ChatID, _ thought: String,
                       _ out: AsyncStream<ChatReply>.Continuation) async {
        let began = clock()
        reply.work.steps.append(ChatStep(id: String(reply.work.steps.count), kind: .thinking, title: script.thinkingTitle, began: began))
        let index = reply.work.steps.count - 1
        for word in thought.split(separator: " ") {
            if isStopped(chat) { break }
            reply.work.steps[index].result += (reply.work.steps[index].result.isEmpty ? "" : " ") + word
            out.yield(reply)
            try? await Task.sleep(for: step)
        }
        reply.work.steps[index].state = .done
        reply.work.steps[index].seconds = clock().timeIntervalSince(began)
        out.yield(reply)
    }
}
