// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravelTests/Ask/ChatFindsTests.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatFindsTests.swift
//
//  What "@" offers of a search that the app gives. The part of the app's tests that needs no chat.
//

import GenesisKitAIBorder
import XCTest
@testable import GenesisKitAIAssistantComponents

private final class FakeFiles: ChatFileSearch, @unchecked Sendable {
    private let lock = NSLock()
    private var asked: [String] = []
    private var stopped: [String] = []
    var held: [FoundFile] = []
    /// A search for these words never ends by itself.
    var waits = ""

    private var kinds: [Bool] = []
    /// A search of every file that never answers, as a query that still gathers.
    var neverEnds = false
    /// What it had when it was stopped.
    var partial: [FoundFile] = []

    var queries: [String] { lock.withLock { asked } }
    /// True for each query that asked for recently used files only.
    var recent: [Bool] { lock.withLock { kinds } }
    var cancelled: [String] { lock.withLock { stopped } }

    func files(named: String, usedSince: Date?) async -> [FoundFile] {
        lock.withLock {
            asked.append(named)
            kinds.append(usedSince != nil)
        }
        if usedSince == nil, neverEnds {
            try? await Task.sleep(for: .seconds(600))
            return partial
        }
        if named == waits {
            try? await Task.sleep(for: .seconds(600))
            lock.withLock { stopped.append(named) }
            return []
        }
        return held.filter {
            ChatFileRules.holds($0.url.lastPathComponent, named) && (usedSince == nil || $0.lastUsed != nil)
        }
    }
}

private final class FakeContacts: ChatContactSearch, @unchecked Sendable {
    private let lock = NSLock()
    private var state = ContactAccess.notAsked
    private var presses = 0
    let all: [ChatContact]

    init(_ all: [ChatContact]) { self.all = all }

    var asked: Int { lock.withLock { presses } }
    func access() -> ContactAccess { lock.withLock { state } }
    var refuses = false
    func ask() async -> Bool {
        lock.withLock {
            presses += 1
            state = refuses ? .refused : .allowed
            return !refuses
        }
    }

    func contacts(named: String) async -> [ChatContact] { all.filter { ChatFileRules.holds($0.name, named) } }
}

private let home = "/home/alice"

private let attachment: @Sendable (ChatContact) -> ChatAttachment = {
    .text(PickedText(text: $0.name, source: nil))
}

private func file(_ path: String, used: TimeInterval = 0) -> FoundFile {
    FoundFile(url: URL(fileURLWithPath: home + "/" + path), lastUsed: Date(timeIntervalSince1970: used))
}

