import Foundation
import GenesisKitAIBorder

/// A part of a chat on its way to another model or to an agent: the questions with their answers that the person left
/// ticked on the card. It leaves only through the door.
public struct RelayedChat: RecordedContent, Equatable {
    public var turns: [EarlierTurn]
    /// The id of each turn, in the same order.
    package var ids: [UUID]
    public package(set) var model: String?

    public var tool: String { "relay" }
    public var origins: Set<PluginID> { [] }
    public var sources: Set<SourceRef> { Set(turns.flatMap(\.used).map(\.source)) }
    /// What stays for a reason that no source names never gets on the card.
    public var staysHere: Bool { false }
    public var bytes: Int { turns.reduce(0) { $0 + $1.question.utf8.count + $1.answer.utf8.count } }
    /// Every turn is a part, so the press has to show every one of them.
    public var pieces: [ReleasePiece] { zip(turns, ids).map { $0.piece($1) } }

    public func covered(by cover: (String) -> String) -> RelayedChat {
        var other = self
        other.turns = turns.map {
            EarlierTurn(question: cover($0.question), answer: cover($0.answer), used: $0.used, staysHere: $0.staysHere)
        }
        return other
    }
}

/// What a card of a relay keeps until its press.
struct Relay {
    var chat: ChatID
    var receiver: RelayReceiver
    /// One for each row of the card, in its order, with the words that the row shows.
    var turns: [(id: UUID, turn: EarlierTurn)]
    /// Set for another model of the list: the press makes a new chat and sends nothing.
    var model: Continuation?

    struct Continuation {
        var choice: ChatChoice.ID
        /// The chat that the press makes.
        var chat: ChatID
    }
}

extension ChatEngine {
    public func offerRelay(to receiver: RelayReceiver, in chat: ChatID) async -> RelayCard? {
        guard setup.relay != nil else { return nil }
        return await relayCard(to: receiver, in: chat, model: nil)
    }

    /// Another model of the list. The engine does it itself, so it needs no closure of the app.
    public func offerHandOver(to choice: ChatChoice.ID, in chat: ChatID) async -> RelayCard? {
        guard await pick(for: chat).choice.id != choice, let model = await handOverModel(choice, in: chat) else { return nil }
        let name = [model.about.name, model.modelName].compactMap { $0 }.joined(separator: " ")
        let receiver = RelayReceiver(id: model.id, name: name, receiver: model.recipient, model: model.id,
                                     account: Self.account(of: model.about, named: String(model.id.dropFirst(model.about.id.count + 1))))
        return await relayCard(to: receiver, in: chat, model: Relay.Continuation(choice: choice, chat: ChatID()))
    }

