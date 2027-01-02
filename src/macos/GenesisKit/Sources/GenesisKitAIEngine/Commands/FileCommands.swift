// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/FileCommands.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import Foundation
import GenesisKitAIBorder

/// What a chat can do with one file: one that was given to it, or the one of a source.
enum FileCommands {
    static let preset = CommandPreset(id: "files", title: String(localized: "Files"),
                                      words: String(localized: "Show a file in Finder, open it, edit it or copy its path."),
                                      symbol: "doc")
    static let all: [any PlainCommand] = [ShowFile(), OpenFile(), CopyPath(), EditFile()]

    /// The file of a subject, with the number of the source when it came from one.
    static func target(_ subject: CommandSubject, _ action: (URL) -> CommandAction) -> CommandTarget? {
        switch subject {
        case .source(let item, nil):
            guard let url = CommandFacts.plain(item.file) else { return nil }
            return CommandTarget(title: item.title ?? "", detail: url.path, action: action(url))
        case .source(let item, let number?):
            guard let file = CommandFacts.plain(item.file) else { return nil }
            return CommandFacts.target(item, number: number, detail: file.path, action: action(file),
                                       title: file.lastPathComponent)
        default:
            return nil
        }
    }
}

struct ShowFile: PlainCommand, WordedCommand {
    var about: CommandAbout = ShowFile.about
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Showed \(thing) in Finder.") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Showed a file"), String(localized: "Offered to show a file"))
    }
    func nothingFound(_ what: String) -> String { String(localized: "I found \(what), but it has no file.") }
    func name(of target: CommandTarget) -> String {
        if case .revealFile(let url) = MacAction(target.action) { return url.lastPathComponent }
        return CommandSentences.what(target)
    }
    static let about = CommandAbout(
        id: "file.show", preset: "files", title: String(localized: "Show a file in Finder"),
        words: String(localized: "Where it lies. It is not opened."),
        model: "Show a file in Finder.",
        symbol: "folder")

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        FileCommands.target(subject) { MacAction.revealFile($0).action }
    }
}

struct OpenFile: PlainCommand, WordedCommand {
    var about: CommandAbout = OpenFile.about
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Opened a file"), String(localized: "Offered to open a file"))
    }
    func nothingFound(_ what: String) -> String { String(localized: "I found \(what), but it has no file.") }
    static let about = CommandAbout(
        id: "file.open", preset: "files", title: String(localized: "Open a file"),
        words: String(localized: "With its application. A program or a script is only shown in Finder."),
        model: "Open a file.",
        symbol: "doc")

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        FileCommands.target(subject) { .openFile($0) }
    }
}

struct CopyPath: PlainCommand, WordedCommand {
    var about: CommandAbout = CopyPath.about
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Copied \(thing).") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Copied"), String(localized: "Offered to copy"))
    }
    func nothingFound(_ what: String) -> String { String(localized: "I found \(what), but it has no file.") }
    func name(of target: CommandTarget) -> String {
        if case .copy = target.action { return String(localized: "the path of \(target.title)") }
        return CommandSentences.what(target)
    }
    static let about = CommandAbout(
        id: "file.copyPath", preset: "files", title: String(localized: "Copy the path of a file"),
        words: String(localized: "To paste it somewhere."),
        model: "Copy the path of a file.",
        symbol: "doc.on.clipboard")

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        FileCommands.target(subject) { .copy($0.path) }
    }
}

struct EditFile: PlainCommand, WordedCommand {
    var about: CommandAbout = EditFile.about
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Opened a file in the editor"), String(localized: "Offered to edit a file"))
    }
    func nothingFound(_ what: String) -> String { String(localized: "I found \(what), but it has no file.") }
    static let about = CommandAbout(
        id: "file.editor", preset: "files", title: String(localized: "Open a file in the editor"),
        words: String(localized: "In the editor that you name or that the source names, else in the text editor."),
        model: "Open a file in the editor.",
        symbol: "chevron.left.forwardslash.chevron.right")

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        var editor = app
        if editor == nil, case .source(let item, _?) = subject {
            editor = item.place.flatMap { CommandFacts.editors.contains(WordRules.fold($0)) ? $0 : nil }
        }
        return FileCommands.target(subject) { .openInEditor($0, app: editor) }
    }
}
