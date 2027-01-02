import Foundation
import GenesisKitBase

/// Who can start an agent on an item, and what was started before (`work.agents`).
public struct WorkAgentChoices: Decodable, Equatable, Sendable {
    public struct Account: Decodable, Equatable, Sendable {
        public var name: String
        public var ready: Bool
        public var why: String
        public init(name: String, ready: Bool, why: String) { self.name = name; self.ready = ready; self.why = why }
    }
    public struct Agent: Decodable, Equatable, Sendable, Identifiable {
        public var id: String
        public var accounts: [Account]
        public init(id: String, accounts: [Account]) { self.id = id; self.accounts = accounts }
        public var title: String { id.prefix(1).uppercased() + id.dropFirst() }
    }
    public struct Start: Decodable, Equatable, Sendable {
        public var agent: String
        public var name: String?
        public var ts: String
        public var error: String?
        public init(agent: String, name: String? = nil, ts: String, error: String? = nil) {
            self.agent = agent; self.name = name; self.ts = ts; self.error = error
        }
    }
    /// Where it works; nil when no checkout of the item's project is known on this Mac.
    public var folder: String?
    public var agents: [Agent]
    /// The first prompt the agent gets.
    public var brief: String
    /// The newest first.
    public var starts: [Start]

    public init(folder: String?, agents: [Agent], brief: String, starts: [Start] = []) {
        self.folder = folder; self.agents = agents; self.brief = brief; self.starts = starts
    }

    /// The picked agent and account, else the first one with budget, as the web page does.
    public func choice(agent: String?, account: String?) -> (agent: Agent, account: Account?)? {
        guard let picked = agents.first(where: { $0.id == agent })
            ?? agents.first(where: { $0.accounts.contains(where: \.ready) })
            ?? agents.first
        else { return nil }
        let chosen = picked.accounts.first(where: { $0.name == account })
            ?? picked.accounts.first(where: \.ready)
            ?? picked.accounts.first
        return (picked, chosen)
    }
}

/// One start of an agent, as the screen sends it.
public struct WorkAgentRequest: Equatable, Sendable {
    public var ref: String
    public var agent: String
    public var account: String?
    public var note: String?
    public var folder: String?
    /// One more on an item that somebody works on.
    public var again: Bool
    public init(ref: String, agent: String, account: String? = nil, note: String? = nil, folder: String? = nil,
                again: Bool = false) {
        self.ref = ref; self.agent = agent; self.account = account; self.note = note; self.folder = folder
        self.again = again
    }
}

public enum WorkReminderTone: String, CaseIterable, Identifiable, Sendable {
    case friendly, neutral, firm
    public var id: String { rawValue }
    public var title: String { rawValue.prefix(1).uppercased() + rawValue.dropFirst() }
}

public enum WorkReminderLanguage: String, CaseIterable, Identifiable, Sendable {
    case cs, sk, en
    public var id: String { rawValue }
    public var title: String {
        switch self {
        case .cs: return "Czech"
        case .sk: return "Slovak"
        case .en: return "English"
        }
    }
}

/// The text of one reminder: the fixed one of the store, or one a model wrote.
public struct WorkReminderText: Decodable, Equatable, Sendable {
    public var who: String
    public var language: String
    public var text: String
    /// Where a message to the person goes; only the fixed text names it.
    public var open: String?
    /// Set when a title in the text came from outside.
    public var outside: String?
    /// The account and model that wrote it; nil for the fixed text.
    public var by: String?

    public init(who: String, language: String, text: String, open: String? = nil, outside: String? = nil,
                by: String? = nil) {
        self.who = who; self.language = language; self.text = text; self.open = open; self.outside = outside
        self.by = by
    }
}

/// When a wait was reminded before and after one "Mark as reminded".
public struct WorkReminderMark: Decodable, Equatable, Sendable {
    public var ref: String
    public var from: String?
    public var to: String?
    public init(ref: String, from: String? = nil, to: String? = nil) { self.ref = ref; self.from = from; self.to = to }
}

/// The notes that a "Mark as reminded" or its Undo wrote, and the items it left alone.
public struct WorkReminderMarks: Decodable, Equatable, Sendable {
    public var marks: [WorkReminderMark]
    /// Items whose note changed since, so an Undo does not write over it.
    public var kept: [String]?
    public init(marks: [WorkReminderMark], kept: [String]? = nil) { self.marks = marks; self.kept = kept }
}

public extension WorkSource {
    func agents(ref: String, project: String?) async throws -> WorkAgentChoices {
        throw WorkSourceError("This source cannot start agents.")
    }
    func startAgent(_ request: WorkAgentRequest, project: String?) async throws {
        throw WorkSourceError("This source cannot start agents.")
    }
    func reminderDraft(who: String, refs: [String], tone: WorkReminderTone, language: WorkReminderLanguage?,
                       project: String?) async throws -> WorkReminderText {
        throw WorkSourceError("This source cannot write reminders.")
    }
    func reminderWrite(who: String, refs: [String], tone: WorkReminderTone, language: WorkReminderLanguage?,
                       project: String?) async throws -> WorkReminderText {
        throw WorkSourceError("This source cannot write reminders.")
    }
    /// Opens an item again that an outside event ended. `rev` is the revision on screen, so a later change by hand
    /// is not undone.
    func undoEventEnd(ref: String, rev: Int?, project: String?) async throws {
        throw WorkSourceError("This source cannot open the item again.")
    }
    /// The items an outside event ended at or after `since`, of one project or, for nil, of every project.
    func endedByEvent(project: String?, since: Date) async throws -> [WorkRowValue] {
        throw WorkSourceError("This source cannot read what an event ended.")
    }
    /// `at` nil is now; "none" takes the note back. `expect` is the time that the note must still hold, or "none".
    func reminded(who: String, refs: [String], at: String?, expect: String?,
                  project: String?) async throws -> WorkReminderMarks {
        throw WorkSourceError("This source cannot note a reminder.")
    }
}
