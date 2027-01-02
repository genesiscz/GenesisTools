// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/CommandRules.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import Foundation

// What the person allows.

/// The text that a line or a helper gave. It is data: nothing reads an order from it.
public struct CommandSaid: Sendable, Equatable {
    public var text: String
    /// No model outside this Mac gets it.
    public var staysHere: Bool
    /// The model, the account, the time and the size, for a helper.
    public var from: String?
    /// What went into it.
    public var used: [SourceRef]
    /// The sources that it names, each with its number.
    public var sources: [String]

    public init(text: String, staysHere: Bool = true, from: String? = nil, used: [SourceRef] = [],
                sources: [String] = []) {
        self.text = text
        self.staysHere = staysHere
        self.from = from
        self.used = used
        self.sources = sources
    }
}

/// Why something was done.
public enum CommandGrant: String, Sendable, Codable {
    /// The person asked for it, and the command is allowed without a question.
    case always
    /// Pressed on the card.
    case once
    /// Allowed for this chat on a card.
    case chat
}

/// What the person allows a chat to do. Only a press in the app writes it.
public struct CommandRules: Sendable, Equatable, Codable {

    public struct Entry: Sendable, Equatable, Codable {
        public var level: CommandLevel
        /// The preset whose button set it. Nil: the person set this one alone.
        public var preset: String?
        public var since: Date

        public init(level: CommandLevel, preset: String? = nil, since: Date) {
            self.level = level
            self.preset = preset
            self.since = since
        }
    }

    public enum Coverage: Sendable, Equatable { case none, some, all }

    public var version = 1
    /// By the id of the command.
    public var entries: [String: Entry]
    /// When the person last took everything back.
    public var reset: Date?
    /// Commands whose program is not on this Mac, each with what is missing. Never saved: the app sets it.
    public var missing: [String: String] = [:]

    private enum CodingKeys: String, CodingKey { case version, entries, reset }

    public init(entries: [String: Entry] = [:]) { self.entries = entries }

    /// The standard rules when nothing was saved or what was saved cannot be read.
    public static func read(_ data: Data?) -> CommandRules {
        data.flatMap { try? JSONDecoder().decode(CommandRules.self, from: $0) } ?? CommandRules()
    }

    public func level(of about: CommandAbout) -> CommandLevel {
        missing[about.id] == nil ? min(entries[about.id]?.level ?? about.standard, about.ceiling) : .off
    }

    public mutating func set(_ level: CommandLevel, of about: CommandAbout, now: Date = Date()) {
        entries[about.id] = Entry(level: min(level, about.ceiling), since: now)
    }

    /// Back to the standard. It also ends what was allowed for a chat.
    public mutating func takeAllBack(now: Date = Date()) {
        let gone = missing
        self = CommandRules()
        missing = gone
        reset = now
    }
}
