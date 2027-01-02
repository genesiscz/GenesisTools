// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/WindowWords.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import Foundation

/// What a window was, in words that a small model and a person can use. Titles of some pages hold several facts in a
/// form that only their readers know.
public enum WindowWords {
    /// A pull request or a merge request that was open.
    public struct Pull: Equatable, Sendable {
        public var number: String
        public var repository: String
        public var title: String
        public var author: String?
        /// The same page at another time has the same one.
        public var key: String { "\(repository.lowercased())#\(number)" }
    }

    public static func pull(title: String, address: String?) -> Pull? {
        let whole = /^(.*?) by ([^\s·]+)(?: \([^)]*\))? · Pull Request #(\d+) · ([^\s·]+)/
        if let match = title.firstMatch(of: whole) {
            return Pull(number: String(match.output.3), repository: String(match.output.4), title: String(match.output.1),
                        author: String(match.output.2))
        }
        // A browser cuts a long title in its middle: "Fix the login of the …Request #212 · acme/Lanterna".
        let start = title.split(separator: "…", maxSplits: 1, omittingEmptySubsequences: false).first.map {
            $0.trimmingCharacters(in: .whitespaces) + (title.contains("…") ? "…" : "")
        } ?? ""
        if let place = place(address) {
            return Pull(number: place.number, repository: place.repository,
                        title: title.contains("…") ? start : title.components(separatedBy: " · ")[0])
        }
        let cut = /…[^·]*?est #(\d+) · ([^\s·\/]+\/[^\s·]+)$/
        if let match = title.firstMatch(of: cut) {
            return Pull(number: String(match.output.1), repository: String(match.output.2), title: start)
        }
        return nil
    }

    /// Whether an address is that of this page. A browser changes the title before the address, so a source can hold the
    /// address of the page that was open before.
    public static func isAt(_ pull: Pull, _ address: String?) -> Bool {
        guard let place = place(address) else { return false }
        return place.number == pull.number && place.repository.lowercased() == pull.repository.lowercased()
    }

    private static func place(_ address: String?) -> (repository: String, number: String)? {
        address?.firstMatch(of: /^https?:\/\/[^\/]+\/(.+?)(?:\/-)?\/(?:pull|merge_requests)\/(\d+)/)
            .map { (String($0.output.1), String($0.output.2)) }
    }
}
