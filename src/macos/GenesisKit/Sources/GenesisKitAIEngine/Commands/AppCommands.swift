// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/AppCommands.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import Foundation
import GenesisKitAIBorder

/// What a chat can do with applications.
enum AppCommands {
    static let preset = CommandPreset(id: "apps", title: String(localized: "Applications"),
                                      words: String(localized: "Start the applications that you use."), symbol: "square.grid.2x2")
    static let all: [any PlainCommand] = [OpenApp()]
}

struct OpenApp: PlainCommand, WordedCommand {
    var about: CommandAbout = OpenApp.about
    func offered(_ target: CommandTarget, _ thing: String) -> String { String(localized: "I can open \(thing).") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Opened an application"), String(localized: "Offered to open an application"))
    }
    static let about = CommandAbout(
        id: "app.open", preset: "apps", title: String(localized: "Open an application"),
        words: String(localized: "One that the app knows."),
        model: "Open an application that the app knows, by its name.",
        symbol: "macwindow",
        takes: .app)

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .app(let name) = subject else { return nil }
        return CommandTarget(title: name, detail: name, action: .openApp(name))
    }
}
