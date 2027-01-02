// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/SmallTurn.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import Foundation
import GenesisKitAIBorder

/// One turn of a model with little room, such as the one of macOS. It cannot choose and use tools well, and it
/// repeats long material in place of an answer. So it only says what the question means and writes the sentences.
/// The plug-in that reads for it does the rest between the two: see `SmallModelReading`.
extension ChatEngine {
    func small(_ asking: Asking, _ writer: any ChatProvider, _ model: Model, _ turns: [ChatHistory.Turn],
               _ skill: PickedSkill?, _ turn: EngineTurn, reading: (plugin: AssistantPlugin, reader: any SmallModelReading),
               _ result: inout Result) async throws {
        let isOrder = commands == nil ? false : await commandWords(asking) != nil
        if !isOrder { try await readNotes(asking, in: turn, &result) }
        let read = try await self.reading?.begin(turn)
        do { try await small(asking, writer, model, turns, skill, read, turn, reading, &result) } catch {
            await settle(turn, read)
            throw error
        }
        await settle(turn, read)
    }

    /// The notes alone: this turn finds its own material.
    private func readNotes(_ asking: Asking, in turn: EngineTurn, _ result: inout Result) async throws {
        for plugin in plugins where plugin.id == .memory {
            for giver in plugin.sources {
                guard let found = try await giver.find(asking.question, in: turn) else { continue }
                if turn.receiver != .thisMac, found.staysHere { continue }
                take(found, of: plugin, in: turn, &result)
            }
        }
    }

