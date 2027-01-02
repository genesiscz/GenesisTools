// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/ChatDoing.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import GenesisKitAIBorder
import Foundation

/// What a turn does or offers to do. Code finds the target in the facts of the sources: no model writes an address or a path.
extension ChatEngine {
    static let mostOrders = 5
    public static let mostTargets = 10
    /// Rows of a card that asks which one.
    public static let mostRows = 5

    /// What one turn knows when it acts.
    public struct Doing: Sendable {
        public let asking: Asking
        let turn: EngineTurn
        /// What the app read for this turn. Nil: it has no reader.
        public let read: TurnReading?
        public let board: Board
        /// What the request before this one in the same sentence acted on.
        public internal(set) var previous: [SourceRef] = []
    }

    /// For an extension of the app that has only the turn, such as the card of a line that the person typed. Nil for a
    /// turn that no engine made.
    public func doing(in turn: any ChatTurn) async throws -> Doing? {
        guard let turn = turn as? EngineTurn else { return nil }
        return try await doing(turn.asking, in: turn)
    }

    func doing(_ asking: Asking, in turn: EngineTurn) async throws -> Doing {
        Doing(asking: asking, turn: turn, read: try await reading?.begin(turn), board: turn.board)
    }

    /// The model asked for a command.
    func act(_ call: ToolCall, _ asking: Asking, in turn: EngineTurn) async throws -> ToolResult {
        let doing = try await doing(asking, in: turn)
        let result = await command(call, doing)
        await settle(turn, doing.read)
        return result
    }

    /// What a command or a small model read by itself, for the check and for the mark of the answer.
    func settle(_ turn: EngineTurn, _ read: TurnReading?) async {
        guard let read else { return }
        turn.set(totals: await read.totals())
        if await read.staysHere() { turn.board.stayHere() }
    }

    // MARK: - Read by code

    /// A request that code reads goes to no model, so it may act on all that the person sees.
    func commandByCode(_ requests: [CommandWords], _ asking: Asking, in turn: EngineTurn, plan: ChatPlan, _ result: inout Result) async throws {
        let doing = try await doing(asking, in: turn)
        do { try await commandByCode(requests, doing, plan: plan, &result) } catch {
            await settle(turn, doing.read)
            throw error
        }
        await settle(turn, doing.read)
    }

    private func commandByCode(_ requests: [CommandWords], _ doing: Doing, plan: ChatPlan, _ result: inout Result) async throws {
        await doing.read?.actForThePerson()
        doing.board.change { $0.leftOut = [] }
        let shown = try await items(Set(doing.asking.before.flatMap(\.used).map(\.source)), for: .thisMac)
        let turns = ChatHistory.turns(doing.asking.before, shown: Set(shown.keys))
        guard requests.count > 1 else {
            for intent in requests { try await command(intent, doing, plan: plan, turns: turns, &result) }
            return
        }
        // Each request has its own search, rule, card and line. One that fails does not stop the next.
        let chat = doing.asking.chat, answer = doing.board.reply.id
        var lines: [String] = []
        var previous: [SourceRef] = []
        for intent in requests.prefix(Self.mostOrders) {
            try Task.checkCancellation()
            let asked = doing.asking
            var one = Doing(asking: Asking(chat: chat, question: intent.said, attachments: asked.attachments,
                                           before: asked.before, all: asked.all, old: asked.old),
                            turn: doing.turn, read: doing.read, board: doing.board)
            one.previous = previous
            let had = kept[chat]?[answer]?.count ?? 0
            doing.board.change { $0.text = "" }
            do {
                try await command(intent, one, plan: plan, turns: turns, &result)
            } catch let error where error is CancellationError || error is any ReleaseRefusing {
                throw error
            } catch {
                doing.board.change { $0.text = String(localized: "I could not do this: \(intent.said)") }
            }
            lines.append(doing.board.reply.text)
            let made = (kept[chat]?[answer] ?? []).dropFirst(had).last
            previous = made.map { $0.isChoice ? [] : $0.targets.compactMap(\.source) } ?? []
            doing.board.change { $0.text = lines.joined(separator: "\n\n") }
        }
        let left = requests.dropFirst(Self.mostOrders).map(\.said)
        if !left.isEmpty {
            lines.append(String(localized: "I took the first \(Self.mostOrders). Ask again for: \(left.joined(separator: "; "))"))
        }
        doing.board.change { $0.text = lines.joined(separator: "\n\n") }
    }

