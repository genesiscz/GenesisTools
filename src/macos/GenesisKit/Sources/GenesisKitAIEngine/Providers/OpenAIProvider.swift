// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/Providers/OpenAIProvider.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import Foundation
import os
import GenesisKitAIBorder

/// OpenAI's models, with the person's own API key. Plain HTTP to the Responses API.
///
/// Read on 2026-12-28 at developers.openai.com/api: the events of a stream, the form of a function, how reasoning goes
/// back with `store` off, the error codes and the list of models. `store: false` turns off the stored conversation.
/// The logs against abuse stay, at most 30 days unless the law asks for longer.
public struct OpenAIProvider: ChatProvider {
    static let company = "OpenAI"
    static let host = "api.openai.com"
    static let standardModel = "gpt-6.3-astra"
    static let mostTokens = 16_000

    /// US dollars for a million tokens, standard speed, read on 2026-12-31 at
    /// https://developers.openai.com/api/docs/pricing. Above 272,000 tokens of input the higher rates hold.
    static let prices: [String: ModelPrice] = [
        "gpt-6.3-astra": price(8, 40, 0.40, 10),
        "gpt-6.2-sol": price(2, 10, 0.10, 2.5),
        "gpt-6.1-terra": price(1, 5, 0.05, 1.25),
        "gpt-6-luna": price(0.10, 0.50, 0.01, 0.125),
        "gpt-6.2-astra": price(8, 40, 0.40, 10),
        "gpt-6.1-sol": price(2, 10, 0.10, 2.5),
        "gpt-6-astra": price(10, 50, 1, 12.5),
        "gpt-6-sol": price(2, 10, 0.20, 2.5),
    ]

