// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/BrowserCommands.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import Foundation
import GenesisKitAIBorder

/// What a chat can do with pages. Only the address that the app gave for a source counts, never one that stands in its text.
enum BrowserCommands {
    static let preset = CommandPreset(id: "browser", title: String(localized: "Browser"),
                                      words: String(localized: "Open and copy the pages of your sources."), symbol: "globe")
    static func all(browsers: Set<String>) -> [any PlainCommand] {
        [OpenPage(browsers: browsers), OpenPages(browsers: browsers), CopyAddress(), CopyLink()]
    }
}

struct OpenPage: SeveralCommand, WordedCommand {
    var about: CommandAbout = OpenPage.about
    /// Folded names of browsers that the list of the kit does not have.
    var browsers: Set<String> = []
    func switchedOffWords() -> String? {
        String(localized: "Opening pages is switched off for this chat. It can be allowed under Commands.")
    }
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Opened \(placed).") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Opened a page\(Self.inPlace(app))"), String(localized: "Offered to open a page"))
    }
    var one: CommandAbout { Self.about }
    var several: CommandAbout { OpenPages.about }

    static let about = CommandAbout(
        id: "page.open", preset: "browser", title: String(localized: "Open a page"),
        words: String(localized: "In the browser of the source, or in the one that you name."),
        model: "Open the page of a source in the browser.",
        symbol: "arrow.up.forward.app")

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .source(let item, let number?) = subject, let url = CommandFacts.page(CommandFacts.address(of: item)) else { return nil }
        let browser = app ?? item.place.flatMap { CommandFacts.browsers.union(browsers).contains(WordRules.fold($0)) ? $0 : nil }
        return CommandFacts.target(item, number: number, detail: url.absoluteString,
                                   action: .openPage(url, browser: browser),
                                   warning: CommandFacts.warning(url, recorded: CommandFacts.address(of: item) ?? ""),
                                   title: item.fact("headline") ?? url.host())
    }
}

struct OpenPages: SeveralCommand, WordedCommand {
    var about: CommandAbout = OpenPages.about
    var browsers: Set<String> = []
    func switchedOffWords() -> String? {
        String(localized: "Opening pages is switched off for this chat. It can be allowed under Commands.")
    }
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Opened \(placed).") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Opened pages"), String(localized: "Offered to open pages"))
    }
    var one: CommandAbout { OpenPage.about }
    var several: CommandAbout { Self.about }

    static let about = CommandAbout(
        id: "page.openSeveral", preset: "browser", title: String(localized: "Open several pages"),
        words: String(localized: "Up to ten at once. The list always comes first."),
        model: "Open the pages of several sources.",
        symbol: "square.stack.3d.up",
        takes: .sources(most: 10), ceiling: .ask)

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        OpenPage(browsers: browsers).target(for: subject, app: app)
    }
}

struct CopyAddress: PlainCommand, WordedCommand {
    var about: CommandAbout = CopyAddress.about
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Copied the address of \(thing).") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Copied"), String(localized: "Offered to copy"))
    }
    static let about = CommandAbout(
        id: "page.copyAddress", preset: "browser", title: String(localized: "Copy an address"),
        words: String(localized: "The address of a page, to paste it somewhere."),
        model: "Copy the address of the page of a source.",
        symbol: "link")

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .source(let item, let number?) = subject, let url = CommandFacts.page(CommandFacts.address(of: item)) else { return nil }
        return CommandFacts.target(item, number: number, detail: url.absoluteString, action: .copy(url.absoluteString),
                                   warning: CommandFacts.warning(url, recorded: CommandFacts.address(of: item) ?? ""),
                                   title: item.fact("headline") ?? url.host())
    }
}

struct CopyLink: PlainCommand, WordedCommand {
    var about: CommandAbout = CopyLink.about
    func done(_ target: CommandTarget, _ thing: String, _ placed: String) -> String { String(localized: "Copied a link to \(thing).") }
    func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Copied"), String(localized: "Offered to copy"))
    }
    static let about = CommandAbout(
        id: "page.copyLink", preset: "browser", title: String(localized: "Copy a link with its title"),
        words: String(localized: "As Markdown, for a note or a message."),
        model: "Copy a Markdown link with the title and the address of a source.",
        symbol: "text.badge.plus")

    func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .source(let item, let number?) = subject, let url = CommandFacts.page(CommandFacts.address(of: item)) else { return nil }
        let title = (item.title ?? url.host() ?? url.absoluteString)
            .replacingOccurrences(of: "[", with: "\\[").replacingOccurrences(of: "]", with: "\\]")
        let link = "[\(title)](\(url.absoluteString.replacingOccurrences(of: ")", with: "%29")))"
        return CommandFacts.target(item, number: number, detail: link, action: .copy(link),
                                   warning: CommandFacts.warning(url, recorded: CommandFacts.address(of: item) ?? ""))
    }
}
