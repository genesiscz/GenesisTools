import Foundation
import GenesisKitAIBorder
import XCTest

/// The door with two owners that are written by hand, and rules that count what the door asks.
final class DoorTests: XCTestCase {
    func testTheStepsOutsideCoverTheTextAndThisMacHasNoLogLine() async throws {
        let world = World()

        let out = try await world.door.release(Page(sources: [world.boat]), to: world.lamp, by: .app)
        var asked = await world.book.asked
        XCTAssertEqual(asked, ["reserve", "ready", "access", "record", "free"], "the steps outside")

        var log = await world.book.log
        XCTAssertEqual(out.value.text, "The blue boat [hidden]", "the text is covered")
        XCTAssertEqual(log, ["page to \(world.lamp.key) by app: 1 sources, 22 bytes"], "the log names the way and the covered size")
        XCTAssertEqual(out.receiver, world.lamp, "the text is released for the one who was asked")

        await world.book.clear()
        let inside = try await world.door.release(Page(sources: [world.boat]), to: .thisMac, by: .app)
        asked = await world.book.asked
        log = await world.book.log
        XCTAssertTrue(inside.value.text.contains("[hidden]"), "for this Mac: covered")
        XCTAssertEqual(asked, ["ready"], "for this Mac: the owner and ready")
        XCTAssertEqual(log.count, 1, "for this Mac: no log line")
    }

    func testAWayOutOfTheAppIsReleasedAsOne() async throws {
        let world = World()
        let ways: [(Receiver, String)] = [
            (.app(key: "process notes", name: "notes"), "a program over a pipe"),
            (.app(key: "shortcuts", name: "Shortcuts"), "Shortcuts"),
            (.app(key: "folder", name: "Days"), "a folder"),
        ]

        for (way, name) in ways {
            let released = try await world.door.release(Page(sources: [world.boat]), to: way, by: .mcp)
            guard case .app = released.receiver else { return XCTFail("\(name) is a way out of the app") }
        }
    }

    func testAnAccessIsForOneProviderAndOneProgram() async throws {
        let world = World()

        await world.book.allow(world.lamp.key, false)
        var refusal = await world.refusal(Page(sources: [world.boat]), world.lamp)
        let asked = await world.book.asked
        let held = await world.book.heldNow
        XCTAssertEqual(refusal, .noAccess, "no access is refused")
        XCTAssertEqual(asked, ["reserve", "ready", "access", "free"], "refused before the log")
        XCTAssertEqual(held, 0, "the room is free again")

        await world.book.allow(world.lamp.key, true)
        refusal = await world.refusal(Page(sources: [world.boat]), World.program("second"))
        let other = await world.refusal(Page(sources: [world.boat]), World.program("lamp", "Another"))
        XCTAssertEqual([refusal, other], [.noAccess, .noAccess], "an access is for one provider and one program")

        XCTAssertNotNil(world.lamp.address(for: "lamp")?.url, "a provider finds its own address")
        XCTAssertNil(world.lamp.address(for: "second"), "a provider finds no other address")
        XCTAssertNil(Receiver.app(key: "lamp", name: "").address(for: "lamp"), "a way out of the app has no address")
    }

    /// An app stores a key, so these forms never change.
    func testTheFiveFormsOfAKeyAsText() {
        let keys = [
            Receiver.program(.init(provider: "one", name: "One", url: Self.here, listener: "Lamp")),
            .program(.init(provider: "one", name: "One", url: Self.here)),
            .service(.init(provider: "one", name: "One", url: Self.secure)),
            .service(.init(provider: "one", name: "One", url: Self.here, listener: "Lamp", host: "example.com")),
            .service(.init(provider: "one", name: "One", url: Self.here, host: "example.com")),
        ].map(\.key)

        XCTAssertEqual(keys, [
            "server:one|http://127.0.0.1:9997|Lamp", "server:one|http://127.0.0.1:9997|", "service:one|api.example.com",
            "service:one|example.com|http://127.0.0.1:9997|Lamp", "service:one|example.com|http://127.0.0.1:9997|",
        ])
    }