    /// The effort of each model, read on 2026-12-31 at developers.openai.com/api/docs/models. The list of the service
    /// does not say it. A model that is not here is asked without reasoning settings.
    static let levels: [String: ModelLevels] = {
        let always = ["low", "medium", "high", "xhigh", "max"]
        let optional = ["none"] + always
        var table = [String: ModelLevels]()
        for name in ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-astra"] {
            table[name] = ModelLevels(efforts: always, standard: "medium")
        }
        for name in ["gpt-6.1-terra", "gpt-6-luna", "gpt-6-sol", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"] {
            table[name] = ModelLevels(efforts: optional, standard: "medium")
        }
        let without = Array(optional.dropLast())
        table["gpt-5.5"] = ModelLevels(efforts: without, standard: "medium")
        for name in ["gpt-5.4", "gpt-5.4-mini", "gpt-5.2"] { table[name] = ModelLevels(efforts: without, standard: "none") }
        return table
    }()

    /// The models that refused to summarize their thinking since the app started: an organisation that OpenAI has not
    /// verified may not ask for it.
    private static let withoutSummary = OSAllocatedUnfairLock(initialState: Set<String>())

    /// Offered before the access holds, the newest and best first: no request goes to OpenAI then.
    static let offered = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"]

    private static func price(_ input: Double, _ output: Double, _ read: Double, _ written: Double) -> ModelPrice {
        ModelPrice(input: input, output: output, cacheRead: read, cacheWrite: written, context: 1_050_000,
                   longAbove: 272_000, longInput: 2, longOutput: 1.5)
    }

    /// The list of the service also holds models for pictures, speech and the like.
    private static let otherUses = ["audio", "realtime", "image", "tts", "transcribe", "search", "live", "instruct",
                                    "embedding", "moderation"]

    /// What the provider knows of the models without asking. An app with newer facts gives its own.
    public struct Table: Sendable {
        public var standardModel: String
        /// Offered before the access holds, the newest and best first.
        public var offered: [String]
        public var levels: [String: ModelLevels]
        public var prices: [String: ModelPrice]
        /// A model of the list with one of these in its name does not write text.
        public var otherUses: [String]

        public init(standardModel: String, offered: [String], levels: [String: ModelLevels],
                    prices: [String: ModelPrice], otherUses: [String]) {
            self.standardModel = standardModel
            self.offered = offered
            self.levels = levels
            self.prices = prices
            self.otherUses = otherUses
        }

        public static let standard = Table(standardModel: OpenAIProvider.standardModel, offered: OpenAIProvider.offered,
                                           levels: OpenAIProvider.levels, prices: OpenAIProvider.prices,
                                           otherUses: OpenAIProvider.otherUses)
    }

    public static let about = ProviderAbout(
        id: "openai", name: String(localized: "GPT (OpenAI)"),
        summary: String(localized: "OpenAI's models, with your own API key. OpenAI is asked not to store the conversation, and keeps its logs against abuse for up to 30 days. You pay OpenAI for each question."),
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
                let data = try await server.get("v1/models", from: service, key: .bearer)
                let found = (JSONValue.parse(data)?["data"]?.list ?? []).compactMap { $0["id"]?.stringValue }
                    .filter { id in id.hasPrefix("gpt-") && !table.otherUses.contains(where: id.contains) }
                    .sorted(by: >).map { choice($0) }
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
        // The list does not say what a model can read. A model that is not in the table gets a careful number.
        return ModelTraits(languages: nil, contextTokens: ModelPrice.of(model, in: table.prices)?.context ?? 128_000,
                           models: models, problem: problem,
                           forms: ReplyForm.all, usesTools: true,
                           model: model, isStandIn: !isAllowed)
    }

    private func choice(_ id: String) -> ModelChoice {
        let levels = row(of: id, in: table.levels)
        return ModelChoice(id: id, leavesThisMac: false, name: ModelName.gpt(id), efforts: levels?.efforts ?? [],
                           standardEffort: levels?.standard, contextTokens: ModelPrice.of(id, in: table.prices)?.context)
    }

    private var levels: ModelLevels { row(of: model, in: table.levels) ?? ModelLevels() }

    public func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error> {
        replyStream {
            try require(prompt.receiver, isFor: Self.about.id)
            // A single reply must be quick, so it thinks as little as the model can.
            let body = try prompt.requestBody {
                try self.body(instructions: $0.instructions, input: [Self.message("user", $0.body)], tools: [],
                              effort: levels.efforts.first).encoded()
            }
            var spent = Spent()
            var thoughts = Thinking()
            let reply = try await self.round(body, spent: &spent, thoughts: &thoughts) { _ in }
            guard !reply.declined else { throw ServiceProblem.declined(Self.company) }
            return try ReplyForm.read(reply.text, items: prompt.value.kind == .headings ? [] : prompt.value.items,
                                      usage: spent.usage)
        }
    }

    public func chat(_ request: Released<ChatRequest>,
                     run: @escaping @Sendable (ToolCall) async throws -> Released<ToolResult>)
        -> AsyncThrowingStream<ChatEvent, any Error> {
        chatStream { continuation in
            let tools = request.value.tools
            try require(request.receiver, isFor: Self.about.id)
            var input: [JSONValue] = []
            for turn in request.value.history {
                input.append(Self.message("user", turn.question))
                if !turn.answer.isEmpty { input.append(Self.message("assistant", turn.answer)) }
            }
            input.append(Self.message("user", request.value.newest))
            var spent = Spent()
            var thoughts = Thinking()
            var number = 1
            while number <= mostRounds {
                let asked = input, mayCall = number < mostRounds
                // Only a model that reasons has a summary to give.
                let summarizes = !levels.efforts.isEmpty && !Self.withoutSummary.withLock { $0.contains(model) }
                let body = try request.requestBody {
                    try self.body(instructions: $0.system, input: asked, tools: tools,
                                  effort: levels.chosen(values), summarizes: summarizes, mayCall: mayCall).encoded()
                }
                let reply: Reply
                do {
                    reply = try await self.round(body, spent: &spent, thoughts: &thoughts) { continuation.yield($0) }
                } catch ServerError.summaryRefused where summarizes {
                    Self.withoutSummary.withLock { _ = $0.insert(model) }
                    continue
                }
                number += 1
                continuation.yield(.usage(spent.usage))
                if reply.declined { throw ServiceProblem.declined(Self.company) }
                if reply.isShortened {
                    continuation.yield(.text(ServiceProblem.shortened))
                    return
                }
                var results: [JSONValue] = []
                for item in reply.items where item["type"]?.stringValue == "function_call" {
                    let call = ToolCall(id: item["call_id"]?.stringValue ?? "", name: item["name"]?.stringValue ?? "",
                                        arguments: JSONValue.arguments(item["arguments"]?.stringValue ?? ""))
                    let result = try await lookUp(call, for: request.receiver, run: run)
                    results.append(.object(["type": .string("function_call_output"), "call_id": .string(call.id),
                                            "output": .string(result.text)]))
                }
                guard !results.isEmpty else { return }
                // Everything that the model made goes back with the results, also what it thought, in its order.
                input += reply.items + results
            }
        }
    }

    // MARK: - One request

    private static func message(_ role: String, _ content: String) -> JSONValue {
        .object(["role": .string(role), "content": .string(content)])
    }

    private func body(instructions: String, input: [JSONValue], tools: [ToolSpec], effort: String?,
                      summarizes: Bool = false, mayCall: Bool = true) -> JSONValue {
        var body: [String: JSONValue] = [
            "model": .string(model), "instructions": .string(instructions), "input": .array(input),
            "max_output_tokens": .int(Self.mostTokens), "stream": .bool(true), "store": .bool(false),
        ]
        var reasoning: [String: JSONValue] = [:]
        if let effort { reasoning["effort"] = .string(effort) }
        if summarizes { reasoning["summary"] = .string("auto") }
        if !reasoning.isEmpty { body["reasoning"] = .object(reasoning) }
        if !tools.isEmpty {
            // Strict mode wants every parameter required, and the engine checks the arguments itself.
            body["tools"] = .array(tools.map {
                .object(["type": .string("function"), "name": .string($0.name), "description": .string($0.words),
                         "parameters": $0.schema, "strict": .bool(false)])
            })
            if !mayCall { body["tool_choice"] = .string("none") }
        }
        return .object(body)
    }

    private struct Reply {
        var items: [JSONValue] = []
        var text = ""
        var declined = false
        var isShortened = false
    }

    private func round(_ body: Released<RequestBody>, spent: inout Spent, thoughts: inout Thinking,
                       say: (ChatEvent) -> Void) async throws -> Reply {
        var events = EventStream()
        var reply = Reply()
        var isComplete = false
        do {
            for try await piece in server.stream("v1/responses", body, key: .bearer) {
                for data in events.add(piece) {
                    guard let event = EventStream.json(data) else { continue }
                    switch event["type"]?.stringValue {
                    case "response.created":
                        if let name = event["response"]?["model"]?.stringValue { say(.model(name)) }
                    case "response.output_text.delta":
                        let text = event["delta"]?.stringValue ?? ""
                        reply.text += text
                        say(.text(text))
                    case "response.reasoning_summary_part.added":
                        thoughts.startPart()
                    case "response.reasoning_summary_text.delta":
                        if let event = thoughts.event(event["delta"]?.stringValue ?? "") { say(event) }
                    case "response.refusal.delta":
                        reply.declined = true
                    case "response.output_item.done":
                        if let item = event["item"] { reply.items.append(item) }
                    case "response.completed":
                        count(event["response"], into: &spent)
                        isComplete = true
                    case "response.incomplete":
                        count(event["response"], into: &spent)
                        if event["response"]?["incomplete_details"]?["reason"]?.stringValue == "content_filter" {
                            reply.declined = true
                        } else {
                            reply.isShortened = true
                        }
                        isComplete = true
                    case "response.failed":
                        throw Self.problem(code: event["response"]?["error"]?["code"]?.stringValue)
                    case "error":
                        throw Self.problem(code: event["code"]?.stringValue)
                    default: break
                    }
                }
            }
        } catch ServerError.summaryRefused {
            throw ServerError.summaryRefused
        } catch {
            throw ServiceProblem.of(error, company: Self.company, server: server)
        }
        guard isComplete else { throw ServiceProblem.cut(Self.company) }
        return reply
    }

    private static func problem(code: String?) -> any Error {
        switch code {
        case "context_length_exceeded": ChatContextExceeded()
        case "rate_limit_exceeded", "insufficient_quota": ServerError.status(429)
        case "server_is_overloaded": ServerError.status(503)
        default: ServerError.status(500)
        }
    }

    private func count(_ response: JSONValue?, into spent: inout Spent) {
        let usage = response?["usage"]
        let input = usage?["input_tokens"]?.intValue ?? 0
        let read = usage?["input_tokens_details"]?["cached_tokens"]?.intValue ?? 0
        let written = usage?["input_tokens_details"]?["cache_write_tokens"]?.intValue ?? 0
        let output = usage?["output_tokens"]?.intValue ?? 0
        let name = response?["model"]?.stringValue ?? model
        spent.add(input: input, cached: read, output: output,
                  cost: ModelPrice.of(name, in: table.prices)?.cost(input: input, cacheRead: read,
                                                                   cacheWrite: written, output: output))
    }
}
