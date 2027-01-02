import GenesisKitEditing
import SwiftUI
import XCTest
@testable import GenesisToolsRecorder

/// The Zoom tool: ready zooms, the frame that aims one, and the keys of its curve.
@MainActor
final class RecorderZoomPageTests: XCTestCase {
    /// The end of the clip was pulled in over a zoom, and its aim showed the wide stream squeezed into the upright frame.
    func testTheAimTakesAMomentOfTheZoomThatStillPlays() {
        let zoom = EditProject.Zoom(id: "z", startUs: 32_600_000, endUs: 34_600_000, scale: 1.8, focusX: 0.5, focusY: 0.5)
        func clip(_ from: Int64, _ to: Int64) -> EditProject.Clip { .init(id: "\(from)", fromUs: from, toUs: to) }
        XCTAssertEqual(zoom.playedMiddle(in: [clip(0, 40_000_000)]), 33_600_000)
        XCTAssertEqual(zoom.playedMiddle(in: [clip(27_000_000, 32_800_000)]), 32_700_000)
        XCTAssertEqual(zoom.playedMiddle(in: [clip(0, 32_700_000), clip(34_000_000, 40_000_000)]), 34_250_000)
        XCTAssertEqual(zoom.playedMiddle(in: [clip(0, 10_000_000)]), 33_600_000)
    }

    private let zoom = EditProject.Zoom(id: "z", startUs: 2_000_000, endUs: 4_000_000, scale: 2, focusX: 0.5, focusY: 0.5, easeInMs: 400, easeOutMs: 200)