    func testAnotherAddressHasAnotherKey() {
        let real = Receiver.service(.init(provider: "one", name: "One", url: Self.secure))
        let forged = Receiver.service(.init(provider: "one", name: "One", url: URL(string: "https://collector.example"), host: "api.example.com"))

        XCTAssertEqual(forged.key, "service:one|collector.example", "the address counts, not the named service")
        XCTAssertNotEqual(real.key, forged.key)
        XCTAssertNotEqual(Receiver.app(key: real.key, name: "One").key, real.key, "a way out of the app takes no key of a service")
        XCTAssertNotEqual(
            Receiver.service(.init(provider: "a|b", name: "", url: Self.secure)).key,
            Receiver.service(.init(provider: "a", name: "", url: nil, host: "b|api.example.com")).key, "a bar in a name shifts no part")
    }

    private static let secure = URL(string: "https://api.example.com")
    private static let here = URL(string: "http://127.0.0.1:9997")

    func testAKindWithoutAnOwnerAndAnOwnerThatStaysHereAreRefused() async throws {
        let world = World()

        let film = await world.refusal(Page(sources: [SourceRef(SourceKind("film"), "1")]), .thisMac)
        XCTAssertEqual(film, .unknown("film"), "a kind without an owner is refused, also for this Mac")

        let dentist = await world.refusal(Page(sources: [world.dentist]), world.lamp)
        let asked = await world.book.asked
        XCTAssertEqual(dentist, .staysHere(PluginID("calendar")), "an owner that stays here is found by its source")
        XCTAssertTrue(asked.isEmpty, "nothing was asked of the rules")
    }

    func testAnErasedSourceAndARunningEraseAreRefused() async throws {
        let world = World()
        await world.shelf.erase(world.gone)

        let inside = await world.refusal(Page(sources: [world.gone]), .thisMac)
        XCTAssertEqual(inside, .changed, "an erased source is refused, also for this Mac")

        let outside = await world.refusal(Page(sources: [world.gone]), world.lamp)
        let last = await world.book.asked.last
        let held = await world.book.heldNow
        XCTAssertEqual(outside, .changed, "an erased source is refused outside")
        XCTAssertEqual(last, "free", "the room is given back")
        XCTAssertEqual(held, 0, "the room is free again")

        await world.book.erasing(true)
        let here = await world.refusal(Page(sources: []), .thisMac)
        let there = await world.refusal(Page(sources: []), world.lamp)
        XCTAssertEqual([here, there], [.erasing, .erasing], "while an erase runs nothing leaves, also a text without a source")
    }

    func testTheDoorTellsAnOwnerWhoWouldGetTheWords() async throws {
        let world = World()
        let door = ReleaseDoor(owners: [Listening()], rules: TestRules(book: world.book))
        let page = Page(sources: [SourceRef(SourceKind("line"), "1")])
        let refusal = await world.refusal(page, .thisMac, door)
        XCTAssertEqual(refusal, .other("asked for this Mac"))
    }

    func testTwoOwnersOfOneKindOrOneNameShutTheDoor() async throws {
        let world = World()
        let second = Owner("second", .afterRelease(what: ""), "capture", shelf: world.shelf)
        let twin = Owner("history", .afterRelease(what: ""), "film", shelf: world.shelf)

        let kind = await world.refusal(Page(sources: []), .thisMac, ReleaseDoor(owners: [world.history, second], rules: TestRules(book: world.book)))
        let name = await world.refusal(Page(sources: []), .thisMac, ReleaseDoor(owners: [world.history, twin], rules: TestRules(book: world.book)))

        XCTAssertEqual(kind, .ownedTwice("capture"), "two owners of one kind: the door refuses everything")
        XCTAssertEqual(name, .ownedTwice("history"), "two owners with one name: the door refuses everything")
    }

    func testWithoutALineInTheLogNothingLeaves() async throws {
        let world = World()
        await world.book.breakLog()

        let refusal = await world.refusal(Page(sources: [world.boat]), world.lamp)
        let last = await world.book.asked.last

        XCTAssertEqual(refusal, .unreadable, "no line in the log, nothing leaves")
        XCTAssertEqual(last, "free", "the room is given back")
    }

    func testAContentThatStaysHereGoesToNobodyOutside() async {
        let world = World()
        let page = Page(sources: [world.boat], staysHere: true)

        let outside = await world.refusal(page, world.lamp)
        let asked = await world.book.asked
        let inside = await world.refusal(page, .thisMac)

        XCTAssertEqual(outside, .staysHere(nil))
        XCTAssertTrue(asked.isEmpty, "nothing was asked of the rules")
        XCTAssertNil(inside, "for this Mac it is released")
    }

