import CoreGraphics
import XCTest
import GenesisKitEditing

/// The time axis of the editing blocks: the scale both ways, the ticks of the ruler, the window of a long recording,
/// and the pull of an edge toward a target.
final class EditingTimelineTests: XCTestCase {
    func testTheScaleMapsBothWaysAndAWindowIsAScaleWithANegativeInset() {
        let lane = TimelineScale(pointsPerSecond: 50, inset: 28)
        XCTAssertEqual(lane.x(2_000_000), 128)
        XCTAssertEqual(lane.us(128), 2_000_000)
        XCTAssertEqual(lane.us(0), 0, "left of the start is the start")
        XCTAssertEqual(lane.shift(-25), -500_000)

        var window = TimelineWindow(durationUs: 3_600_000_000, width: 1_000)
        XCTAssertEqual(window.scale.x(3_600_000_000), 1_000, accuracy: 0.001)
        window.zoom(by: 60, around: 1_800_000_000)
        XCTAssertEqual(window.spanUs, 60_000_000)
        XCTAssertEqual(window.scale.x(1_800_000_000), 500, accuracy: 0.001, "the time under the pointer stays under it")
        XCTAssertLessThan(window.scale.inset, 0)
        XCTAssertEqual(window.us(500), 1_800_000_000)
    }

    func testAWindowStaysInsideTheRecording() {
        var window = TimelineWindow(durationUs: 100_000_000, width: 500)
        window.zoom(by: 1_000, around: 0)
        XCTAssertEqual(window.spanUs, 20_000_000, "the closest zoom")
        XCTAssertEqual(window.level, 1, accuracy: 0.0001)
        window.pan(by: -400)
        XCTAssertEqual(window.startUs, 0)
        window.pan(by: 100_000)
        XCTAssertEqual(window.endUs, 100_000_000)
        window.reveal(10_000_000)
        XCTAssertEqual(window.startUs, 5_000_000, "a quarter in from the left")
        window.show(40_000_000..<44_000_000, margin: 2)
        XCTAssertEqual(window.startUs...window.endUs, 32_000_000...52_000_000)
        window.fit()
        XCTAssertTrue(window.isFitted)
    }

    func testTheRulerLabelsKeepTheirDistanceAndAWindowAsksOnlyForItsTicks() {
        let near = TimelineScale(pointsPerSecond: 100)
        XCTAssertEqual(near.labelStep(), 1)
        XCTAssertEqual(near.ticks(durationUs: 3_000_000).map(\.us), [0, 1_000_000, 2_000_000, 3_000_000])
        XCTAssertEqual(TimelineScale(pointsPerSecond: 0.02).labelStep(), 3_600, "a recording of many hours")
        let short = near.ticks(durationUs: 2_000_000, parts: 5)
        XCTAssertEqual(short.count, 11)
        XCTAssertEqual(short.filter(\.isLabelled).map(\.us), [0, 1_000_000, 2_000_000])
        let shown = near.ticks(durationUs: 3_600_000_000, window: 100_000...101_000)
        XCTAssertLessThan(shown.count, 15)
        XCTAssertTrue(shown.contains { $0.us == 1_005_000_000 })
        XCTAssertTrue(near.ticks(durationUs: 1_000_000, window: 5_000...6_000).isEmpty)
    }

    func testAnEdgeGoesToTheNearestTargetOnlyWhenItIsClose() {
        XCTAssertEqual(TimelineSnap.nearest(1_000, to: [900, 1_050, 5_000], toleranceUs: 100), 1_050)
        XCTAssertNil(TimelineSnap.nearest(1_000, to: [500, 2_000], toleranceUs: 100))
        let snap = { (us: Int64) in TimelineSnap.nearest(us, to: [1_000, 5_100], toleranceUs: 150) ?? us }
        XCTAssertEqual(TimelineSnap.shift(start: 1_100, end: 5_000, snapped: snap), -100, "the start wins")
        XCTAssertEqual(TimelineSnap.shift(start: 2_000, end: 5_000, snapped: snap), 100)
        XCTAssertEqual(TimelineSnap.shift(start: 2_000, end: 4_000, snapped: snap), 0)
    }
}
