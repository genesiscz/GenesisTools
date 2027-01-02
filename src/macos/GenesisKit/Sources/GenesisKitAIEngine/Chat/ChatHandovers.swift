import Foundation
import GenesisKitAIBorder

/// How the person ended a card.
enum HandoverAnswer: Sendable, Equatable {
    case send([Int])
    case leaveOut
    case answerHere
    /// The question was stopped, the window closed or the chat deleted. Nothing leaves.
    case ended
}

/// The person chose the model of this Mac for this one answer.
struct AnswerOnThisMac: Error {}

/// One wait at a card. It is resumed exactly once: by a press, or by whatever ends the question.
final class HandoverWait: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<HandoverAnswer, Never>?
    private var answer: HandoverAnswer?

    /// The first answer counts. Every later one is dropped.
    func resolve(_ given: HandoverAnswer) {
        let waiting = lock.withLock { () -> CheckedContinuation<HandoverAnswer, Never>? in
            guard answer == nil else { return nil }
            answer = given
            defer { continuation = nil }
            return continuation
        }
        waiting?.resume(returning: given)
    }

    func value() async -> HandoverAnswer {
        await withTaskCancellationHandler {
            await withCheckedContinuation { waiting in
                let known = lock.withLock { () -> HandoverAnswer? in
                    if answer == nil { continuation = waiting }
                    return answer
                }
                if let known { waiting.resume(returning: known) }
            }
        } onCancel: {
            resolve(.ended)
        }
    }
}

/// Which things of the sources of this question may leave after a press. A value, because a turn reads it off the engine.
struct Askable: Sendable {
    /// The plug-in of each kind that can ask, with whether it asks for every thing of it. A kind that stays here is not in it.
    var kinds: [SourceKind: (name: String, always: Bool)] = [:]

    /// A thing of a source that stays here never asks, and neither does a note that the person kept on this Mac.
    func allows(_ item: SourceItem) -> Bool {
        kinds[item.ref.kind].map { $0.always || item.staysHere } ?? false
    }

    var isEmpty: Bool { kinds.isEmpty }
}

/// One row of a card: a thing of a source, or an earlier question with its answer.
struct AskedRow: Sendable {
    /// What goes, word for word.
    var piece: ReleasePiece
    var title: String
    var place: String
    var text: String
    var why: String
    /// The same for a card whose rows all have this reason.
    var whyAll: String
    /// The kind whose setting makes the row ask. Nil: a mark of this one thing, or an earlier answer.
    var setting: SourceKind?
    var time: Date?
    /// The other parts of the same name. The row shows their words too.
    var also: [ReleasePiece] = []

    var pieces: [ReleasePiece] { [piece] + also }
    var characters: Int { pieces.reduce(0) { $0 + $1.text.count } }

    /// One row for each name, which holds every text of it. What a press lets go is what the row showed.
    static func merged(_ rows: [AskedRow]) -> [AskedRow] {
        var merged: [AskedRow] = [], places: [PieceID: Int] = [:]
        for row in rows {
            guard let place = places[row.piece.id] else {
                places[row.piece.id] = merged.count
                merged.append(row)
                continue
            }
            if !merged[place].pieces.contains(row.piece) {
                merged[place].also.append(row.piece)
                merged[place].text += "\n\n" + row.text
            }
        }
        return merged
    }
}

extension ChatEngine {
    struct Unsent: Equatable {
        var order: UUID
        var places: Set<Int>
    }

    struct Waiting {
        var chat: ChatID
        var wait: HandoverWait
        var refs: Set<SourceRef>
    }

    // MARK: - What asks

    /// Empty for an app that gives no source the rule `afterYes`: then there is no card and no new word.
    var askable: Askable {
        var askable = Askable()
        guard rules.values.contains(where: { if case .afterYes = $0 { true } else { false } }) else { return askable }
        for plugin in plugins where plugin.id != .memory {
            let always: Bool
            switch leaving(of: plugin) {
            case .staysHere: continue
            case .afterYes: always = true
            case .afterRelease: always = false
            }
            for kind in plugin.sources.flatMap(\.kinds) { askable.kinds[kind] = (plugin.name, always) }
        }
        return askable
    }

