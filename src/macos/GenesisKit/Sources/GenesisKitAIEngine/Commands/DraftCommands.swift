// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/DraftCommands.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import Foundation
import GenesisKitAIBorder

extension Draft.Kind {
    static func of(command: String) -> Draft.Kind? {
        [Draft.Kind.mail, .event, .reminder].first { $0.command == command }
    }

    /// The id of the command that prepares it.
    var command: String {
        switch self {
        case .mail: DraftMail.about.id
        case .event: DraftEvent.about.id
        case .reminder: DraftReminder.about.id
        }
    }
}

/// How a draft reaches another program. It is made from the fields of the card and nothing else.
public enum DraftRoute: Sendable, Equatable {
    /// A mailto address.
    case link(URL)
    /// A mail that is too long for an address, for the sheet of the mail program.
    case sheet(to: [String], subject: String, body: String)
    /// An iCalendar file that Calendar opens.
    case calendar(String)
    /// The sheet of Reminders, which takes text and no date.
    case reminders(title: String, notes: String)
}

extension Draft {
    /// An address longer than this is cut by some programs.
    static let longestLink = 2_000
    private static let plain = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")

    /// Nil while there is a problem. `owner`, `id` and `now` stand in the calendar file.
    public func route(owner: ICalendar.Owner, id: UUID = UUID(), now: Date = Date()) -> DraftRoute? {
        guard problem == nil else { return nil }
        switch kind {
        case .mail:
            let addresses = recipients ?? []
            let subject = Draft.oneLine(subject)
            let body = Draft.lines(body)
            if let link = Draft.mailto(addresses, subject: subject, body: body) { return .link(link) }
            return .sheet(to: addresses, subject: subject, body: body)
        case .event:
            return .calendar(calendarFile(owner: owner, id: id, now: now, alarm: false))
        case .reminder:
            // Reminders takes no date from another program, so a reminder with a time is an entry with an alert.
            if start != nil { return .calendar(calendarFile(owner: owner, id: id, now: now, alarm: true)) }
            return .reminders(title: Draft.oneLine(subject), notes: Draft.lines(body))
        }
    }

    private static func lines(_ text: String) -> String {
        text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    }

    private static func encoded(_ text: String, also: String = "") -> String {
        text.addingPercentEncoding(withAllowedCharacters: plain.union(CharacterSet(charactersIn: also))) ?? ""
    }

    private static func mailto(_ to: [String], subject: String, body: String) -> URL? {
        let path = to.map { encoded($0, also: "@+") }.joined(separator: ",")
        var fields: [String] = []
        if !subject.isEmpty { fields.append("subject=" + encoded(subject)) }
        if !body.isEmpty { fields.append("body=" + encoded(body.replacingOccurrences(of: "\n", with: "\r\n"))) }
        let link = "mailto:" + path + (fields.isEmpty ? "" : "?" + fields.joined(separator: "&"))
        return link.utf8.count <= longestLink ? URL(string: link) : nil
    }

    private func calendarFile(owner: ICalendar.Owner, id: UUID, now: Date, alarm: Bool) -> String {
        let start = start ?? now
        return ICalendar.file([ICalendar.Event(
            uid: id.uuidString, start: start, end: start.addingTimeInterval(TimeInterval(max(minutes, 0) * 60)),
            summary: name, place: place, notes: body, alarm: alarm)], owner: owner, product: "Draft", now: now)
    }
}

/// What a chat can prepare for the person. Each always shows its card, and nothing leaves the Mac by it.
enum DraftCommands {
    static let preset = CommandPreset(id: "drafts", title: String(localized: "Drafts"),
                                      words: String(localized: "Fill in a mail, an event or a reminder. You send it."),
                                      symbol: "square.and.pencil")
    static let all: [any PlainCommand] = [DraftMail(), DraftEvent(), DraftReminder()]

    static func target(_ subject: CommandSubject, kind: Draft.Kind) -> CommandTarget? {
        guard case .draft(let draft) = subject, draft.kind == kind else { return nil }
        return CommandTarget(title: draft.name, detail: draft.summary, action: .draft(draft))
    }
}

struct DraftMail: PlainCommand, WordedCommand {
    var about: CommandAbout = DraftMail.about
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Opened a mail"), String(localized: "Offered a draft of a mail"))
    }
    func sentence(for target: CommandTarget, isDone: Bool) -> String? { CommandSentences.drafted(target) }
    static let about = CommandAbout(
        id: "mail.draft", preset: "drafts", title: String(localized: "Draft a mail"),
        words: String(localized: "Opens a new message. You send it."),
        model: "Prepare a mail that the person sends.",
        symbol: "envelope", takes: .draft, ceiling: .ask)

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? { DraftCommands.target(subject, kind: .mail) }
}

struct DraftEvent: PlainCommand, WordedCommand {
    var about: CommandAbout = DraftEvent.about
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Opened an event"), String(localized: "Offered a draft of an event"))
    }
    func sentence(for target: CommandTarget, isDone: Bool) -> String? { CommandSentences.drafted(target) }
    static let about = CommandAbout(
        id: "event.draft", preset: "drafts", title: String(localized: "Draft an event"),
        words: String(localized: "Opens in Calendar. You add it."),
        model: "Prepare a calendar event that the person adds.",
        symbol: "calendar.badge.plus", takes: .draft, ceiling: .ask)

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? { DraftCommands.target(subject, kind: .event) }
}

struct DraftReminder: PlainCommand, WordedCommand {
    var about: CommandAbout = DraftReminder.about
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Opened a reminder"), String(localized: "Offered a draft of a reminder"))
    }
    func sentence(for target: CommandTarget, isDone: Bool) -> String? { CommandSentences.drafted(target) }
    static let about = CommandAbout(
        id: "reminder.draft", preset: "drafts", title: String(localized: "Draft a reminder"),
        words: String(localized: "Opens in Reminders, or with a time in Calendar. You add it."),
        model: "Prepare a reminder that the person adds.",
        symbol: "checklist", takes: .draft, ceiling: .ask)

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        DraftCommands.target(subject, kind: .reminder)
    }
}

