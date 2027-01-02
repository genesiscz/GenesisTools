import Foundation
import GenesisKitAIBorder
@testable import GenesisKitAIEngine
import XCTest

private let packs: [CommandPack] = [.pages(), .folders, .files, .drafts, .answers(), .mac, .apps]
private let catalog = CommandCatalog(packs.map { (plugin: PluginID("test"), pack: $0) })
private let known = catalog.abouts

private func read(_ text: String, apps: [String] = ["Mail", "Safari"], pending: String? = nil) -> CommandWords? {
    CommandWords.read(text, known: known, apps: apps, pending: pending)
}

private func item(address: String? = nil, text: String = "", place: String? = nil, file: URL? = nil, folder: URL? = nil,
                  facts: [NamedValue] = []) -> SourceItem {
    SourceItem(ref: SourceRef(SourceKind("page"), "1"), time: Date(timeIntervalSince1970: 0), title: "Meadow", text: text,
               place: place, file: file, folder: folder,
               facts: facts + (address.map { [NamedValue("address", $0)] } ?? []))
}

private func target(_ id: String, _ subject: CommandSubject) async -> CommandTarget? {
    await catalog.command(id)?.targets(for: subject, app: nil).first
}

final class CommandPackTests: XCTestCase {
    /// Saved rules name these. An id or a ceiling that changes would change what a person allowed.
    func testEachCommandKeepsItsIdAndItsCeiling() {
        let expected = [
            "page.open ask always", "page.openSeveral ask ask", "page.copyAddress ask always", "page.copyLink ask always",
            "folder.show ask always", "folder.terminal ask always", "folder.editor ask always", "branch.copy ask always",
            "file.show ask always", "file.open ask always", "file.copyPath ask always", "file.editor ask always",
            "mail.draft ask ask", "event.draft ask ask", "reminder.draft ask ask",
            "answer.copy ask always", "answer.save ask always", "text.copy ask always",
            "mac.folder ask always", "mac.settings ask always", "mac.shortcut ask ask", "mac.note ask always",
            "app.open ask always",
        ]
        XCTAssertEqual(catalog.abouts.map { "\($0.id) \($0.standard.rawValue) \($0.ceiling.rawValue)" }, expected)
        XCTAssertEqual(Set(known.map(\.id)).count, expected.count)
        XCTAssertEqual(catalog.presets.map(\.id), ["browser", "projects", "files", "drafts", "text", "mac", "apps"])
    }

    func testAnAppWithoutPacksHasNoCommand() {
        XCTAssertTrue(CommandCatalog([] as [(plugin: PluginID, pack: CommandPack)]).commands.isEmpty)
    }

    func testAnAppCanSayItsOwnWordsAndNothingElseChanges() {
        let pack = CommandPack.apps.rewording("app.open", words: "One that was seen.", model: "Open one that was seen.")
        let about = pack.commands.first?.about
        XCTAssertEqual(about?.words, "One that was seen.")
        XCTAssertEqual(about?.model, "Open one that was seen.")
        XCTAssertEqual(about?.title, CommandPack.apps.commands.first?.about.title)
        XCTAssertEqual(about?.id, "app.open")
        XCTAssertEqual(about?.ceiling, .always)
    }

    func testASavedAnswerHasTheNameThatTheAppGives() async {
        let answer = CommandSubject.answer("Done [1].", question: "")
        let plain = await target("answer.save", answer)
        XCTAssertEqual(plain?.action, .save("Done.", name: "Answer.md"))
        let named = CommandPack.answers(fileName: "Meadow answer.md").commands[1]
        let own = await named.targets(for: answer, app: nil).first
        XCTAssertEqual(own?.action, .save("Done.", name: "Meadow answer.md"))
    }

