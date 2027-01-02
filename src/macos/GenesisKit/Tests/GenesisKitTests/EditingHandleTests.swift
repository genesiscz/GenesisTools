import CoreGraphics
import XCTest
import GenesisKitEditing

/// The handles on the picture: what a corner and a side do, also of a turned box, the lines that a moved thing holds on to, and a
/// click on things that lie over each other.
final class EditingHandleTests: XCTestCase {
    private let rect = CGRect(x: 100, y: 100, width: 200, height: 100)

    func testACornerKeepsTheOppositeCornerInPlace() {
        for corner in HandleCorner.allCases {
            let by = CGSize(width: corner.isRight ? 40 : -40, height: corner.isBottom ? 20 : -20)
            let opposite = HandleCorner.allCases.first { $0.isRight != corner.isRight && $0.isBottom != corner.isBottom }!
            let scaled = HandleGeometry.scaled(rect, corner: corner, by: by, width: 10...1_000)
            XCTAssertEqual(scaled.width, 240, accuracy: 0.001)
            XCTAssertEqual(scaled.height, 120, accuracy: 0.001, "it keeps its shape")
            XCTAssertEqual(opposite.point(of: scaled).x, opposite.point(of: rect).x, accuracy: 0.001)
            XCTAssertEqual(opposite.point(of: scaled).y, opposite.point(of: rect).y, accuracy: 0.001)
            let free = HandleGeometry.stretched(rect, corner: corner, by: CGSize(width: by.width, height: 0), least: CGSize(width: 20, height: 20))
            XCTAssertEqual(free.size, CGSize(width: 240, height: 100))
        }
        XCTAssertEqual(HandleGeometry.scaled(rect, corner: .bottomRight, by: CGSize(width: -900, height: -900), width: 50...1_000).width, 50)
        XCTAssertEqual(HandleGeometry.held(rect.offsetBy(dx: 900, dy: 0), middleIn: CGSize(width: 400, height: 300)).midX, 400)
    }

    func testASideMovesAloneAndStopsAtTheRoomAndAtTheLeastSize() {
        XCTAssertEqual(HandleGrip.all.count, 8)
        let room = CGRect(x: 0, y: 0, width: 400, height: 300), least = CGSize(width: 40, height: 40)
        let left = HandleGrip(across: -1, down: 0)
        XCTAssertEqual(left.point(of: rect), CGPoint(x: 100, y: 150))
        XCTAssertEqual(HandleGeometry.pulled(rect, grip: left, by: CGSize(width: -500, height: 90), least: least, in: room),
                       CGRect(x: 0, y: 100, width: 300, height: 100))
        XCTAssertEqual(HandleGeometry.pulled(rect, grip: left, by: CGSize(width: 500, height: 0), least: least, in: room).width, 40)
        let snapped = HandleSnap.snapped(rect, grip: left, x: [95, 304], y: [103], reach: 7, least: least, in: room)
        XCTAssertEqual(snapped.rect, CGRect(x: 95, y: 100, width: 205, height: 100), "only the held side goes to a line")
        XCTAssertEqual(snapped.guides, .init(x: 95, y: nil))
        XCTAssertEqual(HandleGrip(.bottomRight), HandleGrip(across: 1, down: 1))
    }

    func testAThingThinnerThanTheLeastSizeStaysInsideTheRoom() {
        let room = CGRect(x: 0, y: 0, width: 100, height: 100), least = CGSize(width: 5, height: 5)
        let thin = CGRect(x: 0, y: 0, width: 1, height: 1), far = CGRect(x: 99, y: 99, width: 1, height: 1)
        let sides: [(CGRect, HandleGrip)] = [(thin, HandleGrip(across: -1, down: -1)), (far, HandleGrip(across: 1, down: 1))]
        for (rect, grip) in sides {
            for by in [CGSize(width: -50, height: -50), CGSize(width: 50, height: 50)] {
                let pulled = HandleGeometry.pulled(rect, grip: grip, by: by, least: least, in: room)
                XCTAssertTrue(room.contains(pulled), "\(pulled) left \(room)")
            }
        }
    }

    func testALineThatTheLeastSizeKeepsASideAwayFromIsNotShown() {
        let room = CGRect(x: 0, y: 0, width: 400, height: 300), rect = CGRect(x: 20, y: 20, width: 40, height: 40)
        let right = HandleGrip(across: 1, down: 0)
        let held = HandleSnap.snapped(rect, grip: right, x: [58], y: [], reach: 7, least: CGSize(width: 40, height: 40), in: room)
        XCTAssertEqual(held.rect.maxX, 60)
        XCTAssertEqual(held.guides, .init())
    }

    func testAMovedThingHoldsOnToTheNearestLineWithinReach() {
        let moved = HandleSnap.snapped(rect, x: [.init(204, .middle), .init(97, .low)], y: [.init(150, .low)], reach: 7)
        XCTAssertEqual(moved.rect.minX, 97, "the nearer of two lines wins")
        XCTAssertEqual(moved.guides, .init(x: 97, y: nil))
        XCTAssertEqual(moved.rect.minY, 100)
    }

