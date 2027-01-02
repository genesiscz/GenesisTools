// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/Providers/Completions.swift at 2027-01-02T01:14:03+01:00 at commit hash fcebc443bb5992b55a4bf1b0c9b43ab433b175b8
import Foundation
import GenesisKitAIBorder

/// A chat in the form of chat completions of OpenAI: the form of the programs on this Mac and of the proxy of
/// GenesisTools. The providers differ in where a request goes and what else it says.
struct Completions {
    /// One request, streamed to who it was released to.
    let stream: @Sendable (Released<RequestBody>) -> AsyncThrowingStream<Data, any Error>
    /// Said when the reply ends before the model said why.
    let unfinished: String
    /// What this service wants in every request beside the model and the messages.
    var extra: [String: JSONValue] = [:]

    struct Reply {
        struct Call {
            var id = ""
            var name = ""
            var arguments = ""
        }
        var text = ""
        var thought = ""
        /// Where the server put the thinking: it goes back under the same name.
        var thoughtField = "reasoning"
        var calls: [Call] = []
        var isShortened = false
    }

    /// The questions and answers so far, the newest question and the tools until the model answers. `refused` says
    /// that the model took no request with tools.
    func converse(with model: String, effort: String?, _ request: Released<ChatRequest>, tools: [ToolSpec],
                  run: @Sendable (ToolCall) async throws -> Released<ToolResult>,
                  into continuation: AsyncThrowingStream<ChatEvent, any Error>.Continuation,
                  refused: @Sendable () -> Void) async throws {
        var messages = [Self.message("system", request.value.system)]
        var thoughts = Thinking()
        for turn in request.value.history {
            messages.append(Self.message("user", turn.question))
            if !turn.answer.isEmpty { messages.append(Self.message("assistant", turn.answer)) }
        }
        messages.append(Self.message("user", request.value.newest))
        var tools = tools
        var refusedTools = false
        var spent = Spent()
        spent.cost = nil
        var number = 1
        while number <= mostRounds {
            let asked = messages, offered = tools, mayCall = number < mostRounds
            let body = try request.requestBody { _ in
                try self.body(model: model, messages: asked, tools: offered, effort: effort, mayCall: mayCall).encoded()
            }
            let reply: Reply
            do {
                thoughts.startPart()
                reply = try await round(body, spent: &spent, thoughts: &thoughts) { continuation.yield($0) }
            } catch ServerError.status(let status) where (status == 400 || status == 422) && number == 1
                && !tools.isEmpty {
                // A model that cannot call a tool refuses the whole request. It then answers from the first search.
                refused()
                tools = []
                refusedTools = true
                continue
            }
            number += 1
            if spent.input + spent.output > 0 { continuation.yield(.usage(spent.usage)) }
            if reply.isShortened { continuation.yield(.text(ServiceProblem.shortened)) }
            var results: [JSONValue] = [], calls: [JSONValue] = []
            for (position, asked) in reply.calls.enumerated() where mayCall && !tools.isEmpty {
                let id = asked.id.isEmpty ? "call_\(number)_\(position)" : asked.id
                let call = ToolCall(id: id, name: asked.name, arguments: JSONValue.arguments(asked.arguments))
                let result = try await lookUp(call, for: request.receiver, run: run)
                calls.append(.object(["id": .string(id), "type": .string("function"), "function": .object([
                    "name": .string(asked.name), "arguments": .string(asked.arguments)])]))
                results.append(.object(["role": .string("tool"), "tool_call_id": .string(id),
                                        "content": .string(result.text)]))
            }
            guard !results.isEmpty else { break }
            var said: [String: JSONValue] = ["role": .string("assistant"), "content": .string(reply.text),
                                             "tool_calls": .array(calls)]
            // Ollama goes on from what the model thought before it called.
            if !reply.thought.isEmpty { said[reply.thoughtField] = .string(reply.thought) }
            messages.append(.object(said))
            messages += results
        }
        if refusedTools {
            continuation.yield(.text("\n\n" + String(localized: "(This model cannot look further, so it answered from the first search.)")))
        }
    }

    static func message(_ role: String, _ content: String) -> JSONValue {
        .object(["role": .string(role), "content": .string(content)])
    }

    /// `effort` is the word of the service.
    func body(model: String, messages: [JSONValue], tools: [ToolSpec], effort: String?, mayCall: Bool) -> JSONValue {
        var body = extra
        body["model"] = .string(model)
        body["stream"] = .bool(true)
        body["messages"] = .array(messages)
        body["stream_options"] = .object(["include_usage": .bool(true)])
        if let effort { body["reasoning_effort"] = .string(effort) }
        if !tools.isEmpty {
            body["tools"] = .array(tools.map {
                .object(["type": .string("function"), "function": .object([
                    "name": .string($0.name), "description": .string($0.words), "parameters": $0.schema])])
            })
            if !mayCall { body["tool_choice"] = .string("none") }
        }
        return .object(body)
    }

    func round(_ body: Released<RequestBody>, spent: inout Spent, thoughts: inout Thinking,
                       say: (ChatEvent) -> Void) async throws -> Reply {
        var events = EventStream()
        var filter = ThinkFilter()
        var reply = Reply()
        // What is between the marks is thinking and never text, like what the server sends apart from the answer.
        func take(_ parts: (shown: String, thought: String)) {
            reply.thought += parts.thought
            if let event = thoughts.event(parts.thought) { say(event) }
            reply.text += parts.shown
            if !parts.shown.isEmpty { say(.text(parts.shown)) }
        }
        var calls: [Int: Reply.Call] = [:]
        var usage: JSONValue?
        var isComplete = false
        for try await piece in stream(body) {
            for data in events.add(piece) {
                if data == "[DONE]" { isComplete = true }
                guard let event = EventStream.json(data) else { continue }
                if let counted = event["usage"], counted != .null { usage = counted }
                guard let choice = event["choices"]?.list.first else { continue }
                for field in ["reasoning", "reasoning_content"] {
                    guard let text = choice["delta"]?[field]?.stringValue, !text.isEmpty else { continue }
                    reply.thoughtField = field
                    take(("", text))
                }
                if let text = choice["delta"]?["content"]?.stringValue, !text.isEmpty { take(filter.add(text)) }
                for part in choice["delta"]?["tool_calls"]?.list ?? [] {
                    var call = calls[part["index"]?.intValue ?? 0] ?? Reply.Call()
                    call.id = part["id"]?.stringValue ?? call.id
                    call.name += part["function"]?["name"]?.stringValue ?? ""
                    call.arguments += part["function"]?["arguments"]?.stringValue ?? ""
                    calls[part["index"]?.intValue ?? 0] = call
                }
                if let reason = choice["finish_reason"]?.stringValue {
                    isComplete = true
                    reply.isShortened = reason == "length"
                }
            }
        }
        guard isComplete else {
            throw ProviderProblem(words: unfinished)
        }
        take(filter.finish())
        reply.calls = calls.sorted { $0.key < $1.key }.map(\.value)
        spent.add(input: usage?["prompt_tokens"]?.intValue ?? 0,
                  cached: usage?["prompt_tokens_details"]?["cached_tokens"]?.intValue ?? 0,
                  output: usage?["completion_tokens"]?.intValue ?? 0, cost: nil)
        return reply
    }
}
