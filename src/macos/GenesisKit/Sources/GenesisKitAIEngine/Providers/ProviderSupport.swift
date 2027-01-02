// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/Providers/ProviderSupport.swift at 2027-01-02T01:14:03+01:00 at commit hash fcebc443bb5992b55a4bf1b0c9b43ab433b175b8
import Foundation
import GenesisKitAIBorder

/// What the providers of servers and services share: the form of a stream, of a tool and of a reply. What differs
/// between two services stays in their files.

// MARK: - Server-sent events

/// Server-sent events from pieces that may end anywhere, also in the middle of a character.
struct EventStream {
    private var rest = Data()
    private var lines: [String] = []

    /// The `data` of each event that this piece completed.
    mutating func add(_ piece: Data) -> [String] {
        rest.append(piece)
        var events: [String] = []
        while let end = rest.firstIndex(of: 0x0A) {
            var line = String(decoding: rest[rest.startIndex..<end], as: UTF8.self)
            rest = Data(rest[rest.index(after: end)...])
            if line.hasSuffix("\r") { line.removeLast() }
            if line.isEmpty {
                if !lines.isEmpty { events.append(lines.joined(separator: "\n")) }
                lines = []
            } else if line.hasPrefix("data:") {
                let data = line.dropFirst(5)
                lines.append(String(data.first == " " ? data.dropFirst() : data))
            }
        }
        return events
    }

    static func json(_ data: String) -> JSONValue? { JSONValue.parse(Data(data.utf8)) }
}

/// Parts a text that comes in pieces into what a model says and what it thinks aloud between `<think>` marks.
struct ThinkFilter {
    private var held = ""
    private var isInside = false
    private var hasThought = false

    mutating func add(_ piece: String) -> (shown: String, thought: String) {
        held += piece
        var shown = "", thought = ""
        while true {
            let mark = isInside ? "</think>" : "<think>"
            if let found = held.range(of: mark) {
                if isInside { thought += held[..<found.lowerBound] } else { shown += held[..<found.lowerBound] }
                // A second block is another part of the thinking.
                if !isInside, hasThought { thought += "\n\n" }
                held = String(held[found.upperBound...])
                hasThought = hasThought || isInside
                isInside.toggle()
                continue
            }
            // The end may be the start of a mark.
            let kept = (1..<mark.count).reversed().first { held.hasSuffix(mark.prefix($0)) } ?? 0
            if isInside { thought += held.dropLast(kept) } else { shown += held.dropLast(kept) }
            held = String(held.suffix(kept))
            return (shown, thought)
        }
    }

    mutating func finish() -> (shown: String, thought: String) {
        defer { held = "" }
        return isInside ? ("", held) : (held, "")
    }
}

/// The thinking of a turn as the window gets it: its parts stand apart by an empty line.
struct Thinking {
    private var hasSaid = false
    private var isNewPart = false

    /// What comes next is another part.
    mutating func startPart() { isNewPart = hasSaid }

    mutating func event(_ piece: String) -> ChatEvent? {
        guard !piece.isEmpty else { return nil }
        let text = isNewPart ? "\n\n" + piece : piece
        (hasSaid, isNewPart) = (true, false)
        return .thinking(text)
    }
}

// MARK: - JSON

extension JSONValue {
    var list: [JSONValue] {
        if case .array(let values) = self { values } else { [] }
    }

    var fields: [String: JSONValue] {
        if case .object(let fields) = self { fields } else { [:] }
    }

    func encoded() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(self)
    }

    var text: String { String(decoding: (try? encoded()) ?? Data(), as: UTF8.self) }

    /// The arguments of a tool call as the model wrote them. What is no object is passed on as it is, so that the
    /// engine can say what was wrong.
    static func arguments(_ written: String) -> [String: JSONValue] {
        if written.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return [:] }
        if case .object(let fields)? = JSONValue.parse(Data(written.utf8)) { return fields }
        return ["unreadable": .string(written)]
    }
}

extension ToolSpec {
    /// The JSON schema of the parameters.
    var schema: JSONValue {
        var properties: [String: JSONValue] = [:]
        for parameter in parameters {
            var field: [String: JSONValue] = ["description": .string(parameter.words)]
            switch parameter.kind {
            case .text: field["type"] = .string("string")
            case .number(let range):
                field["type"] = .string("integer")
                field["minimum"] = .int(range.lowerBound)
                field["maximum"] = .int(range.upperBound)
            }
            properties[parameter.name] = .object(field)
        }
        return .object(["type": .string("object"), "properties": .object(properties),
                        "required": .array(parameters.filter(\.isRequired).map { .string($0.name) })])
    }
}

