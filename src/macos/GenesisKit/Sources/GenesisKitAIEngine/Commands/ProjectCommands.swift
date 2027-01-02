// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/ProjectCommands.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import GenesisKitAIBorder
import Foundation

/// What a chat can do with folders and files of a source. Nothing here runs a command.
enum ProjectCommands {
    static let preset = CommandPreset(id: "projects", title: String(localized: "Projects"),
                                      words: String(localized: "Go back to the folder, the file and the branch of your work."), symbol: "folder")
    static let all: [any PlainCommand] = [ShowFolder(), OpenTerminal(), OpenInEditor(), CopyBranch()]
}

struct ShowFolder: PlainCommand, WordedCommand {
    var about: CommandAbout = ShowFolder.about
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Showed \(thing) in Finder.") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Showed a folder"), String(localized: "Offered to show a folder"))
    }
    func nothingFound(_ what: String) -> String { String(localized: "I found \(what), but it has no project folder.") }
    static let about = CommandAbout(
        id: "folder.show", preset: "projects", title: String(localized: "Show a project folder"),
        words: String(localized: "In Finder."),
        model: "Show the project folder of a source in Finder.",
        symbol: "folder")

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .source(let item, let number?) = subject, let folder = CommandFacts.plain(item.folder) else { return nil }
        return CommandFacts.target(item, number: number, detail: folder.path, action: .showFolder(folder),
                                   title: folder.lastPathComponent)
    }
}

struct OpenTerminal: PlainCommand, WordedCommand {
    var about: CommandAbout = OpenTerminal.about
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Opened a terminal in \(thing).") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Opened a terminal"), String(localized: "Offered to open a terminal"))
    }
    func nothingFound(_ what: String) -> String { String(localized: "I found \(what), but it has no project folder.") }
    static let about = CommandAbout(
        id: "folder.terminal", preset: "projects", title: String(localized: "Open a terminal in a project"),
        words: String(localized: "A new window in the folder. No command runs in it."),
        model: "Open a terminal window in the project folder of a source. Nothing runs in it.",
        symbol: "terminal")

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .source(let item, let number?) = subject, let folder = CommandFacts.plain(item.folder) else { return nil }
        return CommandFacts.target(item, number: number, detail: folder.path, action: .openTerminal(folder),
                                   title: folder.lastPathComponent)
    }
}

struct OpenInEditor: PlainCommand, WordedCommand {
    var about: CommandAbout = OpenInEditor.about
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Opened \(placed).") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Opened a project\(Self.inPlace(app))"), String(localized: "Offered to open a project"))
    }
    func nothingFound(_ what: String) -> String { String(localized: "I found \(what), but it has no project folder.") }
    static let about = CommandAbout(
        id: "folder.editor", preset: "projects", title: String(localized: "Open a project in its editor"),
        words: String(localized: "In the editor of the source."),
        model: "Open the project folder of a source in the editor.",
        symbol: "chevron.left.forwardslash.chevron.right")

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .source(let item, let number?) = subject, let folder = CommandFacts.plain(item.folder) else { return nil }
        let editor = app ?? item.place.flatMap { CommandFacts.editors.contains(WordRules.fold($0)) ? $0 : nil }
        return CommandFacts.target(item, number: number, detail: folder.path, action: .openInEditor(folder, app: editor),
                                   title: folder.lastPathComponent)
    }
}

struct CopyBranch: PlainCommand, WordedCommand {
    var about: CommandAbout = CopyBranch.about
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Copied \(thing).") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Copied"), String(localized: "Offered to copy"))
    }
    func nothingFound(_ what: String) -> String { String(localized: "I found \(what), but it has no branch.") }
    func name(of target: CommandTarget) -> String {
        if case .copy(let text) = target.action { return String(localized: "the branch \(text)") }
        return CommandSentences.what(target)
    }
    static let about = CommandAbout(
        id: "branch.copy", preset: "projects", title: String(localized: "Copy a branch"),
        words: String(localized: "The name of the git branch."),
        model: "Copy the name of the git branch of a source.",
        symbol: "arrow.triangle.branch")

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .source(let item, let number?) = subject, let branch = item.fact("branch"), !branch.isEmpty,
              !branch.contains(RemovedMark.text) else { return nil }
        return CommandFacts.target(item, number: number, detail: branch, action: .copy(branch), title: branch)
    }
}