    func commandWords(_ asking: Asking) async -> [CommandWords]? {
        let name = WordRules.fold(sentences.app).filter { !$0.isWhitespace }
        let found = CommandWords.readAll(asking.question, known: commands?.catalog.abouts, apps: await applications().recorded ?? [],
                                         ownNames: [name], pending: pendingChoice(in: asking.chat, after: asking.before)?.command)
        return found.isEmpty ? nil : found
    }

    /// The person asked in words that code reads. It answers with its own text, and no model is asked.
    func command(_ intent: CommandWords, _ doing: Doing, plan: ChatPlan, turns: [ChatHistory.Turn],
                 _ result: inout Result) async throws {
        result.isUnchecked = true
        guard let desk = commands, let command = desk.catalog.command(intent.command) else { return }
        var about = command.about
        await desk.prepare()
        let board = doing.board
        func say(_ text: String) { board.change { $0.text = text } }
        if let words = await reading?.onFiles(self, intent, doing) { return say(words) }
        let applications = await applications()
        var app = intent.app.map(applications.meant)

        var targets: [CommandTarget] = []
        var isChoice = false
        var offTime: String?
        /// The earlier answer whose words a target holds.
        var from: UUID?
        /// What was meant and has nothing for this command, as the answer names it.
        var leftOut: String?

        switch about.takes {
        case .time:
            targets = await command.targets(for: .time(minutes: intent.minutes), app: nil)
        case .draft:
            guard let words = intent.draft else { return }
            let draft = addressed(timed(words, question: intent.query), doing.asking.attachments)
            targets = await command.targets(for: .draft(draft), app: nil)
        case .choice, .named, .words:
            if let written = command as? any WrittenCommand { return try await written.answer(intent, doing, in: self) }
            // A command that does not read the words itself was read before any search, such as a line of a tool.
            // Only "the second one" comes here, after a card that asked which one.
            guard let reading = command as? any ReadingCommand else { return say(sentences.notFound) }
            if let subject = reading.subject(for: intent) { targets = await command.targets(for: subject, app: nil) }
        case .answer:
            // "I can open Mail" is no text to keep.
            if let last = turns.last(where: { !$0.answer.isEmpty && !didThings($0.id, in: doing.asking.chat) }) {
                targets = await command.targets(for: .answer(last.answer, question: last.question), app: nil)
                from = last.id
            }
            if targets.isEmpty { return say(String(localized: "There is no answer to take yet. Ask me something first.")) }
        case .app:
            let name = app ?? ""
            guard applications.isRecorded(name) else { return say(sentences.neverRecorded(name)) }
            targets = await command.targets(for: .app(name), app: nil)
        case .sources:
            let meant = if let reading {
                try await reading.meant(self, intent, command, doing, plan, turns, app)
            } else {
                try await owned(intent, command, doing, app: app)
            }
            switch meant {
            case .say(let words): return say(words)
            case .found(let found):
                (about, targets, isChoice) = (found.about, found.targets, found.isChoice)
                (offTime, leftOut) = (found.offTime, found.leftOut)
            }
        }

        if intent.wantsStandardBrowser { app = nil }
        targets = targets.map { target in
            var target = target
            if intent.wantsStandardBrowser, case .openPage(let url, _) = target.action { target.action = .openPage(url, browser: nil) }
            return target
        }
        if let reading { targets = reading.asAsked(targets, intent) }
        guard !targets.isEmpty else { return say(sentences.notFound) }
        guard desk.rules().level(of: about) != .off else { return say(switchedOff(about, desk.rules())) }
        let order = await offer(about, app: app, targets: targets, isChoice: isChoice, byPerson: offTime == nil, of: from, doing)
        var text = sentence(desk.catalog.command(about.id) ?? command, order, kind: intent.kind,
                            severalAllowed: (command as? any SeveralCommand).map { desk.rules().level(of: $0.several) != .off } ?? true)
        if let leftOut { text += " " + leftOut }
        if let offTime { text = offTime + " " + text }
        say(text)
    }

    /// Whether an answer did or offered something.
    private func didThings(_ answer: UUID?, in chat: ChatID) -> Bool {
        answer.flatMap { kept[chat]?[$0] }?.contains { !(commands?.catalog.command($0.command) is any KeepsTheText) } == true
    }

