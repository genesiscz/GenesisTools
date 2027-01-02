// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/ServerClient.swift at 2027-01-02T01:14:03+01:00 at commit hash fcebc443bb5992b55a4bf1b0c9b43ab433b175b8
import GenesisKitAIBorder
import Foundation
import os

/// Who listens at a port of this Mac, as the app can prove it.
public struct ListenerFacts: Sendable, Equatable {
    /// What an access to this program is bound to.
    public let key: String
    public let name: String
    public let isVerified: Bool

    public init(key: String, name: String, isVerified: Bool) {
        self.key = key
        self.name = name
        self.isVerified = isVerified
    }
}

/// Why this type sends nothing, where the person reads no sentence of its own for it.
public enum ServerRefusal: Error, Sendable, Equatable {
    case noAddress, notAllowed
}

/// Where the key of a server goes in a request.
public enum KeyPlace: Sendable {
    case none, bearer, header(String)
    /// The key that a program on this Mac reads from its own file, for the service behind the proxy of GenesisTools.
    case proxyFile
}

/// The one way to a server, and the rules of that way. A program on this Mac: only the program that was allowed. A
/// service on the internet: only with a key and with an access that holds. This type opens no connection:
/// the app gives `send` and `stream`. The key is added here, so no provider sees it.
public struct ServerClient: Sendable {
    /// The name of the app in the sentences that the person reads.
    public let appName: String
    public let words: ProviderWords
    private let send: @Sendable (URLRequest) async throws -> Data
    private let receive: @Sendable (URLRequest) -> AsyncThrowingStream<Data, any Error>
    private let listeners: @Sendable (UInt16) -> [ListenerFacts]
    private let key: @Sendable (String) -> String?
    private let allowed: @Sendable (Receiver) async -> Bool
    private let proxy: ProxyFile?
    private let proxyStream: (@Sendable (URLRequest, @escaping @Sendable () -> Void)
        -> AsyncThrowingStream<Data, any Error>)?
    private let noted: @Sendable (Bool) -> Void

    /// Every closure is of the app: this type opens no connection by itself.
    public init(appName: String,
                words: ProviderWords = ProviderWords(),
                send: @escaping @Sendable (URLRequest) async throws -> Data,
                stream: @escaping @Sendable (URLRequest) -> AsyncThrowingStream<Data, any Error>,
                listeners: @escaping @Sendable (UInt16) -> [ListenerFacts],
                key: @escaping @Sendable (String) -> String?,
                allowed: @escaping @Sendable (Receiver) async -> Bool,
                proxy: ProxyFile?,
                proxyStream: (@Sendable (URLRequest, @escaping @Sendable () -> Void)
                    -> AsyncThrowingStream<Data, any Error>)?,
                noted: @escaping @Sendable (Bool) -> Void) {
        self.appName = appName
        self.words = words
        self.proxy = proxy
        self.proxyStream = proxyStream
        self.noted = noted
        self.send = send
        receive = stream
        self.listeners = listeners
        self.key = key
        self.allowed = allowed
    }

    /// The program that listens at an address on this Mac. It throws when nothing listens, when two programs share
    /// the port, or when the system cannot say what the program is.
    public func program(at address: URL) throws(ProviderProblem) -> ListenerFacts {
        guard ServerAddress.isThisMac(address), let port = UInt16(exactly: address.port ?? 80) else {
            throw ProviderProblem(words: String(localized: "\(appName) sends text only to a program on this Mac, at an address that starts with http://127.0.0.1, http://[::1] or http://localhost."))
        }
        let found = listeners(port)
        let place = Self.place(address)
        guard !found.isEmpty else {
            throw ProviderProblem(words: String(localized: "Nothing listens at \(place). Start the program, then ask again."))
        }
        guard let first = found.first, found.allSatisfy(\.isVerified) else {
            throw ProviderProblem(words: String(localized: "\(appName) cannot tell which program listens at \(place), so it sends it nothing."))
        }
        guard found.allSatisfy({ $0.key == first.key }) else {
            let names = Set(found.map(\.name)).sorted().formatted(.list(type: .and))
            throw ProviderProblem(words: String(localized: "More than one program listens at \(place) (\(names)), so \(appName) sends nothing."))
        }
        return first
    }

    /// Whether anything listens at an address on this Mac.
    public func listens(at address: URL) -> Bool {
        guard ServerAddress.isThisMac(address), let port = UInt16(exactly: address.port ?? 80) else { return false }
        return !listeners(port).isEmpty
    }

    /// Whether the proxy of GenesisTools was set up on this Mac.
    public var hasProxy: Bool { proxy?.exists ?? false }

    /// The address and the key of the proxy, read from its file now.
    func proxyAccess() throws(ProviderProblem) -> ProxyAccess {
        guard let proxy else { throw ProxyFile.unreadable(for: appName) }
        return try proxy.read(for: appName)
    }

    static func place(_ address: URL) -> String {
        "\(address.host() ?? ""):\(address.port ?? 80)"
    }

    /// Whether a key is saved for this provider. The key itself stays here.
    public func hasKey(_ provider: String) -> Bool { usableKey(provider) != nil }

    /// Whether the person's access for this receiver holds now.
    public func allows(_ receiver: Receiver) async -> Bool { await allowed(receiver) }

    /// For a list of models and the like. It carries no text of a source.
    func get(_ path: String, from server: ModelServer) async throws -> Data {
        try check(server.address, isStill: server.listener)
        return try await send(URLRequest(url: server.address.appending(path: path)))
    }

