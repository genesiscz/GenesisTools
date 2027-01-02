// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/Models.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import Foundation

// What a model gets: one question without a chat, and one turn of a chat.

/// One thing that a prompt is about, in the words that its owner made for a model.
public struct PromptItem: Sendable, Equatable {
    public var source: SourceRef?
    public var text: String
    /// Its title and its own words, for a model that quotes them word for word. Empty: there is nothing to quote.
    /// They leave only as parts of `text`.
    public var title: String
    public var quote: String
    /// It is one line of a block that holds several, such as the lines of a call. See `ModelPrompt.lineFrame`.
    public var isLine: Bool

    public init(source: SourceRef?, text: String, title: String = "", quote: String = "", isLine: Bool = false) {
        self.source = source
        self.text = text
        self.title = title
        self.quote = quote
        self.isLine = isLine
    }
}

/// One question without a chat: an answer, a heading, the lines of a page.
public struct ModelPrompt: RecordedContent, Equatable {
    /// What is asked of the model: sentences that answer, the groups of a day, or the lines of a page.
    public enum Kind: Sendable, Equatable { case answer, headings, lines }

    /// The lines before and after the block that holds several items, such as the marks around text of a source.
    public struct Frame: Sendable, Equatable {
        public var opening: String
        public var closing: String
        public init(opening: String, closing: String) {
            self.opening = opening
            self.closing = closing
        }
        func around(_ lines: [String]) -> String {
            opening + "\n" + lines.joined(separator: "\n").trimmingCharacters(in: .newlines) + "\n" + closing
        }
    }

    public var tool: String
    public var origins: Set<PluginID>
    /// Our own fixed words.
    public var instructions: String
    public var question: String
    public var items: [PromptItem]
    /// The most lines that the reply may have, for a model that can be told so.
    public var mostLines: Int
    public var staysHere: Bool
    /// What the prompt calls a thing that a sentence is made from, such as "moment" and "moments".
    public var sourceName = WordPair("source", "sources")
    public var kind: Kind
    public var lineFrame: Frame

    public init(tool: String = "ask", origins: Set<PluginID>, instructions: String, question: String, items: [PromptItem],
                mostLines: Int = 3, staysHere: Bool = false, kind: Kind = .answer,
                lineFrame: Frame = Frame(opening: "", closing: "")) {
        self.tool = tool
        self.origins = origins
        self.instructions = instructions
        self.question = question
        self.items = items
        self.mostLines = mostLines
        self.staysHere = staysHere
        self.kind = kind
        self.lineFrame = lineFrame
    }

    /// All of it as a model reads it.
    public var text: String { instructions + "\n\n" + body }

    /// The same without the instructions, for a model that takes them on their own. The number of an item is its place
    /// in `items`, from 1: those that stand alone come first.
    public var body: String {
        // The groups of a day are one numbered line each, in one block.
        if kind == .headings {
            let lines = items.filter { !$0.isLine }.enumerated().map { "\($0.offset + 1). \($0.element.text)" }
            return lineFrame.around(lines) + "\n\nQuestion: \(question)"
        }
        let name = sourceName.one.prefix(1).uppercased() + sourceName.one.dropFirst()
        let blocks = items.enumerated().filter { !$0.element.isLine }.map { "\(name) \($0.offset + 1): \($0.element.text)" }
        let lines = items.enumerated().filter(\.element.isLine).map { "Line \($0.offset + 1): \($0.element.text)" }
        let asked = kind == .lines ? "Task: \(question)" : "Question: \(question)"
        return (blocks + (lines.isEmpty ? [] : [lineFrame.around(lines)]) + [asked]).joined(separator: "\n\n")
    }

    /// How many numbers the model may name.
    public var numbered: Int { items.count }

    public var sources: Set<SourceRef> { Set(items.compactMap(\.source)) }
    /// The question and everything around the items. The instructions are fixed words.
    public var bytes: Int { body.utf8.count + 2 }

