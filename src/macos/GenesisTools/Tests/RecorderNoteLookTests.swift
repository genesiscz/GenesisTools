import CoreImage
import XCTest
@testable import GenesisToolsRecorder

/// A text look that is a note: a bar on the side that it names, a plate that comes and goes by itself, and rows with
/// letters of their own.
final class RecorderNoteLookTests: XCTestCase {
    private struct Fixture: Decodable {
        var looks: [String: TextLook]
    }

    private func look(_ id: String) throws -> TextLook {
        var up = URL(fileURLWithPath: #filePath)
        while up.lastPathComponent != "src" { up.deleteLastPathComponent() }
        let file = up.appendingPathComponent("utils/recording-editor/__fixtures__/text-layout.json")
        return try XCTUnwrap(try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: file)).looks[id], id)
    }

    private let ink = TextCardInk()

    /// What a note of 3 s covers at a time, y up, or nil.
    private func extent(_ look: TextLook, atMs ms: Int64, text: String = "alice\nJust Chatting") -> CGRect? {
        let layout = TextCardLayout(text: text, look: look, px: 60, wrapPx: 900, align: .left)
        let moment = TextCardMoment(fromUs: 0, toUs: 3_000_000, words: layout.words.map { _ in (0, 3_000_000) }, atSourceUs: ms * 1000, speed: 1)
        return TextCard(layout: layout, look: look).picture(moment, ink: ink)?.extent
    }

    func testTheBarComesFirstThePlateOpensFromItAndBothLeaveTheSameWay() throws {
        for id in ["bar-plate", "strip", "plain-line"] {
            var look = try look(id)
            (look.shadow, look.glow, look.outline) = (nil, nil, [])
            let whole = try XCTUnwrap(extent(look, atMs: 1500), id)
            let come = try XCTUnwrap(look.box?.come, id)
            let leave = try XCTUnwrap(look.box?.leave, id)
            var before = 0.0
            for ms in stride(from: 20, through: Int64(come.ms), by: 20) {
                let now = try XCTUnwrap(extent(look, atMs: ms), "\(id) at \(ms) ms")
                XCTAssertGreaterThanOrEqual(now.width, before - 1, "\(id) at \(ms) ms")
                XCTAssertEqual(now.minX, whole.minX, accuracy: 2, "\(id) opens from its left edge")
                before = now.width
            }
            let first = try XCTUnwrap(extent(look, atMs: 40), id)
            XCTAssertLessThan(first.width, whole.width * 0.75, "\(id) is not there at once")
            let last = try XCTUnwrap(extent(look, atMs: 3000 - 20), id)
            XCTAssertLessThan(last.width, whole.width * 0.75, "\(id) goes back to where it came from")
            XCTAssertEqual(last.minX, whole.minX, accuracy: 2, id)
            XCTAssertEqual(try XCTUnwrap(extent(look, atMs: 3000 - Int64(leave.ms) - Int64(come.leadMs) - 600), id).width, whole.width, accuracy: 2, id)
            XCTAssertNil(extent(look, atMs: 3000), "\(id) is gone at its end")
        }
        let bar = try XCTUnwrap(try look("bar-plate").box?.bar)
        let alone = try XCTUnwrap(extent(look("bar-plate"), atMs: 40))
        XCTAssertEqual(alone.width, (bar.width * 60).rounded(), accuracy: 2, "only the bar stands there after 40 ms")
    }

    func testTheRowsComeOneAfterTheOtherAndGoBackwards() throws {
        let look = try look("bar-plate")
        let motion = { (sinceMs: Int64, leftMs: Int64) in
            TextCardMotion(look: look, px: 60, moment: TextCardMoment(sinceUs: sinceMs * 1000, leftUs: leftMs * 1000, words: []), shouts: false)
        }
        let lead = Int64(try XCTUnwrap(look.box?.come).leadMs)
        let gap = Int64(look.come.gapMs)
        XCTAssertEqual(motion(lead - 1, 2000).come(startedUs: motion(lead - 1, 2000).started(part: 0)).opacity, 0)
        XCTAssertGreaterThan(motion(lead + 40, 2000).come(startedUs: motion(lead + 40, 2000).started(part: 0)).opacity, 0)
        XCTAssertLessThan(motion(lead + gap / 2, 2000).started(part: 1), 0, "the second row waits for the first")
        let leaving = motion(2000, lead + gap / 2)
        XCTAssertGreaterThan(leaving.leave(part: 0).opacity, 0)
        XCTAssertEqual(leaving.leave(part: 1).opacity, 0, "the second row is gone before the first")
        XCTAssertEqual(leaving.card, TextCardPose(), "the plate does not fade with the letters")
    }

    func testTheBarStandsOnItsSideAndThePlateHoldsTheLetters() {
        let letters = CGRect(x: -100, y: -30, width: 200, height: 60)
        for side in [TextLook.BarSide.left, .right, .top, .bottom] {
            let box = TextLook.Box(around: .text, padX: 0.2, padY: 0.1, radius: 0.3, bar: TextLook.Bar(side: side, color: "#FFFFFF", width: 0.2, inset: 0.1))
            let plate = TextCardPlate(round: letters, box: box, px: 50, opening: TextCardOpening())
            let bar = plate.bar ?? .null
            XCTAssertTrue(plate.rect.contains(letters.insetBy(dx: -9, dy: -4)), "\(side)")
            XCTAssertTrue(plate.rect.contains(bar), "\(side)")
            XCTAssertTrue(bar.intersection(letters).isEmpty, "\(side)")
            let upright = side == .left || side == .right
            XCTAssertEqual(upright ? bar.width : bar.height, 10)
            XCTAssertEqual(upright ? bar.height : bar.width, (upright ? plate.rect.height : plate.rect.width) - 10)
            let half = TextCardPlate(round: letters, box: box, px: 50, opening: TextCardOpening(how: .wipe, bar: 1, plate: 0.5))
            XCTAssertEqual(half.rect.width * half.rect.height, plate.rect.width * plate.rect.height / 2, accuracy: 1)
            XCTAssertTrue(half.rect.intersects(bar), "\(side): the plate opens from the bar")
        }
    }

    func testARowHasItsOwnLettersAndTheLastRowGoesOn() throws {
        let look = try look("bar-plate")
        XCTAssertEqual(look.letters(row: 0).font, "montserrat")
        XCTAssertEqual(look.letters(row: 1).font, "poppins")
        XCTAssertEqual(look.letters(row: 5), look.letters(row: 1))
        let layout = TextCardLayout(text: "alice\nJust Chatting\n12. prosince", look: look, px: 60, wrapPx: 900)
        XCTAssertEqual(layout.words.map(\.text), ["ALICE", "Just", "Chatting", "12.", "prosince"])
        XCTAssertEqual(layout.words.map(\.scale), [1, 0.6, 0.6, 0.6, 0.6])
    }

    /// The editor writes the whole look back, so a key that it does not know would be lost with the first change.
    func testTheEditorKeepsEveryPartOfANoteWhenItSaves() throws {
        var look = try look("strip")
        look.from = TextLook.From(style: "strip", revision: 2)
        look.box?.bar = TextLook.Bar(side: .top, color: "#FF0000", width: 0.1, inset: 0.05)
        let saved = try JSONEncoder().encode(look)
        XCTAssertEqual(try JSONDecoder().decode(TextLook.self, from: saved), look)
        let keys = try XCTUnwrap(JSONSerialization.jsonObject(with: saved) as? [String: Any])
        XCTAssertNotNil(keys["rows"])
        XCTAssertNotNil(keys["from"])
        let box = try XCTUnwrap(keys["box"] as? [String: Any])
        XCTAssertEqual(Set(["bar", "come", "leave"]).subtracting(box.keys), [])
    }
}
