import XCTest
@testable import GenesisToolsRecorder

/// Captions and chapter names on the timeline: what is too narrow to read joins its neighbours, or ends before the next one.
@MainActor
final class RecorderCaptionBlocksTests: XCTestCase {
    private func caption(_ id: String, _ from: Double, _ to: Double) -> CaptionBlocks.Placed {
        let span = Int64(from * 1_000_000)..<Int64(to * 1_000_000)
        return .init(item: EffectItem(id: id, kind: .text, startUs: span.lowerBound, endUs: span.upperBound, label: "say \(id)", lane: nil), span: span)
    }

    private func ids(_ captions: [CaptionBlocks.Placed], chosen: String? = nil, _ pointsPerSecond: Double) -> [[String]] {
        CaptionBlocks.joined(captions, chosen: chosen) { CGFloat(Double($0) / 1_000_000 * pointsPerSecond) }.map { $0.map(\.item.id) }
    }

    func testShortNeighboursJoinUntilTheyCanBeRead() {
        let captions = (0..<6).map { caption("\($0)", Double($0), Double($0) + 1) }
        XCTAssertEqual(ids(captions, 40), [["0", "1", "2"], ["3", "4", "5"]], "three of 40 points are readable")
        XCTAssertEqual(ids(captions, 150), [["0"], ["1"], ["2"], ["3"], ["4"], ["5"]], "a closer look takes them apart")
        XCTAssertEqual(CaptionBlocks.words(Array(captions[0..<2])), "say 0 say 1")
    }

    func testABlockEndsWhereNobodyTalksAndTheChosenOneStandsAlone() {
        let captions = [caption("a", 0, 1), caption("b", 1, 2), caption("c", 4, 5), caption("d", 5, 6)]
        XCTAssertEqual(ids(captions, 20), [["a", "b"], ["c", "d"]])
        XCTAssertEqual(ids(captions, chosen: "b", 20), [["a"], ["b"], ["c", "d"]])
    }

    func testACorrectedCaptionStaysOneOfThem() {
        let text = { (id: String, look: String, y: Double, isTimed: Bool) -> EditProject.TextNote in
            var note = EditProject.TextNote(id: id, startUs: 0, endUs: 1, text: id)
            (note.look, note.y) = (look, y)
            note.words = isTimed ? [] : nil
            return note
        }
        XCTAssertEqual(CaptionBlocks.spoken([text("a", "punch", 0.5, true), text("fixed", "punch", 0.5, false), text("title", "punch", 0.1, false), text("other", "plain", 0.5, false)]), ["a", "fixed"])
        XCTAssertEqual(CaptionBlocks.spoken([text("title", "punch", 0.1, false)]), [], "texts alone are no captions")
    }

    func testAShortLastWordIsNoCrumb() {
        XCTAssertEqual(ids([caption("a", 0, 3), caption("b", 3, 3.4)], 50), [["a", "b"]])
        XCTAssertEqual(ids([caption("a", 0, 3), caption("b", 3, 4)], 50), [["a"], ["b"]])
    }

    func testASettingKeepsEveryCaptionOnItsOwn() throws {
        let name = "captions-\(UUID().uuidString)", defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        defaults.set(false, forKey: CaptionBlocks.joinKey)
        let captions = (0..<3).map { caption("\($0)", Double($0), Double($0) + 1) }
        XCTAssertEqual(CaptionBlocks.joined(captions, chosen: nil, defaults: defaults) { _ in 10 }.map { $0.map(\.item.id) }, [["0"], ["1"], ["2"]])
    }

    func testTheRoomForANameEndsAtTheNextFlag() {
        XCTAssertEqual(TimelineView.markRoom(100, [100, 180, 400]), 68)
        XCTAssertEqual(TimelineView.markRoom(400, [100, 180, 400]), .infinity)
    }

    func testANameOfAChapterEndsBeforeTheNextOne() throws {
        let name = "Alice: the longest run of the evening"
        XCTAssertEqual(TimelineView.markLabel(name, room: .infinity), name)
        XCTAssertEqual(TimelineView.markLabel(name, room: 400), name)
        let short = try XCTUnwrap(TimelineView.markLabel(name, room: 60)), font = NSFont.systemFont(ofSize: 9, weight: .semibold)
        XCTAssertTrue(short.hasSuffix("\u{2026}") && name.hasPrefix(short.dropLast()), short)
        XCTAssertLessThanOrEqual((short as NSString).size(withAttributes: [.font: font]).width, 60)
        XCTAssertNil(TimelineView.markLabel(name, room: 12), "the flag stands alone")
    }
}
