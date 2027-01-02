import Foundation

/// A window's connection to a service that a command of `tools` runs: one process that owns the work while the window is
/// open. The service names its socket in `service.json` of its folder. Without one, this side starts the command and waits
/// for the file. A closed connection is opened again. `onState` tells of it, because the window heard nothing in between.
@MainActor
public final class ToolsServiceLink {
    public struct Service: Sendable {
        /// The name of the product, for a sentence: "Readout".
        public let title: String
        public let folder: URL
        /// The words behind `tools` that run the service: ["video", "readout", "serve"].
        public let command: [String]
        public let protocolVersion: Int
        public let events: [String]

        public init(title: String, folder: URL, command: [String], protocolVersion: Int, events: [String]) {
            self.title = title
            self.folder = folder
            self.command = command
            self.protocolVersion = protocolVersion
            self.events = events
        }

        fileprivate var line: String { "tools " + command.joined(separator: " ") }
    }

    public enum State: Equatable, Sendable { case connected, lost }

    /// Why a call did not work: a sentence for a person, and the words of the program behind it.
    public struct Refusal: LocalizedError, Equatable, Sendable {
        public let sentence: String
        public let detail: String
        public let code: Int?

        public init(sentence: String, detail: String = "", code: Int? = nil) {
            self.sentence = sentence
            self.detail = detail
            self.code = code
        }

        public var errorDescription: String? { sentence }
    }

    public var onState: ((State) -> Void)?
    /// An event of the service with its parameters as JSON.
    public var onEvent: ((String, Data) -> Void)?
    private let service: Service
    private let bridge = ToolsBridge(resolveBinaryPath: { ToolsBridge.defaultBinaryPath() })
    private let decoding: DispatchQueue
    private var client: JSONRPCSocketClient?
    private var connecting: Task<JSONRPCSocketClient, Error>?
    private var retry: Task<Void, Never>?

    public init(_ service: Service) {
        self.service = service
        decoding = DispatchQueue(label: "genesis.service.\(service.title.lowercased())")
    }

    public func start() { reconnect(after: 0) }

    public func call<Answer: Decodable>(_ method: String, _ params: some Encodable, as answer: Answer.Type = Answer.self,
                                        timeout: TimeInterval = 90) async throws -> Answer {
        let client = try await connection()
        let span = PerfSpans.begin("service.\(service.title.lowercased())", method, awaits: true)
        do {
            let result = try await send(method, params, as: answer, on: client, timeout: timeout)
            span.end()
            return result
        } catch {
            span.end("failed")
            throw refusal(error, of: method)
        }
    }

    // MARK: - Connecting

    private func reconnect(after delay: Double) {
        guard retry == nil else { return }
        retry = Task { [weak self] in
            var wait = delay
            while !Task.isCancelled {
                if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
                guard let self else { return }
                do {
                    _ = try await self.connection()
                    break
                } catch {
                    PerfSpans.log("service \(self.service.line): \(error)")
                    self.onState?(.lost)
                    wait = min(30, max(2, wait * 2))
                }
            }
            self?.retry = nil
        }
    }

    private func connection() async throws -> JSONRPCSocketClient {
        if let client { return client }
        if let connecting { return try await connecting.value }
        let task = Task { try await connect() }
        connecting = task
        defer { connecting = nil }
        return try await task.value
    }

    private func connect() async throws -> JSONRPCSocketClient {
        // A file that names a service which does not answer is a reason too, so the last one goes into the details.
        var reason: String?
        func opened() async -> JSONRPCSocketClient? {
            guard let socket = liveSocket() else { return nil }
            do { return try await open(socket) } catch {
                reason = "\(error)"
                return nil
            }
        }
        if let ready = await opened() { return ready }
        run()
        // The service listens within a second or two; a cold start of the tools takes longer.
        for _ in 0..<60 {
            try await Task.sleep(for: .milliseconds(250))
            if let ready = await opened() { return ready }
        }
        let words = "No service answers in \(service.folder.path) after 15 s. Run it by hand to see why: \(service.line)"
        throw Refusal(sentence: "\(service.title) did not start.", detail: [words, reason].compactMap { $0 }.joined(separator: "\n"))
    }

    private func liveSocket() -> String? {
        guard let data = try? Data(contentsOf: service.folder.appendingPathComponent("service.json")),
              let entry = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let socket = entry["socket"] as? String, let pid = (entry["pid"] as? NSNumber)?.int32Value,
              kill(pid, 0) == 0 || errno == EPERM else { return nil }
        return socket
    }

    private func run() {
        Task { [bridge, service] in
            guard let tool = service.command.first else { return }
            do {
                let run = try await bridge.run(subcommand: tool, args: Array(service.command.dropFirst()), timeoutSeconds: 24 * 3600)
                PerfSpans.log("service \(service.line) ended with \(run.exitCode)")
            } catch {
                PerfSpans.log("service \(service.line) did not start: \(error)")
            }
        }
    }

    private struct Hello: Encodable { let `protocol`: Int }
    private struct Events: Encodable { let events: [String] }
    private struct Anything: Decodable {}

    private func open(_ socket: String) async throws -> JSONRPCSocketClient {
        let candidate = JSONRPCSocketClient(path: socket, callbackQueue: decoding)
        candidate.onNotification = { [weak self] event, params in
            guard let data = try? Self.data(params) else { return }
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.onEvent?(event, data) } }
        }
        candidate.onClose = { [weak self, weak candidate] in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self, let candidate, self.client === candidate else { return }
                    self.client = nil
                    self.onState?(.lost)
                    self.reconnect(after: 1)
                }
            }
        }
        try candidate.connect()
        do {
            _ = try await send("hello", Hello(protocol: service.protocolVersion), as: Anything.self, on: candidate, timeout: 5)
            _ = try await send("subscribe", Events(events: service.events), as: Anything.self, on: candidate, timeout: 5)
        } catch {
            candidate.close()
            throw error
        }
        client = candidate
        onState?(.connected)
        return candidate
    }

    // MARK: - One call

    private func send<Answer: Decodable>(_ method: String, _ params: some Encodable, as: Answer.Type, on client: JSONRPCSocketClient,
                                         timeout: TimeInterval) async throws -> Answer {
        let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any]
        return try await withCheckedThrowingContinuation { continuation in
            client.request(method, params: object, timeout: timeout, errorData: true) { result in
                continuation.resume(with: Result { try JSONDecoder().decode(Answer.self, from: Self.data(result.get())) })
            }
        }
    }

    nonisolated private static func data(_ value: Any?) throws -> Data {
        try JSONSerialization.data(withJSONObject: value ?? NSNull(), options: [.fragmentsAllowed])
    }

    private func refusal(_ error: Error, of method: String) -> Refusal {
        switch error {
        case let own as Refusal: return own
        case let remote as JSONRPCSocketClient.RemoteError:
            let data = remote.data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
            let detail = [data?["details"] as? String, "\(method) answered \(remote.code)", remote.stack].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n")
            return Refusal(sentence: remote.message, detail: detail, code: remote.code)
        case is DecodingError:
            return Refusal(sentence: "This window and the program behind it are of different versions. Close the window and open it again.",
                           detail: "\(method): \(error)")
        default: return Refusal(sentence: "\(service.title) did not answer. Try it again.", detail: "\(method): \(error.localizedDescription)")
        }
    }
}