    func testAPageOpensInABrowserThatTheAppNames() async {
        let page = CommandSubject.source(item(address: "https://example.com/a", place: "Lantern"), number: 1)
        let url = URL(string: "https://example.com/a")!
        let plain = await target("page.open", page)
        XCTAssertEqual(plain?.action, .openPage(url, browser: nil))
        for command in CommandPack.pages(browsers: ["Lantern"]).commands.prefix(2) {
            let named = await command.targets(for: page, app: nil).first
            XCTAssertEqual(named?.action, .openPage(url, browser: "Lantern"), command.about.id)
        }
    }

    func testASourceWithoutATitleHasTheNameThatTheAppGives() {
        var target = CommandTarget(title: "", detail: "", action: .own("x"))
        XCTAssertEqual(CommandSentences.what(target), "that source")
        target.unnamed = "that film"
        XCTAssertEqual(CommandSentences.what(target), "that film")
        XCTAssertEqual(CommandSentences.name(title: nil, place: nil, unnamed: "that page"), "that page")
        XCTAssertEqual(CommandSentences.name(title: "Tide", place: nil, unnamed: "that page"), "“Tide”")
    }

    func testAnActionOfItsOwnKeepsItsText() {
        let url = URL(fileURLWithPath: "/tmp/plan.md")
        let all: [(MacAction, String)] = [
            (.revealFile(url), "revealFile\u{1F}file:///tmp/plan.md"), (.openSettings(.wifi), "openSettings\u{1F}wifi"),
            (.runShortcut("Morning"), "runShortcut\u{1F}Morning"), (.note("a\u{1F}b"), "note\u{1F}a\u{1F}b"),
        ]
        for (action, text) in all {
            XCTAssertEqual(action.action, .own(text))
            XCTAssertEqual(MacAction(.own(text)), action)
        }
        XCTAssertNil(MacAction(.own("showMoment\u{1F}1")))
    }
}

final class CommandWordsTests: XCTestCase {
    func testRequestsAreRead() {
        let requests: [(String, String)] = [
            ("open it", "page.open"), ("open all of them", "page.openSeveral"), ("copy the link", "page.copyAddress"),
            ("open the Meadow project in a terminal", "folder.terminal"), ("open Mail", "app.open"),
            ("save that as a file", "answer.save"), ("otevři mi ten poslední PR", "page.open"),
            ("open my Downloads folder", "mac.folder"), ("open the Bluetooth settings", "mac.settings"),
            ("run the shortcut Morning Report", "mac.shortcut"), ("take a note", "mac.note"),
        ]
        for (text, command) in requests { XCTAssertEqual(read(text)?.command, command, text) }
        XCTAssertEqual(read("open the second one")?.ordinal, 2)
        XCTAssertEqual(read("open #208")?.pullNumber, "208")
        XCTAssertEqual(read("2", pending: "page.open")?.ordinal, 2)
    }

    func testAQuestionAboutThePastIsNeverARequest() {
        let questions = [
            "which page did I open?", "did I open the login page today?", "what did I open yesterday?", "how do I open a page?",
            "when did I copy that link?", "can you open pages?", "I opened it yesterday", "don't open it",
            "what is the link?", "did I take a note about the lamps?", "Write a summary of my day",
        ]
        for question in questions {
            XCTAssertNil(read(question), question)
            XCTAssertFalse(readsAsRequest(question), question)
        }
    }

    /// The verbs and kinds of an app stay in the words, and an app without the command never hears them.
    func testAWordWhoseCommandIsNotInTheCatalogIsNoRequest() {
        let said = ["star it", "pause for 30 minutes", "focus for 25 minutes", "continue where I was",
                    "time sheet for this week", "show it on the timeline", "open it in Genesis Markdown"]
        for text in said {
            XCTAssertNotNil(CommandWords.read(text, known: nil), text)
            XCTAssertNil(read(text), text)
        }
        XCTAssertNil(CommandWords.read("open it", known: []))
        let star = CommandAbout(id: "moment.star", preset: "moments", title: "Star", words: "", model: "", symbol: "star")
        XCTAssertTrue(CommandWords.readAll("open the first and star it", known: [star]).isEmpty)
        XCTAssertEqual(CommandWords.read("star it", known: [star])?.command, "moment.star")
    }