    /// The card that still asks which one, from the newest answer of the chat.
    public func pendingChoice(in chat: ChatID, after messages: [ChatMessage]) -> ChatOrder? {
        guard let order = lastOrder[chat], order.isChoice, order.targets.contains(where: { $0.state == .offered }),
              let answer = messages.last(where: { $0.role == .model })?.id,
              kept[chat]?[answer]?.contains(where: { $0.id == order.id }) == true else { return nil }
        return order
    }

    // MARK: - Asked by a model


    /// A model with tools asked for a command. It names sources by their numbers and nothing else. It runs only when
    /// the person asked for that kind of thing in their own words; everything else becomes a card.
    func command(_ call: ToolCall, _ doing: Doing) async -> ToolResult {
        func commandResult(_ call: ToolCall, _ text: String, isError: Bool = false) -> ToolResult {
            ToolResult(call: call, output: ToolOutput(text: text, items: []), of: setup.commandOrigin, isError: isError)
        }
        func wrong(_ words: String) -> ToolResult { commandResult(call, words, isError: true) }
        guard let desk = commands else { return wrong("There is no tool command.") }
        guard (lastTurnOrders(doing)) < Self.mostOrders else { return wrong("No more commands in this turn.") }
        await desk.prepare()
        guard let id = call.arguments["name"]?.stringValue, let command = desk.catalog.command(id) else {
            return wrong("There is no such command.")
        }
        var about = command.about
        let rules = desk.rules()
        guard rules.level(of: about) != .off else { return wrong("\(about.id) is switched off. Do not try it again.") }
        let request = CommandRequest(call, takes: about.takes)
        let typed = request.app
        let applications = await applications()
        var app: String?
        if let typed, about.takes != .time, about.takes != .answer {
            let name = applications.meant(typed)
            guard applications.isRecorded(name) || applications.isBrowser(name) && about.takes != .app else { return wrong("No application has the name \(typed.prefix(40)).") }
            app = name
        }
        var targets: [CommandTarget] = []
        var pointed: [Pointed] = []
        var from: UUID?
        switch about.takes {
        case .sources(let most):
            let named = if let reading {
                await reading.named(self, request, command, most, app, doing)
            } else {
                await owned(request, command, most: most, app: app, doing)
            }
            switch named {
            case .wrong(let words): return wrong(words)
            case .found(let found, let at): (targets, pointed) = (found, at)
            }
        case .app:
            guard let app else { return wrong("Give the name of the application in app.") }
            targets = await command.targets(for: .app(app), app: nil)
        case .words:
            return wrong("Only the person can ask for this. Do not try it again.")
        case .draft:
            guard let kind = Draft.Kind.of(command: about.id),
                  let made = await draft(call, kind: kind, doing),
                  var target = await command.targets(for: .draft(addressed(made.draft, doing.asking.attachments)), app: nil).first
            else { return wrong("to holds addresses only, with commas between them. No other field or header fits into it.") }
            target.source = made.source
            target.number = made.number
            targets = [target]
        case .choice(let parameter, _):
            guard let value = request.choice,
                  let target = await command.targets(for: .choice(value), app: nil).first else { return wrong(parameter.refusal) }
            targets = [target]
        case .named where about.id == AskHelper.about.id:
            guard !(kept[doing.asking.chat]?[doing.board.reply.id] ?? []).contains(where: { $0.command == about.id })
            else { return wrong("One helper for a question.") }
            let models = await helperModels(for: doing.asking.chat)
            let fallback = await defaultHelper(models, chat: doing.asking.chat)
            guard let target = AskHelper.target(call.arguments, models: models, fallback: fallback) else {
                return wrong("Give the task in task, at most \(HelperAsk.longestTask) characters.")
            }
            targets = [target]
        case .named(let parameter):
            guard let value = request.named else { return wrong(parameter.refusal) }
            if let why = (command as? any CheckingCommand)?.refusal(of: value) { return wrong(why) }
            guard let target = await command.targets(for: .asked(value), app: nil).first else { return wrong(parameter.refusal) }
            targets = [target]
        case .time:
            let minutes = request.minutes
            guard minutes.map({ (1...1_440).contains($0) }) ?? true else { return wrong("minutes is 1 to 1440.") }
            targets = await command.targets(for: .time(minutes: minutes), app: nil)
        case .answer:
            if let last = doing.asking.before.last(where: {
                $0.role == .model && !$0.text.isEmpty && $0.state != .removed && !didThings($0.id, in: doing.asking.chat)
            }) {
                targets = await command.targets(
                    for: .answer(last.text, question: doing.asking.before.last { $0.role == .person }?.text ?? ""), app: nil)
                from = last.id
            }
            if targets.isEmpty { return wrong("There is no earlier answer.") }
        }
        guard !targets.isEmpty else { return wrong("There is nothing to do.") }
        let pair = command as? any SeveralCommand
        if let pair, targets.count == 1 { about = pair.one }
        guard rules.level(of: about) != .off else { return wrong("\(about.id) is switched off. Do not try it again.") }
        let pages: Set<String> = pair.map { [$0.one.id, $0.several.id] } ?? []
        let earlier = kept[doing.asking.chat]?[doing.board.reply.id] ?? []
        // Each request of the person lets one call run by itself.
        let requests = await commandWords(doing.asking) ?? []
        var asksIt = false
        let turn = doing.board.reply.id
        for (index, intent) in requests.prefix(Self.mostOrders).enumerated() {
            let isSame = intent.command == about.id || pages.contains(intent.command) && pages.contains(about.id)
            let isSameApp = app == nil || intent.app.map(applications.meant) == app
            guard isSame, isSameApp, !(matched[turn]?.contains(index) ?? false) else { continue }
            var isMeant = true
            for one in pointed where isMeant { isMeant = await one.points(self, intent, doing) }
            // Looked at again: another call can have taken it while the words were compared.
            guard isMeant, !(matched[turn]?.contains(index) ?? false) else { continue }
            matched[turn, default: []].insert(index)
            asksIt = true
            break
        }
        // One page after the other would be several pages.
        if !asksIt, let pair, pages.contains(about.id), rules.level(of: pair.several) == .off,
           earlier.contains(where: { pages.contains($0.command) }) {
            return wrong("\(pair.several.id) is switched off, so only one page can be opened. Do not try it again.")
        }
        let order = await offer(about, app: app, targets: targets, isChoice: false, byPerson: asksIt, of: from, doing)
        let list = order.targets.compactMap { $0.number.map { "[\($0)]" } }.joined(separator: " ")
        switch order.targets[0].state {
        case .done: return commandResult(call, "Done \(list). The person sees it under your answer.")
        case .failed(let why):
            // Why can name a window, a file or a person. The card says it, and only a model of this Mac reads it.
            let said = doing.turn.receiver == .thisMac ? "It failed: \(why)" : "It failed. The card under your answer says why."
            return commandResult(call, said, isError: true)
        default:
            let about = list.isEmpty ? "it" : list
            return commandResult(call, "A card under your answer now asks the person about \(about). It is not done. "
                              + "Do not say that it was done.")
        }
    }