    private func small(_ asking: Asking, _ writer: any ChatProvider, _ model: Model, _ turns: [ChatHistory.Turn],
                       _ skill: PickedSkill?, _ read: TurnReading?, _ turn: EngineTurn,
                       _ pair: (plugin: AssistantPlugin, reader: any SmallModelReading), _ result: inout Result) async throws {
        let board = turn.board
        let (plugin, reader) = pair
        let history = Array(turns.suffix(3))
        var asking = asking
        asking.question = await reader.whole(asking.question, after: history.map(\.question), attached: !asking.attachments.isEmpty)
        result.history = history.flatMap(\.used)
        let told = Set(result.history.map(\.source))
        let earlier = history.map { EarlierTurn(question: $0.question, answer: Self.shortened($0.answer), used: $0.used, staysHere: $0.staysHere) }
        // The last answer that named sources. One that found nothing in between does not end the topic.
        let telling = history.last { $0.used.contains(where: \.isCited) }

        // 1. What is asked for.
        let attached = asking.attachments.isEmpty ? "" : try await reader.attached(in: turn)
        let step = board.begin(.plan, sentences.understood,
                               activity: sentences.readingQuestion)
        // A hint is made of the words of its plug-in: one that stays here gives none to a model outside.
        var isOpen = false
        if case .afterRelease = leaving(of: plugin) { isOpen = true }
        let hint = model.recipient == .thisMac || isOpen ? reader.hint(for: asking.question) : nil
        var plan = ChatPlan(kind: .history, question: hint ?? asking.question)
        // Code reads a request to do something, so the model is not asked.
        if commands != nil, var requests = await commandWords(asking) {
            board.end(step, arguments: [ChatStep.Argument("question", asking.question), ChatStep.Argument("kind", "command")])
            // "The third one" can point at a list that stands a few answers up. No model reads this, so there is room.
            let doing = Doing(asking: asking, turn: turn, read: read, board: board)
            // The words of a mail are the one thing that it is asked for.
            if requests.count == 1, let draft = requests[0].draft, let wording = self.reading {
                requests[0].draft = try await wording.worded(self, draft, doing, writer, model)
            }
            try await commandByCode(requests, asking, in: turn, plan: plan, &result)
            return
        }
        do {
            plan = try await writer.plan(try await released(ChatRequest(
                instructions: reader.planning(in: turn), history: earlier.suffix(2), question: asking.question + (hint.map { "\nThe words one by one in English: \($0)" } ?? ""),
                isTyped: hint == nil, found: "", origins: [plugin.id], items: Self.named(told)), to: model, board))
        } catch is CancellationError {
            throw CancellationError()
        } catch let error where error is any ReleaseRefusing {
            throw error
        } catch {
            // Without a plan the words of the question are searched, as in the search field.
        }
        try Task.checkCancellation()
        let understood = try await reader.understand(plan, SmallAsk(
            question: asking.question, history: earlier, lastAnswer: history.last?.answer ?? "", lead: telling?.lead,
            model: model.about.name, attached: attached), in: turn)
        board.end(step, arguments: understood.arguments)

        // It would write words that only look like the language.
        if let language = understood.language, !(model.traits.languages ?? [language.code]).contains(language.code) {
            result.isUnchecked = true
            board.change {
                $0.text = self.sentences.cannotWrite(model.about.name, language.name)
            }
            // Or another model does just this one, when the person says yes.
            if let desk = commands, desk.rules().level(of: AskHelper.about) != .off,
               await offerHelper(HelperAsk(task: asking.question, asker: .app), byPerson: false,
                                 Doing(asking: asking, turn: turn, read: read, board: board)) != nil {
                board.change { $0.text += " " + self.sentences.helperCanAnswer }
            }
            return
        }

        // 2. Read it.
        var reading = try await understood.read()
        if let wanted = reading.wordsWanted {
            reading = try await wanted.use(await otherWords(wanted, of: plugin.id, writer, model, board))
        }
        turn.numberRest(reading.items, storedAnyway: result.behind)
        var handed: [SourceItem] = []
        let askable = turn.askable
        if model.recipient != .thisMac, reading.answer == nil, reading.items.contains(where: askable.allows) {
            let asks = reading.items.filter(askable.allows)
            let open = reading.items.filter { !askable.allows($0) && !$0.staysHere }
            let go = try await confirm(asks.map { row($0, askable: askable) }, to: model.recipient, about: model.about,
                                       model: model.id, modelAsks: false,
                                       opens: open, in: turn)
            handed = asks.filter { go.contains(Handover.piece(of: $0.covered(by: setup.covered)).id) }
            let items = open + handed
            turn.forget(Set(reading.items.map(\.ref)).subtracting(items.map(\.ref)))
            // Every word that the plug-in wrote can hold words of a row that the person took out.
            reading.text = (items.isEmpty ? [] : [rendered(items, in: turn)]
                            + (items.count < reading.items.count ? [Self.leftOutWords] : [])).joined(separator: "\n\n")
            if items.isEmpty { reading.text = Self.leftOutWords }
            (reading.items, reading.totals, reading.lines, reading.question) = (items, [], nil, nil)
            (reading.guide, reading.plain, reading.staysHere) = ("", "", false)
            if !handed.isEmpty {
                board.stayAsking()
                result.handedTo = (model.recipient, model.id)
            }
        }
        // Before the model writes, so that a stop and an error keep the mark.
        if handed.isEmpty, reading.staysHere || (!isOpen && askable.isEmpty) || keptHere(reading.items + reading.totals) {
            board.stayHere()
        }
        if let answer = reading.answer {
            // What code wrote needs no check.
            result.isUnchecked = true
            board.change { $0.text = answer }
            return
        }

        // 3. Write. Statements with their sources when there is something to cite, plain text otherwise.
        // An answer in another form was checked when it was written.
        result.isUnchecked = reading.lines == nil
        let instructions = reading.guide + Self.instructions(skill, notRead: setup.words.skillIsNotRead)
        let read = Set(reading.items.map(\.ref))
        let said = reading.question ?? asking.question
        var request = ChatRequest(
            instructions: instructions, notes: result.notes, history: Array(earlier.suffix(reading.earlierTurns)),
            question: said, isTyped: said == asking.question, found: reading.text, lines: reading.lines, origins: [plugin.id],
            items: reading.items + Self.named(told.union(result.noted.map(\.source)).subtracting(read)))
        board.change { $0.skill = skill?.name }
        request.blockName = setup.words.blockName
        request.chat = asking.chat
        request.model = model.id
        request.handed = handed
        request.tools = await specs(for: asking, model)
        request.origins.formUnion(result.noteGivers)
        request.foundStaysHere = reading.staysHere || reading.totals.contains(where: \.staysHere)
        for attempt in 0..<2 {
            do {
                try await write(writer, model, try await released(request, to: model, board), asking, turn, &result)
            } catch is ChatContextExceeded where attempt == 0 {
                request.found = String(request.found.prefix(request.found.count / 2))
                request.history = []
                continue
            }
            let text = board.reply.text
            guard !reading.mayRepeat && AnswerGuard.isCopied(text, from: reading.text, mark: setup.words.sourceMark) || text.isEmpty else { break }
            let isLast = attempt == 1
            let check = board.begin(.check, isLast ? sentences.listedInstead : sentences.askedOnceMore)
            board.change { $0.text = isLast ? reading.plain : "" }
            board.end(check, result: text.isEmpty ? sentences.wroteNothing : sentences.repeatedItself)
            // Of an attached text there is no list that could stand here.
            if isLast, reading.plain.isEmpty {
                result.isUnchecked = true
                board.change { $0.text = self.sentences.noOwnAnswer(model.about.name) }
                return
            }
            // Below the notes, where there are any.
            let again = " Write your own words. Never repeat a \(setup.words.blockName.one)."
            if result.notes.isEmpty { request.instructions = instructions + again } else { request.notes = result.notes + again }
        }
        let checked = try await reading.checked(
            AnswerGuard.once(AnswerGuard.withoutFalseMarks(board.reply.text, block: setup.words.blockName).trimmingCharacters(in: .whitespacesAndNewlines)))
        result.isUnchecked = checked.isUnchecked
        result.checked = checked.modelCharacters
        board.change { $0.text = checked.text }
    }

    /// What the plug-in wants beside the words of the question, from the model. Empty when the model has none.
    private func otherWords(_ wanted: SmallReading.WordsWanted, of plugin: PluginID, _ writer: any ChatProvider, _ model: Model,
                            _ board: Board) async -> [String] {
        do {
            return try await writer.otherWords(try await released(ChatRequest(
                instructions: wanted.guide, history: [], question: wanted.question, isTyped: false, found: "",
                origins: [plugin], items: wanted.items), to: model, board))
        } catch {
            return []
        }
    }

    public func released(_ request: ChatRequest, to model: Model, _ board: Board) async throws -> Released<ChatRequest> {
        let released = try await release(request, to: model.recipient)
        if model.recipient != .thisMac { board.sent(released.value.sources, bytes: released.value.bytes) }
        return released
    }

    /// A table or a long list of an earlier answer would fill the room.
    private static func shortened(_ answer: String) -> String {
        answer.count <= 700 ? answer : String(answer.prefix(700)) + " …"
    }

    /// The sources that a request names beside what was read: which they are, and nothing more.
    private static func named(_ refs: Set<SourceRef>) -> [SourceItem] {
        refs.map { SourceItem(ref: $0, time: .distantPast) }
    }
}
