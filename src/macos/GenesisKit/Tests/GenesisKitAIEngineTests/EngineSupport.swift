import GenesisKitAIBorder
@testable import GenesisKitAIEngine
import XCTest

/// One thing that the model of a test does in a turn.
enum Step: Sendable {
    case say(String)
    case think(String)
    case call(String, [String: JSONValue])
    /// Something happens in the world while the model is at work.
    case run(@Sendable () async -> Void)
    /// The request ends with this error.
    case fail(any Error & Sendable)
    /// The model says no more until the turn is stopped.
    case hang
}

/// What a scripted model does and what it got. One for each test.
final class Script: @unchecked Sendable {
    private let lock = NSLock()
    private var planned: [[Step]] = []
    private var seen: [ChatRequest] = []
    private var got: [ToolResult] = []
    private var offered: [[ToolSpec]] = []
    private var questions: [String] = []
    var isSmall = false
    var contextTokens = 100_000
    var usesTools = true
    var recipient = Receiver.thisMac
    var otherWords: [String: [String]] = [:]
    /// As a provider that makes a sentence of every error that it does not know.
    var hidesErrors = false

    /// The questions that a small model was asked for a plan.
    var plannedQuestions: [String] { lock.withLock { questions } }
    func took(_ question: String) { lock.withLock { questions.append(question) } }

    func plan(_ turns: [Step]...) { lock.withLock { planned = turns } }
    var requests: [ChatRequest] { lock.withLock { seen } }
    var results: [ToolResult] { lock.withLock { got } }
    var tools: [[ToolSpec]] { lock.withLock { offered } }

    func next(_ request: ChatRequest) -> [Step] {
        lock.withLock {
            seen.append(request)
            offered.append(request.tools)
            return planned.isEmpty ? [.say("Nothing more.")] : planned.removeFirst()
        }
    }

    func take(_ result: ToolResult) { lock.withLock { got.append(result) } }
}

struct ScriptedModel: ChatProvider {
    let script: Script
    let about = ProviderAbout(id: "scripted", name: "Scripted", place: .thisMac)

    func filled(with values: [String: String]) -> Self { self }
    func recipient() throws(ProviderProblem) -> Receiver { script.recipient }

    func plan(_ request: Released<ChatRequest>) async throws -> ChatPlan {
        script.took(request.value.question)
        return ChatPlan(kind: .history, question: request.value.question)
    }

    func otherWords(_ request: Released<ChatRequest>) async throws -> [String] {
        script.otherWords.first { request.value.question.contains($0.key) }?.value ?? []
    }

    func traits() async throws(ProviderProblem) -> ModelTraits {
        ModelTraits(languages: nil, contextTokens: script.contextTokens, usesTools: script.usesTools && !script.isSmall,
                    isSmall: script.isSmall)
    }

    func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error> {
        AsyncThrowingStream { $0.finish() }
    }

    func chat(_ request: Released<ChatRequest>, run: @escaping @Sendable (ToolCall) async throws -> Released<ToolResult>)
        -> AsyncThrowingStream<ChatEvent, any Error> {
        let script = script
        let steps = script.next(request.value)
        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    var number = 0
                    for step in steps {
                        switch step {
                        case .say(let text): continuation.yield(.text(text))
                        case .think(let text): continuation.yield(.thinking(text))
                        case .call(let name, let arguments):
                            number += 1
                            script.take(try await run(ToolCall(id: "\(number)", name: name, arguments: arguments)).value)
                        case .run(let happens): await happens()
                        case .fail(let error): throw error
                        case .hang: try await Task.sleep(for: .seconds(3_600))
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: script.hidesErrors ? ProviderProblem(words: "The answer could not be read.") : error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

/// The door asks it what may leave. Everything may, and nothing is covered.
struct OpenRules: ReleaseRules {
    func covered(_ text: String) -> String { text }
    func ready() async throws(ReleaseRefusal) {}
    func reserve(_ leaving: Leaving) async throws(ReleaseRefusal) {}
    func hasAccess(_ receiver: Receiver) async -> Bool { true }
    func record(_ leaving: Leaving) async throws(ReleaseRefusal) {}
    func free(_ leaving: Leaving) async {}
}

/// Writes down what a card asked it to do.
final class Recorder: CommandRunner, @unchecked Sendable {
    private let lock = NSLock()
    private var done: [CommandAction] = []
    var actions: [CommandAction] { lock.withLock { done } }

    func run(_ action: CommandAction) async -> CommandOutcome {
        lock.withLock { done.append(action) }
        return .done(undo: nil)
    }
}

let tree = SourceKind("tree")

/// One invented source, owned by an invented plug-in.
struct TreeSource: SourceGiving {
    let item: SourceItem
    /// The words of a command find it.
    var found = false

    var kinds: Set<SourceKind> { [tree] }

    func find(_ question: String, in turn: any ChatTurn) async throws -> Findings? {
        Findings(text: "[\(turn.numbers(ahead: [item.ref])[0].number)] \(item.text)", items: [item])
    }

    func candidates(_ words: String, narrow: ChatNarrow, in turn: any ChatTurn) async throws -> [SourceItem] {
        found ? [item] : []
    }

    func items(_ refs: Set<SourceRef>, whole: Bool, for receiver: Receiver, leftOut: @escaping @Sendable (String) -> Void)
        async throws -> [SourceRef: SourceItem] {
        refs.contains(item.ref) ? [item.ref: item] : [:]
    }

    func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> { refs }
}

func apples(_ text: String = "Priya picks apples on Friday.", address: String? = nil) -> SourceItem {
    SourceItem(ref: SourceRef(tree, UUID()), time: Date(), title: "Lanterna orchard", text: text,
               facts: address.map { [NamedValue("address", $0)] } ?? [])
}

func orchard(_ item: SourceItem, name: String = "orchard", found: Bool = false) -> AssistantPlugin {
    var plugin = AssistantPlugin(id: PluginID(name), name: "Orchard", leaving: .afterRelease(what: "Invented trees"))
    plugin.sources = [TreeSource(item: item, found: found)]
    return plugin
}

/// An app that gives the engine only what it must.
func setup(_ script: Script, _ plugins: [AssistantPlugin], chats: ChatMemory, writes: Bool = true) -> EngineSetup {
    EngineSetup(plugins: { _ in plugins }, door: { ReleaseDoor(owners: $0, rules: OpenRules()) }, store: chats,
                settings: { AnswerSettings(provider: "scripted", writesAnswers: writes) },
                providers: [ScriptedModel(script: script)], access: { _ in }, hasAccess: { _ in true }, known: { $0 },
                programName: { _ in nil }, covered: { $0 }, asData: { text, _ in text }, now: { Date() }, calendar: .current,
                commands: nil, skills: { nil }, offersNote: nil, remember: { _ in }, remembersNothing: { _ in false },
                offersNothing: { _ in false }, onlyThisMac: { false }, contact: { _ in nil }, commandOrigin: nil)
}

func desk(_ runner: Recorder, rules: @escaping @Sendable () -> CommandRules = { CommandRules() }) -> CommandDesk {
    let pages = CommandPack.pages()
    return CommandDesk(catalog: CommandCatalog(pages.commands.map { (PluginID("orchard"), $0 as any ChatCommand) },
                                               presets: pages.presets), rules: rules, runner: runner)
}

func last(_ stream: AsyncStream<ChatReply>) async throws -> ChatReply {
    var reply: ChatReply?
    for await next in stream { reply = next }
    return try XCTUnwrap(reply)
}