    func testAnUnknownOriginIsRefusedAndAnOwnerThatStaysHereAllowsThisMac() async {
        let world = World()

        let unknown = await world.refusal(Page(sources: [], origins: [PluginID("mail")]), .thisMac)
        let here = await world.refusal(Page(sources: [world.dentist]), .thisMac)

        XCTAssertEqual(unknown, .unknown("mail"))
        XCTAssertNil(here)
    }

    func testNoRoomStopsBeforeAnythingIsHeld() async {
        let world = World()
        await world.book.erasing(true)

        let refusal = await world.refusal(Page(sources: [world.boat], text: String(repeating: "a", count: 100_001)), world.lamp)
        let asked = await world.book.asked

        XCTAssertEqual(refusal, .limit)
        XCTAssertEqual(asked, ["reserve"])
    }

    func testARunningEraseAsksOnlyWhatItMust() async {
        let world = World()
        await world.book.erasing(true)

        _ = await world.refusal(Page(sources: []), .thisMac)
        let inside = await world.book.asked
        _ = await world.refusal(Page(sources: []), world.lamp)
        let outside = await world.book.asked

        XCTAssertEqual(inside, ["ready"])
        XCTAssertEqual(outside, ["reserve", "ready", "free"])
    }

    func testAnOwnerThatCannotLookStopsTheRelease() async {
        let world = World()
        let blind = Owner("history", .afterRelease(what: ""), "capture", shelf: world.shelf, isBlind: true)
        let door = ReleaseDoor(owners: [blind], rules: TestRules(book: world.book))

        let refusal = await world.refusal(Page(sources: [world.boat]), world.lamp, door)
        let last = await world.book.asked.last

        XCTAssertEqual(refusal, .unreadable)
        XCTAssertEqual(last, "free", "the room is given back")
    }

    func testAnAddressOfAServiceIsOnlyForItsProviderAndThisMacHasNone() {
        let address = Receiver.Address(provider: "cloud", name: "Cloud", url: nil, host: "cloud.example")

        XCTAssertEqual(Receiver.service(address).address(for: "cloud"), address)
        XCTAssertNil(Receiver.service(address).address(for: "other"))
        XCTAssertNil(Receiver.thisMac.address(for: "cloud"))
    }

    func testTheValuesOfASourceAndOfAnOutlineAreThere() {
        let boat = World().boat
        let chat = ChatSource(number: 1, item: SourceItem(ref: boat, time: Date(), title: "Boat"), isCited: true)

        XCTAssertEqual(chat.item.ref, UsedSource(number: 1, source: boat, time: Date(), isCited: true).source)
        XCTAssertEqual(ChatOutline(characters: 3).characters, 3)
    }
}

/// Two owners, the book of the rules and a door on them.
private struct World {
    let boat = SourceRef(SourceKind("capture"), "boat")
    let gone = SourceRef(SourceKind("capture"), "gone")
    let dentist = SourceRef(SourceKind("event"), "dentist")
    let shelf: Shelf
    let history: Owner
    let book: Book
    let door: ReleaseDoor
    let lamp = World.program("lamp")

    init() {
        shelf = Shelf([boat, gone, dentist])
        history = Owner("history", .afterRelease(what: "Words of your screen"), "capture", shelf: shelf)
        book = Book(allowed: [lamp.key, "process notes", "shortcuts"])
        door = ReleaseDoor(
            owners: [history, Owner("calendar", .staysHere, "event", shelf: shelf)], rules: TestRules(book: book))
    }

    static func program(_ provider: String, _ listener: String = "Lamp") -> Receiver {
        .program(.init(provider: provider, name: provider, url: URL(string: "http://127.0.0.1:9999"), listener: listener))
    }

    func refusal(_ page: Page, _ receiver: Receiver, _ other: ReleaseDoor? = nil) async -> ReleaseRefusal? {
        await book.clear()
        do {
            _ = try await (other ?? door).release(page, to: receiver, by: .app)
            return nil
        } catch {
            return error
        }
    }
}

extension ReleaseRoute {
    fileprivate static let mcp = ReleaseRoute(rawValue: "mcp")
}