extension ChatRequest {
    /// What the model reads as the newest message.
    var newest: String { found.isEmpty ? question : "\(question)\n\n\(found)" }
}

extension ProviderProblem {
    /// Said before the request leaves, so a card may say that nothing went.
    static func unsent(_ words: String) -> ProviderProblem { ProviderProblem(words: words, neverSent: true) }
}

/// A provider asks this before it sends to a service: was the text released for it?
func require(_ receiver: Receiver, isFor provider: String) throws(ProviderProblem) {
    guard receiver.address(for: provider) != nil else {
        throw ProviderProblem.unsent(String(localized: "This text may not go to a server."))
    }
}

/// Runs one lookup. What comes back was released to the one who gets this turn, or nothing goes on.
func lookUp(_ call: ToolCall, for receiver: Receiver,
            run: @Sendable (ToolCall) async throws -> Released<ToolResult>) async throws -> ToolResult {
    let result = try await run(call)
    guard result.receiver == receiver else {
        throw ProviderProblem(words: String(localized: "This text may not go to a server."))
    }
    return result.value
}

extension Released {
    /// The text in the form that a service reads. Only a provider makes one.
    func requestBody(_ form: (Value) throws -> Data) rethrows -> Released<RequestBody> {
        try map { RequestBody(try form($0)) }
    }
}

/// The most requests of one turn. The engine limits the lookups; this ends a model that asks on and on.
let mostRounds = 10

/// The turn of a provider as a stream that ends its work when nobody reads it.
func chatStream(_ turn: @escaping @Sendable (AsyncThrowingStream<ChatEvent, any Error>.Continuation) async throws -> Void)
    -> AsyncThrowingStream<ChatEvent, any Error> {
    AsyncThrowingStream { continuation in
        let task = Task {
            do {
                try await turn(continuation)
                continuation.finish()
            } catch {
                continuation.finish(throwing: error)
            }
        }
        continuation.onTermination = { _ in task.cancel() }
    }
}

/// A provider that answers a question in one piece.
func replyStream(_ reply: @escaping @Sendable () async throws -> ModelReply) -> AsyncThrowingStream<ModelReply, any Error> {
    AsyncThrowingStream { continuation in
        let task = Task {
            do {
                continuation.yield(try await reply())
                continuation.finish()
            } catch {
                continuation.finish(throwing: error)
            }
        }
        continuation.onTermination = { _ in task.cancel() }
    }
}

// MARK: - Models

/// How hard a model can think: the levels of its service in its words, the lightest first, and the one it uses unasked.
public struct ModelLevels: Sendable, Equatable {
    public var efforts: [String]
    public var standard: String?

    public init(efforts: [String] = [], standard: String? = nil) {
        self.efforts = efforts
        self.standard = standard
    }

    /// The level that the values ask for, when the model has it. Nil leaves the field out of the request.
    func chosen(_ values: [String: String]) -> String? {
        values[ProviderField.effort].flatMap { efforts.contains($0) ? $0 : nil }
    }
}

/// The row of a model, also under a name with a date after it.
func row<Row>(of model: String, in table: [String: Row]) -> Row? {
    if let found = table[model] { return found }
    return table.first { name, _ in
        guard model.hasPrefix(name + "-") else { return false }
        return model.dropFirst(name.count + 1).allSatisfy { $0.isNumber || $0 == "-" }
    }?.value
}

/// What a person reads in the picker for the id of a model.
public enum ModelName {
    /// "claude-opus-5-6" is "Claude Opus 5.6". A date at the end is left out.
    public static func claude(_ id: String) -> String {
        var parts = id.split(separator: "-").map(String.init)
        if parts.count > 1, parts.last?.count == 8, parts.last?.allSatisfy(\.isNumber) == true { parts.removeLast() }
        var words: [String] = []
        var isNumber = false
        for part in parts {
            let number = part.allSatisfy(\.isNumber)
            if number, isNumber { words[words.count - 1] += "." + part }
            else { words.append(number ? part : part.prefix(1).uppercased() + part.dropFirst()) }
            isNumber = number
        }
        return words.joined(separator: " ")
    }

