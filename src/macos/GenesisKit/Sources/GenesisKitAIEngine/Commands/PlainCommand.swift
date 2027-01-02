// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/PlainCommand.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import GenesisKitAIBorder
import Foundation

// What a command of the chat can be beside the ChatCommand of the border.

/// A command whose words stand in the type, and of which one subject gives at most one target.
public protocol PlainCommand: ChatCommand {
    static var about: CommandAbout { get }
    /// Nil: this subject has nothing for the command.
    func target(for subject: CommandSubject, app: String?) -> CommandTarget?
    /// What stands behind "I found it." when nothing is done yet.
    func offered(_ target: CommandTarget, _ thing: String) -> String
    /// `placed` names the application between the thing and its number.
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String
    /// The two lines of the step.
    func steps(app: String?) -> (done: String, offered: String)
    /// What is said of a source that has nothing for the command.
    func nothingFound(_ what: String) -> String
    /// What the thing of a target is called in a sentence.
    func name(of target: CommandTarget) -> String
}

extension PlainCommand {
    public var about: CommandAbout { Self.about }

    public func targets(for subject: CommandSubject, app: String?) async -> [CommandTarget] {
        target(for: subject, app: app).map { [$0] } ?? []
    }

    public func offered(_ target: CommandTarget, _ thing: String) -> String { String(localized: "I found \(thing).") }

    public func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String {
        String(localized: "Opened \(thing).")
    }

    public func steps(app: String?) -> (done: String, offered: String) { (about.title, about.title) }

    public func nothingFound(_ what: String) -> String {
        String(localized: "I found \(what), but it has no address.")
    }

    public func name(of target: CommandTarget) -> String { CommandSentences.what(target) }

    public func stepTitle(app: String?, isDone: Bool) -> String? {
        let lines = steps(app: app)
        return isDone ? lines.done : lines.offered
    }

    public func sentence(for target: CommandTarget, isDone: Bool) -> String? {
        let thingName = name(of: target), cite = target.number.map { " [\($0)]" } ?? ""
        let thing = thingName + cite
        var warning = target.warning.map { " " + $0 } ?? ""
        switch target.state {
        case .done:
            return done(target, thing, thingName + CommandSentences.inApp(target) + cite) + warning
        case .failed(let why):
            return String(localized: "I could not do that with \(thing). \(why)")
        default:
            warning += " " + String(localized: "Confirm it below.")
        }
        return offered(target, thing) + warning
    }

    /// The application that the person named, as it ends a line of a step.
    static func inPlace(_ app: String?) -> String {
        app.map { " " + String(localized: "in \(CommandFacts.shortName($0))") } ?? ""
    }
}

/// A command that reads what the person meant from the words that code understood.
public protocol ReadingCommand: PlainCommand {
    func subject(for intent: CommandWords) -> CommandSubject?
}

/// A command that can say why it does not take what a model wrote.
public protocol CheckingCommand: PlainCommand {
    func refusal(of asked: String) -> String?
}

/// Two commands of which one acts on one thing and the other on several.
public protocol SeveralCommand: PlainCommand {
    var one: CommandAbout { get }
    var several: CommandAbout { get }
}

/// The text of its answer is itself what the person wants to keep, so "the last answer" may mean it.
public protocol KeepsTheText: PlainCommand {}
