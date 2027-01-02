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
    /// The parts that ask. None of them is in `request`: each one goes only after a card showed it.
    var rows: [AskedRow] = []
    var items: [PieceID: [SourceItem]] = [:]
    var turns: [PieceID: EarlierTurn] = [:]
    /// Writes the words of the rows that are left, each with its number.
    var turn: EngineTurn
    /// The id of the model, which a press names.
    var modelID = ""
    /// What goes along without a press.
    var opens: [SourceItem] = []
}

/// The card of a helper while it shows the parts that ask. It has the id of the card of the helper, and that one comes
/// back with the press or when the person leaves the parts out.
struct HelperCard {
    var chat: ChatID
    var order: ChatOrder
    var made: Prepared
}

extension ChatEngine {
    /// Every chat model that the settings hold, subscriptions and models on this Mac first, the paid ones last.
    func helperModels(for chat: ChatID) async -> [HelperModel] {
        await refreshChoices(for: chat, all: true)
        let found = choices().compactMap { choice -> HelperModel? in
            guard choice.destination.problem == nil,
                  let about = providers.first(where: { $0.about.id == choice.id.provider && $0 is any ChatProvider })?.about,
                  about.writes == .sentences else { return nil }
            let account = Self.account(of: about, named: choice.id.model)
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
        restoreHelper(order, in: chat)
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
        await readRules()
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
        let (told, turns) = try await earlier(asking, for: recipient, admitsAsking: true) { board.leftOut($0) }
        let asks = recipient == .thisMac ? [] : askingAnswers(messages, told: told)
        // One that asks is a row of the card and no part of the history before the press.
        let newest = turns.last
        let asked = newest?.id.map(asks.contains) == true ? newest : nil
        let last = asked == nil ? Array(turns.suffix(1)) : []
        let kind = EngineTurn.Kind(receiver: recipient, budget: ChatBudget.of(contextTokens: traits.contextTokens),
                                   askable: askable)
        let book = ChatNumbers(SourceBook(messages.flatMap(\.used), atLeast: highest))
        let open: @Sendable () async throws -> Released<EarlierChat> = {
            try await self.opened(asking, last, for: recipient, marking: board)
        }
        let turn = EngineTurn(asking, kind, board: board, book: book, now: setup.now, calendar: setup.calendar, open: open)
        var material: Material
        do {
            var unused = Result()
            material = try await self.material(for: ask.task, in: turn, readsNotes: false, &unused)
        } catch {
            await ended(turn.id)
            throw error
        }
        await ended(turn.id)
        var items: [PieceID: [SourceItem]] = [:], earlierTurns: [PieceID: EarlierTurn] = [:]
        var rows: [AskedRow] = [], opens: [SourceItem] = []
        let leftBefore = helperLeft[order] ?? []
        for one in material.pending {
            if !one.open.isEmpty {
                material.origins.insert(one.plugin.id)
                material.texts.append(rendered(one.open, in: turn))
                opens += one.open
            }
            for item in one.asks {
                let row = row(item, askable: turn.askable)
                if leftBefore.contains(row.piece.id) {
                    turn.leftOut(one.plugin.name)
                } else {
                    items[row.piece.id, default: []].append(item)
                    rows.append(row)
                }
            }
        }
        material.text = material.texts.joined(separator: "\n\n")
        if let asked, let id = asked.id {
            let shown = EarlierTurn(question: asked.question, answer: setup.covered(asked.answer), used: asked.used,
                                    staysHere: asked.staysHere)
            let piece = shown.piece(id)
            if leftBefore.contains(piece.id) {
                board.leftOut(String(localized: "Earlier answers"))
            } else {
                earlierTurns[piece.id] = shown
                rows.append(AskedRow(piece: piece, title: shown.question, place: String(localized: "Earlier answer"),
                                     text: shown.answer, why: String(localized: "It was made from things that ask."),
                                     whyAll: String(localized: "All of these were made from things that ask.")))
            }
        }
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
                            sources: sources, keepsHere: board.staysHere || request.staysHere, rows: AskedRow.merged(rows), items: items,
                            turns: earlierTurns, turn: turn, modelID: Self.modelID(chosen.id, traits.model), opens: opens)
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
    func askHelper(_ order: UUID, _ ask: HelperAsk, in chat: ChatID,
                   handing: (made: Prepared, press: Handover)? = nil) async -> (CommandOutcome, CommandSaid?) {
        if handing == nil { await prepareHelper(order, ask, in: chat) }
        guard let made = handing?.made ?? prepared[order], made.ask == ask else {
            return (.failed(String(localized: "Look at what goes along first, then press again.")), nil)
        }
        do {
            let released = try await release(made.request, to: made.recipient, handed: handing.map { [$0.press] })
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

    /// A press on a helper that has no package yet makes it. One that is paid for needs a look first.
    func prepareHelper(_ order: UUID, _ ask: HelperAsk, in chat: ChatID) async {
        guard prepared[order]?.ask != ask, ask.model != nil, find(order, in: chat)?.order.targets.first?.warning == nil
        else { return }
        _ = await package(order, task: nil, model: nil, in: chat)
    }

    // MARK: - What asks

    /// The press on a helper whose package leaves out parts that ask: its card becomes the card of a handover, with one
    /// row for each part. Nothing is sent. Nil: no part asks, or this is no helper.
    func showRows(of order: UUID, in chat: ChatID) async -> ChatOrder? {
        guard let found = find(order, in: chat), found.order.targets.count == 1,
              found.order.targets[0].state != .running,
              let ask = HelperAsk(action: found.order.targets[0].action) else { return nil }
        await prepareHelper(order, ask, in: chat)
        guard let made = prepared[order], made.ask == ask, !made.rows.isEmpty,
              var card = find(order, in: chat)?.order else { return nil }
        helperCards[order] = HelperCard(chat: chat, order: card, made: made)
        let who = "\(made.model.provider) · \(made.model.name)"
        card.command = HandoverCard.command
        card.app = who
        card.title = String(localized: "Send to \(who)?")
        card.targets = made.rows.map { row in
            var target = CommandTarget(source: row.piece.refs.count == 1 ? row.piece.refs.first : nil, place: row.place,
                                       title: row.title, detail: row.text, action: HandoverCard.turn, warning: row.why)
            target.seen = row.time
            target.characters = row.characters
            return target
        }
        let shared = Self.sayOnce(made.rows, on: &card.targets)
        switch ask.asker {
        case .person: card.notes = [String(localized: "You asked.")]
        case .app: card.notes = [String(localized: "The app asks, because the model of this Mac cannot answer.")]
        case .model(let why):
            card.notes = [String(localized: "The model asks for this.")]
            card.said = Self.line(setup.covered(why))
        }
        card.setting = Self.setting(of: made.rows)
        let about = providers.first { $0.about.id == made.model.id.provider }?.about
        if let account = Self.accountLine(made.model.account, of: about) { card.notes.append(account) }
        card.notes.append(String(localized: "The task: \(covered(made.request).question)"))
        if let shared { card.notes.append(shared) }
        if let open = openNote(made.opens) { card.notes.append(open) }
        if !made.request.history.isEmpty { card.notes.append(String(localized: "The last answer goes along.")) }
        let onCard = made.rows.count { if case .turn = $0.piece.id { true } else { false } }
        let asked = (try? await chats.messages(of: chat)).map(Self.answered) ?? 0
        if let behind = Self.behindNote(asked - made.request.history.count - onCard) { card.notes.append(behind) }
        card.ticked = Set(card.targets.indices)
        change(order, in: chat) { $0 = card }
        cardRefs[order] = (chat, Set(made.rows.flatMap(\.piece.refs)))
        return card
    }

    /// The card of the helper is a card of a helper again.
    func restoreHelper(_ order: UUID, in chat: ChatID) {
        guard let held = helperCards[order], held.chat == chat else { return }
        helperCards[order] = nil
        change(order, in: chat) { $0 = held.order }
    }

    /// "Leave these out": the helper's card comes back, and its next press sends without them.
    func leaveOutOfHelper(_ order: UUID, in chat: ChatID) -> ChatOrder? {
        guard let held = helperCards[order], held.chat == chat else { return nil }
        helperLeft[order, default: []].formUnion(held.made.rows.map(\.piece.id))
        // The package stays as it was shown, and it never held them.
        var made = held.made
        (made.rows, made.items, made.turns) = ([], [:], [:])
        prepared[order] = made
        restoreHelper(order, in: chat)
        return find(order, in: chat)?.order
    }

    /// The press of the card: one send to the helper, with exactly the rows that are ticked.
    func sendToHelper(_ order: UUID, targets: [Int], in chat: ChatID, as grant: CommandGrant) async -> ChatOrder? {
        guard let held = helperCards[order], held.chat == chat else { return nil }
        let places = Array(Set(targets).filter(held.made.rows.indices.contains)).sorted()
        guard !places.isEmpty, let ask = HelperAsk(action: held.order.targets[0].action) else {
            return find(order, in: chat)?.order
        }
        // Used up before anything waits, so that a second press finds nothing.
        restoreHelper(order, in: chat)
        change(order, in: chat) { $0.targets[0].state = .running }
        var made = held.made
        let chosen = places.map { made.rows[$0] }
        let ids = Set(chosen.map(\.piece.id))
        helperLeft[order, default: []].formUnion(made.rows.map(\.piece.id).filter { !ids.contains($0) })
        let items = chosen.flatMap { made.items[$0.piece.id] ?? [] }
        var request = made.request
        if !items.isEmpty {
            request.found = [request.found, rendered(items, in: made.turn)].filter { !$0.isEmpty }.joined(separator: "\n\n")
            request.items += items
            request.handed = items
            for (number, item) in made.turn.items { made.sources[number] = item }
        }
        for row in chosen {
            guard case .turn(let id) = row.piece.id, let turn = made.turns[row.piece.id] else { continue }
            request.asking[request.history.count] = id
            request.history.append(turn)
        }
        request.model = made.modelID
        made.request = request
        // An answer that was made from handed words goes to no model without a new card.
        made.keepsHere = true
        let press = Handover(pieces: chosen.flatMap(\.pieces), receiver: made.recipient, model: made.modelID, chat: nil)
        let sent = made
        let (outcome, said) = await turns.press(chat, {
            await self.askHelper(order, ask, in: chat, handing: (sent, press))
        })
        change(order, in: chat) {
            switch outcome {
            case .done, .said(_, nil): $0.targets[0].state = .done(setup.now(), grant, undo: nil)
            case .failed(let why), .said(_, let why?): $0.targets[0].state = .failed(why)
            }
            $0.targets[0].said = said
        }
        prepared[order] = nil
        return find(order, in: chat)?.order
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