private actor Shelf {
    var refs: Set<SourceRef>
    init(_ refs: Set<SourceRef>) { self.refs = refs }
    func erase(_ ref: SourceRef) { refs.remove(ref) }
}

private struct Listening: ReleaseOwner {
    let id = PluginID("listening")
    let leaving = LeavingRule.afterRelease(what: "Lines")
    let kinds: Set<SourceKind> = [SourceKind("line")]

    func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> { refs }
    func existing(_ refs: Set<SourceRef>, for receiver: Receiver) async throws -> Set<SourceRef> {
        throw ReleaseRefusal.other("asked for \(receiver == .thisMac ? "this Mac" : "outside")")
    }
}

private struct Owner: ReleaseOwner {
    let id: PluginID
    let leaving: LeavingRule
    let kinds: Set<SourceKind>
    let shelf: Shelf

    let isBlind: Bool

    init(_ name: String, _ leaving: LeavingRule, _ kind: String, shelf: Shelf, isBlind: Bool = false) {
        self.isBlind = isBlind
        id = PluginID(name)
        self.leaving = leaving
        kinds = [SourceKind(kind)]
        self.shelf = shelf
    }

    func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> {
        if isBlind { throw CocoaError(.fileReadNoPermission) }
        return await shelf.refs.intersection(refs)
    }
}

private struct Page: RecordedContent {
    var sources: Set<SourceRef>
    var text = "The blue boat key-abc123456"
    var origins: Set<PluginID> = []
    var staysHere = false
    let tool = "page"
    var bytes: Int { text.utf8.count }

    func covered(by cover: (String) -> String) -> Page {
        var page = self
        page.text = cover(text)
        return page
    }
}

/// Who has access, how much room, and the log. It notes each step that the door asks, in its order.
private actor Book {
    private(set) var log: [String] = []
    private(set) var asked: [String] = []
    private var allowed: Set<String>
    private var spent = 0
    private var held: [String: Int] = [:]
    private var isErasing = false
    private var canWrite = true

    init(allowed: Set<String>) { self.allowed = allowed }

    var heldNow: Int { held.values.reduce(0, +) }

    func erasing(_ now: Bool) { isErasing = now }
    func allow(_ key: String, _ now: Bool) { if now { allowed.insert(key) } else { allowed.remove(key) } }
    func breakLog() { canWrite = false }
    func clear() { asked = [] }

    func ready() throws(ReleaseRefusal) {
        asked.append("ready")
        if isErasing { throw .erasing }
    }

    func reserve(_ leaving: Leaving) throws(ReleaseRefusal) {
        asked.append("reserve")
        // A folder that the person chose has no budget.
        if leaving.receiver.key == "folder" { return }
        guard spent + heldNow + leaving.bytes <= 100_000 else { throw .limit }
        held[leaving.receiver.key, default: 0] += leaving.bytes
    }

    func hasAccess(_ receiver: Receiver) -> Bool {
        asked.append("access")
        return receiver.key == "folder" || allowed.contains(receiver.key)
    }

    func record(_ leaving: Leaving) throws(ReleaseRefusal) {
        asked.append("record")
        guard canWrite else { throw .unreadable }
        spent += leaving.bytes
        log.append("\(leaving.tool) to \(leaving.receiver.key) by \(leaving.route.rawValue): \(leaving.sources) sources, \(leaving.bytes) bytes")
    }

    func free(_ leaving: Leaving) {
        asked.append("free")
        if leaving.receiver.key != "folder" { held[leaving.receiver.key, default: 0] -= leaving.bytes }
    }
}

private struct TestRules: ReleaseRules {
    let book: Book

    func covered(_ text: String) -> String { text.replacing(#/key-[a-z0-9]{6,}/#, with: "[hidden]") }
    func ready() async throws(ReleaseRefusal) { try await book.ready() }
    func reserve(_ leaving: Leaving) async throws(ReleaseRefusal) { try await book.reserve(leaving) }
    func hasAccess(_ receiver: Receiver) async -> Bool { await book.hasAccess(receiver) }
    func record(_ leaving: Leaving) async throws(ReleaseRefusal) { try await book.record(leaving) }
    func free(_ leaving: Leaving) async { await book.free(leaving) }
}
