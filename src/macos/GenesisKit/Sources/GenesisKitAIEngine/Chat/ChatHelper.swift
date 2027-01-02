// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/ChatHelper.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import GenesisKitAIBorder
import Foundation

/// What is kept of a package until the press.
struct Prepared {
    var ask: HelperAsk
    var request: ChatRequest
    var recipient: Receiver
    /// Filled with the values of the person and with the chosen model.
    var provider: any ChatProvider
    var model: HelperModel
    var sources: [Int: SourceItem]
    /// Something that may only stay on this Mac went into the request.
    var keepsHere: Bool
}

extension ChatEngine {
    /// Every chat model that the settings hold, subscriptions and models on this Mac first, the paid ones last.
    func helperModels(for chat: ChatID) async -> [HelperModel] {
        await refreshChoices(for: chat, all: true)
        let found = choices().compactMap { choice -> HelperModel? in
            guard choice.destination.problem == nil,
                  let about = providers.first(where: { $0.about.id == choice.id.provider && $0 is any ChatProvider })?.about,
                  about.writes == .sentences else { return nil }
            let account = about.keepsCopyBetween ? choice.id.model?.split(separator: "/").first.map(String.init) : nil
            return HelperModel(id: choice.id, name: choice.model ?? choice.name, provider: about.name,
                               account: account, isPaid: about.isPaidPerCall, destination: choice.destination)
        }
        return found.filter { !$0.isPaid } + found.filter(\.isPaid)
    }

    /// Never a paid one: the person picks that.
    func defaultHelper(_ models: [HelperModel], chat: ChatID) async -> ChatChoice.ID? {
        let free = models.filter { !$0.isPaid }
        if let lastHelper, free.contains(where: { $0.id == lastHelper }) { return lastHelper }
        let now = await pick(for: chat).choice.id
        return (free.first { $0.id != now && $0.id.provider != "apple" } ?? free.first)?.id
    }

    /// Makes, or makes again, what goes to the helper. A press sends exactly what the last call returned.
    public func helperPackage(_ order: UUID, task: String?, model: ChatChoice.ID?, in chat: ChatID) async
        -> HelperPackage? {
        // Nothing is made again under a helper that runs.
        guard find(order, in: chat)?.order.targets.first?.state != .running else { return nil }
        return await package(order, task: task, model: model, in: chat)
    }

    /// Also for the order that runs right now: a helper that needs no card gets its package only then.
    private func package(_ order: UUID, task: String?, model: ChatChoice.ID?, in chat: ChatID) async -> HelperPackage? {
        guard let found = find(order, in: chat), found.order.targets.count == 1,
              var ask = HelperAsk(action: found.order.targets[0].action) else { return nil }
        let models = await helperModels(for: chat)
        if let task { ask.task = task.trimmingCharacters(in: .whitespacesAndNewlines) }
        if let model { ask.model = model }
        if ask.model.map({ id in !models.contains { $0.id == id } }) ?? true {
            ask.model = await defaultHelper(models, chat: chat)
        }
        let chosen = models.first { $0.id == ask.model }
        var package = HelperPackage(order: found.order, models: models, model: ask.model, text: "", bytes: 0,
                                    sources: 0, leftOut: [], isPrivate: false, problem: nil)
        prepared[order] = nil
        let changed = AskHelper.warned(CommandTarget(title: ask.task, detail: ask.task, action: .askHelper(ask)),
                                       to: chosen)
        // An answer of an earlier press stays while nothing was changed.
        if found.order.targets[0].action != changed.action, found.order.targets[0].state != .running {
            setTarget(order, changed, in: chat)
        }
        package.order = find(order, in: chat)?.order ?? found.order
        guard !ask.task.isEmpty, ask.task.count <= HelperAsk.longestTask else {
            package.problem = String(localized: "The task is empty or too long.")
            return package
        }
        guard let chosen else {
            package.problem = models.isEmpty
                ? setup.words.noModelToAsk
                : String(localized: "Choose a model.")
            return package
        }
        do {
            let made = try await prepare(ask, chosen, order: order, chat: chat)
            prepared[order] = made.kept
            package.text = made.text
            package.bytes = made.text.utf8.count
            package.sources = Set(made.kept.request.sources).count
            package.leftOut = made.leftOut
            package.isPrivate = chosen.destination.place != .thisMac ? await remembersNothing(chat) : false
        } catch let problem as ProviderProblem {
            package.problem = problem.words
        } catch {
            package.problem = String(localized: "The text for the helper could not be made.")
        }
        return package
    }

