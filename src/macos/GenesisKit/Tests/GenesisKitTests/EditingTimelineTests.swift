import CoreGraphics
import SwiftUI
import XCTest
@testable import GenesisKitEditing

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
        let target = { (us: Int64) in TimelineSnap.nearest(us, to: [1_000, 5_100], toleranceUs: 150) }
        XCTAssertEqual(TimelineSnap.shift(start: 1_100, end: 5_000, target: target), -100, "the start wins")
        XCTAssertEqual(TimelineSnap.shift(start: 1_000, end: 5_000, target: target), 0, "also a start that stands on its target")
        XCTAssertEqual(TimelineSnap.shift(start: 2_000, end: 5_000, target: target), 100)
        XCTAssertEqual(TimelineSnap.shift(start: 2_000, end: 4_000, target: target), 0)
    }

    func testAnEdgeOfAPartLeavesBothEndsInsideTheRecording() {
        func moved(_ range: Range<Int64>, _ leading: Bool, to us: Int64) -> Range<Int64> {
            TimelinePartBand.moved(range, leading: leading, to: us, leastUs: 250_000, durationUs: 1_000_000)
        }
        XCTAssertEqual(moved(0..<100_000, true, to: 0), 0..<250_000)
        XCTAssertEqual(moved(900_000..<1_000_000, false, to: 1_000_000), 750_000..<1_000_000)
        XCTAssertEqual(moved(200_000..<800_000, true, to: 700_000), 550_000..<800_000)
        XCTAssertEqual(moved(200_000..<800_000, false, to: 300_000), 200_000..<450_000)
    }

    func testThePlateAndThePointerOfThePlayheadStayInTheRecording() {
        // 100 s, of which a 1,000 pt window shows the last 20.
        var window = TimelineWindow(durationUs: 100_000_000, width: 1_000)
        window.show(80_000_000..<100_000_000, margin: 0)
        let scale = window.scale
        XCTAssertLessThan(scale.inset, 0)
        let x = scale.x(98_000_000)
        XCTAssertEqual(TimelinePlayhead<EmptyView>.plateX(at: x, scale: scale, durationUs: 100_000_000, trailing: 0), x - 33, accuracy: 0.001)
        // The recorder has the names of its lanes on the left and 20 pt after the end.
        let named = TimelineScale(pointsPerSecond: 31, inset: 86), end = named.x(27_000_000)
        XCTAssertEqual(TimelinePlayhead<EmptyView>.plateX(at: end, scale: named, durationUs: 27_000_000, trailing: 20) + 66, end + 20, accuracy: 0.001, "the whole plate is seen")
        XCTAssertEqual(TimelinePlayhead<EmptyView>.plateX(at: named.x(0), scale: named, durationUs: 27_000_000, trailing: 20), 53, accuracy: 0.001)
        let whole = TimelineScale(pointsPerSecond: 100, inset: 28)
        XCTAssertEqual(TimelinePlayhead<EmptyView>.pointed(at: whole.x(12_000_000), scale: whole, durationUs: 10_000_000), 10_000_000)
        XCTAssertEqual(TransportScrubber.range(durationUs: 400_000), 0...400_000)
        XCTAssertEqual(TransportScrubber.inside(1_000_000, durationUs: 400_000), 400_000)
        XCTAssertEqual(TransportScrubber.inside(5, durationUs: 0), 0)
    }

    func testThePlateOfThePlayheadHidesAWholeTimeOrNone() {
        let scale = TimelineScale(pointsPerSecond: 20, inset: 0), step = CGFloat(scale.labelStep() * 20), half: CGFloat = 4 * 3.7 + 1, plate: CGFloat = 66
        for plateX in stride(from: step, to: step * 2, by: 1) {
            let covers = TimelinePlayhead<EmptyView>.covers(plateX: plateX, scale: scale, durationUs: 59_000_000), hidden = (plateX - covers.left)...(plateX + plate + covers.right)
            for time in stride(from: step, through: step * 5, by: step) where time + half > hidden.lowerBound + 0.01 && time - half < hidden.upperBound - 0.01 {
                XCTAssertTrue(time - half >= hidden.lowerBound - 0.01 && time + half <= hidden.upperBound + 0.01, "the time at \(time) is cut by a plate at \(plateX)")
            }
        }
    }

    func testTheWordsOfABlockComeBeforeItsSign() {
        let wide = LaneBlock.room(words: "Zoom 1.4×", size: 11, width: 120), tight = LaneBlock.room(words: "Zoom 1.4×", size: 11, width: 82)
        XCTAssertEqual(wide.lead, 12)
        XCTAssertTrue(wide.sign)
        XCTAssertEqual(tight.lead, 12)
        XCTAssertFalse(tight.sign, "the sign would cut the words")
        XCTAssertEqual(LaneBlock.room(words: "A text over a cut", size: 11, width: 74).lead, 5, "no room, so the words begin at the edge")
    }

    func testAnArrowKeyGoesOneStep() {
        XCTAssertEqual(EditorSlider.arrowStep(1, length: 100), 1)
        XCTAssertEqual(EditorSlider.arrowStep(nil, length: 100), 5)
    }
}
