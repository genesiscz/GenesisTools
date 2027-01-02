import XCTest

@testable import GenesisKitAIBorder

/// The door for a source that asks: a press of the person on a card, for exactly what the card showed. Invented data.
final class DoorHandoverTests: XCTestCase {
    private let meeting = SourceKind("meeting"), work = SourceKind("work"), mail = SourceKind("mail")
    private let claude = Receiver.service(.init(provider: "plan", name: "Claude", url: URL(string: "https://api.example.com")))
    private let other = Receiver.service(.init(provider: "plan", name: "Other", url: URL(string: "https://other.example.com")))
    private let agent = Receiver.app(key: "agent:codex", name: "Codex")
    private let chat = ChatID(UUID()), otherChat = ChatID(UUID())

    private func row(_ ref: SourceRef, _ text: String) -> ReleasePiece { ReleasePiece(id: .ref(ref), refs: [ref], text: text) }

    private var lines: Words {
        Words(pieces: [row(SourceRef(meeting, "m1#4"), "six lines of a meeting"), row(SourceRef(meeting, "m1#5"), "and one more")],
              chat: chat, model: "plan/work")
    }

    private func press(_ words: Words, to receiver: Receiver? = nil, oneSend: Bool = false) -> Handover {
        Handover(pieces: words.pieces, receiver: receiver ?? claude, model: words.model, chat: oneSend ? nil : chat)
    }

    private func door(_ book: ConfirmBook, gone: Set<SourceRef> = []) -> ReleaseDoor {
        ReleaseDoor(owners: [
            ShelfOwner(id: PluginID("meetings"), leaving: .afterYes(what: "Lines"), kinds: [meeting], gone: gone),
            ShelfOwner(id: PluginID("work"), leaving: .afterRelease(what: "Items"), kinds: [work]),
            ShelfOwner(id: PluginID("mail"), leaving: .staysHere, kinds: [mail]),
        ], rules: ConfirmRules(book: book))
    }

    private func outcome(_ words: Words, to receiver: Receiver, _ handed: [Handover] = [], book: ConfirmBook = ConfirmBook(),
                         door: ReleaseDoor? = nil) async -> String {
        do {
            _ = try await (door ?? self.door(book)).release(words, to: receiver, by: .app, handed: handed)
            return "released"
        } catch {
            switch error {
            case .asks: return "asks"
            case .staysHere: return "stays"
            case .changed: return "changed"
            default: return "other"
            }
        }
    }

    func testAPressLetsExactlyItsLinesLeaveForItsReceiver() async {
        let book = ConfirmBook(), lines = lines, yes = press(lines)
        var got = await outcome(lines, to: .thisMac, book: book)
        XCTAssertEqual(got, "released", "this Mac needs no press")
        got = await outcome(lines, to: claude, book: book)
        XCTAssertEqual(got, "asks", "a source that asks: no press, nothing leaves")
        got = await outcome(lines, to: claude, [yes], book: book)
        XCTAssertEqual(got, "released")
        let confirmed = await book.lines.last?.confirmed
        XCTAssertEqual(confirmed, true, "the line of the log says that a press allowed it")
        got = await outcome(lines, to: claude, [yes], book: book)
        XCTAssertEqual(got, "released", "shorter needs no second press")
    }

    func testAPressCountsForNoOtherReceiverModelOrChat() async {
        let lines = lines, yes = press(lines)
        var got = await outcome(lines, to: other, [yes])
        XCTAssertEqual(got, "asks", "another receiver")
        got = await outcome(lines, to: agent, [yes])
        XCTAssertEqual(got, "asks", "an agent")
        var home = lines
        home.model = "plan/home"
        got = await outcome(home, to: claude, [yes])
        XCTAssertEqual(got, "asks", "another account of the same plan, which has the same key")
        var elsewhere = lines
        elsewhere.chat = otherChat
        got = await outcome(elsewhere, to: claude, [yes])
        XCTAssertEqual(got, "asks", "another chat")
        got = await outcome(lines, to: claude, [])
        XCTAssertEqual(got, "asks", "after a restart there is no press: it is not Codable and stands in no file")
    }

