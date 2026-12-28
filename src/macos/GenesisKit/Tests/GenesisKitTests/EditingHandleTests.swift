import CoreGraphics
import XCTest
import GenesisKitEditing

/// The handles on the picture: what a corner does, and the lines that a moved thing holds on to.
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

    func testAMovedThingHoldsOnToTheNearestLineWithinReach() {
        let moved = HandleSnap.snapped(rect, x: [.init(204, .middle), .init(97, .low)], y: [.init(150, .low)], reach: 7)
        XCTAssertEqual(moved.rect.minX, 97, "the nearer of two lines wins")
        XCTAssertEqual(moved.guides, .init(x: 97, y: nil))
        XCTAssertEqual(moved.rect.minY, 100)
    }
}
