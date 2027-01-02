// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/MacCommands.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import Foundation
import GenesisKitAIBorder

/// What a chat can do on the Mac itself.
enum MacCommands {
    static let preset = CommandPreset(id: "mac", title: String(localized: "Mac"),
                                      words: String(localized: "Open a folder or a page of System Settings, run a shortcut, take a note."),
                                      symbol: "macwindow")
    static let all: [any PlainCommand] = [OpenFolder(), OpenSettings(), RunShortcut(), TakeNote()]
}

struct OpenFolder: ReadingCommand, WordedCommand {
    var about: CommandAbout = OpenFolder.about
    func offered(_ target: CommandTarget, _ thing: String) -> String { String(localized: "I can open \(thing).") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Opened a folder"), String(localized: "Offered to open a folder"))
    }
    func subject(for intent: CommandWords) -> CommandSubject? { intent.folder.map { .choice($0.rawValue) } }

    static let about = CommandAbout(
        id: "mac.folder", preset: "mac", title: String(localized: "Open a folder"),
        words: String(localized: "Downloads, Documents, Desktop or your home folder."),
        model: "Open the Downloads, Documents, Desktop or home folder.",
        symbol: "folder",
        takes: .choice(CommandParameter(name: "place", words: "downloads, documents, desktop or home",
                                        refusal: "place is downloads, documents, desktop or home."),
                       FolderPlace.allCases.map { CommandChoice(id: $0.rawValue, title: $0.name) }))

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .choice(let id) = subject, let place = FolderPlace(rawValue: WordRules.fold(id)) else { return nil }
        return CommandTarget(title: place.name, detail: place.url.path, action: .showFolder(place.url))
    }
}

struct OpenSettings: ReadingCommand, WordedCommand {
    var about: CommandAbout = OpenSettings.about
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Opened System Settings at \(thing).") }
    func offered(_ target: CommandTarget, _ thing: String) -> String { String(localized: "I can open System Settings at \(thing).") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Opened System Settings"), String(localized: "Offered to open System Settings"))
    }
    func subject(for intent: CommandWords) -> CommandSubject? { intent.pane.map { .choice($0.rawValue) } }

    func name(of target: CommandTarget) -> String {
        if case .openSettings(let pane) = MacAction(target.action) { return pane.title }
        return CommandSentences.what(target)
    }
    private static let pages = SettingsPane.allCases.map(\.rawValue).joined(separator: ", ")

    static let about = CommandAbout(
        id: "mac.settings", preset: "mac", title: String(localized: "Open a page of System Settings"),
        words: String(localized: "Such as Bluetooth or Displays. Nothing is changed."),
        model: "Open a page of System Settings.",
        symbol: "gearshape",
        takes: .choice(CommandParameter(name: "page", words: "One of: " + Self.pages, refusal: "page is one of: " + Self.pages),
                       SettingsPane.allCases.map { CommandChoice(id: $0.rawValue, title: $0.title) }))

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .choice(let id) = subject, let pane = SettingsPane(rawValue: id) else { return nil }
        return CommandTarget(title: pane.title, detail: String(localized: "System Settings"), action: MacAction.openSettings(pane).action)
    }
}

struct RunShortcut: ReadingCommand, WordedCommand {
    var about: CommandAbout = RunShortcut.about
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Started the shortcut \(thing).") }
    func offered(_ target: CommandTarget, _ thing: String) -> String { String(localized: "I can run the shortcut \(thing).") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Started a shortcut"), String(localized: "Offered to run a shortcut"))
    }
    func subject(for intent: CommandWords) -> CommandSubject? { .words(intent.query) }
    func name(of target: CommandTarget) -> String {
        if case .runShortcut(let name) = MacAction(target.action) { return name }
        return CommandSentences.what(target)
    }

    static let about = CommandAbout(
        id: "mac.shortcut", preset: "mac", title: String(localized: "Run a shortcut"),
        words: String(localized: "By its exact name. It always asks first."),
        model: "Run a shortcut of the Shortcuts app by its exact name.",
        symbol: "square.on.square",
        takes: .named(CommandParameter(name: "shortcut", words: "The exact name of a shortcut",
                                       refusal: "Give the exact name of the shortcut in shortcut.")), ceiling: .ask)

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        let name: String
        switch subject {
        case .words(let said, _), .asked(let said): name = said
        default: return nil
        }
        guard !name.isEmpty, name.count <= 200, !name.contains(where: \.isNewline) else { return nil }
        return CommandTarget(title: name, detail: name, action: MacAction.runShortcut(name).action)
    }
}

struct TakeNote: PlainCommand, WordedCommand {
    var about: CommandAbout = TakeNote.about
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Opened a new note.") }
    func offered(_ target: CommandTarget, _ thing: String) -> String { String(localized: "I can put my last answer into a new note.") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Opened a note"), String(localized: "Offered to take a note"))
    }
    func name(of target: CommandTarget) -> String {
        if case .note = MacAction(target.action) { return String(localized: "my last answer") }
        return CommandSentences.what(target)
    }
    static let about = CommandAbout(
        id: "mac.note", preset: "mac", title: String(localized: "Take a note"),
        words: String(localized: "A new note in the text editor with the last answer."),
        model: "Open a new note with your last answer in the text editor.",
        symbol: "note.text.badge.plus",
        takes: .answer)

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .answer(let answer, let question) = subject, let plain = AnswerCommands.plain(answer) else { return nil }
        let text = question.isEmpty ? plain : "\(question)\n\n\(plain)"
        return CommandTarget(title: String(localized: "The last answer"), detail: text, action: MacAction.note(text).action)
    }
}
