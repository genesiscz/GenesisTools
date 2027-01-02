// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/Targets.swift at 2027-01-02T01:14:03+01:00 at commit hash fcebc443bb5992b55a4bf1b0c9b43ab433b175b8
import GenesisKitAIBorder
import Foundation

// Where a provider sends to, as it names it before a text is released and reads it from a released one.

struct ModelServer: Sendable {
    let provider: String
    /// https, or http to this Mac.
    let address: URL
    /// What an access to the program that listens there is bound to.
    let listener: String?
    private let programName: String?

    init(provider: String, address: URL, program: ListenerFacts) {
        (self.provider, self.address, listener, programName) = (provider, address, program.key, program.name)
    }

    fileprivate init(provider: String, address: URL, listener: String?) {
        (self.provider, self.address, self.listener, programName) = (provider, address, listener, nil)
    }

    var receiver: Receiver {
        .program(.init(provider: provider, name: "\(programName ?? provider) at \(address.host() ?? address.absoluteString)",
                       url: address, listener: listener))
    }
}

struct InternetService: Sendable {
    let provider: String
    let host: String
    let company: String
    /// The program on this Mac that passes the request on, when the app does not reach the service itself.
    var through: ModelServer? = nil

    var receiver: Receiver {
        .service(.init(provider: provider, name: company, url: through?.address, listener: through?.listener, host: host))
    }
}

/// A receiver that has an address, by its kind. Nil for one without.
enum Reached: Sendable {
    case server(ModelServer)
    case service(InternetService)

    init?(_ receiver: Receiver) {
        switch receiver {
        case .program(let one):
            guard let url = one.url else { return nil }
            self = .server(ModelServer(provider: one.provider, address: url, listener: one.listener))
        case .service(let one):
            guard let host = one.host else { return nil }
            let through = one.url.map { ModelServer(provider: one.provider, address: $0, listener: one.listener) }
            self = .service(InternetService(provider: one.provider, host: host, company: one.name, through: through))
        case .thisMac, .app:
            return nil
        }
    }

    var receiver: Receiver {
        switch self {
        case .server(let server): server.receiver
        case .service(let service): service.receiver
        }
    }
}