    func testAnotherTextOrOneMorePartAsksAgain() async {
        let lines = lines, yes = press(lines)
        var more = lines
        more.pieces.append(row(SourceRef(meeting, "m1#6"), "a line that the card did not show"))
        var got = await outcome(more, to: claude, [yes])
        XCTAssertEqual(got, "asks", "one more line than the card showed")
        var changed = lines
        changed.pieces[1] = row(SourceRef(meeting, "m1#5"), "and one mire")
        XCTAssertEqual(changed.bytes, lines.bytes, "the same size")
        got = await outcome(changed, to: claude, [yes])
        XCTAssertEqual(got, "asks", "one changed letter in a part of the same size")
        var unseen = lines
        unseen.extraSources = [SourceRef(meeting, "m1#7")]
        got = await outcome(unseen, to: claude, [yes])
        XCTAssertEqual(got, "asks", "a source that asks and stands in no part")
    }

    func testAPartErasedAfterThePressDoesNotLeave() async {
        let lines = lines, yes = press(lines)
        let door = door(ConfirmBook(), gone: [SourceRef(meeting, "m1#5")])
        let got = await outcome(lines, to: claude, [yes], door: door)
        XCTAssertEqual(got, "changed")
    }

    func testAPressForAnAgentIsOneSend() async {
        var lines = lines
        lines.chat = nil
        let yes = press(lines, to: agent, oneSend: true), door = door(ConfirmBook())
        var got = await outcome(lines, to: agent, [yes], door: door)
        XCTAssertEqual(got, "released")
        got = await outcome(lines, to: agent, [yes], door: door)
        XCTAssertEqual(got, "asks", "a second send needs a second press")
        got = await outcome(lines, to: agent, [yes])
        XCTAssertEqual(got, "asks", "also through another door: the press itself is used up")
    }

    func testARowThatStaysAsksAndAnOpenRowDoesNot() async {
        let from = SourceRef(work, "w_1")
        var task = Words(pieces: [row(from, "a task from a meeting")], chat: chat)
        task.staysHere = true
        task.staysFor = [from]
        var got = await outcome(task, to: claude)
        XCTAssertEqual(got, "asks", "a work item that came from a meeting asks, though work items are open")
        got = await outcome(task, to: claude, [press(task)])
        XCTAssertEqual(got, "released")
        task.staysFor = nil
        got = await outcome(task, to: claude, [press(task)])
        XCTAssertEqual(got, "stays", "content that cannot say why it stays is opened by no press")
        var open = Words(pieces: [], chat: chat)
        open.extraSources = [SourceRef(work, "w_2")]
        let book = ConfirmBook()
        got = await outcome(open, to: claude, book: book)
        XCTAssertEqual(got, "released", "an open work item leaves without a press, as today")
        let confirmed = await book.lines.last?.confirmed
        XCTAssertEqual(confirmed, false)
    }

    func testAPressDoesNotOpenASourceThatStaysHereOrWordsWithoutASource() async {
        let letter = Words(pieces: [row(SourceRef(mail, "a1"), "a letter")], chat: chat)
        var got = await outcome(letter, to: claude, [press(letter)])
        XCTAssertEqual(got, "stays")
        var guide = Words(pieces: [], chat: chat)
        guide.origins = [PluginID("meetings")]
        got = await outcome(guide, to: claude, [press(guide)])
        XCTAssertEqual(got, "asks", "words of a plug-in that asks, and no source of it")
    }
}

private struct Words: RecordedContent {
    var pieces: [ReleasePiece]
    var chat: ChatID?
    var model: String?
    var extraSources: Set<SourceRef> = []
    var origins: Set<PluginID> = []
    var staysHere = false
    var staysFor: Set<SourceRef>?
    var tool: String { "chat" }
    var sources: Set<SourceRef> { extraSources.union(pieces.flatMap(\.refs)) }
    var bytes: Int { pieces.reduce(0) { $0 + $1.text.utf8.count } }

    func covered(by cover: (String) -> String) -> Words {
        var other = self
        other.pieces = pieces.map { ReleasePiece(id: $0.id, refs: $0.refs, text: cover($0.text)) }
        return other
    }
}

private struct ShelfOwner: ReleaseOwner {
    let id: PluginID
    let leaving: LeavingRule
    let kinds: Set<SourceKind>
    var gone: Set<SourceRef> = []
    func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> { refs.subtracting(gone) }
}

private actor ConfirmBook {
    var lines: [Leaving] = []
    func add(_ one: Leaving) { lines.append(one) }
}

private struct ConfirmRules: ReleaseRules {
    let book: ConfirmBook
    func covered(_ text: String) -> String { text }
    func ready() async throws(ReleaseRefusal) {}
    func reserve(_ leaving: Leaving) async throws(ReleaseRefusal) {}
    func hasAccess(_ receiver: Receiver) async -> Bool { true }
    func record(_ leaving: Leaving) async throws(ReleaseRefusal) { await book.add(leaving) }
    func free(_ leaving: Leaving) async {}
}