    private func lastTurnOrders(_ doing: Doing) -> Int { kept[doing.asking.chat]?[doing.board.reply.id]?.count ?? 0 }

    // MARK: - The order

    /// Puts the order under the answer, and runs it when the person allows that and asked for it.
    public func offer(_ about: CommandAbout, app: String?, targets: [CommandTarget], isChoice: Bool, byPerson: Bool,
                       of answer: UUID? = nil, title: String? = nil, mixesKinds: Bool = false, showsFiles: Bool = false,
                      note: String? = nil, _ doing: Doing) async -> ChatOrder {
        let chat = doing.asking.chat, message = doing.board.reply.id
        var order = ChatOrder(command: about.id, app: app, targets: targets, isChoice: isChoice, answer: answer,
                              title: title ?? (isChoice ? about.choiceHead : nil) ?? about.head,
                              mixesKinds: mixesKinds, showsFiles: showsFiles)
        order.symbol = about.symbol
        order.detailIsCode = about.detailIsCode
        order.note = note
        keep(order, in: chat, message: message)
        var grant: CommandGrant?
        // An answer that is asked for again does nothing a second time by itself.
        if byPerson, doing.asking.old.isEmpty, !isChoice, targets.count == 1, targets[0].warning == nil, about.ceiling == .always, let desk = commands {
            if desk.rules().level(of: about) == .always { grant = .always }
            else if isAllowed(about, in: chat, desk.rules()) { grant = .chat }
        }
        // One step for each thing. A card that asks which one has one step for all of them.
        let words = commands?.catalog.command(about.id)
        let offered = words?.stepTitle(app: app, isDone: false) ?? about.title
        let done = words?.stepTitle(app: app, isDone: true) ?? about.title
        let steps = (isChoice ? [targets.indices] : targets.indices.map { $0..<$0 + 1 }).map { places in
            doing.board.begin(.command(about.id), offered,
                              places.map { ChatStep.Argument(argumentName(targets[$0].action), Self.oneLine(targets[$0].detail)) },
                              command: ChatStep.Command(order: order.id, place: isChoice ? nil : places.lowerBound,
                                                        offered: offered, done: done))
        }
        doing.board.change { $0.orders = self.kept[chat]?[message] ?? [] }
        if let grant, !Task.isCancelled { _ = await run(order.id, targets: [0], in: chat, as: grant) }
        let now = find(order.id, in: chat)?.order ?? order
        for (place, step) in steps.enumerated() {
            let own = isChoice ? Array(now.targets.indices) : [place]
            let isDone = own.contains { if case .done = now.targets[$0].state { true } else { false } }
            let failed = own.contains { if case .failed = now.targets[$0].state { true } else { false } }
            doing.board.end(step, title: isDone ? done : offered, found: own.compactMap { now.targets[$0].number },
                            state: failed ? .failed : .done)
        }
        doing.board.change { $0.orders = self.kept[chat]?[message] ?? [] }
        return now
    }