    func testATurnedThingKeepsTheCornerAcrossInPlace() {
        let rect = CGRect(x: 100, y: 100, width: 200, height: 100), turn = 30.0, middle = CGPoint(x: rect.midX, y: rect.midY)
        // A hand that goes along the turned lower side and as much down makes it wider by the way along the side.
        let along = HandleGeometry.along(CGSize(width: 40 * cos(CGFloat.pi / 6), height: 40 * sin(CGFloat.pi / 6)), turn: turn)
        XCTAssertEqual(along.width, 40, accuracy: 1e-6)
        XCTAssertEqual(along.height, 0, accuracy: 1e-6)
        let wide = HandleGeometry.settled(HandleGeometry.scaled(rect, corner: .bottomRight, by: along, width: 10...900), from: rect, turn: turn)
        let was = HandleGeometry.turned(CGPoint(x: rect.minX, y: rect.minY), about: middle, by: turn)
        let now = HandleGeometry.turned(CGPoint(x: wide.minX, y: wide.minY), about: CGPoint(x: wide.midX, y: wide.midY), by: turn)
        XCTAssertGreaterThan(wide.width, 220)
        XCTAssertEqual(now.x, was.x, accuracy: 1e-6)
        XCTAssertEqual(now.y, was.y, accuracy: 1e-6)
        XCTAssertTrue(HandleArea(rect, turn: 90).contains(CGPoint(x: 200, y: 60)))
        XCTAssertFalse(HandleArea(rect).contains(CGPoint(x: 200, y: 60)))
    }

    func testAHandTurnsRoundTheMiddleAndHoldsOnToTheEighths() {
        let middle = CGPoint(x: 100, y: 100), top = CGPoint(x: 100, y: 0)
        XCTAssertEqual(HandleGeometry.turn(0, from: top, to: CGPoint(x: 200, y: 100), about: middle), 90)
        XCTAssertEqual(HandleGeometry.turn(0, from: top, to: CGPoint(x: 172, y: 30), about: middle), 45, "near an eighth it is one")
        XCTAssertNotEqual(HandleGeometry.turn(0, from: top, to: CGPoint(x: 172, y: 30), about: middle, isFree: true), 45)
        XCTAssertEqual(HandleGeometry.turn(170, from: top, to: CGPoint(x: 134, y: 6), about: middle, inSteps: true), -165, "it goes on past half a circle")
    }

    func testASideCutsAndShowsMoreAsFarAsThePictureGoes() {
        let frame = CGRect(x: 100, y: 50, width: 100, height: 100), cut = HandleCut(frame: frame, part: CGRect(x: 0.25, y: 0, width: 0.5, height: 1))
        XCTAssertEqual(cut.whole, CGRect(x: 50, y: 50, width: 200, height: 100))
        let less = cut.pulled(frame, grip: HandleGrip(across: 1, down: 0), by: CGSize(width: -40, height: 0))
        XCTAssertEqual(cut.part(of: less), CGRect(x: 0.25, y: 0, width: 0.3, height: 1))
        let more = cut.pulled(frame, grip: HandleGrip(across: -1, down: 0), by: CGSize(width: -400, height: 0))
        XCTAssertEqual(cut.part(of: more), CGRect(x: 0, y: 0, width: 0.75, height: 1))
    }

    func testASecondClickAtOnePlaceTakesTheOneBelow() {
        var stack = HandleStack<String>()
        let there = CGPoint(x: 10, y: 10), hits = ["top", "middle", "low"]
        XCTAssertEqual(stack.pick(hits, at: there, chosen: nil), "top")
        XCTAssertEqual(stack.pick(hits, at: CGPoint(x: 12, y: 9), chosen: "top"), "middle")
        XCTAssertEqual(stack.pick(hits, at: there, chosen: "middle"), "low")
        XCTAssertEqual(stack.pick(hits, at: there, chosen: "low"), "top")
        XCTAssertEqual(stack.pick(hits, at: CGPoint(x: 80, y: 10), chosen: "top"), "top", "another place starts at the top")
        XCTAssertNil(stack.pick([], at: there, chosen: "top"))
    }

    func testATurnedBoxSaysHowMuchRoomItNeeds() {
        let area = HandleArea(CGRect(x: 100, y: 100, width: 100, height: 20), turn: 90)
        XCTAssertEqual(area.bounds.minX, 140, accuracy: 1e-6)
        XCTAssertEqual(area.bounds.height, 100, accuracy: 1e-6)
        XCTAssertEqual(HandleArea(CGRect(x: 1, y: 2, width: 3, height: 4)).bounds, CGRect(x: 1, y: 2, width: 3, height: 4))
    }
}