    public func covered(by cover: (String) -> String) -> ModelPrompt {
        var prompt = self
        prompt.question = cover(question)
        prompt.items = items.map {
            PromptItem(source: $0.source, text: cover($0.text), title: cover($0.title), quote: cover($0.quote),
                       isLine: $0.isLine)
        }
        return prompt
    }
}

/// What a plug-in of an app gets to read a question for a model with little room.
public struct SmallAsk: Sendable {
    /// The question in full: one that goes on from the last one holds what it points at.
    public var question: String
    /// The last turns of the chat, oldest first, with their answers as they go along, which can be cut short.
    public var history: [EarlierTurn]
    /// The last answer in full. Empty: there is none.
    public var lastAnswer: String
    /// The source that the last answer which named one put first.
    public var lead: SourceRef?
    /// The name of the model that writes.
    public var model: String
    /// What `SmallModelReading.attached` gave. Empty: nothing was attached.
    public var attached: String

    public init(question: String, history: [EarlierTurn], lastAnswer: String, lead: SourceRef?, model: String, attached: String) {
        self.question = question
        self.history = history
        self.lastAnswer = lastAnswer
        self.lead = lead
        self.model = model
        self.attached = attached
    }
}

/// How a question was understood, before anything is searched for. The engine shows it, and then asks for the reading.
public struct SmallUnderstood: Sendable {
    /// A language that the person asked to be written to, with its name for a sentence.
    public struct Language: Sendable, Equatable {
        public var code: String
        public var name: String

        public init(code: String, name: String) {
            self.code = code
            self.name = name
        }
    }

    public var kind: ChatPlan.Kind
    /// What the step of the plan shows.
    public var arguments: [ChatStep.Argument]
    public var language: Language?
    /// Reads what the question asks for. It is not called when the model cannot write the language.
    public var read: @Sendable () async throws -> SmallReading

    public init(kind: ChatPlan.Kind, arguments: [ChatStep.Argument], language: Language?,
                read: @escaping @Sendable () async throws -> SmallReading) {
        self.kind = kind
        self.arguments = arguments
        self.language = language
        self.read = read
    }
}

/// Reads for a small model, which can say what a question means and write sentences, and not choose tools. The engine asks
/// the model, asks once more, and checks what is every app's; the plug-in reads, and checks what it read.
///
/// No call has a default, for the same reason as in `SourceGiving`.
public protocol SmallModelReading: Sendable {
    /// The question written out when it only names another person or thing than the ones before it. The engine passes it
    /// to `hint` and, in `SmallAsk`, to `understand`. `attached`: the person attached something to it.
    func whole(_ question: String, after questions: [String], attached: Bool) async -> String
    /// What the person attached, as the model reads it. Empty: nothing was attached.
    func attached(in turn: any ChatTurn) async throws -> String
    /// The question in words that help a model to read it, such as one word for one of another language. Nil: none.
    func hint(for question: String) -> String?
    /// The instructions of the request that only says what a question means.
    func planning(in turn: any ChatTurn) -> String
    func understand(_ plan: ChatPlan, _ ask: SmallAsk, in turn: any ChatTurn) async throws -> SmallUnderstood
}

/// What code read for a small model, after the model said what the question means.
public struct SmallReading: Sendable {
    /// What the model may write from it.
    public struct Lines: Sendable, Equatable {
        /// The numbers of the sources that a statement may name.
        public var numbers: [Int]
        public var most: Int
        /// The first statement stands alone and the others are a list below it.
        public var isList: Bool

        public init(numbers: [Int], most: Int, isList: Bool = false) {
            self.numbers = numbers
            self.most = most
            self.isList = isList
        }
    }

    /// The text of the model after the checks of the plug-in.
    public struct Checked: Sendable, Equatable {
        public var text: String
        /// Not all of it is a sentence of the model from what was read, so the answer has no mark of its own.
        public var isUnchecked: Bool
        /// How much of the start of the answer the model wrote.
        public var modelCharacters: Int