    /// What a server says about one of its models. It carries the name of the model and nothing else.
    func details(of model: String, from server: ModelServer) async throws -> Data {
        try check(server.address, isStill: server.listener)
        var request = URLRequest(url: server.address.appending(path: "api/show"))
        request.httpMethod = "POST"
        request.httpBody = try JSONValue.object(["model": .string(model)]).encoded()
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return try await send(request)
    }

    /// The same of a service on the internet. It carries the key, so it needs the access too.
    func get(_ path: String, from service: InternetService, key place: KeyPlace,
             headers: [String: String] = [:]) async throws -> Data {
        try await send(try await request(path, for: service.receiver, key: place, headers: headers))
    }

    /// The body goes to who it was released to and nowhere else. `key` says where the key goes.
    public func post(_ path: String, _ body: Released<RequestBody>, key place: KeyPlace,
                     headers: [String: String] = [:]) async throws -> Data {
        try await send(try await request(path, for: try Self.receiver(of: body, key: place), body: body.value.data,
                                          key: place, headers: headers))
    }

    /// The same, with a reply that comes in pieces. Ending the stream ends the request.
    public func stream(_ path: String, _ body: Released<RequestBody>, key place: KeyPlace,
                       headers: [String: String] = [:]) -> AsyncThrowingStream<Data, any Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let receiver = try Self.receiver(of: body, key: place)
                    let request = try await request(path, for: receiver, body: body.value.data, key: place,
                                                    headers: headers)
                    let kept = OSAllocatedUnfairLock(initialState: false)
                    // Making a stream sends the request, so only the one that is read is made.
                    let pieces: AsyncThrowingStream<Data, any Error>
                    if case .proxyFile = place, let proxyStream {
                        pieces = proxyStream(request) { kept.withLock { $0 = true } }
                    } else {
                        pieces = receive(request)
                    }
                    for try await piece in pieces { continuation.yield(piece) }
                    try Task.checkCancellation()
                    if case .proxyFile = place { noted(kept.withLock { $0 }) }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// Who the body was released to. Without an address it goes nowhere.
    private static func receiver(of body: Released<RequestBody>, key place: KeyPlace) throws -> Receiver {
        switch body.receiver {
        case .program(let one) where one.url != nil: return body.receiver
        case .service(let one) where one.host != nil: return body.receiver
        default:
            if case .proxyFile = place { throw ServerRefusal.notAllowed }
            throw ProviderProblem(words: String(localized: "This text may not go to a server."))
        }
    }

    /// Every check stands here, right before the request leaves.
    private func request(_ path: String, for receiver: Receiver, body: Data? = nil, key place: KeyPlace,
                         headers: [String: String]) async throws -> URLRequest {
        var url: URL?
        var saved: String?
        var program: (address: URL, listener: String?)?
        switch receiver {
        case .program(let one):
            url = one.url?.appending(path: path)
            program = one.url.map { ($0, one.listener) }
        case .service(let service):
            guard let host = service.host else { throw ServerRefusal.noAddress }
            let through = service.url
            program = through.map { ($0, service.listener) }
            // A service behind a program on this Mac: the request goes to the program, and the access is the one of
            // the service. No key is added.
            if let through {
                url = through.appending(path: path)
                guard let url, ServerAddress.isThisMac(url) else { throw ServerRefusal.notAllowed }
            } else {
                url = URL(string: "https://\(host)/\(path)")
                guard let url, ServerAddress.isService(url), url.host() == host else {
                    throw ServerRefusal.notAllowed
                }
            }
            guard await allowed(receiver) else {
                throw ProviderProblem(words: String(localized: "\(service.name) has no access to \(words.content)."))
            }
            if case .proxyFile = place {
                // The key goes to the address in the file it came from, and to no other one.
                guard let through else { throw ServerRefusal.notAllowed }
                let access = try proxyAccess()
                guard through == access.address else {
                    throw ProviderProblem(words: String(localized: "The address of ai-proxy changed. Ask again."))
                }
                saved = access.key
            }
            if through == nil {
                saved = usableKey(service.provider)
                guard saved != nil else {
                    throw ProviderProblem(words: String(localized: "Add your \(service.name) API key under \(words.settings)."))
                }
            }
        case .thisMac, .app:
            url = nil
        }
        // Only a service behind the proxy gets the key of the proxy.
        if case .proxyFile = place, saved == nil { throw ServerRefusal.notAllowed }
        guard let url else { throw ProviderProblem(words: String(localized: "This text may not go to a server.")) }
        var request = URLRequest(url: url)
        if let body {
            request.httpMethod = "POST"
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        if let saved {
            switch place {
            case .none: break
            case .bearer, .proxyFile: request.setValue("Bearer \(saved)", forHTTPHeaderField: "Authorization")
            case .header(let name): request.setValue(saved, forHTTPHeaderField: name)
            }
        }
        // The permission was for one program, not for whoever has the port now.
        if let program { try check(program.address, isStill: program.listener) }
        return request
    }

    /// Without the line break that comes with a pasted key. A key with a space or a line in it is no key.
    private func usableKey(_ provider: String) -> String? {
        let saved = (key(provider) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return saved.isEmpty || saved.contains(where: \.isWhitespace) ? nil : saved
    }

    private func check(_ address: URL, isStill listener: String?) throws(ProviderProblem) {
        let now = try program(at: address)
        guard now.key == listener else {
            let place = Self.place(address)
            throw ProviderProblem(words: String(localized: "Another program listens at \(place) now: \(now.name). \(appName) sends it nothing."))
        }
    }
}
