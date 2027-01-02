// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/Providers/AnthropicProvider.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import Foundation
import os
import GenesisKitAIBorder

/// Claude, with the person's own API key. Plain HTTP to the Messages API: Swift has no official library.
///
/// Read on 2026-12-28 at platform.claude.com/docs: the version header, the events of a stream, the stop reasons, the
/// error codes and the list of models. The API keeps no conversation and has no switch for storing: what Anthropic
/// keeps is its own policy, 30 days for the covered models such as Claude Opus 5.6.
public struct AnthropicProvider: ChatProvider {
    static let company = "Anthropic"
    static let host = "api.anthropic.com"
    static let version = "2026-10-21"
    static let standardModel = "claude-opus-5-6"
    /// Room for what the model thinks and writes.
    static let mostTokens = 16_000
    /// The two highest levels think longer, and the thinking counts into the length of the reply.
    static let mostTokensAtHighest = 32_000

    static let efforts = ["low", "medium", "high", "xhigh", "max"]

    /// The thinking of a model is asked for in two ways: the model decides how much, or it gets a budget of tokens.
    public enum Thinks: Sendable { case adaptive, budget }
    /// What it may think before it writes, when a budget is asked for. It counts into `mostTokens`.
    static let thinkingTokens = 4_096

    public struct Abilities: Sendable {
        public var levels: ModelLevels
        public var thinks: Thinks?
        /// The `thinking` type that keeps the reply free of up-front thinking, for a model that has one.
        public var quiet: String?

        public init(levels: ModelLevels = ModelLevels(), thinks: Thinks? = nil, quiet: String? = nil) {
            self.levels = levels
            self.thinks = thinks
            self.quiet = quiet
        }
    }

    /// What the provider knows of the models without asking. An app with newer facts gives its own.
    public struct Table: Sendable {
        public var standardModel: String
        /// Offered before the access holds, the newest and best first.
        public var offered: [String]
        public var abilities: [String: Abilities]
        public var prices: [String: ModelPrice]
        /// Models that can hand a declined request to another model inside the same call.
        public var fallBack: [String]

        public init(standardModel: String, offered: [String], abilities: [String: Abilities],
                    prices: [String: ModelPrice], fallBack: [String]) {
            self.standardModel = standardModel
            self.offered = offered
            self.abilities = abilities
            self.prices = prices
            self.fallBack = fallBack
        }

        public static let standard = Table(standardModel: AnthropicProvider.standardModel,
                                           offered: AnthropicProvider.offered, abilities: AnthropicProvider.abilities,
                                           prices: AnthropicProvider.prices, fallBack: AnthropicProvider.fallBack)
    }

    /// What each model can be asked for, read on 2026-12-31 at platform.claude.com/docs (effort and thinking
    /// configuration). The list of the service says which levels a model has, but not the one it uses unasked.
    static let abilities: [String: Abilities] = {
        func adaptive(_ standard: String, quiet: String? = nil) -> Abilities {
            Abilities(levels: ModelLevels(efforts: efforts, standard: standard), thinks: .adaptive, quiet: quiet)
        }
        return [
            "claude-fable-5-2": adaptive("high"), "claude-opus-5-6": adaptive("medium"),
            "claude-opus-5-5": adaptive("medium"), "claude-opus-5": adaptive("high", quiet: "disabled"),
            "claude-sonnet-5-6": adaptive("medium"), "claude-sonnet-5-5": adaptive("high", quiet: "between_tools"),
            "claude-haiku-5-5": adaptive("medium", quiet: "disabled"),
            "claude-haiku-4-5": Abilities(thinks: .budget),
        ]
    }()