    private func relayCard(to receiver: RelayReceiver, in chat: ChatID, model: Relay.Continuation?) async -> RelayCard? {
        guard let messages = try? await takeErased(try await chats.messages(of: chat), in: chat),
              let last = messages.last(where: { $0.role == .model }) else { return nil }
        await readRules()
        let refs = Set(messages.flatMap(\.used).map(\.source))
        // Read as this receiver may be told, also while the model of this Mac is chosen.
        guard let told = try? await items(refs, for: receiver.receiver) else { return nil }
        // A source that stays here, and an answer that stays for a reason that no row can show, are on no card.
        let closed = Set(refs.filter { ref in
            guard let item = told[ref] else { return true }
            return plugins.contains { plugin in
                plugin.sources.contains { $0.kinds.contains(ref.kind) } && leaving(of: plugin) == .staysHere
            } || item.staysHere && !askable.allows(item)
        })
        let asks = askingAnswers(messages, told: told)
        let outside = receiver.receiver != .thisMac
        let turns = ChatHistory.turns(messages, shown: Set(told.keys), staysHere: { self.staysHere($0) }) { message in
            !outside || (closed.isDisjoint(with: message.used.map(\.source))
                         && (asks.contains(message.id) || !self.staysHere(message)))
        }
        let shown: [(id: UUID, turn: EarlierTurn)] = turns.compactMap { turn in
            guard let id = turn.id else { return nil }
            return (id, EarlierTurn(question: setup.covered(turn.question), answer: setup.covered(turn.answer),
                                    used: turn.used, staysHere: turn.staysHere || outside && asks.contains(id)))
        }
        guard !shown.isEmpty else { return nil }
        let targets = shown.map { _, turn in
            CommandTarget(title: turn.question, detail: turn.question + "\n" + turn.answer, action: HandoverCard.turn,
                          // Nothing leaves for the model of this Mac, so there is nothing to warn of.
                          warning: outside && turn.staysHere ? String(localized: "It was made from things that ask.") : nil)
        }
        var order = ChatOrder(command: HandoverCard.command, app: receiver.name, targets: targets,
                              title: model == nil ? String(localized: "Send to \(receiver.name)?")
                                  : String(localized: "Continue with \(receiver.name)?"))
        let sender: String? = switch receiver.receiver {
        case .program(let address), .service(let address): address.provider
        case .thisMac, .app: nil
        }
        let about = providers.first { $0.about.id == sender }?.about
        let account = receiver.account ?? about.flatMap { about in
            Self.account(of: about, named: receiver.model.map { $0.hasPrefix(about.id + "/") ? String($0.dropFirst(about.id.count + 1)) : $0 })
        }
        order.notes = [String(localized: "You asked."), Self.accountLine(account, of: about) ?? "", receiver.detail].filter { !$0.isEmpty }
        if model != nil {
            order.notes.append(String(localized: "Opens a new chat with \(receiver.name). These go along with your first question."))
        }
        // An answer that is on no row is said, never left out in silence.
        if let behind = Self.behindNote(Self.answered(messages) - shown.count) { order.notes.append(behind) }
        order.ticked = [targets.count - 1]
        order.continues = model?.chat
        relays[order.id] = Relay(chat: chat, receiver: receiver, turns: shown, model: model)
        cardRefs[order.id] = (chat, Set(shown.flatMap(\.turn.used).map(\.source)))
        keep(order, in: chat, message: last.id)
        return RelayCard(message: last.id, order: order)
    }

    /// The questions of a chat that have an answer with words.
    static func answered(_ messages: [ChatMessage]) -> Int {
        var count = 0, isAsked = false
        for message in messages {
            if message.role == .person {
                isAsked = true
            } else if isAsked {
                isAsked = false
                if message.state == .complete || message.state == .stopped, !message.text.isEmpty { count += 1 }
            }
        }
        return count
    }

    /// The press of the card: one send, of exactly the rows that are ticked.
    func send(_ relay: Relay, of order: UUID, targets: [Int], as grant: CommandGrant) async -> ChatOrder? {
        let chat = relay.chat
        let places = Array(Set(targets).filter(relay.turns.indices.contains)).sorted()
        // Only rows that still wait: a card that was refused sends nothing, whatever presses it later.
        guard !places.isEmpty, let card = find(order, in: chat)?.order,
              places.allSatisfy({ card.targets[$0].state == .offered }) else { return find(order, in: chat)?.order }
        // Used up before anything waits, so that a second press finds nothing.
        relays[order] = nil
        change(order, in: chat) { card in
            for place in card.targets.indices { card.targets[place].state = places.contains(place) ? .running : .refused }
        }
        let chosen = places.map { relay.turns[$0] }
        let state: CommandTarget.State
        if let model = relay.model {
            do {
                try await continueChat(chat, into: model, with: chosen, for: relay.receiver)
                // A model of this Mac got no yes, so there is none to take back.
                state = .done(setup.now(), grant, undo: relay.receiver.receiver == .thisMac ? nil : HandoverCard.takeBack)
            } catch {
                state = .failed(String(localized: "No new chat was made. Look at the chat again and make a new card."))
            }
        } else if let run = setup.relay {
            var content = RelayedChat(turns: chosen.map(\.turn), ids: chosen.map(\.id), model: relay.receiver.model)
            content.model = relay.receiver.model
            let press = Handover(pieces: content.pieces, receiver: relay.receiver.receiver, model: relay.receiver.model, chat: nil)
            do {
                let released = try await release(content, to: relay.receiver.receiver, handed: [press])
                switch await turns.press(chat, { await run(released, relay.receiver) }) {
                case .done, .said(_, nil): state = .done(setup.now(), grant, undo: nil)
                case .failed(let why), .said(_, let why?): state = .failed(why)
                }
            } catch {
                state = .failed(String(localized: "It was not sent. Look at the chat again and make a new card."))
            }
        } else {
            state = .failed(String(localized: "It was not sent. Look at the chat again and make a new card."))
        }
        change(order, in: chat) { card in
            for place in places { card.targets[place].state = state }
        }
        return find(order, in: chat)?.order
    }

