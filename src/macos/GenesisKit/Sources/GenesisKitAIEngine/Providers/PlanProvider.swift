// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/Providers/PlanProvider.swift at 2027-01-02T01:14:03+01:00 at commit hash fcebc443bb5992b55a4bf1b0c9b43ab433b175b8
import Foundation
import GenesisKitAIBorder

/// What differs between the plans of the companies. A new one is one row below and one line in the list of the app.
public struct Plan: Sendable {
    let id: String
    let name: String
    /// Who the person allows.
    let company: String
    let host: String
    /// The provider of an account of ai-proxy that bills this plan.
    let billing: String
    let rule: String
    let ruleLink: URL?
    let modelName: @Sendable (String) -> String
}

public protocol SubscriptionPlan: Sendable {
    static var plan: Plan { get }
}

public enum ClaudePlan: SubscriptionPlan {
    public static var plan: Plan {
        Plan(id: "plan-claude", name: String(localized: "Claude plan"), company: "Anthropic", host: "anthropic.com",
             billing: "anthropic-subscription",
             rule: String(localized: "The terms of Anthropic limit the use of a Claude plan in other applications. Read them first. It is your account and your decision."),
             ruleLink: URL(string: "https://code.claude.com/docs/en/legal-and-compliance"),
             modelName: { ModelName.claude($0) })
    }
}

public enum ChatGPTPlan: SubscriptionPlan {
    public static var plan: Plan {
        Plan(id: "plan-chatgpt", name: String(localized: "ChatGPT plan"), company: "OpenAI", host: "openai.com",
             billing: "openai-subscription", rule: String(localized: "Your plan has its own rules."), ruleLink: nil,
             modelName: { ModelName.gpt($0) })
    }
}

public enum GrokPlan: SubscriptionPlan {
    public static var plan: Plan {
        Plan(id: "plan-grok", name: String(localized: "Grok plan"), company: "xAI", host: "x.ai",
             billing: "grok-subscription", rule: String(localized: "Your plan has its own rules."), ruleLink: nil,
             modelName: { ModelName.claude($0) })
    }
}

/// The subscription of a person at a company, through `tools ai-proxy` of GenesisTools on this Mac. The proxy passes
/// the request on, so the company is the receiver: a service on the internet with an access and lines in the log of
/// its own, reached through a program on this Mac.
///
/// One provider for each company, because who gets the text has to be known before the program is asked. Only the
/// models of that company's subscription are offered and asked: an account with an API key is not.
public struct PlanProvider<Row: SubscriptionPlan>: ChatProvider {
    static var plan: Plan { Row.plan }

    public static var about: ProviderAbout {
        ProviderAbout(
            id: plan.id, name: plan.name,
            summary: String(localized: "The models of your \(plan.company) subscription, through GenesisTools on this Mac."),
            place: .internet(host: plan.host), fields: [ProviderField(id: "model", label: String(localized: "Model"), kind: .model)],
            rule: plan.rule, ruleLink: plan.ruleLink, keepsCopyBetween: true)
    }

    public var about: ProviderAbout { Self.about }

    public func isOffered() -> Bool { server.hasProxy }

    private let values: [String: String]
    private let server: ServerClient

    public init(values: [String: String] = [:], server: ServerClient) {
        self.values = values
        self.server = server
    }

    public func filled(with values: [String: String]) -> Self { Self(values: values, server: server) }