    /// Offered before the access holds, the newest and best first: no request goes to Anthropic then.
    static let offered = ["claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]

    /// What the list of the service said about a model that the table does not have.
    private static let learned = OSAllocatedUnfairLock(initialState: [String: Abilities]())

    /// US dollars for a million tokens, read on 2026-12-31 at
    /// https://platform.claude.com/docs/en/about-claude/pricing. A cache write lasts 5 minutes.
    static let prices: [String: ModelPrice] = [
        "claude-fable-5-2": ModelPrice(input: 8, output: 40, cacheRead: 0.20, cacheWrite: 10, context: 1_000_000),
        "claude-opus-5-6": ModelPrice(input: 4, output: 20, cacheRead: 0.20, cacheWrite: 5, context: 1_000_000),
        "claude-opus-5-5": ModelPrice(input: 4, output: 20, cacheRead: 0.20, cacheWrite: 5, context: 1_000_000),
        "claude-opus-5": ModelPrice(input: 5, output: 25, cacheRead: 0.50, cacheWrite: 6.25, context: 1_000_000),
        "claude-sonnet-5-6": ModelPrice(input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.5, context: 1_000_000),
        "claude-sonnet-5-5": ModelPrice(input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.5, context: 1_000_000),
        "claude-haiku-5-5": ModelPrice(input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125,
                                       context: 1_000_000, longAbove: 100_000, longInput: 5, longOutput: 5),
        "claude-haiku-4-5": ModelPrice(input: 1, output: 5, cacheRead: 0.10, cacheWrite: 1.25, context: 200_000),
    ]

    /// Models that can hand a declined request to another model inside the same call.
    private static let fallBack = ["claude-fable-5", "claude-opus-5", "claude-sonnet-5-5", "claude-sonnet-5-6"]

    public static let about = ProviderAbout(
        id: "anthropic", name: String(localized: "Claude (Anthropic)"),
        summary: String(localized: "Anthropic's models, with your own API key. Claude Opus 5.6 keeps what it gets for 30 days. You pay Anthropic for each question."),
        place: .internet(host: host),
        fields: [ProviderField(id: "key", label: String(localized: "API key"), kind: .key),
                 ProviderField(id: "model", label: String(localized: "Model"), kind: .model)],
        isPaidPerCall: true)

    private let values: [String: String]
    private let server: ServerClient

    private let table: Table

    public init(values: [String: String] = [:], server: ServerClient, table: Table = .standard) {
        self.values = values
        self.server = server
        self.table = table
    }

    public var about: ProviderAbout { Self.about }

    public func filled(with values: [String: String]) -> Self { Self(values: values, server: server, table: table) }

    private var service: InternetService {
        InternetService(provider: Self.about.id, host: Self.host, company: Self.company)
    }

    private var model: String {
        let chosen = (values["model"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return chosen.isEmpty ? table.standardModel : chosen
    }

    private var headers: [String: String] { ["anthropic-version": Self.version] }
    private static let keyHeader = KeyPlace.header("x-api-key")

    public func recipient() throws(ProviderProblem) -> Receiver {
        guard server.hasKey(Self.about.id) else { throw ServiceProblem.noKey(Self.company, server.words) }
        return service.receiver
    }

    /// The list of the service is asked only when the access holds. Before that, nothing is sent.
    public func traits() async throws(ProviderProblem) -> ModelTraits {
        var models = table.offered.map { choice($0) }
        var problem: String?
        let isAllowed = await server.allows(try recipient())
        if isAllowed {
            do {
                let data = try await server.get("v1/models?limit=100", from: service, key: Self.keyHeader,
                                                headers: headers)
                let listed = (JSONValue.parse(data)?["data"]?.list ?? []).filter {
                    $0["lifecycle"]?.stringValue != "retired"
                }
                let found = listed.compactMap { entry in entry["id"]?.stringValue.map { choice($0, entry) } }
                if !found.isEmpty {
                    models = found
                    if !models.contains(where: { $0.id == model }) {
                        problem = String(localized: "\(Self.company) has no model \(model) for your key.")
                    }
                }
            } catch {
                throw ServiceProblem.of(error, company: Self.company, server: server) as? ProviderProblem
                    ?? ServiceProblem.cut(Self.company)
            }
        }
        let context = models.first { $0.id == model }?.contextTokens ?? ModelPrice.of(model, in: table.prices)?.context
        return ModelTraits(languages: nil, contextTokens: context ?? 200_000, models: models, problem: problem,
                           forms: ReplyForm.all, usesTools: true,
                           model: model, isStandIn: !isAllowed)
    }

    /// A model for the picker, with what the list of the service says about it, or else the tables.
    private func choice(_ id: String, _ listed: JSONValue? = nil) -> ModelChoice {
        var abilities = row(of: id, in: table.abilities)
        if abilities == nil, let said = listed?["capabilities"] {
            let made = Self.abilities(saidBy: said)
            Self.learned.withLock { $0[id] = made }
            abilities = made
        }
        return ModelChoice(id: id, leavesThisMac: false,
                           name: listed?["display_name"]?.stringValue ?? ModelName.claude(id),
                           efforts: abilities?.levels.efforts ?? [], standardEffort: abilities?.levels.standard,
                           contextTokens: listed?["max_input_tokens"]?.intValue ?? ModelPrice.of(id, in: table.prices)?.context)
    }

    private static func abilities(saidBy capabilities: JSONValue) -> Abilities {
        func supports(_ value: JSONValue?) -> Bool { value?["supported"] == .bool(true) }
        let levels = efforts.filter { supports(capabilities["effort"]?[$0]) }
        let types = capabilities["thinking"]?["types"]
        let thinks: Thinks? = supports(types?["adaptive"]) ? .adaptive : supports(types?["enabled"]) ? .budget : nil
        return Abilities(levels: ModelLevels(efforts: levels, standard: levels.contains("high") ? "high" : nil),
                         thinks: thinks)
    }

    private var abilities: Abilities {
        row(of: model, in: table.abilities) ?? Self.learned.withLock { $0[model] } ?? Abilities()
    }

    /// Asks for thinking that the person can read: without `display` the newest models send empty blocks.
    private var shownThinking: JSONValue? {
        switch abilities.thinks {
        case .adaptive: .object(["type": .string("adaptive"), "display": .string("summarized")])
        case .budget: .object(["type": .string("enabled"), "budget_tokens": .int(Self.thinkingTokens)])
        case nil: nil
        }
    }

    public func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error> {
        replyStream {
            try require(prompt.receiver, isFor: Self.about.id)
            let messages = [Self.message("user", .string(prompt.value.body))]
            // A single reply must be quick, so it thinks as little as the model can.
            let body = try prompt.requestBody {
                try self.body(system: $0.instructions, messages: messages, tools: [],
                              effort: abilities.levels.efforts.first,
                              thinking: abilities.quiet.map { .object(["type": .string($0)]) }).encoded()
            }
            var spent = Spent()
            var thoughts = Thinking()
            let reply = try await self.round(body, spent: &spent, thoughts: &thoughts) { _ in }
            guard reply.stop != "refusal" else { throw ServiceProblem.declined(Self.company) }
            let text = reply.blocks.filter { $0["type"]?.stringValue == "text" }
                .compactMap { $0["text"]?.stringValue }.joined()
            return try ReplyForm.read(text, items: prompt.value.kind == .headings ? [] : prompt.value.items,
                                      usage: spent.usage)
        }
    }

    public func chat(_ request: Released<ChatRequest>,
                     run: @escaping @Sendable (ToolCall) async throws -> Released<ToolResult>)
        -> AsyncThrowingStream<ChatEvent, any Error> {
        chatStream { continuation in
            let tools = request.value.tools
            try require(request.receiver, isFor: Self.about.id)
            var messages: [JSONValue] = []
            for turn in request.value.history {
                messages.append(Self.message("user", .string(turn.question)))
                if !turn.answer.isEmpty { messages.append(Self.message("assistant", .string(turn.answer))) }
            }
            messages.append(Self.message("user", .string(request.value.newest)))
            var spent = Spent()
            var thoughts = Thinking()
            for number in 1...mostRounds {
                let asked = messages
                let body = try request.requestBody {
                    try self.body(system: $0.system, messages: asked, tools: tools,
                                  effort: abilities.levels.chosen(values), thinking: shownThinking,
                                  mayCall: number < mostRounds).encoded()
                }
                let reply = try await self.round(body, spent: &spent, thoughts: &thoughts) { continuation.yield($0) }
                continuation.yield(.usage(spent.usage))
                switch reply.stop {
                case "refusal": throw ServiceProblem.declined(Self.company)
                case "model_context_window_exceeded": throw ChatContextExceeded()
                case "max_tokens":
                    continuation.yield(.text(ServiceProblem.shortened))
                    return
                case "tool_use": break
                default: return
                }
                // The reply goes back as it came, with what it thought, and all results in one message.
                var results: [JSONValue] = []
                for block in reply.blocks where block["type"]?.stringValue == "tool_use" {
                    let call = ToolCall(id: block["id"]?.stringValue ?? "", name: block["name"]?.stringValue ?? "",
                                        arguments: reply.arguments[block["id"]?.stringValue ?? ""] ?? [:])
                    let result = try await lookUp(call, for: request.receiver, run: run)
                    results.append(.object(["type": .string("tool_result"), "tool_use_id": .string(call.id),
                                            "content": .string(result.text), "is_error": .bool(result.isError)]))
                }
                guard !results.isEmpty else { return }
                messages.append(Self.message("assistant", .array(reply.blocks)))
                messages.append(Self.message("user", .array(results)))
            }
        }
    }

    // MARK: - One request

    private static func message(_ role: String, _ content: JSONValue) -> JSONValue {
        .object(["role": .string(role), "content": content])
    }

    private var fallsBack: Bool { table.fallBack.contains { model.hasPrefix($0) } }

    private func body(system: String, messages: [JSONValue], tools: [ToolSpec], effort: String?,
                      thinking: JSONValue?, mayCall: Bool = true) -> JSONValue {
        let isHighest = effort == "xhigh" || effort == "max"
        var body: [String: JSONValue] = [
            "model": .string(model), "max_tokens": .int(isHighest ? Self.mostTokensAtHighest : Self.mostTokens),
            "stream": .bool(true), "system": .string(system), "messages": .array(messages),
        ]
        if let effort { body["output_config"] = .object(["effort": .string(effort)]) }
        if let thinking { body["thinking"] = thinking }
        if !tools.isEmpty {
            body["tools"] = .array(tools.map {
                .object(["name": .string($0.name), "description": .string($0.words), "input_schema": $0.schema,
                         "eager_input_streaming": .bool(true)])
            })
            if !mayCall { body["tool_choice"] = .object(["type": .string("none")]) }
            // The next request of this turn reads what this one sent at the price of a cache.
            body["cache_control"] = .object(["type": .string("ephemeral")])
        }
        if fallsBack { body["fallbacks"] = .string("default") }
        return .object(body)
    }

    private struct Reply {
        var blocks: [JSONValue] = []
        /// By the id of the tool call.
        var arguments: [String: [String: JSONValue]] = [:]
        var stop = ""
    }

    private func round(_ body: Released<RequestBody>, spent: inout Spent, thoughts: inout Thinking,
                       say: (ChatEvent) -> Void) async throws -> Reply {
        var headers = headers
        if fallsBack { headers["anthropic-beta"] = "server-side-fallback-2026-07-01" }
        var events = EventStream()
        var open: [Int: [String: JSONValue]] = [:]
        var written: [Int: String] = [:]
        var order: [Int] = []
        var reply = Reply()
        var served = model
        var usage: [String: JSONValue] = [:]
        var isComplete = false
        do {
            for try await piece in server.stream("v1/messages", body, key: Self.keyHeader, headers: headers) {
                for data in events.add(piece) {
                    guard let event = EventStream.json(data) else { continue }
                    let index = event["index"]?.intValue ?? 0
                    switch event["type"]?.stringValue {
                    case "message_start":
                        served = event["message"]?["model"]?.stringValue ?? served
                        usage = event["message"]?["usage"]?.fields ?? [:]
                        say(.model(served))
                    case "content_block_start":
                        let block = event["content_block"]?.fields ?? [:]
                        if block["type"]?.stringValue == "fallback" {
                            // Another model took over: what the first one thought or wanted to call is not echoed.
                            order.removeAll { ["thinking", "redacted_thinking", "tool_use"]
                                .contains(open[$0]?["type"]?.stringValue ?? "") }
                            served = block["to"]?["model"]?.stringValue ?? served
                            say(.model(served))
                        }
                        if block["type"]?.stringValue == "thinking" { thoughts.startPart() }
                        open[index] = block
                        order.append(index)
                    case "content_block_delta":
                        guard var block = open[index], let delta = event["delta"] else { continue }
                        switch delta["type"]?.stringValue {
                        case "text_delta":
                            let text = delta["text"]?.stringValue ?? ""
                            block["text"] = .string((block["text"]?.stringValue ?? "") + text)
                            say(.text(text))
                        case "input_json_delta":
                            written[index, default: ""] += delta["partial_json"]?.stringValue ?? ""
                        case "thinking_delta":
                            let text = delta["thinking"]?.stringValue ?? ""
                            block["thinking"] = .string((block["thinking"]?.stringValue ?? "") + text)
                            if let event = thoughts.event(text) { say(event) }
                        case "signature_delta":
                            block["signature"] = delta["signature"]
                        default: break
                        }
                        open[index] = block
                    case "message_delta":
                        reply.stop = event["delta"]?["stop_reason"]?.stringValue ?? reply.stop
                        usage.merge(event["usage"]?.fields ?? [:]) { _, newer in newer }
                    case "message_stop":
                        isComplete = true
                    case "error":
                        throw Self.problem(ofType: event["error"]?["type"]?.stringValue)
                    default: break
                    }
                }
            }
        } catch {
            throw ServiceProblem.of(error, company: Self.company, server: server)
        }
        count(usage, by: served, into: &spent)
        guard isComplete else { throw ServiceProblem.cut(Self.company) }
        for index in order {
            guard var block = open[index] else { continue }
            switch block["type"]?.stringValue {
            case "tool_use":
                let arguments = JSONValue.arguments(written[index] ?? "")
                reply.arguments[block["id"]?.stringValue ?? ""] = arguments
                // The service takes back only an object.
                block["input"] = .object(arguments["unreadable"] == nil ? arguments : [:])
            case "text" where (block["text"]?.stringValue ?? "").isEmpty:
                continue
            default: break
            }
            reply.blocks.append(.object(block))
        }
        return reply
    }

    private static func problem(ofType type: String?) -> any Error {
        let status = switch type {
        case "authentication_error": 401
        case "billing_error": 402
        case "permission_error": 403
        case "rate_limit_error": 429
        case "overloaded_error": 529
        default: 500
        }
        return ServerError.status(status)
    }

    /// With a fallback each attempt is billed at the price of its own model.
    private func count(_ usage: [String: JSONValue], by served: String, into spent: inout Spent) {
        let attempts = (usage["iterations"]?.list ?? []).map(\.fields)
        for one in attempts.count > 1 ? attempts : [usage] {
            let name = one["model"]?.stringValue ?? served
            let read = one["cache_read_input_tokens"]?.intValue ?? 0
            let written = one["cache_creation_input_tokens"]?.intValue ?? 0
            let input = (one["input_tokens"]?.intValue ?? 0) + read + written
            let output = one["output_tokens"]?.intValue ?? 0
            spent.add(input: input, cached: read, output: output,
                      cost: ModelPrice.of(name, in: table.prices)?.cost(input: input, cacheRead: read,
                                                                       cacheWrite: written, output: output))
        }
    }
}