        public init(text: String, isUnchecked: Bool, modelCharacters: Int) {
            self.text = text
            self.isUnchecked = isUnchecked
            self.modelCharacters = modelCharacters
        }
    }

    /// The reading needs other words before it is done: the model is asked once, and the plug-in chooses among them.
    public struct WordsWanted: Sendable {
        /// The instructions and the question of that request. The person did not type the question.
        public var guide: String
        public var question: String
        /// Everything that the two were made from, beside the words of the person. It has no default, because the door looks
        /// at these.
        public var items: [SourceItem]
        /// The finished reading. The words are what the model said, and none when it said nothing or failed.
        public var use: @Sendable ([String]) async throws -> SmallReading

        public init(guide: String, question: String, items: [SourceItem],
                    use: @escaping @Sendable ([String]) async throws -> SmallReading) {
            self.guide = guide
            self.question = question
            self.items = items
            self.use = use
        }
    }

    /// Set: the rest of this reading does not count.
    public var wordsWanted: WordsWanted?
    /// Code wrote the answer, and the model writes nothing.
    public var answer: String?
    /// For the model.
    public var text: String
    /// Everything that `text` was made from.
    public var items: [SourceItem]
    /// As in `ToolOutput`.
    public var totals: [SourceItem] = []
    public var staysHere = false
    /// The instructions of the request that writes.
    public var guide: String
    public var lines: Lines?
    /// The question as the model reads it well. Nil: as the person typed it.
    public var question: String?
    /// How many of the last turns of the chat go along.
    public var earlierTurns: Int
    /// What stands there when the model copies two times. Empty: there is nothing that could.
    public var plain: String
    /// A corrected text has most of its lines as they were.
    public var mayRepeat: Bool
    /// The check of the engine runs before it.
    public var checked: @Sendable (String) async throws -> Checked

    public init(text: String, items: [SourceItem], guide: String, lines: Lines?, question: String?, earlierTurns: Int,
                plain: String, mayRepeat: Bool, checked: @escaping @Sendable (String) async throws -> Checked) {
        self.text = text
        self.items = items
        self.guide = guide
        self.lines = lines
        self.question = question
        self.earlierTurns = earlierTurns
        self.plain = plain
        self.mayRepeat = mayRepeat
        self.checked = checked
    }

    /// An answer that code writes. No model writes.
    public init(answer: String) {
        self.init(text: "", items: [], guide: "", lines: nil, question: nil, earlierTurns: 0, plain: "", mayRepeat: false,
                  checked: { Checked(text: $0, isUnchecked: true, modelCharacters: 0) })
        self.answer = answer
    }

    /// A reading that waits for other words.
    public init(wordsWanted: WordsWanted) {
        self.init(answer: "")
        answer = nil
        self.wordsWanted = wordsWanted
    }
}

/// An earlier question with its answer.
public struct EarlierTurn: Sendable, Equatable {
    public var question: String
    public var answer: String
    public var used: [UsedSource]
    /// The answer has words that go to no model outside this Mac. A plug-in without sources leaves no other trace in it, so
    /// this has no default.
    public var staysHere: Bool

    public init(question: String, answer: String, used: [UsedSource], staysHere: Bool) {
        self.question = question
        self.answer = answer
        self.used = used
        self.staysHere = staysHere
    }
}

extension EarlierTurn {
    /// The part that an earlier question with its answer is: both as they go.
    package func piece(_ id: UUID) -> ReleasePiece {
        ReleasePiece(id: .turn(id), refs: used.map(\.source), text: question + "\n" + answer)
    }
}