    /// The account of a subscription that a model is billed to: the id of such a model starts with it. Nil: this provider
    /// has one way only, the one that the settings name.
    static func account(of about: ProviderAbout, named: String?) -> String? {
        guard about.keepsCopyBetween, let parts = named?.split(separator: "/"), parts.count > 1 else { return nil }
        return String(parts[0])
    }

    /// Two accounts of one plan have the same model and the same company, so every card of a handover says which one.
    /// Nil: a model server on this Mac has no account.
    static func accountLine(_ account: String?, of about: ProviderAbout?) -> String? {
        if account == nil, about?.place == .programOnThisMac { return nil }
        return String(localized: "Account: \(account ?? String(localized: "the one in Settings"))")
    }
    /// The words of a call of the model, as one short line without keys and passwords. It is one line, so that they
    /// cannot look like a line of the card. Nil: the call has no words.
    func words(of call: ToolCall) -> String? {
        let words = call.arguments.sorted { $0.key < $1.key }.compactMap(\.value.stringValue).joined(separator: ", ")
        return Self.line(setup.covered(words))
    }

    /// Without quotation marks, and without marks that are not drawn or turn the direction: with these the words could end
    /// their own line and write the next one.
    static func line(_ words: String) -> String? {
        let drawn = String(String.UnicodeScalarView(words.unicodeScalars.filter { one in
            one.properties.generalCategory != .format && !one.properties.isQuotationMark || "'’".unicodeScalars.contains(one)
        }))
        let line = drawn.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return line.isEmpty ? nil : String(line.prefix(300))
    }

    /// The reason of an app can begin with the same words, and then it says them alone.
    static func nothingWent(_ why: String) -> String {
        why.hasPrefix(String(localized: "Nothing went")) ? why : String(localized: "Nothing went. \(why)")
    }

    static var leftOutWords: String { "Something was left out by the owner." }

    static func modelID(_ id: ChatChoice.ID, _ named: String?) -> String { "\(id.provider)/\(id.model ?? named ?? "")" }

    /// The row of one thing: what the card shows is what goes.
    func row(_ item: SourceItem, askable: Askable) -> AskedRow {
        let shown = item.covered(by: setup.covered)
        let name = askable.kinds[item.ref.kind]?.name ?? ""
        // The card writes the time itself, beside the place.
        let from = [shown.place ?? name] + shown.facts.map { "\($0.name): \($0.value)" }
        // The setting of the source comes first: a source that asks each time marks every one of its rows, and the person
        // never set such a mark.
        let isSetting = askable.kinds[item.ref.kind]?.always == true
        return AskedRow(piece: Handover.piece(of: shown), title: shown.title ?? name,
                        place: from.joined(separator: " · "), text: shown.text,
                        why: isSetting ? String(localized: "\(name): asks each time.") : String(localized: "It is marked to ask before it goes."),
                        whyAll: isSetting ? String(localized: "\(name): asks each time.")
                            : String(localized: "All of these are marked to ask before they go."),
                        setting: isSetting ? item.ref.kind : nil,
                        time: shown.time == .distantPast ? nil : shown.time)
    }

    /// The setting that makes all of these rows ask. Nil: several do, or a mark does.
    static func setting(of rows: [AskedRow]) -> SourceKind? {
        let all = Set(rows.map(\.setting))
        return all.count == 1 ? all.first ?? nil : nil
    }

    /// Ten rows with the same reason say it once, in the head of the card. Gives the sentence for all of them, and takes
    /// it off the rows. A row whose reason differs keeps its own.
    static func sayOnce(_ rows: [AskedRow], on targets: inout [CommandTarget]) -> String? {
        guard let first = rows.first, rows.count > 1, rows.allSatisfy({ $0.why == first.why }) else { return nil }
        for place in targets.indices { targets[place].warning = nil }
        return first.whyAll
    }