    /// An app that offers fewer pages hears fewer words: a page that it does not offer is no request, so the sentence goes
    /// on to the normal reading and is not answered with "not found".
    func testWordsNameOnlyThePagesThatTheAppOffers() {
        func settings(_ choices: [CommandChoice]) -> [CommandAbout] {
            let parameter = CommandParameter(name: "page", words: "", refusal: "")
            return [CommandAbout(id: "mac.settings", preset: "mac", title: "", words: "", model: "", symbol: "gearshape",
                                 takes: .choice(parameter, choices))]
        }
        func pane(_ text: String, _ known: [CommandAbout]?) -> SettingsPane? { CommandWords.readAll(text, known: known).first?.pane }
        XCTAssertEqual(pane("open the mouse settings", known), .mouse)
        XCTAssertEqual(pane("open the lock screen settings", known), .lockScreen)

        let few = settings([CommandChoice(id: "displays", title: "Displays"), CommandChoice(id: "sound", title: "Sound")])
        XCTAssertNil(CommandWords.read("open the mouse settings", known: few))
        XCTAssertEqual(CommandWords.read("open the mouse settings", known: few + catalog.abouts.filter { $0.id == "page.open" })?.command,
                       "page.open", "the normal reading looks for such a page")
        XCTAssertEqual(pane("open the volume settings", few), .sound)
        XCTAssertEqual(pane("open the lock screen settings", few), .displays, "the longest name of a page that is offered")

        let own = settings([CommandChoice(id: "sound", title: "Sound", words: ["sound", "loudness"])])
        XCTAssertEqual(pane("open the loudness settings", own), .sound)
        XCTAssertNil(CommandWords.read("open the volume settings", known: own), "the app gave its own words")
    }

    func testTheNameOfTheAppIsNoThingThatIsOpened() {
        func read(_ text: String, _ names: Set<String>) -> CommandWords? { CommandWords.read(text, known: nil, ownNames: names) }
        XCTAssertNil(read("open the lanterna settings", ["lanterna"]))
        // The settings of the app, not of the Mac: the words go on to the normal reading, which looks for such a page.
        XCTAssertEqual(read("open the lanterna sound settings", ["lanterna"])?.command, "page.open")
        XCTAssertEqual(read("open the lanterna sound settings", [])?.pane, .sound)
        XCTAssertEqual(read("pause lanterna for an hour", ["lanterna"])?.minutes, 60)
        XCTAssertNil(read("pause lanterna for an hour", []))
        XCTAssertEqual(read("stop the lanterna focus", ["lanterna"])?.command, "focus.stop")
    }

    func testSeveralRequestsOfOneSentence() {
        let found = CommandWords.readAll("open the Meadow page and copy its link", known: known)
        XCTAssertEqual(found.map(\.command), ["page.open", "page.copyAddress"])
        XCTAssertEqual(found.last?.refersBack, true)
    }
}

final class CommandSafetyTests: XCTestCase {
    func testOnlyAnAddressOfTheWebWithAHostIsAPage() async {
        for address in ["file:///etc/hosts", "javascript:alert(1)", "data:text/html,x", "ssh://acme.example", "acme.example/a",
                        "http://", ""] {
            XCTAssertNil(CommandFacts.page(address), address)
        }
        XCTAssertNotNil(CommandFacts.page("https://acme.example/a"))
        // An address that was read from a picture stands in the text, never in the address.
        let read = await target("page.open", .source(item(text: "https://acme.example/a"), number: 1))
        XCTAssertNil(read)
        let real = await target("page.open", .source(item(address: "https://acme.example/a"), number: 1))
        XCTAssertNotNil(real)
    }