    /// The card no longer shows what would go.
    private struct Changed: Error {}

    /// The new chat of a hand-over. Nothing is sent: the ticked turns are copied with their sources and their marks, and
    /// the press counts as the yes for exactly these words, for this model, in that chat.
    private func continueChat(_ chat: ChatID, into model: Relay.Continuation, with chosen: [(id: UUID, turn: EarlierTurn)],
                              for receiver: RelayReceiver) async throws {
        let new = model.chat
        // The model is still the one that the card named, at the same address and with the same account.
        guard let now = await handOverModel(model.choice, in: chat), now.id == receiver.model,
              now.recipient.key == receiver.receiver.key else { throw Changed() }
        // A private chat makes a private chat. A store that was not told of the new one would write it to disk.
        if await remembersNothing(chat), !(await remembersNothing(new)) { throw Changed() }
        if await setup.offersNothing(chat), !(await setup.offersNothing(new)) { throw Changed() }
        let messages = try await takeErased(try await chats.messages(of: chat), in: chat)
        await readRules()
        let refs = Set(chosen.flatMap(\.turn.used).map(\.source))
        if receiver.receiver != .thisMac, !stayingKinds.isDisjoint(with: refs.map(\.kind)) { throw Changed() }
        try await stillThere(refs)
        var copies: [(question: ChatMessage, answer: ChatMessage, from: UUID)] = []
        for (id, shown) in chosen {
            guard let place = messages.firstIndex(where: { $0.id == id }),
                  let asked = messages[..<place].last(where: { $0.role == .person }) else { throw Changed() }
            let answer = messages[place]
            guard setup.covered(asked.text) == shown.question, setup.covered(answer.text) == shown.answer else { throw Changed() }
            // The words are the ones that the card showed.
            let copy = ChatMessage(role: .model, text: shown.answer, created: answer.created, state: answer.state,
                                   providerID: answer.providerID, modelName: answer.modelName, usage: answer.usage,
                                   used: answer.used, marked: shown.answer == answer.text ? answer.marked : nil)
            copies.append((ChatMessage(role: .person, text: shown.question, created: asked.created), copy, id))
        }
        let summaries = try await chats.chats(matching: "", updatedBefore: nil, limit: 10_000)
        let title = summaries.first { $0.id == chat }?.title ?? Self.title(chosen[0].turn.question)
        try await chats.create(new, title: title, at: setup.now())
        do {
            for one in copies {
                keepMarks(of: one.from, for: one.answer)
                try await chats.append(one.question, to: new)
                try await chats.append(one.answer, to: new)
            }
        } catch {
            try? await chats.delete(new)
            throw error
        }
        pickContinued(model.choice, from: chat, for: new, files: refs)
        guard receiver.receiver != .thisMac else { return }
        let pieces = zip(copies, chosen).map { copy, one in one.turn.piece(copy.answer.id) }
        handovers[new, default: []].append(Handover(pieces: pieces, receiver: receiver.receiver, model: receiver.model, chat: new))
    }
}