    /// What goes without a question, with the names of its sources. Nil: nothing.
    func openNote(_ items: [SourceItem]) -> String? {
        guard !items.isEmpty else { return nil }
        let names = Set(items.map { item in
            plugins.first { $0.sources.contains { $0.kinds.contains(item.ref.kind) } }?.name ?? item.place ?? item.ref.kind.rawValue
        }).sorted().formatted(.list(type: .and))
        return items.count == 1 ? String(localized: "1 result that needs no question goes along too, from \(names).")
            : String(localized: "\(items.count) results that need no question go along too, from \(names).")
    }

    static func behindNote(_ count: Int) -> String? {
        guard count > 0 else { return nil }
        return count == 1 ? String(localized: "1 earlier answer stays in this chat and is not on this card.")
            : String(localized: "\(count) earlier answers stay in this chat and are not on this card.")
    }

    /// The earlier answers that this receiver neither hears nor sees on a card. Nil: none, or they cannot be read.
    private func stayingBehind(_ asking: Asking, for receiver: Receiver) async -> String? {
        guard let told = try? await earlier(asking, for: receiver, admitsAsking: true) else { return nil }
        return Self.behindNote(Self.answered(asking.before) - told.turns.count { $0.id != nil })
    }

    /// What a model reads of these things: the words that a card showed, each with its number. A plug-in's own text is
    /// never used when a row asks, because it can hold words of a row that the person took out.
    func rendered(_ items: [SourceItem], in turn: EngineTurn) -> String {
        zip(turn.numbers(of: items), items).map { "[\($0)] " + Handover.words(of: $1.covered(by: setup.covered)) }
            .joined(separator: "\n\n")
    }

    // MARK: - The card

