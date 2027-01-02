// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/Providers/LocalServerProvider.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import Foundation
import os
import GenesisKitAIBorder

/// A model server that the person runs on this Mac: Ollama, LM Studio and others that speak chat completions at
/// `/v1`. The app cannot see what the program does with the text, so it is someone else: it needs an access, and
/// each question leaves a line in the log. The models that the program runs elsewhere are not asked here: see
/// `OllamaCloudProvider`.
public struct LocalServerProvider: ChatProvider {
    /// Which models of the program a provider asks: those on this Mac, or those of ollama.com.
    enum Reach: Sendable { case thisMac, ollama }
    static let standardAddress = "http://127.0.0.1:11434"
    /// Such a server cuts a longer prompt without a word, and only some say what their room is.
    static let contextTokens = 4_096
    /// The servers and models, as "address|model", that refused a request with tools since the app started.
    private static let withoutTools = OSAllocatedUnfairLock(initialState: Set<String>())

    public static let about = ProviderAbout(
        id: "local-server", name: String(localized: "Model server on this Mac"),
        summary: String(localized: "Ollama, LM Studio or another program that you installed, with a model of your choice. It has to run when you ask, and how good its answers are depends on the model."),
        place: .programOnThisMac,
        fields: [ProviderField(id: "address", label: String(localized: "Address"),
                               kind: .address(standard: standardAddress)),
                 ProviderField(id: "model", label: String(localized: "Model"), kind: .model)])

    private let values: [String: String]
    private let server: ServerClient
    private let reach: Reach

    public init(values: [String: String] = [:], server: ServerClient) {
        self.init(values: values, server: server, reach: .thisMac)
    }

    init(values: [String: String], server: ServerClient, reach: Reach) {
        self.values = values
        self.server = server
        self.reach = reach
    }

    public var about: ProviderAbout { Self.about }

    public func filled(with values: [String: String]) -> Self { Self(values: values, server: server, reach: reach) }

    public func recipient() throws(ProviderProblem) -> Receiver {
        let address = try address()
        let id = reach == .thisMac ? Self.about.id : OllamaCloudProvider.about.id
        let target = ModelServer(provider: id, address: address, program: try server.program(at: address))
        let recipient: Reached = switch reach {
        case .thisMac: .server(target)
        case .ollama: .service(InternetService(provider: id, host: OllamaCloudProvider.host,
                                               company: OllamaCloudProvider.about.name, through: target))
        }
        return recipient.receiver
    }

    /// The program that a released text goes to. An access for the models of one kind is never one for the other.
    private func target(of recipient: Reached?) throws(ProviderProblem) -> ModelServer {
        switch (reach, recipient) {
        case (.thisMac, .server(let target)?): return target
        case (.ollama, .service(let service)?) where service.provider == OllamaCloudProvider.about.id:
            guard let target = service.through else { throw Self.unusable }
            return target
        default: throw Self.unusable
        }
    }

    public func traits() async throws(ProviderProblem) -> ModelTraits {
        let target = try target(of: Reached(try recipient()))
        let listed = try await list(of: target)
        let model = chosen(among: listed.models)
        let (models, known) = await described(listed, chosen: model, at: target)
        return ModelTraits(languages: nil, contextTokens: known ?? Self.contextTokens, models: models,
                           problem: problem(with: listed),
                           forms: [.answer: Self.form, .headings: Self.groupForm, .lines: ReplyForm.lines],
                           usesTools: model.map { usesTools($0.id, at: target, listed.withoutTools) } ?? false,
                           model: model?.id)
    }

    private func usesTools(_ model: String, at target: ModelServer, _ without: Set<String>) -> Bool {
        !without.contains(model) && !Self.withoutTools.withLock { $0.contains(Self.name(model, at: target)) }
    }

    private static func name(_ model: String, at target: ModelServer) -> String {
        "\(target.address.absoluteString)|\(model)"
    }

    public func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error> {
        replyStream { try await answer(prompt) }
    }