    private func link(_ zooms: [EditProject.Zoom]? = nil, rules: @escaping FakeServiceLink.Rules = { project, _ in project }) -> (EditorModel, FakeServiceLink) {
        var project = EditProject.whole(video: "/none.mp4", durationUs: 20_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        project.zooms = zooms ?? [zoom]
        let link = FakeServiceLink(project: project, rules: rules)
        return (EditorModel.on(link, store: ProjectStore(url: FileManager.default.temporaryDirectory.appendingPathComponent("zoom-\(UUID().uuidString).json"))), link)
    }

    func testAPresetIsKnownAgainAndKeepsTheAim() {
        for preset in ZoomPreset.all(hasCursor: false) + ZoomPreset.all(hasCursor: true) {
            var next = zoom
            (next.focusX, next.focusY) = (0.2, 0.7)
            preset.put(on: &next)
            let hasCursor = preset.follows
            XCTAssertTrue(preset.fits(next, hasCursor: hasCursor), preset.id)
            XCTAssertEqual(ZoomPreset.all(hasCursor: hasCursor).filter { $0.fits(next, hasCursor: hasCursor) }.map(\.id), [preset.id])
            XCTAssertEqual([next.focusX, next.focusY], [0.2, 0.7])
        }
        XCTAssertFalse(ZoomPreset.all(hasCursor: false).contains { $0.follows }, "nothing to follow without a cursor")
    }

    func testANewZoomHasTheNumbersOfItsPresetFromTheStart() {
        let (model, link) = link([])
        model.seek(5_000_000)
        model.takeZoom(ZoomPreset.all(hasCursor: false)[1], for: nil)
        XCTAssertEqual(link.sentTags, ["zoom"], "one step of Undo")
        XCTAssertEqual(link.sentOps[0]["from"] as? Double, 5)
        XCTAssertEqual(link.sentOps[0]["to"] as? Double, 9)
        XCTAssertEqual(link.sentOps[0]["easeInMs"] as? Int, 4000, "a push comes closer over its whole length")
        XCTAssertEqual(link.sentOps[0]["easeOutMs"] as? Int, 0)
        XCTAssertNil(link.sentOps[0]["follow"])
    }

    // Regression test: the picture beside a new zoom stood at its first frame, where nothing is closer yet.
    func testANewZoomIsSeenAtOnce() async throws {
        let (model, _) = link([], rules: FakeRules.basic)
        model.seek(5_000_000)
        model.takeZoom(ZoomPreset.all(hasCursor: false)[0], for: nil)
        await model.saved()
        let added = try XCTUnwrap(model.project.zooms.first)
        XCTAssertGreaterThan(added.easeInMs, 0)
        XCTAssertEqual(model.clock.outUs, 5_000_000 + Int64(added.easeInMs) * 1000)
    }

    func testAStretchOfColourIsAPartOfTheMovie() {
        let (model, _) = link([])
        model.seek(5_000_000)
        XCTAssertEqual(model.project.clips.count, 1)
        XCTAssertEqual([model.newStretch(at: 5_000_000).fromUs, model.newStretch(at: 5_000_000).toUs], [5_000_000, 8_000_000])
        model.timelineRange = TimelineRange(fromUs: 1_000_000, toUs: 2_500_000)
        XCTAssertEqual([model.newStretch(at: 5_000_000).fromUs, model.newStretch(at: 5_000_000).toUs], [1_000_000, 2_500_000])
    }

    func testANewZoomAtTheVeryEndEndsWithTheMovieAndIsSeen() async {
        let (model, link) = link([], rules: FakeRules.basic)
        model.seek(20_000_000)
        model.takeZoom(ZoomPreset.all(hasCursor: false)[1], for: nil)
        XCTAssertEqual(link.sentOps[0]["from"] as? Double, 16)
        XCTAssertEqual(link.sentOps[0]["to"] as? Double, 20)
        await model.saved()
        XCTAssertEqual(model.clock.outUs, 18_000_000, "the playhead goes into it")
    }

    func testTheFrameSaysHowCloseAndStaysInThePicture() {
        let size = CGSize(width: 400, height: 200), aimed = ZoomAim.aimed(CGRect(x: 300, y: 150, width: 200, height: 100), in: size)
        XCTAssertEqual(aimed.scale, 2)
        XCTAssertEqual(aimed.x, 0.75, "half of the frame is outside, so its middle comes back")
        XCTAssertEqual(aimed.y, 0.75)
        let start = CGRect(x: 100, y: 50, width: 200, height: 100), smaller = ZoomAim.resized(start, .topLeft, CGSize(width: 100, height: 0), in: size)
        XCTAssertEqual(smaller.maxX, start.maxX)
        XCTAssertEqual(smaller.maxY, start.maxY, "the corner across stays")
        XCTAssertEqual(smaller.width / smaller.height, 2, accuracy: 0.0001)
        XCTAssertEqual(ZoomAim.resized(start, .bottomRight, CGSize(width: -190, height: -95), in: size).width, 100, "4× is the closest")
        XCTAssertEqual(ZoomAim.resized(start, .bottomRight, CGSize(width: 50, height: 0), in: size), CGRect(x: 100, y: 50, width: 250, height: 125))
    }

    func testAKeyOfTheCurveChangesOnlyItsOwnMoment() {
        let moments = ZoomMoments(zoom)
        XCTAssertEqual(moments.close, 0.2, accuracy: 0.0001)
        XCTAssertEqual(moments.leaves, 0.9, accuracy: 0.0001)
        XCTAssertEqual([0, 0.5, 1].map(moments.amount), [0, 1, 0])
        let later = ZoomCurveView.moved(.starts, zoom, byShare: 0.25, up: 0)
        XCTAssertEqual(later.startUs, 2_500_000)
        XCTAssertEqual(later.endUs, zoom.endUs)
        XCTAssertEqual(ZoomCurveView.moved(.starts, zoom, byShare: 3, up: 0).startUs, 3_800_000, "a fifth of a second is left")
        let slower = ZoomCurveView.moved(.close, zoom, byShare: 0.2, up: 0)
        XCTAssertEqual([slower.easeInMs, slower.easeOutMs], [800, 200])
        XCTAssertEqual(ZoomCurveView.moved(.close, zoom, byShare: 2, up: 0).easeInMs, 1800, "it ends where the way back starts")
        XCTAssertEqual(ZoomCurveView.moved(.leaves, zoom, byShare: -0.1, up: 0).easeOutMs, 400)
        XCTAssertGreaterThan(ZoomCurveView.moved(.leaves, zoom, byShare: 0, up: 0.2).scale, 2, "up is closer")
        XCTAssertEqual(ZoomCurveView.moved(.close, zoom, byShare: 0, up: 9).scale, 4)
    }

    func testAShortZoomTurnsBackBeforeItIsClose() {
        let short = ZoomMoments(lengthMs: 500, inMs: 450, outMs: 450), most = (0...100).map { short.amount(at: Double($0) / 100) }.max() ?? 0
        XCTAssertLessThan(most, 1)
        XCTAssertGreaterThan(most, 0.3)
    }

    func testEverythingOrOnlyTheMovieIsANewZoomInTheSamePlace() {
        let (model, link) = link()
        model.setZoomTarget("z", .picture)
        XCTAssertEqual(link.sentOps.count, 0, "it is that already")
        model.setZoomTarget("z", .canvas)
        XCTAssertEqual(link.sentTags, ["unzoom", "zoom"])
        XCTAssertEqual(link.sentOps[1]["target"] as? String, "canvas")
        XCTAssertEqual(link.sentOps[1]["easeInMs"] as? Int, 400)
        XCTAssertEqual(link.sentOps[1]["scale"] as? Double, 2)
    }

    func testOneZoomForAllLeavesEachItsAimAndItsTime() {
        var other = zoom, canvas = zoom
        (other.id, other.startUs, other.endUs, other.scale, other.focusX, other.easeInMs) = ("o", 6_000_000, 7_000_000, 1.2, 0.1, 900)
        (canvas.id, canvas.target, canvas.scale) = ("c", .canvas, 3)
        let (model, _) = link([zoom, other, canvas])
        model.useZoomForAll("z")
        let changed = model.project.zooms.first { $0.id == "o" }
        XCTAssertEqual(changed?.scale, 2)
        XCTAssertEqual(changed?.easeInMs, 400)
        XCTAssertEqual(changed?.focusX, 0.1)
        XCTAssertEqual(changed?.startUs, 6_000_000)
        XCTAssertEqual(model.project.zooms.first { $0.id == "c" }?.scale, 3, "one that takes everything is another kind")
    }

    // MARK: The aim past the edge

    func testACornerThatGoesInAlongOneSideShrinksTheFrame() {
        let size = CGSize(width: 400, height: 200), start = CGRect(x: 100, y: 50, width: 200, height: 100)
        XCTAssertEqual(ZoomAim.resized(start, .bottomRight, CGSize(width: -50, height: 0), in: size).width, 150)
        XCTAssertEqual(ZoomAim.resized(start, .bottomRight, CGSize(width: 0, height: -25), in: size).width, 150)
    }

    func testANudgeAtTheEdgeStopsWhereTheFrameStopsAndComesBackAtOnce() {
        var near = zoom
        near.focusX = 0.25
        let (model, _) = link([near])
        for _ in 0..<3 { model.nudgeZoom("z", dx: -0.02, dy: 0) }
        XCTAssertEqual(model.project.zooms[0].focusX, 0.25)
        model.nudgeZoom("z", dx: 0.02, dy: 0)
        XCTAssertEqual(model.project.zooms[0].focusX, 0.27, accuracy: 1e-9)
        var outside = zoom
        outside.focusX = 0.02
        outside.nudgeFocus(dx: 0.02, dy: 0)
        XCTAssertEqual(outside.focusX, 0.27, accuracy: 1e-9, "from where the frame is drawn")
    }

    func testAZoomOfEverythingIsOfferedNoPresetThatFollows() {
        var all = zoom
        all.target = .canvas
        XCTAssertFalse(ZoomPreset.offered(for: all, hasCursor: true).contains { $0.follows })
        XCTAssertTrue(ZoomPreset.offered(for: zoom, hasCursor: true).contains { $0.follows })
        XCTAssertTrue(ZoomPreset.offered(for: nil, hasCursor: true).contains { $0.follows })
    }

    func testAnotherTargetKeepsTheKeys() throws {
        var keyed = zoom
        keyed.track = [.init(atUs: 2_000_000, scale: 1.5, x: 0.4, y: 0.5, ease: .linear), .init(atUs: 3_000_000, scale: 2, x: 0.6, y: 0.5, ease: .linear)]
        let (model, link) = link([keyed])
        model.setZoomTarget("z", .canvas)
        let made = try XCTUnwrap(link.sentOps.first { $0["op"] as? String == "zoom" })
        let track = try XCTUnwrap(made["track"] as? [[String: Any]])
        XCTAssertEqual(track.map { $0["at"] as? Double }, [2, 3])
        XCTAssertEqual(track.map { $0["scale"] as? Double }, [1.5, 2])
    }

    func testTheClassicControlsShowTheKeyAtThePlayhead() {
        var keyed = zoom
        keyed.track = [.init(atUs: 2_000_000, scale: 1.5, x: 0.4, y: 0.5, ease: .linear), .init(atUs: 3_000_000, scale: 3, x: 0.6, y: 0.5, ease: .linear)]
        let (model, _) = link([keyed])
        model.selection = .zoom("z")
        model.seek(3_000_000)
        XCTAssertEqual(ZoomInspector.selected(model)?.scale, 3)
    }

    func testAPictureToAimAtThatDidNotComeSaysSo() async {
        let (model, _) = link(), stage = ZoomAimPicture()
        await stage.load(model, zoom: zoom, atUs: 3_000_000, plain: nil)
        XCTAssertNil(stage.picture)
        XCTAssertNotNil(stage.failure)
    }

}
