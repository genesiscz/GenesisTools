import Foundation
import GenesisKitAIBorder
import GenesisKitAIEngine
@testable import GenesisKitAIMacHelp
import XCTest

/// An invented Mac: nothing here reads or ends anything real.
final class FakeMac: @unchecked Sendable {
    private let lock = NSLock()
    private var held = PortLook()
    private var ended: [Int32] = []
    private var walks = 0
    var scan = DiskScan()

    var look: PortLook {
        get { lock.withLock { held } }
        set { lock.withLock { held = newValue } }
    }
    var signalled: [Int32] { lock.withLock { ended } }
    var scans: Int { lock.withLock { walks } }

    var system: MacSystem {
        MacSystem(home: URL(fileURLWithPath: "/invented/home"), user: 501, volume: { _ in (1_000_000_000, 8_000_000_000) },
                  scan: { _, _ in self.lock.withLock { self.walks += 1; return self.scan } }, look: { _ in self.look },
                  askToEnd: { process in self.lock.withLock { self.ended.append(process) }; return true })
    }
}

final class FakeAwake: AwakeHolding, @unchecked Sendable {
    private let lock = NSLock()
    private var next: UInt32 = 0
    private var holding: [UInt32: TimeInterval?] = [:]
    var held: [TimeInterval?] { lock.withLock { holding.sorted { $0.key < $1.key }.map(\.value) } }

    func hold(seconds: TimeInterval?, reason: String) -> UInt32? {
        lock.withLock {
            next += 1
            holding[next] = seconds
            return next
        }
    }

    func release(_ id: UInt32) { lock.withLock { holding[id] = nil } }
}

func server(_ process: Int32 = 4_242, start: UInt64 = 1_000, user: UInt32 = 501, path: String = "/opt/invented/bin/orchardd")
    -> PortListener {
    PortListener(process: process, startSeconds: start, name: "orchardd", path: path, user: user)
}

final class Runner: CommandRunner, @unchecked Sendable {
    private let lock = NSLock()
    private var done: [CommandAction] = []
    var actions: [CommandAction] { lock.withLock { done } }

    func run(_ action: CommandAction) async -> CommandOutcome {
        lock.withLock { done.append(action) }
        return .done(undo: nil)
    }
}

/// A model of a service outside this Mac. It keeps what it got.
final class FarModel: ChatProvider, @unchecked Sendable {
    let about = ProviderAbout(id: "far", name: "Far", place: .internet(host: "far.example"))
    private let lock = NSLock()
    private var seen: [ChatRequest] = []
    var requests: [ChatRequest] { lock.withLock { seen } }

    func filled(with values: [String: String]) -> Self { self }
    func recipient() throws(ProviderProblem) -> Receiver {
        .service(.init(provider: "far", name: "Far", url: URL(string: "https://far.example")))
    }
    func traits() async throws(ProviderProblem) -> ModelTraits {
        ModelTraits(languages: nil, contextTokens: 100_000, usesTools: true)
    }
    func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error> {
        AsyncThrowingStream { $0.finish() }
    }
    func chat(_ request: Released<ChatRequest>, run: @escaping @Sendable (ToolCall) async throws -> Released<ToolResult>)
        -> AsyncThrowingStream<ChatEvent, any Error> {
        lock.withLock { seen.append(request.value) }
        return AsyncThrowingStream {
            $0.yield(.text("Nothing more."))
            $0.finish()
        }
    }
}

struct OpenRules: ReleaseRules {
    func covered(_ text: String) -> String { text }
    func ready() async throws(ReleaseRefusal) {}
    func reserve(_ leaving: Leaving) async throws(ReleaseRefusal) {}
    func hasAccess(_ receiver: Receiver) async -> Bool { true }
    func record(_ leaving: Leaving) async throws(ReleaseRefusal) {}
    func free(_ leaving: Leaving) async {}
}

/// One chat of an app that loaded the help.
struct HelpChat {
    let engine: ChatEngine
    let model = FarModel()
    let runner = Runner()
    let chat = ChatID()

    init(_ help: MacHelp, rules: CommandRules = CommandRules(), writes: Bool = true) {
        let model = model
        var app = EngineSetup(
            plugins: { _ in [help.plugin] }, door: { ReleaseDoor(owners: $0, rules: OpenRules()) }, store: ChatMemory(),
            settings: { AnswerSettings(provider: "far", writesAnswers: writes) }, providers: [model], access: { _ in },
            hasAccess: { _ in true }, known: { $0 }, programName: { _ in nil }, covered: { $0 }, asData: { text, _ in text },
            now: { Date() }, calendar: .current, commands: nil, skills: { nil }, offersNote: nil, remember: { _ in },
            remembersNothing: { _ in false }, offersNothing: { _ in false }, onlyThisMac: { false }, contact: { _ in nil },
            commandOrigin: nil)
        app.commands = CommandDesk(catalog: CommandCatalog(help.commands, presets: [help.preset]), rules: { rules },
                                   runner: runner)
        engine = ChatEngine(app)
    }

    func ask(_ question: String) async throws -> ChatReply {
        var reply: ChatReply?
        for await next in engine.send(question, in: chat) { reply = next }
        return try XCTUnwrap(reply)
    }

    func press(_ order: ChatOrder, _ target: Int = 0) async -> CommandTarget? {
        await engine.perform(order.id, targets: [target], in: chat, as: .once)?.targets[target]
    }
}