    private var chosenName: String { (values["model"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }

    /// Asks GenesisTools to keep no copy of this request.
    private var headers: [String: String] { [ServerAddress.noCopyHeader: "off"] }

    private func service(through target: ModelServer) -> InternetService {
        InternetService(provider: Self.plan.id, host: Self.plan.host, company: Self.plan.company, through: target)
    }

    public func recipient() throws(ProviderProblem) -> Receiver {
        let address = try server.proxyAccess().address
        guard server.listens(at: address) else { throw Self.notRunning }
        let target = ModelServer(provider: Self.plan.id, address: address, program: try server.program(at: address))
        return service(through: target).receiver
    }

    private static var notRunning: ProviderProblem {
        ProviderProblem.unsent(String(localized: "ai-proxy of GenesisTools does not run. Start it with tools ai-proxy up, then ask again."))
    }

    /// The program that a released text goes to. An access for one plan is never one for another.
    private func target(of recipient: Reached?) throws(ProviderProblem) -> ModelServer {
        guard case .service(let service)? = recipient, service.provider == Self.plan.id,
              let target = service.through else {
            throw ProviderProblem.unsent(String(localized: "This text may not go to a server."))
        }
        return target
    }

    // MARK: - The models

    private struct Listed {
        var choice: ModelChoice
        var usesTools: Bool
    }

    private func list(through target: ModelServer) async throws -> [Listed] {
        let data: Data
        do {
            data = try await server.get("v1/models", from: service(through: target), key: .proxyFile, headers: headers)
        } catch {
            throw Self.problem(for: error)
        }
        let accounts = try server.proxyAccess().accounts.filter { $0.provider == Self.plan.billing }
        guard let entries = JSONValue.parse(data)?["data"]?.list else { throw ReplyForm.unreadable }
        let found = entries.compactMap { entry -> (entry: JSONValue, id: String, upstream: String, account: String)? in
            guard let id = entry["id"]?.stringValue else { return nil }
            // A list that says who serves a model and how it is paid has to agree with the file.
            let provider = entry["provider"]?.stringValue, billing = entry["billingPlane"]?.stringValue
            guard provider == nil || provider == Self.plan.billing, billing == nil || billing == "subscription" else {
                return nil
            }
            guard let account = accounts.first(where: { id.hasPrefix($0.prefix) }) else { return nil }
            return (entry, id, String(id.dropFirst(account.prefix.count)), account.name)
        }
        let repeated = Dictionary(grouping: found, by: \.upstream).filter { $0.value.count > 1 }
        return found.sorted { $0.upstream > $1.upstream }.map { one in
            let name = Self.plan.modelName(one.upstream)
            let thinks = one.entry["thinking"]?.stringValue != "none"
            return Listed(
                choice: ModelChoice(id: one.id, leavesThisMac: false,
                                    name: repeated[one.upstream] == nil ? name : "\(name) (\(one.account))",
                                    efforts: thinks ? ["low", "medium", "high"] : [],
                                    contextTokens: one.entry["contextWindow"]?.intValue),
                usesTools: one.entry["supportsTools"] != .bool(false))
        }
    }

    /// The model that the person chose, or the only one there is. Nothing else is asked.
    private func chosen(among models: [Listed]) -> Listed? {
        if chosenName.isEmpty { return models.count == 1 ? models[0] : nil }
        return models.first { $0.choice.id == chosenName }
    }

    private func problem(with models: [Listed]) -> String? {
        guard chosen(among: models) == nil else { return nil }
        if models.isEmpty {
            return String(localized: "ai-proxy has no model of your \(Self.plan.company) subscription.")
        }
        if chosenName.isEmpty { return String(localized: "Choose a model of your \(Self.plan.name).") }
        return String(localized: "\(chosenName) is not a model of your \(Self.plan.name). Choose another one.")
    }

    /// The list carries the key, so it is asked only when the access holds.
    public func traits() async throws(ProviderProblem) -> ModelTraits {
        let receiver = try recipient()
        let target = try target(of: Reached(receiver))
        var models: [Listed] = []
        let isAllowed = await server.allows(receiver)
        if isAllowed {
            do {
                models = try await list(through: target)
            } catch {
                throw error as? ProviderProblem ?? Self.problem(for: error) as? ProviderProblem ?? ReplyForm.unreadable
            }
        }
        let model = chosen(among: models)
        return ModelTraits(languages: nil, contextTokens: model?.choice.contextTokens ?? Self.carefulContext,
                           models: models.map(\.choice), problem: isAllowed ? problem(with: models) : nil,
                           forms: ReplyForm.all,
                           usesTools: model?.usesTools ?? true, model: model?.choice.id ?? (chosenName.isEmpty ? nil : chosenName),
                           isStandIn: !isAllowed)
    }

    /// For a model that the list says nothing about.
    private static var carefulContext: Int { 128_000 }

    // MARK: - Asking

    private func completions() -> Completions {
        let server = server, headers = headers
        return Completions(
            stream: { server.stream("v1/chat/completions", $0, key: .proxyFile, headers: headers) },
            unfinished: ServiceProblem.cut(Self.plan.company).words,
            extra: ["max_tokens": .int(16_000)])
    }

    /// Asked again right before the send, so that only a model of this subscription gets the text.
    private func asked(of recipient: Reached?) async throws -> Listed {
        let models = try await list(through: try target(of: recipient))
        guard let model = chosen(among: models) else { throw ProviderProblem(words: problem(with: models) ?? "") }
        return model
    }

    public func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error> {
        replyStream {
            let model = try await asked(of: Reached(prompt.receiver))
            let completions = completions()
            // A single reply must be quick, so it thinks as little as the model can.
            let body = try prompt.requestBody {
                try completions.body(model: model.choice.id,
                                     messages: [Completions.message("system", $0.instructions),
                                                Completions.message("user", $0.body)],
                                     tools: [], effort: model.choice.efforts.first, mayCall: false).encoded()
            }
            var spent = Spent()
            spent.cost = nil
            var thoughts = Thinking()
            do {
                let reply = try await completions.round(body, spent: &spent, thoughts: &thoughts) { _ in }
                return try ReplyForm.read(reply.text, items: prompt.value.kind == .headings ? [] : prompt.value.items,
                                          usage: spent.usage)
            } catch {
                throw Self.problem(for: error)
            }
        }
    }

    public func chat(_ request: Released<ChatRequest>,
                     run: @escaping @Sendable (ToolCall) async throws -> Released<ToolResult>)
        -> AsyncThrowingStream<ChatEvent, any Error> {
        chatStream { continuation in
            let tools = request.value.tools
            let model = try await asked(of: Reached(request.receiver))
            let effort = values[ProviderField.effort].flatMap { model.choice.efforts.contains($0) ? $0 : nil }
            do {
                try await completions().converse(with: model.choice.id, effort: effort, request,
                                                 tools: model.usesTools ? tools : [], run: run, into: continuation,
                                                 refused: {})
            } catch {
                throw Self.problem(for: error)
            }
        }
    }

    static func problem(for error: any Error) -> any Error {
        if error is CancellationError || error is AnswerOnThisMac || error is ProviderProblem || error is ChatContextExceeded || error is any ReleaseRefusing {
            return error
        }
        if error as? ServerError == .tooLong { return ChatContextExceeded() }
        let company = plan.company
        let words = switch error as? ServerError {
        case .status(401): String(localized: "ai-proxy did not accept its key. Start it again with tools ai-proxy up.")
        case .status(403): String(localized: "Your \(plan.name) may not use this model.")
        case .status(404): String(localized: "ai-proxy does not have this model.")
        case .status(429): String(localized: "Your \(plan.name) reached its limit. Try again later.")
        case .status(529), .status(503): String(localized: "\(company) is overloaded. Try again in a moment.")
        case .status(let status): String(localized: "ai-proxy answered with error \(status).")
        case .timedOut: String(localized: "ai-proxy stopped answering.")
        case .tooLarge: String(localized: "The answer of \(company) was too long.")
        case .unreachable: String(localized: "ai-proxy of GenesisTools did not answer. Start it with tools ai-proxy up.")
        default: String(localized: "The answer of ai-proxy could not be read.")
        }
        return ProviderProblem(words: words, neverSent: error as? ServerError == .notAllowed)
    }
}
