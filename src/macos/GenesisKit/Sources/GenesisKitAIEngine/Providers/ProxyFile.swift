// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/Providers/ProxyFile.swift at 2027-01-02T01:14:03+01:00 at commit hash fcebc443bb5992b55a4bf1b0c9b43ab433b175b8
import GenesisKitAIBorder
import Foundation

/// The settings file of `tools ai-proxy` of GenesisTools: where it listens, its key and whose accounts it serves. It
/// is read for each request and nothing of it is kept, so the key is in no setting, Keychain item or log.
public struct ProxyFile: Sendable {
    let url: URL

    public init(url: URL) { self.url = url }

    var exists: Bool { FileManager.default.fileExists(atPath: url.path) }

    static func unreadable(for appName: String) -> ProviderProblem {
        ProviderProblem(words: String(localized: "\(appName) cannot read the settings of ai-proxy, so it sends it nothing."))
    }

    private struct Form: Decodable {
        struct Listen: Decodable {
            var host: String?
            var port: Int?
        }
        struct Account: Decodable {
            var name: String
            var provider: String
            var providerSlug: String
            var enabled: Bool?
        }
        var listen: Listen?
        var proxyApiKey: String?
        var accounts: [Account]?
    }

    func read(for appName: String) throws(ProviderProblem) -> ProxyAccess {
        guard let data = try? Data(contentsOf: url), data.count < 1_000_000,
              let form = try? JSONDecoder().decode(Form.self, from: data),
              let key = form.proxyApiKey, !key.isEmpty, !key.contains(where: \.isWhitespace) else { throw Self.unreadable(for: appName) }
        let host = form.listen?.host ?? "127.0.0.1"
        let written = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        guard let address = URL(string: "http://\(written):\(form.listen?.port ?? 8317)"),
              ServerAddress.isThisMac(address) else {
            throw ProviderProblem(words: String(localized: "ai-proxy is set to an address that is not only this Mac, so \(appName) sends it nothing."))
        }
        // A request of a plan names the account in the id of its model: "account/slug/model".
        let accounts = (form.accounts ?? []).filter { $0.enabled != false }
            .map { ProxyAccess.Account(provider: $0.provider, name: $0.name, prefix: "\($0.name)/\($0.providerSlug)/") }
        return ProxyAccess(address: address, key: key, accounts: accounts)
    }
}

struct ProxyAccess: Sendable {
    struct Account: Sendable {
        /// "anthropic-subscription"
        let provider: String
        let name: String
        let prefix: String
    }
    let address: URL
    let key: String
    let accounts: [Account]
}

/// The key is never printed.
extension ProxyAccess: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    var description: String { "ai-proxy at \(address.absoluteString)" }
    var debugDescription: String { description }
    var customMirror: Mirror { Mirror(self, children: [:]) }
}