/// Everything that a model gets for one turn, in the order in which a provider sends it. What an old answer used, and
/// whether it stays here, is read from `history` itself.
public struct ChatRequest: RecordedContent, Equatable {
    /// The fixed words of the app.
    public var instructions: String
    /// What plug-ins add to them: notes that the person asked to keep, and guides. A provider sends them below.
    public var notes: String
    public var history: [EarlierTurn]
    public var question: String
    /// False: a model or a plug-in wrote the question anew. Then it is covered and counted like everything that is not typed.
    public var isTyped: Bool
    public var found: String
    /// Set for a small model: what it may write.
    public var lines: SmallReading.Lines?
    /// What a small model is told the blocks of `found` are called. The engine gives `EngineWords.blockName`.
    public var blockName = WordPair("note", "notes")
    /// What the model may call.
    public var tools: [ToolSpec]
    public var origins: Set<PluginID>
    /// What `found` was made from.
    public var items: [SourceItem]
    /// What was found may not leave this Mac. It can say so without a source.
    public var foundStaysHere: Bool
    /// The chat that sends it.
    public package(set) var chat: ChatID?
    public package(set) var model: String?
    /// The things that ask and that a card let go. The kit wrote their words into `found`.
    package var handed: [SourceItem] = []
    /// The earlier answers of `history` that ask, by their place, each with the id of its part.
    package var asking: [Int: UUID] = [:]

    public init(instructions: String, notes: String = "", history: [EarlierTurn], question: String, isTyped: Bool = true,
                found: String, lines: SmallReading.Lines? = nil, tools: [ToolSpec] = [], origins: Set<PluginID>, items: [SourceItem],
                foundStaysHere: Bool = false) {
        self.instructions = instructions
        self.notes = notes
        self.history = history
        self.question = question
        self.isTyped = isTyped
        self.found = found
        self.lines = lines
        self.tools = tools
        self.origins = origins
        self.items = items
        self.foundStaysHere = foundStaysHere
    }

    /// The instructions of a request: the fixed words and what stands below them.
    public var system: String { instructions + notes }

    public var tool: String { "chat" }
    public var sources: Set<SourceRef> { Set(items.map(\.ref) + history.flatMap(\.used).map(\.source)) }
    public var staysHere: Bool {
        foundStaysHere || items.contains(where: \.staysHere) || history.contains(where: \.staysHere)
    }
    /// A thing counts only when its words truly stand in the request, as the card showed them.
    public var pieces: [ReleasePiece] {
        handed.map(Handover.piece).filter { found.contains($0.text) }
            + asking.sorted { $0.key < $1.key }.compactMap { place, id in
                history.indices.contains(place) ? history[place].piece(id) : nil
            }
    }
    /// Nil, so that no press opens it, when something that no part names may hold it here.
    public var staysFor: Set<SourceRef>? {
        guard staysHere else { return [] }
        let named = Set(pieces.flatMap(\.refs))
        let stays = Set(items.filter(\.staysHere).map(\.ref))
        let turns = history.enumerated().filter { $0.element.staysHere }
        // Words that stay and that no source names are opened by no press.
        if foundStaysHere || !stays.isSubset(of: named) || turns.contains(where: { asking[$0.offset] == nil || $0.element.used.isEmpty }) {
            return nil
        }
        return stays.union(turns.flatMap { $0.element.used.map(\.source) })
    }
    public var bytes: Int {
        history.reduce(notes.utf8.count + found.utf8.count + (isTyped ? 0 : question.utf8.count)
                       + tools.reduce(0) { $0 + $1.bytes }) {
            $0 + $1.question.utf8.count + $1.answer.utf8.count
        }
    }

    /// The questions stay as the person wrote them. Everything that came from somewhere else is covered.
    public func covered(by cover: (String) -> String) -> ChatRequest {
        var request = self
        (request.instructions, request.notes, request.found) = (cover(instructions), cover(notes), cover(found))
        request.handed = handed.map { $0.covered(by: cover) }
        if !isTyped { request.question = cover(question) }
        request.tools = tools.map { $0.covered(by: cover) }
        request.history = history.map {
            EarlierTurn(question: $0.question, answer: cover($0.answer), used: $0.used, staysHere: $0.staysHere)
        }
        return request
    }
}

public struct ProviderAbout: Sendable, Equatable {
    /// In the settings, the log and the place of the key. It never changes.
    public let id: String
    public let name: String
    /// What it is and what it cannot do, for the settings page. Where the text goes follows from `place`.
    public let summary: String
    public let place: Place
    public let writes: Writes
    /// The settings page draws them, so a provider brings no view.
    public let fields: [ProviderField]

