// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/CommandValues.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import Foundation

// A draft and the values of a command.

/// A mail, an event or a reminder that the chat prepares. The app sends and saves nothing: it opens a window of another
/// program with the fields filled in, and the person presses there.
public struct Draft: Sendable, Equatable {
    public enum Kind: Sendable, Equatable { case mail, event, reminder }

    public var kind: Kind
    /// The addresses of a mail as the field of the card holds them.
    public var to: String
    /// The subject of a mail, the name of an event or a reminder.
    public var subject: String
    /// The text of a mail, the notes of an event or a reminder.
    public var body: String
    /// When an event starts, or when a reminder is due. Nil: a reminder without a time.
    public var start: Date?
    /// How long an event takes.
    public var minutes: Int
    public var place: String
    /// Addresses that were read from a source, in lower case, each with where it was read. One that the person typed
    /// is not here.
    public var readFrom: [String: String]
    /// What the card says about the fields: a time that the app chose, an address that was left out.
    public var notes: [String]

    public init(kind: Kind, to: String = "", subject: String = "", body: String = "", start: Date? = nil,
                minutes: Int = 60, place: String = "", readFrom: [String: String] = [:], notes: [String] = []) {
        self.kind = kind
        self.to = to
        self.subject = subject
        self.body = body
        self.start = start
        self.minutes = minutes
        self.place = place
        self.readFrom = readFrom
        self.notes = notes
    }
}

extension Draft {
    /// The name on the card.
    public var name: String {
        let name = Draft.oneLine(subject)
        if !name.isEmpty { return name }
        switch kind {
        case .mail: return String(localized: "New message")
        case .event: return String(localized: "New event")
        case .reminder: return String(localized: "New reminder")
        }
    }

    /// All fields as text, for the card after it was opened.
    public var summary: String {
        var lines: [String] = []
        if !to.isEmpty { lines.append(String(localized: "To: \(Draft.oneLine(to))")) }
        if let start {
            lines.append(start.formatted(date: .abbreviated, time: .shortened))
        }
        if !place.isEmpty { lines.append(Draft.oneLine(place)) }
        if !body.isEmpty { lines.append(body) }
        return lines.joined(separator: "\n")
    }

    public static func oneLine(_ text: String) -> String {
        text.split(whereSeparator: \.isNewline).joined(separator: " ").trimmingCharacters(in: .whitespaces)
    }
}

public struct CommandAbout: Identifiable, Sendable, Equatable {
    public enum Takes: Sendable, Equatable {
        /// Sources, at most so many at once.
        case sources(most: Int)
        case answer, app, time
        /// The words of a mail, an event or a reminder.
        case draft
        /// Only the command reads them, and only from the person: no model is offered such a command.
        case words
        /// One of the few things that the command lists.
        case choice(CommandParameter, [CommandChoice])
        /// A text that a model may write and that the command reads by a rule of its own, such as the line of a tool.
        case named(CommandParameter)
    }

    /// Stands in the saved rules, so it never changes.
    public var id: String
    public var preset: String
    public var title: String
    /// One sentence for the person.
    public var words: String
    /// One sentence for a model with tools.
    public var model: String
    public var symbol: String
    /// The head of its cards, such as "Which pull request?". Nil: the card says what its action does.
    public var head: String?
    /// The head of a card that offers a choice of several, such as "When shall I remind you?". Nil: `head`.
    public var choiceHead: String?
    /// Its detail is a path, a command or an address, so it stands in typewriter letters. Nil: the card reads it from
    /// the action and the text.
    public var detailIsCode: Bool?
    public var takes: Takes
    /// Without a rule of the person.
    public var standard: CommandLevel
    /// The most that a person can allow. A command that acts on several things at once always shows its list.
    /// A command that sends words out of this Mac never has `always`.
    public var ceiling: CommandLevel

    public init(id: String, preset: String, title: String, words: String, model: String, symbol: String,
                takes: Takes = .sources(most: 1), standard: CommandLevel = .ask, ceiling: CommandLevel = .always,
                head: String? = nil, detailIsCode: Bool? = nil, choiceHead: String? = nil) {
        self.choiceHead = choiceHead
        self.head = head
        self.detailIsCode = detailIsCode
        self.id = id
        self.preset = preset
        self.title = title
        self.words = words
        self.model = model
        self.symbol = symbol
        self.takes = takes
        self.standard = standard
        self.ceiling = ceiling
    }
}

public enum CommandLevel: String, Sendable, Codable, CaseIterable, Comparable {
    /// Never offered, and no model hears of it.
    case off
    /// A card shows what would happen, and the person presses it.
    case ask
    /// It happens at once when the person asks for it in their own words. What only a model wants still gets a card.
    case always

    private var place: Int { Self.allCases.firstIndex(of: self) ?? 0 }
    public static func < (one: CommandLevel, other: CommandLevel) -> Bool { one.place < other.place }
}

/// A group of commands that one press allows.
public struct CommandPreset: Identifiable, Sendable, Equatable {
    public var id: String
    public var title: String
    public var words: String
    public var symbol: String

    public init(id: String, title: String, words: String, symbol: String) {
        self.id = id
        self.title = title
        self.words = words
        self.symbol = symbol
    }
}
