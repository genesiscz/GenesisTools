import CoreGraphics
import XCTest
@testable import GenesisKitEditing

/// The keys of something that moves, their signs on a block, and the look and the movement of one thing for others.
final class EditingKeysTests: XCTestCase {
    private let place = MotionPlace(x: 0.5, y: 0.5, size: 0.4)

    func testAKeyIsSetChangedMovedAndTakenAway() throws {
        var track = try XCTUnwrap(MotionTrack([MotionKey(atUs: 1_000_000, place: place, ease: .smooth)]))
        XCTAssertNil(MotionTrack([]))
        var right = place
        (right.x, right.opacity) = (0.9, 0)
        track.set(at: 3_000_000, right)
        XCTAssertEqual(track.place(at: 2_000_000), MotionPlace(x: 0.7, y: 0.5, size: 0.4, opacity: 0.5))
        var back = place
        back.x = 0.8
        track.set(at: 3_010_000, back)
        XCTAssertEqual(track.keys.count, 2, "a time beside a key is that key")
        XCTAssertNotEqual(track.place(at: 2_990_000), place, "a smooth way is on its way there")
        track.setEase(.cut, at: 1)
        XCTAssertEqual(track.place(at: 2_990_000), place)
        XCTAssertEqual(track.before(2_000_000)?.atUs, 1_000_000)
        XCTAssertEqual(track.after(2_000_000)?.atUs, 3_000_000)
        XCTAssertNil(track.after(3_000_000))
        XCTAssertEqual(track.held(0, moving: 1, in: 0...4_000_000), 1_020_000, "a key stops at its neighbour")
        XCTAssertEqual(track.held(9_000_000, moving: 1, in: 0...4_000_000), 4_000_000)
        XCTAssertEqual(track.shifted(by: 500_000).keys.map(\.atUs), [1_500_000, 3_500_000])
        let one = try XCTUnwrap(track.without(0))
        XCTAssertEqual(one.keys.map(\.atUs), [3_000_000])
        XCTAssertNil(one.without(0))
    }

    func testAMeasuredMovementIsNoSetOfKeys() {
        let measured = (0..<40).map { MotionKey(atUs: Int64($0) * 100_000, place: place) }
        XCTAssertEqual(MotionTrack(measured)?.isByHand, false)
        XCTAssertEqual(MotionTrack(measured.map { MotionKey(atUs: $0.atUs, place: place, ease: .linear) })?.isByHand, true)
        XCTAssertEqual(KeyDotRow.shown(measured.map { CGFloat($0.atUs) / 50_000 }, in: 80), [], "a row without gaps says nothing")
        XCTAssertEqual(KeyDotRow.shown([-.infinity, 0, 40, 43, 90], in: 80), [1, 2])
        XCTAssertEqual(KeyDotRow.hit([0, 40], at: 9, in: 80), 0)
        XCTAssertNil(KeyDotRow.hit([0, 40], at: 24, in: 80))
    }

    func testRoomAndTheNearestSignAreMeasuredWhereTheSignsAreDrawn() {
        XCTAssertEqual(KeyDotRow.shown([0, 8], in: 100), [0], "both stand inside the block, and there they overlap")
        XCTAssertEqual(KeyDotRow.hit([0, 14], at: 8, in: 100), 0, "the sign of the first one is drawn at 5.5")
    }

    func testAKeyThatIsCutOutDoesNotHideTheOthers() {
        XCTAssertEqual(KeyDotRow.shown([20, -.infinity, -.infinity, -.infinity], in: 80), [0])
    }

    func testTheKeyInTheHandKeepsItsSignBesideAnother() {
        XCTAssertEqual(KeyDotRow.shown([20, 24], in: 80), [0])
        XCTAssertEqual(KeyDotRow.drawn([20, 24], in: 80, held: 1), [0, 1])
        XCTAssertEqual(KeyDotRow.drawn([20, 24], in: 80, held: nil), [0])
        XCTAssertEqual(KeyDotRow.drawn([20, 24], in: 80, held: 5), [0], "a key that is gone")
    }

    // MARK: The look for others

    func testTheKeyOfACopySaysWhoGetsIt() {
        XCTAssertEqual(CopyLookPanel.says("text", 3, 2), "Copy to 3 texts and 2 clips")
        XCTAssertEqual(CopyLookPanel.says("text", 1, 0), "Copy to 1 text")
        XCTAssertEqual(CopyLookPanel.says("text", 0, 0), "Choose who gets it")
    }

    func testAMovementGoesToTheTimeAndThePlaceOfAnother() throws {
        let from = try XCTUnwrap(MotionTrack([.init(atUs: 1_000_000, place: .init(x: 0.2, y: 0.5, size: 0.1, opacity: 0)), .init(atUs: 3_000_000, place: .init(x: 0.4, y: 0.5, size: 0.1))]))
        let same = try XCTUnwrap(from.carried(from: 1_000_000, to: 5_000_000...9_000_000, at: .init(x: 0.7, y: 0.1, size: 0.3)))
        XCTAssertEqual(same.keys.map(\.atUs), [5_000_000, 7_000_000])
        XCTAssertEqual(same.keys[1].place.y, 0.1, accuracy: 1e-9)
        XCTAssertEqual(same.keys[1].place.x, 0.9, accuracy: 1e-9)
        XCTAssertEqual(from.carried(from: 1_000_000, to: 0...500_000, at: from.keys[0].place)?.keys.map(\.atUs), [0, 500_000], "a shorter one gets all of it, only faster")
    }
}