    /// A rule of the service that the person should read before choosing it, and where it stands.
    public let rule: String
    public let ruleLink: URL?
    /// The text goes through a program between the app and the service, which keeps a copy unless it says that it does not.
    public let keepsCopyBetween: Bool
    /// Each question is paid for, with a key. No helper is chosen among these by itself.
    public let isPaidPerCall: Bool

    public enum Place: Sendable, Equatable { case thisMac, programOnThisMac, internet(host: String) }

    /// `quotes`: every line stands word for word in the item it names. The engine verifies that instead of the
    /// check of a written sentence. A provider of quotes on this Mac also answers when the chosen one cannot.
    public enum Writes: Sendable, Equatable { case sentences, quotes }

    public init(id: String, name: String, summary: String = "", place: Place, writes: Writes = .sentences,
                fields: [ProviderField] = [], rule: String = "", ruleLink: URL? = nil,
                keepsCopyBetween: Bool = false, isPaidPerCall: Bool = false) {
        self.isPaidPerCall = isPaidPerCall
        self.rule = rule
        self.ruleLink = ruleLink
        self.keepsCopyBetween = keepsCopyBetween
        self.id = id
        self.name = name
        self.summary = summary
        self.place = place
        self.writes = writes
        self.fields = fields
    }
}

public struct ProviderField: Sendable, Equatable {
    /// The id under which the values of a provider hold how hard its model thinks. It has no row in the settings: the
    /// chat offers the levels of the chosen model. A provider ignores a level that its model does not have.
    public static let effort = "effort"

    /// A key goes to the Keychain, never into the values.
    public enum Kind: Sendable, Equatable { case address(standard: String), model, key }

    public let id: String
    public let label: String
    public let kind: Kind

    public init(id: String, label: String, kind: Kind) {
        self.id = id
        self.label = label
        self.kind = kind
    }
}

public struct ModelTraits: Sendable, Equatable {
    /// Language codes such as "en". Nil: the model does not say.
    public var languages: Set<String>?
    public var contextTokens: Int
    /// For the picker, empty when there is nothing to choose.
    public var models: [ModelChoice]
    /// Why the chosen model cannot answer, as a sentence. The picker still needs `models`, so it is not thrown.
    public var problem: String?
    /// Fixed words that the provider adds after the instructions of each kind of prompt, for a model that must be
    /// told the form of its reply. They are part of the prompt, so "what was sent" shows them.
    public var forms: [ModelPrompt.Kind: String]
    /// Whether the chosen model can ask for tools in a chat. Without them it answers from the first search alone.
    public var usesTools: Bool
    /// A small model does one thing at a time: it says what to look for, the app looks, and then it writes. The
    /// others look by themselves with their tools.
    public var isSmall: Bool
    /// What answers with these settings. Nil when the provider has one model without a name.
    public var model: String?
    /// The list stands in for the one of the service, which is not asked before the access holds.
    public var isStandIn: Bool

    public init(languages: Set<String>?, contextTokens: Int, models: [ModelChoice] = [], problem: String? = nil,
                forms: [ModelPrompt.Kind: String] = [:], usesTools: Bool = false, isSmall: Bool = false,
                model: String? = nil, isStandIn: Bool = false) {
        self.model = model
        self.isStandIn = isStandIn
        self.isSmall = isSmall
        self.languages = languages
        self.contextTokens = contextTokens
        self.models = models
        self.problem = problem
        self.forms = forms
        self.usesTools = usesTools
    }
}

public struct ModelChoice: Sendable, Equatable {
    public let id: String
    public let leavesThisMac: Bool
    /// What a person reads in the picker.
    public var name: String
    /// How hard the model may think, the lightest first, in the words of its service. Empty: it has no levels.
    public var efforts: [String]
    /// The level it uses when none is asked for.
    public var standardEffort: String?
    public var contextTokens: Int?