    // MARK: - Words

    /// The name of the argument of a step that holds the detail of a target.
    private func argumentName(_ action: CommandAction) -> String {
        if let reading { return reading.argumentName(action) }
        if HelperAsk(action: action) != nil { return "task" }
        return switch action {
        case .openPage: "address"
        case .showFolder, .openTerminal, .openInEditor, .openFile: "path"
        case .openApp: "app"
        case .draft: "draft"
        case .copy, .save, .own: "text"
        }
    }

    /// Several things on one card: it asks which, or it lists the pages to leave some out.
    private func severalSentence(_ about: CommandAbout, _ order: ChatOrder, kind: CommandWords.Kind,
                                 severalAllowed: Bool) -> String {
        if order.isChoice {
            let words = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"]
            let many = order.targets.count < words.count ? words[order.targets.count] : "\(order.targets.count)"
            // The preset of the commands on files.
            if about.preset == "files", order.targets.allSatisfy({ $0.number == nil }) {
                return String(localized: "\(many) files fit. Which one?")
            }
            guard about.id.hasPrefix("page.") else { return sentences.severalFit(many) }
            let noun = switch kind {
            case .pull: String(localized: "pull requests")
            case .issue: String(localized: "issues")
            case .other: String(localized: "pages")
            }
            return about.id == OpenPage.about.id && severalAllowed ? String(localized: "\(many) \(noun) fit. Which ones?")
                : String(localized: "\(many) \(noun) fit. Which one?")
        }
        return String(localized: "Here are the \(order.targets.count) pages. Leave out what you do not want.")
    }

    private static func oneLine(_ text: String) -> String { text.split(whereSeparator: \.isNewline).joined(separator: " ") }

    public func switchedOff(_ about: CommandAbout, _ rules: CommandRules = CommandRules()) -> String {
        rules.missing[about.id] ?? commands?.catalog.command(about.id)?.switchedOffWords()
            ?? String(localized: "“\(about.title)” is switched off for this chat. It can be allowed under Commands.")
    }

    /// What code says about the order. The card below it has the rest. One target is said by its command.
    public func sentence(_ command: any ChatCommand, _ order: ChatOrder, kind: CommandWords.Kind = .other,
                  severalAllowed: Bool = true) -> String {
        guard var first = order.targets.first else { return "" }
        first.unnamed = first.unnamed ?? sentences.unnamedSource
        var isDraft = false
        if case .draft = first.action { isDraft = true }
        if !isDraft, order.isChoice || order.targets.count > 1 {
            return severalSentence(command.about, order, kind: kind, severalAllowed: severalAllowed)
        }
        var isDone = false
        if case .done = first.state { isDone = true }
        return command.sentence(for: first, isDone: isDone) ?? command.about.title
    }
}