    /// Waits for the press and gives the ids of the parts that may go. A part that a press of this chat covers goes
    /// without a card. What the person takes out makes no second card in this answer. Throws when the question ends while
    /// it waits.
    func confirm(_ rows: [AskedRow], to receiver: Receiver, about: ProviderAbout, model: String, modelAsks: Bool,
                 said: String? = nil, opens: [SourceItem], in turn: EngineTurn) async throws -> Set<PieceID> {
        let chat = turn.chat, board = turn.board, message = board.reply.id
        // Nobody is at a card, so none is made and nothing waits. A press that still holds was made for a question of the
        // person, and it does not count here.
        if unattended.contains(chat) {
            for row in rows {
                switch row.piece.id {
                case .ref(let ref): turn.leftOut(turn.askable.kinds[ref.kind]?.name ?? row.title)
                case .turn, .order: turn.leftOut(String(localized: "Earlier answers"))
                }
            }
            return []
        }
        var go: Set<PieceID> = [], open: [AskedRow] = []
        for row in AskedRow.merged(rows) {
            let holds = (handovers[chat] ?? []).contains {
                $0.holds(for: receiver, model: model, in: chat) && row.pieces.allSatisfy($0.covers)
            }
            if holds {
                go.insert(row.piece.id)
            } else if !(declined[message]?.contains(row.piece.id) ?? false),
                      !(modelAsks && leftOut[chat]?.contains(row.piece.id) ?? false) {
                open.append(row)
            }
        }
        guard !open.isEmpty else { return go }
        try Task.checkCancellation()

        let targets = open.map { row in
            var target = CommandTarget(source: row.piece.refs.count == 1 ? row.piece.refs.first : nil, place: row.place,
                                       title: row.title, detail: row.text, action: .own(row.title), warning: row.why)
            target.seen = row.time
            target.characters = row.characters
            return target
        }
        let who = [about.name, model.split(separator: "/").last.map(String.init)].compactMap { $0 }.joined(separator: " · ")
        // `model` starts with the id of the provider, and what the provider calls the model follows it.
        let account = Self.account(of: about, named: String(model.dropFirst(about.id.count + 1)))
        var order = ChatOrder(command: HandoverCard.command, app: who, targets: targets, title: String(localized: "Send to \(who)?"))
        let shared = Self.sayOnce(open, on: &order.targets)
        order.notes = [modelAsks ? String(localized: "The model asks for this.") : String(localized: "You asked."),
                       Self.accountLine(account, of: about), shared, openNote(opens)].compactMap { $0 }
        order.said = said
        order.setting = Self.setting(of: open)
        if let behind = await stayingBehind(turn.asking, for: receiver) { order.notes.append(behind) }
        let wait = HandoverWait()
        waiting[order.id] = Waiting(chat: chat, wait: wait, refs: Set(open.flatMap(\.piece.refs)))
        keep(order, in: chat, message: message)
        cardRefs[order.id] = (chat, Set(open.flatMap(\.piece.refs)))
        board.change {
            $0.orders = self.kept[chat]?[message] ?? []
            $0.activity = String(localized: "Waiting for you")
        }
        let answer = await wait.value()
        waiting[order.id] = nil
        switch answer {
        case .ended:
            settle(order.id, in: chat, board: board, sent: [])
            throw CancellationError()
        case .answerHere:
            settle(order.id, in: chat, board: board, sent: [])
            throw AnswerOnThisMac()
        case .leaveOut:
            settle(order.id, in: chat, board: board, sent: [])
            declined[message, default: []].formUnion(open.map(\.piece.id))
            leftOut[chat, default: []].formUnion(open.map(\.piece.id))
            return go
        case .send(let pressed):
            // A stop that came with the press wins.
            try Task.checkCancellation()
            let places = Set(pressed.filter(open.indices.contains))
            let sent = places.sorted().flatMap { open[$0].pieces }
            let kept = open.map(\.piece.id).filter { id in !sent.contains { $0.id == id } }
            declined[message, default: []].formUnion(kept)
            leftOut[chat, default: []].formUnion(kept)
            // What he let go now is no longer left out.
            leftOut[chat]?.subtract(sent.map(\.id))
            if !sent.isEmpty { handovers[chat, default: []].append(Handover(pieces: sent, receiver: receiver, model: model, chat: chat)) }
            settle(order.id, in: chat, board: board, sent: places)
            return go.union(sent.map(\.id))
        }
    }

    private func mark(_ order: UUID, in chat: ChatID, sent: Set<Int>) {
        var going = Set<Int>()
        change(order, in: chat) { card in
            for place in card.targets.indices where card.targets[place].state == .offered {
                card.targets[place].state = sent.contains(place) ? .running : .refused
                if sent.contains(place) { going.insert(place) }
            }
        }
        if !going.isEmpty { unsent[chat, default: []].append(Unsent(order: order, places: going)) }
    }

    /// The request that holds the words of these cards started, so their rows say "Sent".
    func carried(_ rows: [Unsent], in chat: ChatID, board: Board) {
        finishRows(rows, in: chat, board: board, state: .done(setup.now(), .once, undo: HandoverCard.takeBack))
    }

    /// The answer ended and no request took these rows.
    func notCarried(in chat: ChatID, board: Board, why: String) {
        finishRows(unsent[chat] ?? [], in: chat, board: board, state: .failed(Self.nothingWent(why)))
    }

    private func finishRows(_ rows: [Unsent], in chat: ChatID, board: Board, state: CommandTarget.State) {
        let open = rows.filter { unsent[chat]?.contains($0) == true }
        guard !open.isEmpty else { return }
        unsent[chat]?.removeAll(where: open.contains)
        for row in open {
            change(row.order, in: chat) { card in
                for place in row.places where card.targets.indices.contains(place) && card.targets[place].state == .running {
                    card.targets[place].state = state
                }
            }
        }
        board.change { $0.orders = self.kept[chat]?[$0.id] ?? $0.orders }
    }