    private struct Made {
        var kept: Prepared
        var text: String
        var leftOut: [String]
    }

    private func prepare(_ ask: HelperAsk, _ chosen: HelperModel, order: UUID, chat: ChatID) async throws -> Made {
        let settings = await settings()
        guard let standard = providers.first(where: { $0.about.id == chosen.id.provider }) as? any ChatProvider else {
            throw ProviderProblem(words: String(localized: "This model cannot be asked."))
        }
        var values = settings.providers[standard.about.id] ?? [:]
        if let model = chosen.id.model, let field = Self.modelField(of: standard) { values[field] = model }
        let provider = standard.filled(with: values)
        let recipient = try await receiver(of: provider, listed: standard.about)
        let traits = try await provider.traits()
        if let problem = traits.problem { throw ProviderProblem(words: problem) }
        do {
            if recipient != .thisMac { try await setup.access(recipient) }
        } catch {
            throw ProviderProblem(words: words(for: error, about: provider.about, receiver: recipient))
        }
        let messages = try await chats.messages(of: chat)
        let highest = try await chats.highestNumber(of: chat)
        let board = Board(ChatReply(id: UUID(), question: ask.task,
                                    destination: ChatDestination(place: .thisMac, model: "")), yield: { _ in })
        let asking = Asking(chat: chat, question: ask.task, attachments: attached[chat] ?? [], before: messages, all: messages, old: [])
        // The last answer comes along, when who gets the task may have its words.
        let (told, turns) = try await earlier(asking, for: recipient) { board.leftOut($0) }
        let last = Array(turns.suffix(1))
        let kind = EngineTurn.Kind(receiver: recipient, budget: ChatBudget.of(contextTokens: traits.contextTokens))
        let book = ChatNumbers(SourceBook(messages.flatMap(\.used), atLeast: highest))
        let open: @Sendable () async throws -> Released<EarlierChat> = {
            try await self.opened(asking, last, for: recipient, marking: board)
        }
        let turn = EngineTurn(asking, kind, board: board, book: book, now: setup.now, calendar: setup.calendar, open: open)
        let material: Material
        do {
            var unused = Result()
            material = try await self.material(for: ask.task, in: turn, readsNotes: false, &unused)
        } catch {
            await ended(turn.id)
            throw error
        }
        await ended(turn.id)
        var sources = turn.items
        for used in last.flatMap(\.used) where sources[used.number] == nil {
            sources[used.number] = told[used.source] ?? SourceItem(ref: used.source, time: used.time)
            sources[used.number]?.time = used.time
        }
        // The task can be the words of a model that read sources, so it counts as not typed: the door covers it too.
        let request = ChatRequest(
            instructions: sentences.helperInstructions(sentences.sourceMark),
            history: last.map { EarlierTurn(question: $0.question, answer: $0.answer, used: $0.used, staysHere: $0.staysHere) },
            question: ask.task, isTyped: false, found: material.text, origins: material.origins, items: Array(turn.items.values),
            foundStaysHere: material.staysHere)
        let kept = Prepared(ask: ask, request: request, recipient: recipient, provider: provider, model: chosen,
                            sources: sources, keepsHere: board.staysHere || request.staysHere)
        return Made(kept: kept, text: Self.shownText(covered(request)), leftOut: board.reply.leftOut)
    }

    /// The text as the door of the app gives it out.
    func covered(_ request: ChatRequest) -> ChatRequest { request.covered(by: setup.covered) }

    static func shownText(_ request: ChatRequest) -> String {
        var parts = [request.instructions]
        for turn in request.history { parts.append("Earlier question:\n\(turn.question)\nEarlier answer:\n\(turn.answer)") }
        parts.append("Task:\n" + request.question)
        if !request.found.isEmpty { parts.append(request.found) }
        return parts.joined(separator: "\n\n")
    }