    /// "gpt-6.3-astra" is "GPT-6.3 Astra".
    public static func gpt(_ id: String) -> String {
        let plain = id.replacingOccurrences(of: #"-\d{4}-\d{2}-\d{2}$"#, with: "", options: .regularExpression)
        let parts = plain.split(separator: "-").map(String.init)
        guard parts.count > 1, parts[0] == "gpt" else { return id }
        return (["GPT-" + parts[1]] + parts.dropFirst(2).map { $0.prefix(1).uppercased() + $0.dropFirst() })
            .joined(separator: " ")
    }

    /// A model of a server on this Mac, named as "name:tag": "qwen3.5:35b" is "qwen3.5 (35B)".
    public static func local(_ id: String) -> String {
        guard let colon = id.lastIndex(of: ":") else { return id }
        let name = String(id[..<colon])
        var tag = String(id[id.index(after: colon)...])
        if tag.hasSuffix("-cloud") { tag.removeLast(6) }
        if ["latest", "cloud"].contains(tag) { return name }
        let isSize = tag.range(of: #"^\d+(\.\d+)?[bm]$"#, options: .regularExpression) != nil
        return "\(name) (\(isSize ? tag.uppercased() : tag))"
    }
}

// MARK: - Prices

/// What one model costs, in US dollars for a million tokens, and what it can read.
public struct ModelPrice: Sendable, Equatable {
    public var input: Double
    public var output: Double
    public var cacheRead: Double
    public var cacheWrite: Double
    public var context: Int
    /// A request with more tokens of input than this costs more, all of it.
    public var longAbove: Int?
    public var longInput: Double
    public var longOutput: Double

    public init(input: Double, output: Double, cacheRead: Double, cacheWrite: Double, context: Int,
                longAbove: Int? = nil, longInput: Double = 1, longOutput: Double = 1) {
        self.input = input
        self.output = output
        self.cacheRead = cacheRead
        self.cacheWrite = cacheWrite
        self.context = context
        self.longAbove = longAbove
        self.longInput = longInput
        self.longOutput = longOutput
    }

    /// In millionths of a dollar. `input` holds the read and the written part of the cache.
    func cost(input tokens: Int, cacheRead read: Int, cacheWrite written: Int, output answer: Int) -> Int {
        let isLong = longAbove.map { tokens > $0 } ?? false
        let plain = Double(max(0, tokens - read - written))
        let sent = (plain * input + Double(read) * cacheRead + Double(written) * cacheWrite) * (isLong ? longInput : 1)
        return Int((sent + Double(answer) * output * (isLong ? longOutput : 1)).rounded())
    }

    static func of(_ model: String, in table: [String: ModelPrice]) -> ModelPrice? { row(of: model, in: table) }
}

/// The tokens of a turn, added up over its requests.
struct Spent {
    var input = 0
    var cached = 0
    var output = 0
    /// Nil once one request had a model with no known price.
    var cost: Int? = 0

    mutating func add(input: Int, cached: Int, output: Int, cost: Int?) {
        self.input += input
        self.cached += cached
        self.output += output
        self.cost = self.cost.flatMap { sum in cost.map { sum + $0 } }
    }

    var usage: ChatUsage { ChatUsage(inputTokens: input, cachedTokens: cached, outputTokens: output, cost: cost) }
}

/// The line under an answer: the price, or the tokens when the price is not known.
public enum UsageWords {
    public static func line(_ usage: ChatUsage) -> String {
        guard let cost = usage.cost else {
            let read = usage.inputTokens.formatted(), written = usage.outputTokens.formatted()
            return String(localized: "\(read) tokens read, \(written) written")
        }
        if cost < 10_000 { return String(localized: "less than $0.01") }
        let dollars = (Double(cost) / 1_000_000).formatted(.number.precision(.fractionLength(2))
            .locale(Locale(identifier: "en_US")))
        return String(localized: "about $\(dollars)")
    }
}

// MARK: - A service on the internet

/// The sentences for what went wrong with a service, the same for each company.
enum ServiceProblem {
    static func of(_ error: any Error, company: String, server: ServerClient) -> any Error {
        if error is CancellationError || error is AnswerOnThisMac || error is ProviderProblem || error is ChatContextExceeded || error is any ReleaseRefusing {
            return error
        }
        if error as? ServerError == .tooLong { return ChatContextExceeded() }
        let words = switch error as? ServerError {
        case .status(401): String(localized: "\(company) did not accept the API key. Enter it again under \(server.words.settings).")
        case .status(402): String(localized: "\(company) refused because of the billing of your account.")
        case .status(403): String(localized: "Your \(company) account may not use this.")
        case .status(404): String(localized: "\(company) does not have this model for your account.")
        case .status(429): String(localized: "\(company) refused because you reached a limit of your account. Try again later, or look at your limits and credit.")
        case .status(529), .status(503): String(localized: "\(company) is overloaded. Try again in a moment.")
        case .status(let status): String(localized: "\(company) answered with error \(status).")
        case .redirect: String(localized: "\(company) sends \(server.appName) to another address, which it does not follow.")
        case .timedOut: String(localized: "\(company) stopped answering.")
        case .tooLarge: String(localized: "The answer of \(company) was too long.")
        case .unreachable: String(localized: "\(company) could not be reached. Check the connection of this Mac.")
        default: String(localized: "The answer of \(company) could not be read.")
        }
        return ProviderProblem(words: words, neverSent: error as? ServerError == .notAllowed)
    }

    static func declined(_ company: String) -> ProviderProblem {
        ProviderProblem(words: String(localized: "\(company) declined to answer this."))
    }

    static func cut(_ company: String) -> ProviderProblem {
        ProviderProblem(words: String(localized: "The answer of \(company) ended before it was complete."))
    }

    static func noKey(_ company: String, _ words: ProviderWords) -> ProviderProblem {
        ProviderProblem.unsent(String(localized: "Add your \(company) API key under \(words.settings)."))
    }

    /// Said at the end of an answer that reached the limit of its length.
    static var shortened: String { "\n\n" + String(localized: "(The answer reached its length limit.)") }
}

// MARK: - The form of a single reply

/// A model that is asked for one answer is told this form, and a reply without it is still read.
enum ReplyForm {
    static let answer = #"""
    Reply with JSON only, in this form: {"found": true, "sentences": [{"text": "one short sentence", "moments": [1]}]}. \
    "moments" are the numbers of the moments that state the sentence. At most three sentences. When the moments do not \
    answer the question: {"found": false, "sentences": []}.
    """#

    static let headings = #"""
    Reply with JSON only, in this form: {"found": true, "sentences": [{"text": "name of a group", "moments": [1, 2]}]}. \
    One entry for each group, at most six. "moments" are the numbers of the lines in the group.
    """#

    /// Of a service that gets the form in words. A new kind of prompt is added here once.
    static let all: [ModelPrompt.Kind: String] = [.answer: answer, .headings: headings, .lines: lines]

    static let lines = #"""
    Reply with JSON only, in this form: {"found": true, "sentences": [{"text": "one line", "moments": [1]}]}. \
    "moments" are the numbers of the moments or lines that state it. At most eight entries.
    """#

    private struct Form: Decodable {
        struct Sentence: Decodable {
            let text: String
            let moments: [Int]?
        }
        let found: Bool?
        let sentences: [Sentence]
    }

    static var unreadable: ProviderProblem {
        ProviderProblem(words: String(localized: "The model's reply could not be read."))
    }

    static func read(_ written: String, items: [PromptItem], usage: ChatUsage? = nil) throws -> ModelReply {
        let content = written.replacingOccurrences(of: #"(?s)<think>.*?</think>"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let start = content.firstIndex(of: "{"), let end = content.lastIndex(of: "}"), start < end,
           let form = try? JSONDecoder().decode(Form.self, from: Data(content[start...end].utf8)) {
            return ModelReply(found: form.found, lines: form.sentences.map {
                ModelLine(text: $0.text, items: $0.moments ?? [])
            }, usage: usage)
        }
        // Half a form is not an answer. Anything else is read line by line.
        guard !content.isEmpty, !content.hasPrefix("{"), !content.hasPrefix("```") else { throw unreadable }
        return ModelReply(found: nil, lines: content.split(whereSeparator: \.isNewline).compactMap {
            line(String($0), items: items)
        }, usage: usage)
    }

    /// A line of free text: the sources it names, or the one that holds most of its words. The check of the engine
    /// then asks that source for every name and number.
    private static func line(_ raw: String, items: [PromptItem]) -> ModelLine? {
        var text = raw.replacingOccurrences(of: #"^\s*(?:[-*•]|\d+[.)])\s+"#, with: "", options: .regularExpression)
        var cited: [Int] = []
        let citation = /[\[(]\s*(?:[Mm]oments?\s*)?(\d+(?:\s*,\s*\d+)*)\s*[\])]/
        for match in text.matches(of: citation) {
            cited += match.1.split(separator: ",").compactMap { Int($0.trimmingCharacters(in: .whitespaces)) }
        }
        text = text.replacing(citation, with: "").replacingOccurrences(of: #"\s+([.,;!?])"#, with: "$1",
                                                                       options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return nil }
        return ModelLine(text: text, items: cited.isEmpty ? closest(to: text, among: items) : cited)
    }

    private static func closest(to line: String, among items: [PromptItem]) -> [Int] {
        func words(_ text: String) -> Set<String> {
            Set(text.split { !$0.isLetter && !$0.isNumber }.filter { $0.count > 2 || $0.first?.isNumber == true }
                .map { WordRules.fold(String($0)) })
        }
        let said = words(line)
        let shared = items.map { said.intersection(words($0.title + " " + $0.quote)).count }
        guard let most = shared.max(), most > 0, let first = shared.firstIndex(of: most) else { return [] }
        return [first + 1]
    }
}
