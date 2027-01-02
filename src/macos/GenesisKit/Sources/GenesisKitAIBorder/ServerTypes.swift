// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/ServerTypes.swift at 2027-01-02T01:08:48+01:00 at commit hash b7fa52946deb98d340147d0b23c31e83871e1d0d
import Foundation

// Where answers may be sent, and how a request ends.

/// The addresses that answers are sent to: plain http to this Mac and https to the services of this list.
public enum ServerAddress {
    /// The services on the internet. A new one is one line here.
    public static let services = ["api.anthropic.com", "api.openai.com"]

    /// The header that asks a proxy to keep no copy of a request.
    public static let noCopyHeader = "x-gt-transcript"

    public static func isThisMac(_ address: URL) -> Bool {
        address.scheme?.lowercased() == "http" && address.user() == nil && address.password() == nil
            && ["127.0.0.1", "::1", "localhost"].contains(address.host()?.lowercased() ?? "")
    }

    public static func isService(_ address: URL) -> Bool {
        address.scheme?.lowercased() == "https" && address.user() == nil && address.password() == nil
            && (address.port ?? 443) == 443 && services.contains(address.host()?.lowercased() ?? "")
    }
}

public enum ServerError: Error, Sendable, Equatable, Codable {
    /// The address is not this Mac and not a service of the list, or the request carries something it may not.
    case notAllowed
    /// The server answered with another address. It is not followed.
    case redirect
    case status(Int)
    /// The server said that the request is longer than the model can read.
    case tooLong
    /// The service said that this account may not ask for a summary of what the model thought.
    case summaryRefused
    case tooLarge
    /// No byte came for too long, or the whole reply took too long.
    case timedOut
    /// Nothing answered, or the connection of the app could not be used.
    case unreachable
}