    /// The press on the card, or a task that the person typed and allowed for a model on this Mac. The helper gets no
    /// tool, so it has no helper and does nothing.
    func askHelper(_ order: UUID, _ ask: HelperAsk, in chat: ChatID) async -> (CommandOutcome, CommandSaid?) {
        if prepared[order]?.ask != ask, ask.model != nil,
           find(order, in: chat)?.order.targets.first?.warning == nil {
            _ = await package(order, task: nil, model: nil, in: chat)
        }
        guard let made = prepared[order], made.ask == ask else {
            return (.failed(String(localized: "Look at what goes along first, then press again.")), nil)
        }
        do {
            let released = try await release(made.request, to: made.recipient)
            guard released.value == covered(made.request) else {
                return (.failed(String(localized: "What would go has changed. Look at it again.")), nil)
            }
            let began = ContinuousClock.now
            var raw = "", name = made.model.name
            let events = made.provider.chat(released, run: { _ in throw CancellationError() })
            for try await event in events {
                switch event {
                case .text(let more): raw += more
                case .model(let said): name = said
                case .thinking, .usage: break
                }
            }
            try Task.checkCancellation()
            try await stillThere(made.request.sources)
            let text = AnswerGuard.clean(Citations.keeping(Set(made.sources.keys), in: raw), mark: setup.words.sourceMark)
            guard !text.isEmpty else { return (.failed(String(localized: "The helper gave no answer.")), nil) }
            let unverified = Citations.unverified(text, sources: made.sources, totals: [], question: ask.task,
                                                  calendar: setup.calendar)
            let took = began.duration(to: .now).components.seconds
            let size = text.utf8.count
            var from = [name, made.model.account, String(localized: "\(Int(took)) s"),
                        ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file)]
                .compactMap { $0 }.joined(separator: " · ")
            if !unverified.isEmpty { from += " · " + String(localized: "\(unverified.count) sentences not found in a source") }
            if !made.model.isPaid { lastHelper = made.model.id }
            let cited = Set(Citations.numbers(in: text))
            if made.keepsHere, let answer = find(order, in: chat)?.message { keepHere(answer) }
            let said = CommandSaid(text: text, staysHere: made.recipient == .thisMac || made.keepsHere, from: from,
                                   used: Array(made.request.sources),
                                   sources: made.sources.keys.sorted().filter(cited.contains).map {
                                       "[\($0)] " + (made.sources[$0]?.title ?? made.sources[$0]?.place ?? "")
                                   })
            return (.done(undo: nil), said)
        } catch is CancellationError {
            return (.failed(String(localized: "It was stopped.")), nil)
        } catch let problem as ProviderProblem {
            return (.failed(problem.words), nil)
        } catch {
            if let refusal = Self.refusal(of: error) {
                return (.failed(words(for: refusal, about: made.provider.about, receiver: made.recipient)), nil)
            }
            return (.failed(String(localized: "The helper could not write an answer.")), nil)
        }
    }

    /// "Ask Opus to …" as the whole question: the card and the words for it. Nil when the words name no model, so the
    /// question goes on as usual.
    func typedHelper(_ asked: AskedHelper, in turn: any ChatTurn) async -> String? {
        guard let desk = commands, let turn = turn as? EngineTurn else { return nil }
        let models = await helperModels(for: turn.chat)
        let named = asked.isAnyone ? models : models.filter(asked.names)
        guard asked.isAnyone || !named.isEmpty else { return nil }
        let about = AskHelper.about
        guard desk.rules().level(of: about) != .off else { return switchedOff(about, desk.rules()) }
        var model = named.first { !$0.isPaid }?.id
        if model == nil || asked.isAnyone { model = await defaultHelper(named, chat: turn.chat) }
        guard let doing = try? await doing(turn.asking, in: turn),
              let order = await offerHelper(HelperAsk(task: asked.task, model: model, asker: .person), byPerson: true, doing),
              let command = desk.catalog.command(about.id) else { return "" }
        return sentence(command, order)
    }

    /// A card for a task, made for the person to look at. A model on this Mac that the person allowed runs it at once.
    func offerHelper(_ ask: HelperAsk, byPerson: Bool, _ doing: Doing) async -> ChatOrder? {
        guard var target = AskHelper().target(for: .helper(ask), app: nil) else { return nil }
        let models = await helperModels(for: doing.asking.chat)
        target = AskHelper.warned(target, to: models.first { $0.id == ask.model })
        return await offer(AskHelper.about, app: nil, targets: [target], isChoice: false, byPerson: byPerson, doing)
    }
}
