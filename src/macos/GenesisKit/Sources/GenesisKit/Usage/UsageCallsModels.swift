import Foundation

/// `tools ai usage calls --json` (schema `usage.calls@1`, src/utils/ai/usage/calls.ts): what the tools of GenesisTools
/// spent through AI accounts, by tool, kind of work, account and run.
public struct UsageCallsData: Codable, Equatable, Sendable {
    public let rows: [UsageCallsRow]
    public let runs: [UsageCallsRun]
    public let total: UsageCallsSum

    public init(rows: [UsageCallsRow], runs: [UsageCallsRun], total: UsageCallsSum) {
        self.rows = rows
        self.runs = runs
        self.total = total
    }
}

public struct UsageCallsSum: Codable, Equatable, Sendable {
    public let calls: Int
    /// Input, output, cache read and cache written.
    public let tokens: Double
    public let costUsd: Double
    /// Calls with no known price; `costUsd` leaves them out.
    public let unpriced: Int
    /// Calls whose cost is tokens times the list price, because the provider named none.
    public let estimated: Int

    public init(calls: Int, tokens: Double, costUsd: Double, unpriced: Int, estimated: Int) {
        self.calls = calls
        self.tokens = tokens
        self.costUsd = costUsd
        self.unpriced = unpriced
        self.estimated = estimated
    }
}

public struct UsageCallsRow: Codable, Equatable, Sendable, Identifiable {
    public let tool: String
    /// The kind of work; nil for a row from before calls said what they were for, or a tool that does not say.
    public let use: String?
    public let accountId: String
    public let accountName: String
    public let provider: String
    /// "plan": inside a subscription, the cost is the list price. "money": the account pays per call. "unknown": no account matches.
    public let costs: String
    public let calls: Int
    public let tokens: Double
    public let costUsd: Double
    public let unpriced: Int
    public let estimated: Int
    public let runs: Int
    public let lastAt: String

    public var id: String { [tool, use ?? "", provider, accountId].joined(separator: "\u{1}") }
}

public struct UsageCallsRun: Codable, Equatable, Sendable, Identifiable {
    public let run: String
    public let tool: String
    public let use: String
    /// The sentence the person read when they said yes.
    public let about: String
    /// The accounts themselves: two providers may give one name to two accounts.
    public let accountIds: [String]
    public let accountNames: [String]
    public let at: String
    public let calls: Int
    public let tokens: Double
    public let costUsd: Double
    public let unpriced: Int

    public var id: String { [tool, use, run].joined(separator: "\u{1}") }
}