    public init(id: String, leavesThisMac: Bool, name: String? = nil, efforts: [String] = [],
                standardEffort: String? = nil, contextTokens: Int? = nil) {
        self.id = id
        self.leavesThisMac = leavesThisMac
        self.name = name ?? id
        self.efforts = efforts
        self.standardEffort = standardEffort
        self.contextTokens = contextTokens
    }
}

public struct ModelReply: Sendable, Equatable {
    public var found: Bool?
    /// In order. All but the last are complete until the reply is.
    public var lines: [ModelLine]
    /// What the service counted, when it counts.
    public var usage: ChatUsage?

    public init(found: Bool?, lines: [ModelLine], usage: ChatUsage? = nil) {
        self.found = found
        self.lines = lines
        self.usage = usage
    }
}

public struct ModelLine: Sendable, Equatable {
    public var text: String
    /// Places in `ModelPrompt.items`, from 1.
    public var items: [Int]

    public init(text: String, items: [Int]) {
        self.text = text
        self.items = items
    }
}

/// Why a provider cannot answer, as a sentence for the person.
public struct ProviderProblem: Error, Sendable, Equatable {
    public let words: String
    /// The provider knows that no byte of the request left: nothing listens there, a key or an access is missing. A card
    /// says "Nothing went" only then. A connection that broke is no such case, so who does not know leaves it false.
    public var neverSent = false

    public init(words: String, neverSent: Bool = false) {
        self.words = words
        self.neverSent = neverSent
    }
}

/// One way to write an answer: a value in the list of the app.
///
/// A provider reads only what the door gave out, so it cannot send text that nobody allowed. The finding, the budget,
/// the check and the words that a person reads are not its part.
public protocol AnswerProvider: Sendable {
    var about: ProviderAbout { get }
    /// The same provider with the fields of `about`, as the person filled them.
    func filled(with values: [String: String]) -> Self
    /// Who would get the text now. It throws a sentence when the values cannot work.
    func recipient() throws(ProviderProblem) -> Receiver
    /// What the model can do now. It may ask a server, so it is never called while a view draws.
    func traits() async throws(ProviderProblem) -> ModelTraits
    /// The reply as it grows. A provider that cannot stream gives one value.
    func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error>
    /// Whether this Mac has what the provider needs, so that it is offered at all.
    func isOffered() -> Bool
}

extension AnswerProvider {
    public func isOffered() -> Bool { true }
}

/// A model that can hold a conversation and look things up. It gets text that was released to it and nothing else, and
/// what it looks up comes through `run`, which releases each result before the model sees it. The limits, the
/// check of the sentences and the numbers of the sources are in the engine, so that no provider can leave them out.
public protocol ChatProvider: AnswerProvider {
    /// One turn. The provider owns how its service asks for tools: it calls `run` for each call and goes on with the
    /// result. A provider calls `run` between two requests, because `run` can wait for a person. The stream ends when the answer is complete. Ending the stream early must end the work of the service.
    func chat(_ request: Released<ChatRequest>,
              run: @escaping @Sendable (ToolCall) async throws -> Released<ToolResult>)
        -> AsyncThrowingStream<ChatEvent, any Error>
    /// What a small model says to look for, before it gets any source but what the earlier answers hold. Only a
    /// provider whose traits say `isSmall` is asked.
    ///
    /// This and `otherWords` may have a default, because no provider is an actor: an actor that answers without the word
    /// `async` would lose its own answer to the default.
    func plan(_ request: Released<ChatRequest>) async throws -> ChatPlan
    /// Words that a page about the same thing could show in place of those of the question, the likeliest first. Asked
    /// when a search found little. Empty for a provider that searches again by itself.
    func otherWords(_ request: Released<ChatRequest>) async throws -> [String]
}

extension ChatProvider {
    public func plan(_ request: Released<ChatRequest>) async throws -> ChatPlan {
        ChatPlan(kind: .history, question: request.value.question)
    }

    public func otherWords(_ request: Released<ChatRequest>) async throws -> [String] { [] }
}