    public func chat(_ request: Released<ChatRequest>,
                     run: @escaping @Sendable (ToolCall) async throws -> Released<ToolResult>)
        -> AsyncThrowingStream<ChatEvent, any Error> {
        chatStream { continuation in
            let tools = request.value.tools
            let target = try target(of: Reached(request.receiver))
            // Asked again, so that nothing goes to a model that moved away in between.
            let listed = try await list(of: target)
            if let words = problem(with: listed) { throw ProviderProblem.unsent(words) }
            guard let model = chosen(among: listed.models) else { throw Self.unusable }
            let effort = await levels(of: model.id, listed, at: target).chosen(values)
            do {
                let name = Self.name(model.id, at: target)
                try await completions().converse(
                    with: model.id, effort: effort.map(Self.wire), request,
                    tools: usesTools(model.id, at: target, listed.withoutTools) ? tools : [], run: run,
                    into: continuation, refused: { Self.withoutTools.withLock { _ = $0.insert(name) } })
            } catch let error as ServerError where error != .tooLong {
                throw Self.problem(for: error, at: target, app: server.appName)
            } catch ServerError.tooLong {
                throw ChatContextExceeded()
            }
        }
    }

    private func completions() -> Completions {
        let server = server
        return Completions(
            stream: { server.stream("v1/chat/completions", $0, key: .none) },
            unfinished: String(localized: "The answer of the model server ended before it was complete."),
            extra: ["temperature": .int(0), "max_tokens": .int(2_000)])
    }

    // MARK: - The server

    private static var unusable: ProviderProblem {
        ProviderProblem.unsent(String(localized: "The model server cannot be used."))
    }