    private func settle(_ order: UUID, in chat: ChatID, board: Board, sent: Set<Int>) {
        let message = board.reply.id
        mark(order, in: chat, sent: sent)
        board.change {
            $0.orders = self.kept[chat]?[message] ?? []
            $0.activity = nil
        }
    }

    /// A card let something go to a model inside a tool: the answer is one that was made from handed words.
    func handedOver(_ chat: ChatID, _ receiver: Receiver, _ model: String) { handedTo[chat] = (receiver, model) }

    // MARK: - The ends

    /// A press on the card of a handover. Nil: the order is no such card, or nothing waits for it.
    func pressHandover(_ order: UUID, _ answer: HandoverAnswer, in chat: ChatID) -> ChatOrder? {
        guard let one = waiting[order], one.chat == chat else { return nil }
        // A second press finds nothing, and the card that goes back is already as the press left it.
        waiting[order] = nil
        if case .send(let places) = answer { mark(order, in: chat, sent: Set(places)) } else { mark(order, in: chat, sent: []) }
        one.wait.resolve(answer)
        return find(order, in: chat)?.order
    }

    /// Nothing waits any more, and nothing leaves: the window closed, the app quits or a chat goes away.
    public func endHandovers(in chat: ChatID?) async {
        end(in: chat)
    }

    func end(in chat: ChatID?) {
        for one in waiting.values where chat == nil || one.chat == chat { one.wait.resolve(.ended) }
    }

    /// The person takes a press back: each press that holds this source ends, with all its other parts.
    func takeBack(_ ref: SourceRef, in chat: ChatID) {
        handovers[chat]?.removeAll { $0.refs.contains(ref) }
    }

    /// The app saw that a setting of these kinds changed, also one that was "stays here" only between two questions, which
    /// no rule read at a question can show. Each press that holds a thing of them ends, in every chat.
    public func endPresses(of kinds: Set<SourceKind>) {
        for (chat, presses) in handovers {
            handovers[chat] = presses.filter { press in !press.refs.contains { kinds.contains($0.kind) } }
        }
    }

    /// A chat that is deleted leaves nothing behind.
    func forgetHandovers(of chat: ChatID) {
        end(in: chat)
        handovers[chat] = nil
        leftOut[chat] = nil
        unsent[chat] = nil
        for (order, relay) in relays where relay.chat == chat { relays[order] = nil }
        for (order, held) in helperCards where held.chat == chat { helperCards[order] = nil }
    }

    public func erased(_ refs: Set<SourceRef>) async {
        dropHandovers(of: refs)
    }

    /// A source that was erased ends its presses, a card that shows it ends as "leave out", and no card shows its words.
    func dropHandovers(of gone: Set<SourceRef>) {
        for (order, card) in cardRefs where !card.refs.isDisjoint(with: gone) {
            restoreHelper(order, in: card.chat)
            relays[order] = nil
            cardRefs[order] = nil
            change(order, in: card.chat) { shown in
                guard shown.command == HandoverCard.command else { return }
                for place in shown.targets.indices {
                    var target = shown.targets[place]
                    (target.title, target.detail) = (String(localized: "Erased"), "")
                    (target.place, target.seen, target.source) = (nil, nil, nil)
                    // The action of a row can hold its title.
                    if target.action != HandoverCard.turn { target.action = .own(target.title) }
                    if target.state == .offered { target.state = .refused }
                    shown.targets[place] = target
                }
            }
        }
        for (order, made) in prepared where !Set(made.rows.flatMap(\.piece.refs)).union(made.request.sources).isDisjoint(with: gone) {
            prepared[order] = nil
        }
        for one in waiting.values where !one.refs.isDisjoint(with: gone) { one.wait.resolve(.leaveOut) }
        for (chat, presses) in handovers { handovers[chat] = presses.filter { $0.refs.isDisjoint(with: gone) } }
    }
}
