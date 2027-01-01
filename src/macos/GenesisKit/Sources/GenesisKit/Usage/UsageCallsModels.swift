import Foundation

/// `work.aiUsage` (src/utils/work/ai-usage/shapes.ts): every AI run that worked for the owner, what it
/// used and cost, and what came out of it.
public struct AiUsageData: Decodable, Equatable, Sendable {
    public let window: AiWindow
    public let pauses: [AiPause]
    public let held: [AiHeld]
    public let sources: [AiSource]
    public let accounts: [AiAccount]
    /// The whole window, whatever the filters of the log say.
    public let cells: [AiCell]
    /// The newest runs that the filters let through.
    public let runs: [AiRun]
    public let matching: Int
    public let next: String?
    public let notes: [String]
}

public struct AiWindow: Decodable, Equatable, Sendable {
    public let from: String
    public let to: String
    public let tz: String
    public let label: String
    /// "hour", "day" or "week".
    public let grain: String
    /// Every `t` of the window in order, so a day with no run is a gap of its own.
    public let buckets: [String]
}

public struct AiPause: Decodable, Equatable, Sendable, Identifiable {
    public struct Fix: Decodable, Equatable, Sendable {
        public let sentence: String
        public let command: String
        /// A read now is the repair.
        public let reads: Bool
    }

    public let integration: String
    public let label: String
    /// "blocked": it waits for a person or a clock. "failed": the last read broke.
    public let outcome: String
    public let since: String
    public let lastRead: String?
    public let why: String
    public let fix: Fix

    public var id: String { integration }
}

/// An integration that a run reads now, or that a killed run still holds until `until`.
public struct AiHeld: Decodable, Equatable, Sendable, Identifiable {
    public let integration: String
    public let label: String
    public let until: String

    public var id: String { integration }
}

public struct AiSource: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    /// "integration", "agent", "answer" or "tool".
    public let kind: String
    public let title: String

    public init(id: String, kind: String, title: String) {
        self.id = id
        self.kind = kind
        self.title = title
    }
}

public struct AiAccount: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
    public let provider: String
    /// "plan", "money" or "unknown".
    public let costs: String

    public init(id: String, name: String, provider: String, costs: String) {
        self.id = id
        self.name = name
        self.provider = provider
        self.costs = costs
    }
}

public struct AiTokens: Decodable, Equatable, Sendable {
    /// Without the cached ones.
    public var input: Double
    public var output: Double
    public var cacheRead: Double
    public var cacheWrite: Double

    public init(input: Double = 0, output: Double = 0, cacheRead: Double = 0, cacheWrite: Double = 0) {
        self.input = input
        self.output = output
        self.cacheRead = cacheRead
        self.cacheWrite = cacheWrite
    }

    public var total: Double { input + output + cacheRead + cacheWrite }

    public static func += (lhs: inout AiTokens, rhs: AiTokens) {
        lhs.input += rhs.input
        lhs.output += rhs.output
        lhs.cacheRead += rhs.cacheRead
        lhs.cacheWrite += rhs.cacheWrite
    }
}

public struct AiSum: Decodable, Equatable, Sendable {
    public var calls: Int
    public var failed: Int
    public var tokens: AiTokens
    /// List price of tokens a subscription covers. Nobody was charged it.
    public var listUsd: Double
    public var paidUsd: Double
    public var unpriced: Int
    public var ms: Double
    /// Calls that say how long they took. 0: nobody knows the time.
    public var timed: Int

    public init(calls: Int = 0, failed: Int = 0, tokens: AiTokens = AiTokens(), listUsd: Double = 0, paidUsd: Double = 0,
                unpriced: Int = 0, ms: Double = 0, timed: Int = 0) {
        self.calls = calls
        self.failed = failed
        self.tokens = tokens
        self.listUsd = listUsd
        self.paidUsd = paidUsd
        self.unpriced = unpriced
        self.ms = ms
        self.timed = timed
    }

    public static func += (lhs: inout AiSum, rhs: AiSum) {
        lhs.calls += rhs.calls
        lhs.failed += rhs.failed
        lhs.tokens += rhs.tokens
        lhs.listUsd += rhs.listUsd
        lhs.paidUsd += rhs.paidUsd
        lhs.unpriced += rhs.unpriced
        lhs.ms += rhs.ms
        lhs.timed += rhs.timed
    }
}

/// How many runs a cell stands for. A run can use two accounts or two models, so each pick has a count of its own, and
/// under each one the counts add up over cells.
public struct AiRunCounts: Decodable, Equatable, Sendable {
    public let all: Int
    public let account: Int
    public let model: Int
    public let both: Int

    public init(all: Int, account: Int, model: Int, both: Int) {
        self.all = all
        self.account = account
        self.model = model
        self.both = both
    }

    public func count(accountPicked: Bool, modelPicked: Bool) -> Int {
        if accountPicked, modelPicked { return both }
        return accountPicked ? account : modelPicked ? model : all
    }
}

/// One square of the cube every chart and total is made of.
public struct AiCell: Decodable, Equatable, Sendable {
    public let t: String
    public let source: String
    public let account: String
    public let model: String
    public let runs: AiRunCounts
    public let sum: AiSum

    private enum Key: String, CodingKey { case t, source, account, model, runs }

    public init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: Key.self)
        t = try box.decode(String.self, forKey: .t)
        source = try box.decode(String.self, forKey: .source)
        account = try box.decode(String.self, forKey: .account)
        model = try box.decode(String.self, forKey: .model)
        runs = try box.decode(AiRunCounts.self, forKey: .runs)
        sum = try AiSum(from: decoder)
    }
}

public struct AiItem: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    public let title: String
    public let project: String
    public let state: String
    /// An integration found it and nobody accepted it: the title is text from outside.
    public let unaccepted: Bool?
}

public struct AiSession: Decodable, Equatable, Sendable {
    public let id: String
    public let harness: String
    public let title: String?
}

public struct AiRun: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    public let at: String
    public let endedAt: String
    public let source: String
    public let about: String
    /// Who started it, in words; nil when the tool did not say.
    public let startedBy: String?
    /// What the model got, in words: "3 notes, 2 mails"; nil when the tool did not say.
    public let reads: String?
    public let accounts: [String]
    public let models: [String]
    /// "done", "running", "failed" or "waits".
    public let outcome: String
    public let why: String?
    public let items: [AiItem]
    public let itemCount: Int
    public let session: AiSession?
    public let sum: AiSum

    private enum Key: String, CodingKey {
        case id, at, endedAt, source, about, startedBy, reads, accounts, models, outcome, why, items, itemCount, session
    }

    public init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: Key.self)
        id = try box.decode(String.self, forKey: .id)
        at = try box.decode(String.self, forKey: .at)
        endedAt = try box.decode(String.self, forKey: .endedAt)
        source = try box.decode(String.self, forKey: .source)
        about = try box.decode(String.self, forKey: .about)
        startedBy = try box.decodeIfPresent(String.self, forKey: .startedBy)
        reads = try box.decodeIfPresent(String.self, forKey: .reads)
        accounts = try box.decode([String].self, forKey: .accounts)
        models = try box.decode([String].self, forKey: .models)
        outcome = try box.decode(String.self, forKey: .outcome)
        why = try box.decodeIfPresent(String.self, forKey: .why)
        items = try box.decode([AiItem].self, forKey: .items)
        itemCount = try box.decode(Int.self, forKey: .itemCount)
        session = try box.decodeIfPresent(AiSession.self, forKey: .session)
        sum = try AiSum(from: decoder)
    }
}