@MainActor
final class ChatFindsTests: XCTestCase {
    /// Waits for a state. The limit only ends a test that would never end.
    private func waitUntil(_ done: () -> Bool, line: UInt = #line) async {
        let end = Date(timeIntervalSinceNow: 120)
        while !done(), Date() < end { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(done(), "the state never came", line: line)
    }

    private func finder(_ files: FakeFiles, _ contacts: FakeContacts? = nil) -> ChatFinder {
        let finder = ChatFinder()
        finder.sources = ChatFindSources(files: files, contacts: contacts, contactAttachment: attachment, home: home,
                                         store: home + "/Projects/store", pause: .zero)
        return finder
    }

    func testHiddenPlacesPackagesTheLibraryAndTheStoreAreNeverOffered() {
        func allows(_ path: String) -> Bool {
            ChatFileRules.allows(URL(fileURLWithPath: home + "/" + path), home: home, store: home + "/Projects/store")
        }
        XCTAssertTrue(allows("Documents/plan.md"))
        XCTAssertTrue(allows("Documents/Library of lamps.md"))
        for path in ["Library/Mail/x.emlx", ".ssh/id_ed25519", "Projects/.git/config", "Apps/Lamp.app/Contents/Info.plist",
                     "Apps/Lamp.app", "Projects/store/history.sqlite", "Pictures/A.photoslibrary/x.jpg"] {
            XCTAssertFalse(allows(path), path)
        }
    }

    func testAtMostFiveAndTheNewestUsedFirst() async {
        let files = FakeFiles()
        files.held = (1...8).map { file("Documents/lamp \($0).txt", used: TimeInterval($0)) } + [file(".lamp", used: 99)]
        let finder = finder(files)
        finder.type("lamp")
        await finder.settle()
        XCTAssertEqual(finder.found.map(\.title), [8, 7, 6, 5, 4].map { "lamp \($0).txt" })
        XCTAssertEqual(finder.found.first?.detail, "~/Documents")
    }

    func testOneLetterSearchesNothingAndOlderSearchesStop() async {
        let files = FakeFiles()
        files.waits = "la"
        files.held = [file("Documents/lamp.txt")]
        let finder = finder(files)
        finder.type("l")
        await finder.settle()
        XCTAssertEqual(files.queries, [])
        finder.type("la")
        await waitUntil { files.queries == ["la"] }
        finder.type("lam")
        await finder.settle()
        await waitUntil { files.cancelled == ["la"] }
        XCTAssertEqual(finder.found.map(\.title), ["lamp.txt"])
        finder.type(nil)
        XCTAssertTrue(finder.found.isEmpty)
    }

    func testRecentFilesFirstAndEveryFileOnlyFromTheFourthLetter() async {
        let files = FakeFiles()
        files.held = [file("Documents/lamp used.txt", used: 5),
                      FoundFile(url: URL(fileURLWithPath: home + "/Downloads/lamp new.txt"), lastUsed: nil)]
        let finder = finder(files)
        finder.type("lam")
        await finder.settle()
        XCTAssertEqual(files.recent, [true])
        XCTAssertEqual(finder.found.map(\.title), ["lamp used.txt"])
        finder.type("lamp")
        await finder.settle()
        XCTAssertEqual(files.recent, [true, true, false])
        XCTAssertEqual(finder.found.map(\.title), ["lamp used.txt", "lamp new.txt"])
    }

    func testFiveRecentFilesNeedNoSecondQuery() async {
        let files = FakeFiles()
        files.held = (1...5).map { file("Documents/lamp \($0).txt", used: TimeInterval($0)) }
        let finder = finder(files)
        finder.type("lamp")
        await finder.settle()
        XCTAssertEqual(files.recent, [true])
    }

    func testTheSearchOfEveryFileIsStoppedAfterItsLimit() async {
        let files = FakeFiles()
        files.neverEnds = true
        files.partial = [file("Downloads/lamp half.txt")]
        let finder = finder(files)
        finder.sources.limit = .milliseconds(20)
        finder.type("lamp")
        await finder.settle()
        XCTAssertEqual(files.recent, [true, false])
        XCTAssertEqual(finder.found.map(\.title), ["lamp half.txt"])
    }

    func testAfterARefusalNoRowOffersTheContacts() async {
        let contacts = FakeContacts([ChatContact(name: "Priya Raman", address: nil)])
        contacts.refuses = true
        let finder = finder(FakeFiles(), contacts)
        finder.type("pri")
        await finder.settle()
        await finder.lookInContacts()
        XCTAssertEqual(finder.found, [])
        finder.type("priy")
        await finder.settle()
        XCTAssertEqual(finder.found, [])
        XCTAssertEqual(contacts.asked, 1)
    }

    func testANameWithAccentsIsFoundWithoutThem() async {
        let files = FakeFiles()
        files.held = [file("Documents/Účet Lanterna.pdf")]
        let finder = finder(files)
        finder.type("ucet")
        await finder.settle()
        XCTAssertEqual(finder.found.map(\.title), ["Účet Lanterna.pdf"])
    }

    func testContactsAreAskedOnlyByThePressOnTheRow() async {
        let contacts = FakeContacts([ChatContact(name: "Priya Raman", address: "priya@lanterna.example")])
        let finder = finder(FakeFiles(), contacts)
        finder.type("pri")
        await finder.settle()
        XCTAssertEqual(finder.found, [NamedThing.lookInContacts])
        XCTAssertEqual(contacts.asked, 0)
        await finder.lookInContacts()
        XCTAssertEqual(contacts.asked, 1)
        XCTAssertEqual(finder.found.map(\.title), ["Priya Raman"])
        XCTAssertEqual(finder.found.first?.detail, "Contact", "no address in the list")
    }

    func testTheListKeepsItsOrderOfKinds() {
        let local = [("folder", "Lanterna"), ("app", "Lantern")].map { symbol, title in
            NamedThing(id: title, symbol: symbol, title: title,
                       chip: ChatChip(.narrow(ChatNarrow(group: title)), label: title, symbol: symbol))
        }
        let outside = [NamedThing(file: URL(fileURLWithPath: home + "/lan.txt"), home: home),
                       NamedThing(contact: ChatContact(name: "Lan Vu", address: nil), attachment: attachment(ChatContact(name: "Lan Vu", address: nil)))]
        XCTAssertEqual(ChatMentions.matching("lan", among: local + outside).map(\.title),
                       ["Lanterna", "Lantern", "lan.txt", "Lan Vu"])
    }

    func testARowOfTheAppWithAThingIsFilteredByTheTypedWords() {
        let own = ["Lantern note", "Invoice"].map { title in
            NamedThing(id: title, symbol: "note", title: title,
                       chip: ChatChip(.sources([SourceRef(SourceKind("notes"), title)]), label: title, symbol: "note"))
        }
        XCTAssertEqual(ChatMentions.matching("lan", among: own).map(\.title), ["Lantern note"])
    }

    func testTheSearchOfTheAppIsAskedAtEachLetterAndAnOldAnswerIsDropped() async {
        let finder = ChatFinder(ChatFindSources(pause: .zero, things: { words in
            if words == "l" { try? await Task.sleep(for: .milliseconds(300)) }
            return [NamedThing(id: words, symbol: "note", title: "answer for \(words)")]
        }))
        finder.type("l")
        try? await Task.sleep(for: .milliseconds(50))
        finder.type("la")
        await finder.settle()
        XCTAssertEqual(finder.found.map(\.title), ["answer for la"])
        try? await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(finder.found.map(\.title), ["answer for la"], "the slow answer came late and was dropped")
        XCTAssertEqual(ChatMentions.matching("zz", among: finder.found).map(\.title), ["answer for la"])
        finder.type("x")
        await finder.settle()
        XCTAssertEqual(finder.found.map(\.title), ["answer for x"], "one letter is enough for the app")
    }

    func testWithoutAnAttachmentOfTheAppNoPersonIsOffered() async {
        let finder = finder(FakeFiles(), FakeContacts([ChatContact(name: "Priya Raman", address: nil)]))
        finder.sources.contactAttachment = nil
        finder.type("pri")
        await finder.settle()
        XCTAssertEqual(finder.found, [])
    }

    func testWithoutASearchOfTheAppNothingIsOffered() async {
        let finder = ChatFinder()
        finder.type("lamp")
        await finder.settle()
        await finder.lookInContacts()
        XCTAssertEqual(finder.found, [])
    }

    func testAFileAndAContactBringAChip() {
        let file = NamedThing(file: URL(fileURLWithPath: home + "/Documents/plan.md"), home: home)
        XCTAssertEqual(file.label, "plan.md")
        XCTAssertEqual(file.detail, "~/Documents")
        guard case .file(let attached)? = file.chip?.attachment else { return XCTFail("no file") }
        XCTAssertEqual(attached.url?.lastPathComponent, "plan.md")
        let person = ChatContact(name: "Priya Raman", address: nil)
        XCTAssertEqual(NamedThing(contact: person, attachment: attachment(person)).label, "Priya Raman")
    }
}
