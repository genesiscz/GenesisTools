// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/AnswerCommands.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import GenesisKitAIBorder
import Foundation

/// What a chat can do with its own answers and with the text of a source.
enum AnswerCommands {
    static let preset = CommandPreset(id: "text", title: String(localized: "Text"),
                                      words: String(localized: "Take text out of the chat."), symbol: "doc.on.clipboard")
    static let all: [any PlainCommand] = [CopyAnswer(), SaveAnswer(), CopyText()]

    /// An answer without the numbers of its sources.
    static func plain(_ answer: String) -> String? {
        let text = Citations.keeping([], in: answer).trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : text
    }
}

struct CopyAnswer: PlainCommand, WordedCommand {
    var about: CommandAbout = CopyAnswer.about
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Copied my last answer.") }
    func offered(_ target: CommandTarget, _ thing: String) -> String { String(localized: "I can copy my last answer.") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Copied"), String(localized: "Offered to copy"))
    }
    static let about = CommandAbout(
        id: "answer.copy", preset: "text", title: String(localized: "Copy the answer"),
        words: String(localized: "Without the numbers of the sources."),
        model: "Copy your last answer.",
        symbol: "doc.on.doc",
        takes: .answer)

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .answer(let answer, _) = subject, let text = AnswerCommands.plain(answer) else { return nil }
        return CommandTarget(title: String(localized: "The last answer"), detail: text, action: .copy(text))
    }
}

struct SaveAnswer: PlainCommand, WordedCommand {
    var about: CommandAbout = SaveAnswer.about
    var fileName = String(localized: "Answer.md")

    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Saved my last answer as a file.") }
    func offered(_ target: CommandTarget, _ thing: String) -> String { String(localized: "I can save my last answer as a file.") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Saved a file"), String(localized: "Offered to save a file"))
    }
    static let about = CommandAbout(
        id: "answer.save", preset: "text", title: String(localized: "Save the answer as a file"),
        words: String(localized: "As Markdown. You pick the place."),
        model: "Save your last answer as a Markdown file.",
        symbol: "square.and.arrow.down",
        takes: .answer)

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .answer(let answer, let question) = subject, let plain = AnswerCommands.plain(answer) else { return nil }
        let text = question.isEmpty ? plain : "## \(question)\n\n\(plain)"
        return CommandTarget(title: String(localized: "The last answer"), detail: text,
                             action: .save(text, name: fileName))
    }
}

struct CopyText: PlainCommand, WordedCommand {
    var about: CommandAbout = CopyText.about
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Copied the text of \(thing).") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Copied"), String(localized: "Offered to copy"))
    }
    func nothingFound(_ what: String) -> String { String(localized: "I found \(what), but it has no text.") }
    static let about = CommandAbout(
        id: "text.copy", preset: "text", title: String(localized: "Copy the text of a source"),
        words: String(localized: "All of its text."),
        model: "Copy the text of a source.",
        symbol: "text.viewfinder")

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .source(let item, let number?) = subject, !item.text.isEmpty else { return nil }
        return CommandFacts.target(item, number: number, detail: item.text, action: .copy(item.text))
    }
}