    func testAnAddressWithAKeyOrANameAndPasswordIsWarned() async {
        for address in ["https://acme.example/login?next=1", "https://acme.example/a?token=abc",
                        "https://alice:hunter22@acme.example/a", "https://acme.example/#access_token=abc",
                        "https://acme.example/reset/abc"] {
            let found = await target("page.open", .source(item(address: address), number: 1))
            XCTAssertNotNil(found?.warning, address)
        }
        let plain = await target("page.open", .source(item(address: "https://acme.example/guide#verify"), number: 1))
        XCTAssertNil(plain?.warning)
    }

    func testAPathThatClimbsOrHidesAPartGivesNoTarget() async {
        let bad = ["/Users/person/../bob", "/Users/person/\(RemovedMark.text)/plan.md"]
        for path in bad {
            let url = URL(fileURLWithPath: path)
            for id in ["folder.show", "folder.terminal", "folder.editor"] {
                let found = await target(id, .source(item(folder: url), number: 1))
                XCTAssertNil(found, "\(id) \(path)")
            }
            for id in ["file.show", "file.open", "file.copyPath", "file.editor"] {
                let found = await target(id, .source(item(file: url), number: 1))
                XCTAssertNil(found, "\(id) \(path)")
            }
            XCTAssertNil(CommandFacts.folder(at: path), path)
            XCTAssertNil(CommandFacts.file(at: path, in: nil), path)
        }
        let folder = URL(fileURLWithPath: "/tmp/meadow", isDirectory: true)
        XCTAssertNil(CommandFacts.file(at: "../secret", in: folder))
        XCTAssertNil(CommandFacts.file(at: "a.md", in: URL(fileURLWithPath: "/tmp/x/..", isDirectory: true)))
        XCTAssertEqual(CommandFacts.file(at: "a.md", in: folder)?.path, "/tmp/meadow/a.md")
        let shown = await target("file.show", .source(item(file: folder), number: 1))
        XCTAssertEqual(shown?.action, MacAction.revealFile(folder).action)
        let branch = await target("branch.copy", .source(item(facts: [NamedValue("branch", "x/\(RemovedMark.text)")]), number: 1))
        XCTAssertNil(branch)
    }

    func testAFolderWithADotIsAFolderAsEveryOther() async {
        for path in ["/Users/person/.config/meadow", "/tmp/meadow/.github/workflows/build.yml"] {
            let url = URL(fileURLWithPath: path)
            for id in ["folder.show", "folder.terminal", "folder.editor"] {
                let found = await target(id, .source(item(folder: url), number: 1))
                XCTAssertNotNil(found, "\(id) \(path)")
            }
            for id in ["file.show", "file.open", "file.copyPath", "file.editor"] {
                let found = await target(id, .source(item(file: url), number: 1))
                XCTAssertNotNil(found, "\(id) \(path)")
            }
            XCTAssertEqual(CommandFacts.file(at: path, in: nil)?.path, path)
        }
        XCTAssertEqual(CommandFacts.file(at: ".github/a.yml", in: URL(fileURLWithPath: "/tmp/meadow"))?.path, "/tmp/meadow/.github/a.yml")
    }

    func testATitleBeforeANameIsNoMergeRequest() {
        for text in ["open the page from Mrs. Sommers", "Open the last page that Mr. Novak sent", "copy the link from Mr Novak",
                     "open the page from Sommers"] {
            let read = CommandWords.read(text, known: nil)
            XCTAssertNotNil(read, text)
            XCTAssertNotEqual(read?.kind, .pull, text)
        }
        for text in ["open the last MR", "open the MRs from today", "open the last mr"] {
            XCTAssertEqual(CommandWords.read(text, known: nil)?.kind, .pull, text)
        }
    }

    func testAnApplicationThatNobodyKnowsIsNotStarted() {
        XCTAssertNotEqual(read("open Zorblax")?.command, "app.open")
        XCTAssertEqual(read("open Zorblax", apps: ["Zorblax"])?.command, "app.open")
    }
}