    /// The address as typed, without a `/v1` that the program's own page shows.
    private func address() throws(ProviderProblem) -> URL {
        var text = (values["address"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { text = Self.standardAddress }
        while text.hasSuffix("/") { text.removeLast() }
        if text.hasSuffix("/v1") { text.removeLast(3) }
        guard let url = URL(string: text) else {
            throw ProviderProblem.unsent(String(localized: "The address of the model server cannot be read."))
        }
        return url
    }

    /// The model that the person chose, or the only one there is to choose.
    private func chosen(among models: [ModelChoice]) -> ModelChoice? {
        let name = (values["model"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { return models.count == 1 ? models[0] : nil }
        return models.first { $0.id == name } ?? models.first { $0.id == name + ":latest" }
    }

    /// Why the chosen model cannot be asked here. A model that runs elsewhere since the list was made gets nothing.
    private func problem(with listed: Listed) -> String? {
        let name = (values["model"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard chosen(among: listed.models) == nil else { return nil }
        if name.isEmpty {
            guard listed.models.isEmpty else { return String(localized: "No model of the server is chosen.") }
            switch reach {
            case .thisMac where listed.places.values.contains(.ollama):
                return String(localized: "The models of this server run on ollama.com. Choose Ollama (ollama.com) as the model.")
            case .ollama: return String(localized: "The model server has no model of ollama.com.")
            case .thisMac: return String(localized: "No model of the server is chosen.")
            }
        }
        return switch (reach, listed.places[name] ?? listed.places[name + ":latest"]) {
        case (.thisMac, .ollama):
            String(localized: "The model \(name) runs on another computer. Choose it under Ollama (ollama.com).")
        case (_, .elsewhere): String(localized: "The model \(name) runs on another computer, so it cannot be used.")
        case (.ollama, .here):
            String(localized: "The model \(name) runs on this Mac. Choose it under Model server on this Mac.")
        default: String(localized: "The model server has no model \(name).")
        }
    }

    /// Where a model runs. Ollama names the computer of one that is not on this Mac.
    private enum Place {
        case here, ollama, elsewhere

        init(remoteHost: String?) {
            guard let remoteHost, !remoteHost.isEmpty else {
                self = .here
                return
            }
            self = URL(string: remoteHost)?.host()?.lowercased() == OllamaCloudProvider.host ? .ollama : .elsewhere
        }
    }

    private struct Tags: Decodable {
        struct Model: Decodable {
            let name: String
            let remoteHost: String?
            /// Such as "completion", "tools", "thinking" or "embedding". Older versions do not say.
            let capabilities: [String]?
            var thinks: Bool { capabilities?.contains("thinking") ?? false }
            var canAnswer: Bool { capabilities?.contains("completion") ?? true }
            var lacksTools: Bool { capabilities.map { !$0.contains("tools") } ?? false }
            enum CodingKeys: String, CodingKey { case name, capabilities, remoteHost = "remote_host" }
        }
        let models: [Model]
    }

    private struct Listed {
        /// Those that this provider asks.
        var models: [ModelChoice]
        /// Where each model of the program runs, also those of the other provider.
        var places: [String: Place] = [:]
        var withoutTools: Set<String> = []
        /// Those that `/api/show` is asked about, for the levels of their thinking.
        var thinking: Set<String> = []
        /// The window of a model, from a list that says it.
        var room: [String: Int] = [:]
    }

    /// Ollama says in `/api/tags` which models run in its cloud. Others have only `/v1/models`. A server that does
    /// not answer the first question is not asked the second: then nobody knows where its models run.
    private func list(of target: ModelServer) async throws(ProviderProblem) -> Listed {
        do {
            do {
                let data = try await server.get("api/tags", from: target)
                if let tags = try? JSONDecoder().decode(Tags.self, from: data) {
                    let answering = tags.models.filter(\.canAnswer)
                    let places = Dictionary(answering.map { ($0.name, Place(remoteHost: $0.remoteHost)) },
                                            uniquingKeysWith: { first, _ in first })
                    let asked: Place = reach == .thisMac ? .here : .ollama
                    return Listed(models: answering.filter { places[$0.name] == asked }.map {
                        ModelChoice(id: $0.name, leavesThisMac: asked != .here, name: ModelName.local($0.name))
                    }, places: places, withoutTools: Set(answering.filter(\.lacksTools).map(\.name)),
                                  thinking: Set(answering.filter(\.thinks).map(\.name)))
                }
            } catch ServerError.status(404) {}
            let data = try await server.get("v1/models", from: target)
            guard let entries = JSONValue.parse(data)?["data"]?.list else { throw ReplyForm.unreadable }
            var listed = Listed(models: [])
            for entry in entries {
                guard let id = entry["id"]?.stringValue else { throw ReplyForm.unreadable }
                listed.places[id] = .here
                // A server without Ollama's list has no way to say that a model is one of ollama.com.
                guard reach == .thisMac else { continue }
                listed.models.append(ModelChoice(id: id, leavesThisMac: false, name: ModelName.local(id)))
                listed.room[id] = entry["max_model_len"]?.intValue
            }
            return listed
        } catch {
            throw Self.problem(for: error, at: target, app: server.appName)
        }
    }

    /// The window that the program holds the model with, when it says it: Ollama for a loaded model in `/api/ps`, LM
    /// Studio in `/api/v0/models`.
    private func room(of model: String, at target: ModelServer) async -> Int? {
        if let data = try? await server.get("api/ps", from: target),
           let loaded = JSONValue.parse(data)?["models"]?.list {
            return loaded.first { $0["name"]?.stringValue == model }?["context_length"]?.intValue
        }
        guard let data = try? await server.get("api/v0/models", from: target) else { return nil }
        return JSONValue.parse(data)?["data"]?.list.first { $0["id"]?.stringValue == model }?["loaded_context_length"]?
            .intValue
    }

    /// The models with what Ollama says about each, and the window of the chosen one. A model of ollama.com runs
    /// with its whole window. One on this Mac runs with what the program holds it with.
    private func described(_ listed: Listed, chosen: ModelChoice?, at target: ModelServer) async
        -> ([ModelChoice], Int?) {
        let asked = reach == .ollama ? listed.models.map(\.id) : listed.models.map(\.id).filter(listed.thinking.contains)
        let said = await withTaskGroup(of: (String, Details).self) { group in
            for id in asked { group.addTask { (id, await details(of: id, at: target)) } }
            return await group.reduce(into: [String: Details]()) { $0[$1.0] = $1.1 }
        }
        var known: Int?
        if let chosen { known = await room(of: chosen.id, at: target) ?? listed.room[chosen.id] }
        if reach == .ollama, let chosen { known = said[chosen.id]?.context ?? known }
        let models = listed.models.map { model in
            var one = model
            one.efforts = said[model.id]?.levels.efforts ?? []
            one.standardEffort = said[model.id]?.levels.standard
            one.contextTokens = model.id == chosen?.id ? known : reach == .ollama ? said[model.id]?.context : nil
            return one
        }
        return (models, known)
    }

    private func levels(of model: String, _ listed: Listed, at target: ModelServer) async -> ModelLevels {
        listed.thinking.contains(model) ? await details(of: model, at: target).levels : ModelLevels()
    }

    /// What `/api/show` of Ollama says about a model.
    private struct Details {
        var levels = ModelLevels()
        /// The longest that the model reads.
        var context: Int?
    }

    /// From the lightest. A word that is not here comes after them.
    private static let order = ["off", "on", "minimal", "low", "medium", "high", "xhigh", "max"]

    private func details(of model: String, at target: ModelServer) async -> Details {
        guard let data = try? await server.details(of: model, from: target), let shown = JSONValue.parse(data) else {
            return Details()
        }
        let context = shown["model_info"]?.fields.first { $0.key.hasSuffix(".context_length") }?.value.intValue
        let said = (shown["thinking"]?["values"]?.list ?? []).compactMap(Self.level)
        let rank = { (level: String) in Self.order.firstIndex(of: level) ?? Self.order.count }
        let efforts = said.enumerated().sorted { (rank($0.element), $0.offset) < (rank($1.element), $1.offset) }
            .map(\.element)
        // One level is nothing to choose from.
        guard efforts.count > 1 else { return Details(context: context) }
        let standard = shown["thinking"]?["default"].flatMap(Self.level).flatMap { efforts.contains($0) ? $0 : nil }
        return Details(levels: ModelLevels(efforts: efforts, standard: standard), context: context)
    }

    private static func level(_ value: JSONValue) -> String? {
        if case .bool(let thinks) = value { return thinks ? "on" : "off" }
        return value.stringValue
    }

    /// The word of `/v1` for a level: "none" turns thinking off, and any level turns on a model that only can think
    /// or not.
    private static func wire(_ level: String) -> String {
        switch level {
        case "off": "none"
        case "on": "medium"
        default: level
        }
    }

    private static func problem(for error: any Error, at target: ModelServer, app: String) -> ProviderProblem {
        if let problem = error as? ProviderProblem { return problem }
        let place = ServerClient.place(target.address)
        let words = switch error as? ServerError {
        case .redirect: String(localized: "The server at \(place) sends \(app) to another address, which it does not follow.")
        case .status(let status): String(localized: "The server at \(place) answered with error \(status).")
        case .unreachable: String(localized: "The server at \(place) did not answer.")
        default: String(localized: "The server at \(place) did not answer in a form \(app) knows.")
        }
        return ProviderProblem(words: words, neverSent: error as? ServerError == .notAllowed)
    }

    private func answer(_ prompt: Released<ModelPrompt>) async throws -> ModelReply {
        let target = try target(of: Reached(prompt.receiver))
        // Asked again, so that nothing goes to a model that moved away in between.
        let listed = try await list(of: target)
        if let words = problem(with: listed) { throw ProviderProblem(words: words) }
        guard let model = chosen(among: listed.models) else { throw Self.unusable }
        // A single reply must be quick, so it thinks as little as the model can.
        let lightest = await levels(of: model.id, listed, at: target).efforts.first.map(Self.wire)
        do {
            let data: Data
            do {
                data = try await post(prompt, model: model.id, effort: lightest, strict: true)
            } catch ServerError.status(let status) where status == 400 || status == 422 {
                // A server that does not know the asked form refuses the whole request.
                data = try await post(prompt, model: model.id, effort: lightest, strict: false)
            }
            // A group without its numbers is no group, so only a sentence is given to the source it comes from.
            return try Self.reply(from: data, items: prompt.value.kind == .headings ? [] : prompt.value.items)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw Self.problem(for: error, at: target, app: server.appName)
        }
    }

    private func post(_ prompt: Released<ModelPrompt>, model: String, effort: String?, strict: Bool)
        async throws -> Data {
        let body = try prompt.requestBody { prompt in
            let isAnswer = prompt.kind == .answer
            var request: [String: Any] = [
                "model": model, "stream": false, "temperature": 0, "max_tokens": isAnswer ? 600 : 900,
                "messages": [["role": "system", "content": prompt.instructions],
                             ["role": "user", "content": prompt.body]],
            ]
            if let effort { request["reasoning_effort"] = effort }
            if strict {
                request["response_format"] = ["type": "json_schema",
                                              "json_schema": ["name": "answer", "strict": true,
                                                              "schema": Self.schema(most: prompt.mostLines)]]
                // A model that thinks first can use all the room before it says anything.
                request["reasoning_effort"] = effort ?? "none"
            }
            return try JSONSerialization.data(withJSONObject: request, options: [.sortedKeys])
        }
        return try await server.post("v1/chat/completions", body, key: .none)
    }

    // MARK: - The form

    static let form = ReplyForm.answer
    static let groupForm = ReplyForm.headings

    private static func schema(most: Int) -> [String: Any] {
        let sentence: [String: Any] = [
            "type": "object", "additionalProperties": false, "required": ["text", "moments"],
            "properties": ["text": ["type": "string"], "moments": ["type": "array", "items": ["type": "integer"]]],
        ]
        return [
            "type": "object", "additionalProperties": false, "required": ["found", "sentences"],
            "properties": ["found": ["type": "boolean"],
                           "sentences": ["type": "array", "maxItems": most, "items": sentence]],
        ]
    }

    private struct Completion: Decodable {
        struct Choice: Decodable {
            struct Message: Decodable { let content: String? }
            let message: Message
        }
        let choices: [Choice]
    }

    static func reply(from data: Data, items: [PromptItem]) throws -> ModelReply {
        guard let completion = try? JSONDecoder().decode(Completion.self, from: data),
              let content = completion.choices.first?.message.content else { throw ReplyForm.unreadable }
        return try ReplyForm.read(content, items: items)
    }
}

/// The models that Ollama runs on ollama.com. The request goes to the Ollama program on this Mac, never to ollama.com
/// from the app, and the program passes it on. So the text leaves this Mac: it is a service on the internet, with an
/// access and lines in the log of its own.
public struct OllamaCloudProvider: ChatProvider {
    static let host = "ollama.com"

    public static let about = described(for: "this app")

    /// The summary names the app that sends.
    public static func described(for app: String) -> ProviderAbout {
        ProviderAbout(
            id: "ollama-cloud", name: String(localized: "Ollama (ollama.com)"),
            summary: String(localized: "Models that run on Ollama's computers. The Ollama program on this Mac sends your question and what \(app) found to ollama.com, with the account that the program is signed in to. You need no key here."),
            place: .internet(host: host), fields: LocalServerProvider.about.fields)
    }

    private var program: LocalServerProvider
    private let server: ServerClient

    public init(values: [String: String] = [:], server: ServerClient) {
        self.server = server
        program = LocalServerProvider(values: values, server: server, reach: .ollama)
    }

    public var about: ProviderAbout { Self.described(for: server.appName) }

    public func filled(with values: [String: String]) -> Self {
        var copy = self
        copy.program = program.filled(with: values)
        return copy
    }

    public func recipient() throws(ProviderProblem) -> Receiver { try program.recipient() }

    public func traits() async throws(ProviderProblem) -> ModelTraits { try await program.traits() }

    public func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error> {
        program.write(prompt)
    }

    public func chat(_ request: Released<ChatRequest>,
                     run: @escaping @Sendable (ToolCall) async throws -> Released<ToolResult>)
        -> AsyncThrowingStream<ChatEvent, any Error> {
        program.chat(request, run: run)
    }
}
