import Foundation
import Observation

/// The window's connection to the Clips service (`tools clips serve`, src/clips/lib/service/): one process that owns
/// the clips while the window is open. The service names its socket in `<genesis-tools>/clips-service/service.json`.
/// Without one, this side starts it (`tools clips serve` through the launcher) and waits for its file. A closed
/// connection is opened again, and the window reads everything again, because it heard nothing in between.
@MainActor @Observable
final class ClipsService: ClipsBackend {
    static let events = ["job", "changed", "prepare"]

    @ObservationIgnored var onSignal: ((ClipsSignal) -> Void)?
    /// Watched, because a page that is drawn before the service answers has to learn what the service can do.
    var methods: Set<String> = []
    private let folder: URL
    @ObservationIgnored private let bridge = ToolsBridge(resolveBinaryPath: { ToolsBridge.defaultBinaryPath() })
    private let decoding = DispatchQueue(label: "genesis.clips.service")
    @ObservationIgnored private var client: JSONRPCSocketClient?
    @ObservationIgnored private var connecting: Task<JSONRPCSocketClient, Error>?
    @ObservationIgnored private var retry: Task<Void, Never>?

    init(folder: URL = GenesisToolsHome.url("clips-service")) { self.folder = folder }

    func start() { reconnect(after: 0) }

    func call<M: ClipsMethod>(_ method: M.Type, _ params: M.Params) async throws -> M.Result {
        let client = try await connection()
        let span = HubPerf.begin("clips.service", M.name, awaits: true)
        do {
            let result = try await send(method, params, on: client, timeout: M.patience)
            span.end()
            return result
        } catch {
            span.end("failed")
            throw Self.failure(error, of: M.name)
        }
    }

    func run(_ method: String, _ params: [String: ClipsJSON]) async throws {
        let client = try await connection()
        let span = HubPerf.begin("clips.service", method, awaits: true)
        defer { span.end() }
        do {
            let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any]
            try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
                client.request(method, params: object, timeout: 90, errorData: true) { result in done.resume(with: result.map { _ in () }) }
            }
        } catch {
            throw Self.failure(error, of: method)
        }
    }

    // MARK: Connecting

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
                    HubPerf.log("clips.service: \(error)")
                    self.onSignal?(.lost)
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
        let span = HubPerf.begin("clips.service.connect", awaits: true)
        defer { span.end() }
        if let socket = liveSocket(), let ready = try? await open(socket) { return ready }
        startService()
        // The service listens within a second or two; a cold start of the tools takes longer.
        for _ in 0..<60 {
            try await Task.sleep(for: .milliseconds(250))
            if let socket = liveSocket(), let ready = try? await open(socket) { return ready }
        }
        throw ClipsFailure(sentence: "Clips did not start.",
                           detail: "No service answers in \(folder.path) after 15 s. Run it by hand to see why: tools clips serve")
    }

    private func liveSocket() -> String? {
        guard let data = try? Data(contentsOf: folder.appendingPathComponent("service.json")),
              let entry = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let socket = entry["socket"] as? String, let pid = (entry["pid"] as? NSNumber)?.int32Value,
              kill(pid, 0) == 0 || errno == EPERM else { return nil }
        return socket
    }

    /// `tools clips open` starts the service before the window. This is for a window that lost it, or that a rebuild
    /// opened again; the service ends by itself after ten minutes without a window and without a job.
    private func startService() {
        Task { [bridge] in
            do {
                let run = try await bridge.run(subcommand: "clips", args: ["serve"], timeoutSeconds: 24 * 3600)
                HubPerf.log("clips.service: serve ended with \(run.exitCode)")
            } catch {
                HubPerf.log("clips.service: serve did not start: \(error)")
            }
        }
    }

    private func open(_ socket: String) async throws -> JSONRPCSocketClient {
        let candidate = JSONRPCSocketClient(path: socket, callbackQueue: decoding)
        candidate.onNotification = { [weak self] method, params in
            let signal: ClipsSignal
            do {
                switch method {
                case "job": signal = .job(try Self.decode(ClipsJob.self, params))
                case "prepare": signal = .prepare(try Self.decode(ClipsPrepareRun.self, params))
                case "changed": signal = .changed(try Self.decode(ClipsChanged.self, params))
                default: return
                }
            } catch {
                HubPerf.log("clips.service: the event \(method) does not decode: \(error)")
                return
            }
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.onSignal?(signal) } }
        }
        candidate.onClose = { [weak self, weak candidate] in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self, let candidate, self.client === candidate else { return }
                    self.client = nil
                    self.onSignal?(.lost)
                    self.reconnect(after: 1)
                }
            }
        }
        try candidate.connect()
        do {
            methods = Set(try await send(ClipsAPI.Hello.self, .init(protocol: ClipsAPI.protocolVersion), on: candidate, timeout: 5).methods)
            _ = try await send(ClipsAPI.Subscribe.self, .init(events: Self.events), on: candidate, timeout: 5)
        } catch {
            candidate.close()
            throw error
        }
        client = candidate
        HubPerf.log("clips.service: connected")
        onSignal?(.connected)
        return candidate
    }

    // MARK: One call

    private func send<M: ClipsMethod>(_ method: M.Type, _ params: M.Params, on client: JSONRPCSocketClient,
                                      timeout: TimeInterval = 90) async throws -> M.Result {
        let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any]
        return try await withCheckedThrowingContinuation { continuation in
            client.request(M.name, params: object, timeout: timeout, errorData: true) { result in
                continuation.resume(with: Result { try Self.decode(M.Result.self, result.get()) })
            }
        }
    }

    nonisolated private static func decode<T: Decodable>(_ type: T.Type, _ value: Any?) throws -> T {
        try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: value ?? NSNull(), options: [.fragmentsAllowed]))
    }

    nonisolated static func failure(_ error: Error, of method: String) -> ClipsFailure {
        switch error {
        case let own as ClipsFailure: return own
        case let remote as JSONRPCSocketClient.RemoteError:
            // The message is a sentence for a person. The words of the program come first in what stands behind it.
            let data = remote.data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
            let detail = [data?["details"] as? String, "\(method) answered \(remote.code)", remote.stack].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n")
            return ClipsFailure(sentence: remote.message, detail: detail, code: remote.code)
        case is DecodingError:
            return ClipsFailure(sentence: "This window and the app behind it are of different versions. Close the window and open it again.",
                                detail: "\(method): \(error)")
        default: return ClipsFailure(sentence: "Clips did not answer. Try it again.", detail: "\(method): \(error.localizedDescription)")
        }
    }
}
