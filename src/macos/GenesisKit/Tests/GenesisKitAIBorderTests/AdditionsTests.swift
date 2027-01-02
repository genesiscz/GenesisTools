// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Tests/AssistantBorderTests/AdditionsTests.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import GenesisKitAIBorder
import XCTest

/// What goes along with a question says by itself what it was made from and whether it stays here.
final class AdditionsTests: XCTestCase {
    private let first = SourceRef(SourceKind("note"), "1"), second = SourceRef(SourceKind("note"), "2")

    func testTheEarlierChatReadsItsSourcesFromItsContent() {
        let chat = EarlierChat(
            turns: [EarlierTurn(question: "How much was the boat?", answer: "900 EUR [1].",
                                used: [UsedSource(number: 1, source: first, time: Date(), isCited: true)], staysHere: false)],
            attachments: [.text(PickedText(text: "Orchard plan", source: second)),
                          .own(PluginValue(PluginID("calls"), kind: "call", value: "Lanterna"))])
        XCTAssertEqual(chat.sources, [first, second])
        XCTAssertEqual(chat.origins, [PluginID("calls")])
        XCTAssertFalse(chat.staysHere)
    }

    func testOneThingThatStaysHereHoldsTheWholeChat() {
        let answer = ChatAttachment.answer(question: "Who called?", text: "Priya.", sources: [first], staysHere: true)
        XCTAssertTrue(EarlierChat(turns: [], attachments: [.sources([second]), answer]).staysHere)
        let turn = EarlierTurn(question: "Who called?", answer: "Jonah.", used: [], staysHere: true)
        XCTAssertTrue(EarlierChat(turns: [turn], attachments: []).staysHere)
        XCTAssertTrue(EarlierChat(turns: [], attachments: [.text(PickedText(text: "x", staysHere: true))]).staysHere)
    }

    func testEveryTextOfAnAttachmentIsCoveredAndCounted() {
        let all: [ChatAttachment] = [
            .answer(question: "key", text: "key", sources: [], staysHere: false),
            .text(PickedText(text: "key", places: [.init(id: "com.example.lanterna", name: "key")])),
            .file(AttachedFile(name: "key", text: "key")),
            .narrow(ChatNarrow(place: "key", group: "key")),
            .own(PluginValue(PluginID("calls"), kind: "call", value: "key")),
        ]
        for one in all {
            let covered = one.covered { $0.replacingOccurrences(of: "key", with: "[removed]") }
            XCTAssertFalse(covered.texts.contains { $0.contains("key") }, "\(one)")
            XCTAssertEqual(one.bytes, one.texts.reduce(0) { $0 + $1.utf8.count })
            XCTAssertGreaterThan(one.bytes, 0)
        }
    }

    /// A meeting from 22:00 to 02:00 belongs to both days.
    func testWhatLastsIsKeptWhenItReachesIntoTheTime() {
        let midnight = Date(timeIntervalSinceReferenceDate: 800_000_000), hour: TimeInterval = 3_600
        let today = ChatNarrow(time: DateInterval(start: midnight, duration: 24 * hour))
        func item(_ start: TimeInterval, _ end: TimeInterval?) -> SourceItem {
            SourceItem(ref: first, time: midnight + start * hour, end: end.map { midnight + $0 * hour })
        }
        XCTAssertTrue(today.keeps(item(-2, 2)))
        XCTAssertTrue(today.keeps(item(23, 26)))
        XCTAssertTrue(today.keeps(item(-2, 30)), "it lasts longer than the day")
        XCTAssertFalse(today.keeps(item(-2, 0)), "it ended when the day began")
        XCTAssertFalse(today.keeps(item(-3, -1)))
        XCTAssertFalse(today.keeps(item(-2, nil)))
        XCTAssertTrue(today.keeps(item(2, nil)))
    }

    func testAPlugInTellsItsGiverWhoWouldGetTheWords() async throws {
        actor Heard {
            var receivers: [Receiver] = []
            func add(_ receiver: Receiver) { receivers.append(receiver) }
        }
        struct Giver: SourceGiving {
            let heard: Heard
            let kinds: Set<SourceKind> = [SourceKind("note")]
            func find(_ question: String, in turn: any ChatTurn) async throws -> Findings? { nil }
            func candidates(_ words: String, narrow: ChatNarrow, in turn: any ChatTurn) async throws -> [SourceItem] { [] }
            func items(_ refs: Set<SourceRef>, whole: Bool, for receiver: Receiver,
                       leftOut: @escaping @Sendable (String) -> Void) async throws -> [SourceRef: SourceItem] { [:] }
            func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> { refs }
            func existing(_ refs: Set<SourceRef>, for receiver: Receiver) async throws -> Set<SourceRef> {
                await heard.add(receiver)
                return refs
            }
        }
        let heard = Heard()
        var plugin = AssistantPlugin(id: PluginID("notes"), name: "Notes", leaving: .staysHere)
        plugin.sources = [Giver(heard: heard)]
        let owner: any ReleaseOwner = plugin
        let receiver = Receiver.app(key: "pipe", name: "Pipe")
        let left = try await owner.existing([first], for: receiver)
        XCTAssertEqual(left, [first])
        let receivers = await heard.receivers
        XCTAssertEqual(receivers, [receiver])
    }

    func testAPlugInWithOneKindTwiceSaysSo() async {
        struct Giver: SourceGiving {
            let kinds: Set<SourceKind> = [SourceKind("note")]
            func find(_ question: String, in turn: any ChatTurn) async throws -> Findings? { nil }
            func candidates(_ words: String, narrow: ChatNarrow, in turn: any ChatTurn) async throws -> [SourceItem] { [] }
            func items(_ refs: Set<SourceRef>, whole: Bool, for receiver: Receiver,
                       leftOut: @escaping @Sendable (String) -> Void) async throws -> [SourceRef: SourceItem] { [:] }
            func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> { refs }
        }
        var plugin = AssistantPlugin(id: PluginID("notes"), name: "Notes", leaving: .staysHere)
        plugin.sources = [Giver()]
        let left = try? await plugin.existing([first])
        XCTAssertEqual(left, [first])
        plugin.sources = [Giver(), Giver()]
        do {
            _ = try await plugin.existing([first])
            XCTFail("one kind has two givers")
        } catch {
            XCTAssertEqual(error as? ReleaseRefusal, .ownedTwice("note"))
        }
    }
}
