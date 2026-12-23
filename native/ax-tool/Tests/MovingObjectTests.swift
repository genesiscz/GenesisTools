import CoreGraphics
import XCTest
@testable import SnapshotSupport

final class MovingObjectTests: XCTestCase {
    /// A white picture with filled squares.
    private func picture(_ squares: [(x: Int, y: Int, side: Int, color: [UInt8])]) throws -> ColorImage {
        let (width, height) = (200, 100)
        var pixels = [UInt8](repeating: 255, count: width * height * 4)
        for square in squares {
            for y in square.y..<(square.y + square.side) {
                for x in square.x..<(square.x + square.side) {
                    for channel in 0..<3 { pixels[(y * width + x) * 4 + channel] = square.color[channel] }
                }
            }
        }
        return try XCTUnwrap(ColorImage(width: width, height: height, pixels: pixels))
    }

    private let purple: [UInt8] = [175, 82, 222]

    func testRequestTakesOnlyAWholeAndPossibleLook() {
        XCTAssertEqual(ChaseRequest(["300", "--color", "175,82,222", "--size", "0.05,0.1"])?.size, CGSize(width: 0.05, height: 0.1))
        for bad in [["300", "--color", "175,82", "--size", "0.05,0.1"], ["300", "--color", "175,82,300", "--size", "0.05,0.1"],
                    ["0", "--color", "175,82,222", "--size", "0.05,0.1"], ["300", "--color", "175,82,222", "--size", "0,0.1"],
                    ["300", "--color", "175,82,222", "--size", "5,10"], ["300", "--color", "175,82,222"],
                    ["300", "--color", "168,bad,88,215", "--size", "0.05,0.1"], ["300", "--color", "175,82,222", "--size", "0.05,,0.1"]] {
            XCTAssertNil(ChaseRequest(bad), "\(bad)")
        }
    }

    func testOnlyObjectsOfTheColorAndTheSizeCount() throws {
        let request = try XCTUnwrap(ChaseRequest(["300", "--color", "168,88,215", "--size", "0.05,0.1"]))
        let image = try picture([(40, 20, 10, purple), (100, 20, 30, purple), (150, 60, 10, [40, 160, 60]), (10, 80, 3, purple)])
        let places = request.places(in: image)
        XCTAssertEqual(places.count, 1)
        XCTAssertEqual(places[0].x, 45.0 / 200, accuracy: 0.001)
        XCTAssertEqual(places[0].y, 25.0 / 100, accuracy: 0.001)
        XCTAssertEqual(request.places(in: try picture([(0, 0, 10, purple), (190, 90, 10, purple)])).count, 2)
        XCTAssertEqual(request.places(in: try picture([])), [])
    }

    func testAChangeOfColorAloneIsANewFrame() throws {
        let there = try picture([(40, 20, 10, purple)])
        let gone = try picture([(40, 20, 10, [40, 160, 60])])
        var timeline = ColorTimeline()
        timeline.record(there, captured: 1)
        timeline.record(there, captured: 2)
        XCTAssertEqual(timeline.frames.map(\.captured), [1])

        timeline.record(gone, captured: 3)
        timeline.record(there, captured: 3)
        XCTAssertEqual(timeline.frames.map(\.captured), [1, 3])
        XCTAssertEqual(timeline.frames.last?.image, gone)
    }

    func testAnObjectGoesOnAsItMovedAndStandsStillWithoutNewFrames() throws {
        typealias Sighting = MovingObject.Sighting
        let moving = [Sighting(time: 10, place: CGPoint(x: 0.2, y: 0.5)), Sighting(time: 10.04, place: CGPoint(x: 0.22, y: 0.49))]
        let place = try XCTUnwrap(MovingObject.place(moving, at: 10.06))
        XCTAssertEqual(place.x, 0.23, accuracy: 0.0001)
        XCTAssertEqual(place.y, 0.485, accuracy: 0.0001)
        XCTAssertEqual(MovingObject.place(moving, at: 10.5), CGPoint(x: 0.22, y: 0.49))
        // One frame cannot tell a still object from a moving one until the time for the next one is over.
        XCTAssertNil(MovingObject.place([moving[1]], at: 10.06))
        XCTAssertEqual(MovingObject.place([moving[1]], at: 10.2), CGPoint(x: 0.22, y: 0.49))
        // The object stood still, then it moved: the old speed is not the speed now.
        XCTAssertNil(MovingObject.place([Sighting(time: 9, place: CGPoint(x: 0.1, y: 0.5)), moving[1]], at: 10.06))
        XCTAssertNil(MovingObject.place([], at: 10))
    }

    func testASlowCheckDoesNotMakeAMovingObjectStill() {
        typealias Sighting = MovingObject.Sighting
        let moving = [Sighting(time: 10, place: CGPoint(x: 0.2, y: 0.5)), Sighting(time: 10.04, place: CGPoint(x: 0.22, y: 0.5))]
        XCTAssertEqual(MovingObject.place(moving, at: 10.24, seenAt: 10.05)?.x ?? 0, 0.32, accuracy: 0.0001)
        XCTAssertEqual(MovingObject.place(moving, at: 10.24, seenAt: 10.2), moving[1].place)
    }

    func testAPointThatLeftThePictureWaitsForTheNextFrame() {
        typealias Sighting = MovingObject.Sighting
        let leaving = [Sighting(time: 10, place: CGPoint(x: 0.9, y: 0.5)), Sighting(time: 10.04, place: CGPoint(x: 0.98, y: 0.5))]
        XCTAssertNil(MovingObject.place(leaving, at: 10.08))
    }

    func testThePointThatIsClickedIsThePointThatWasChecked() throws {
        var time = 10.0
        var checked: [CGPoint] = []
        // Each check takes 20 ms, and the object goes on 1 point per millisecond.
        let place = MovingObject.aim(clock: { time }, point: { CGPoint(x: $0 * 1000, y: 0) }, check: { point in
            checked.append(point)
            time += 0.02
        })
        XCTAssertEqual(try XCTUnwrap(place).x, checked.last?.x)
        XCTAssertEqual(try XCTUnwrap(place).x, 10040, accuracy: 0.001)

        struct Refused: Error {}
        XCTAssertThrowsError(try MovingObject.aim(clock: { time }, point: { CGPoint(x: $0, y: 0) }, check: { _ in throw Refused() }))
    }
}
