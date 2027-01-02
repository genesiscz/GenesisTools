import AppKit
import GenesisKitTestSupport
import SwiftUI
import Vision
import XCTest
@testable import GenesisToolsRecorder

/// The timeline driven by real mouse events in an off-screen window: a click lands on what is drawn under the pointer.
@MainActor
final class RecorderTimelineTests: XCTestCase {
    private var folder: URL!
    private var windows: [NSWindow] = []

    func testTheViewGoesWithAPlayheadThatWasInSight() {
        let page = { (old: CGFloat, x: CGFloat) in TimelineFollow.page(from: old, to: x, offset: 1_000, viewport: 500, content: 3_000) }
        XCTAssertNil(page(1_100, 1_400), "it is still in sight")
        XCTAssertEqual(page(1_490, 1_510), 1_510 - 70)
        XCTAssertEqual(page(1_100, 2_990), 2_500, "never past the end")
        XCTAssertEqual(page(1_100, 20), 0)
        XCTAssertNil(page(200, 2_000), "a person looks at another part")
        XCTAssertEqual(TimelineFollow.zoomed(from: 1_200, to: 2_400, offset: 1_000, viewport: 500, content: 6_000), 2_200, "the playhead stays where it is on the screen")
        XCTAssertNil(TimelineFollow.zoomed(from: 200, to: 400, offset: 1_000, viewport: 500, content: 6_000))
    }

    func testAPageThatAPressHeldBackComesAfterTheRelease() {
        var late: TimelineFollow.Late?
        let follow = { (old: CGFloat, x: CGFloat, offset: CGFloat, isPressed: Bool) in
            TimelineFollow.follow(from: old, to: x, offset: offset, viewport: 500, content: 3_000, isPressed: isPressed, late: &late)
        }
        XCTAssertNil(follow(1_490, 1_510, 1_000, true), "nothing scrolls under a pressed mouse")
        XCTAssertNil(follow(1_510, 1_520, 1_000, true))
        XCTAssertEqual(follow(1_520, 1_530, 1_000, false), 1_530 - 70)
        XCTAssertNil(follow(1_490, 1_510, 1_000, true))
        XCTAssertNil(follow(1_510, 1_530, 2_000, false), "the view was moved while the mouse was down")
    }

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("timeline-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        for window in windows { window.orderOut(nil) }
        windows.removeAll()
        try? FileManager.default.removeItem(at: folder)
    }

    /// The service the last `model()` edits on.
    private var service: FakeServiceLink!

    private func model(clips: [EditProject.Clip]? = nil, zooms: [EditProject.Zoom] = [], markers: [EditProject.Marker]? = nil,
                       rules: @escaping FakeServiceLink.Rules = FakeRules.basic) -> EditorModel {
        var project = EditProject.whole(video: folder.appendingPathComponent("none.mp4").path, durationUs: 10_000_000,
                                        width: 1920, height: 1080, cursor: nil, recording: nil)
        if let clips { project.clips = clips }
        project.zooms = zooms
        project.markers = markers
        // Its own edit.json: every store watches its file, so a shared one let an earlier model's save land here.
        let own = folder.appendingPathComponent(UUID().uuidString)
        try? FileManager.default.createDirectory(at: own, withIntermediateDirectories: true)
        service = FakeServiceLink(project: project, rules: rules)
        return EditorModel.on(service, store: ProjectStore(url: own.appendingPathComponent("edit.json")))
    }

    /// The timeline alone in a borderless window, never shown and never key.
    private func host(_ model: EditorModel, width: CGFloat) -> NSWindow {
        let height: CGFloat = 300
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: height), styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: TimelineView(model: model, viewportWidth: width)
            .frame(width: width, height: height, alignment: .topLeading))
        window.alphaValue = 0
        window.orderBack(nil)
        window.contentView?.layoutSubtreeIfNeeded()
        windows.append(window)
        pump(0.2)
        return window
    }

    private func pump(_ seconds: TimeInterval) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    /// A click at a point measured from the window's top left, as the timeline lays itself out.
    private func click(_ window: NSWindow, x: CGFloat, y: CGFloat) {
        let point = NSPoint(x: x, y: window.frame.height - y)
        // A real pointer arrives before it clicks, so a row that turns live under it is live before the press.
        for type in [NSEvent.EventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
            let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                           windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)
            window.sendEvent(try! XCTUnwrap(event))
            pump(0.03)
        }
        pump(0.15)
    }

    /// The middle of the first effect lane (the zoom lane), and of the lane `index` lanes below it.
    /// A press, three drag steps and a release, from one x to another at one y.
    private func drag(_ window: NSWindow, fromX: CGFloat, toX: CGFloat, y: CGFloat) {
        let flip = window.frame.height - y
        // A row wakes under the pointer, so the pointer is there before the press.
        let arrives = NSEvent.mouseEvent(with: .mouseMoved, location: NSPoint(x: fromX, y: flip), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                         windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 0, pressure: 0)
        window.sendEvent(try! XCTUnwrap(arrives))
        pump(0.03)
        let steps = [fromX] + (1...3).map { fromX + (toX - fromX) * CGFloat($0) / 3 }
        for (index, x) in steps.enumerated() {
            let type: NSEvent.EventType = index == 0 ? .leftMouseDown : .leftMouseDragged
            let event = NSEvent.mouseEvent(with: type, location: NSPoint(x: x, y: flip), modifierFlags: [],
                                           timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                           context: nil, eventNumber: 0, clickCount: 1, pressure: 1)
            window.sendEvent(try! XCTUnwrap(event))
            pump(0.03)
        }
        let up = NSEvent.mouseEvent(with: .leftMouseUp, location: NSPoint(x: toX, y: flip), modifierFlags: [],
                                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                    context: nil, eventNumber: 0, clickCount: 1, pressure: 1)
        window.sendEvent(try! XCTUnwrap(up))
        pump(0.2)
    }

    private var zoomLaneY: CGFloat { laneY(0, in: nil) }

    private func laneY(_ index: Int, in model: EditorModel?) -> CGFloat {
        guard let model else { return TimelineView.effectsTop + EffectLaneMetrics.singleRowHeight / 2 }
        let above = model.effectLanes.prefix(index)
        return TimelineView.effectsTop + EffectLaneMetrics.contentHeight(Array(above)) + (index > 0 ? EffectLaneMetrics.laneGap : 0)
            + EffectLaneMetrics.height(rows: model.effectLanes[index].rowCount) / 2
    }

    private func clipLaneY(_ model: EditorModel) -> CGFloat { TimelineLayout(model: model).clipTop + TimelineView.clipLaneHeight / 2 }

    /// The scale the timeline draws at for a viewport: fitted unless the model sets one.
    private func scale(_ model: EditorModel, width: CGFloat) -> TimelineScale {
        TimelineView.scale(model, width: width)
    }

    func testTheTimelineEndsWithAWholeLane() {
        let model = model()
        let layout = TimelineLayout(model: model)
        XCTAssertEqual(layout.height(atMost: 2_000), layout.totalHeight, "with room for all of them, all lanes show")
        let clipsEnd = layout.clipTop + TimelineView.clipLaneHeight, soundEnd = layout.audioTop + TimelineView.audioLaneHeight
        let half = layout.height(atMost: soundEnd - 10)
        XCTAssertLessThanOrEqual(half, layout.audioTop, "no half of the sound lane")
        XCTAssertGreaterThanOrEqual(half, clipsEnd, "the clips are whole")
    }

    /// Many picture layers push the clips down: a limit in the middle of them must not leave half a lane.
    func testALimitInsideTheClipsEndsBeforeThem() {
        var layout = TimelineLayout(model: model())
        layout.layerHeight = 6 * TimelineView.sourceRowHeight
        XCTAssertGreaterThan(layout.clipTop, 150)
        XCTAssertEqual(layout.height(atMost: layout.clipTop + TimelineView.clipLaneHeight / 2), layout.clipTop)
        XCTAssertEqual(layout.height(atMost: TimelineView.effectsTop + TimelineView.sourceRowHeight * 1.5),
                       TimelineView.effectsTop + TimelineView.sourceRowHeight)
    }

    /// A name that is cut short at the next flag takes no click past that flag.
    func testAClickPastAShortenedNameIsNotOnItsMarker() {
        let model = model(markers: [.init(id: "m1", atUs: 2_000_000, label: "Alice: the longest run of the whole evening, told twice"),
                                    .init(id: "m2", atUs: 3_000_000, label: "b")])
        let width: CGFloat = 1000, window = host(model, width: width), scale = scale(model, width: width)
        click(window, x: scale.x(3_000_000) + 40, y: TimelineLayout(model: model).marksTop + TimelineView.marksLaneHeight / 2)
        XCTAssertEqual(model.selection, .none, "the click is past the drawn name and past the next flag")
    }

    /// Zoomed in and scrolled to the end: the ruler (and the waveforms, which draw the same part) must reach the end.
    func testTheRulerReachesTheEndOfAZoomedTimelineAfterAScroll() throws {
        let model = model()
        let window = host(model, width: 900), content = try XCTUnwrap(window.contentView)
        for _ in 0..<3 { model.zoomTimeline(by: 1.4) }
        pump(0.4)
        func scroller(_ view: NSView) -> NSScrollView? { (view as? NSScrollView) ?? view.subviews.lazy.compactMap(scroller).first }
        let scroll = try XCTUnwrap(scroller(content))
        let end = (scroll.documentView?.frame.width ?? 0) - scroll.contentView.bounds.width
        XCTAssertGreaterThan(end, 900, "the end lies past the first page, or the test proves nothing")
        scroll.contentView.scroll(to: NSPoint(x: end, y: 0))
        scroll.reflectScrolledClipView(scroll.contentView)
        pump(0.6)
        let y = content.isFlipped ? 0 : content.bounds.height - TimelineView.rulerHeight
        let strip = NSRect(x: 0, y: y, width: 900, height: TimelineView.rulerHeight)
        let bitmap = try XCTUnwrap(content.bitmapImageRepForCachingDisplay(in: strip))
        content.cacheDisplay(in: strip, to: bitmap)
        let labels = try EditorShots.text(try XCTUnwrap(bitmap.cgImage))
        XCTAssertTrue(labels.contains("10.0"), "the last labels are missing: \(labels)")
    }

    func testTheDrawnPartHoldsWhatIsOnScreenAtBothEndsOfAScroll() {
        let viewport: CGFloat = 900
        // The start, the end of a long movie, and a movie that is not wider than the window.
        for (offset, content) in [(CGFloat(0), CGFloat(2_284)), (1_384, 2_284), (0, 900), (4_100, 5_000)] {
            let page = TimelineView.scrollPage(offset: offset, viewport: viewport)
            let drawn = TimelineView.drawnWindow(page: page, viewport: viewport)
            XCTAssertLessThanOrEqual(drawn.lowerBound, offset, "offset \(offset) of \(content)")
            XCTAssertGreaterThanOrEqual(drawn.upperBound, min(content, offset + viewport), "offset \(offset) of \(content)")
        }
    }

    /// The timeline is zoomed in and scrolled: the clips move, and the words before them stay.
    func testTheNamesOfTheLanesStayWhileTheTimelineScrolls() throws {
        try XCTSkipUnless(RecorderSkin.isCutout, "the classic look has no names")
        let model = model(zooms: [.init(id: "z", startUs: 1_000_000, endUs: 9_000_000)])
        model.pointsPerSecond = 400
        let window = host(model, width: 900), content = try XCTUnwrap(window.contentView)
        func scroller(_ view: NSView) -> NSScrollView? { (view as? NSScrollView) ?? view.subviews.lazy.compactMap(scroller).first }
        func picture(_ rect: NSRect) throws -> Data {
            let bitmap = try XCTUnwrap(content.bitmapImageRepForCachingDisplay(in: rect))
            content.cacheDisplay(in: rect, to: bitmap)
            return try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
        }
        let top = TimelineView.effectsTop, height = TimelineLayout(model: model).clipTop + TimelineView.clipLaneHeight - top
        let y = content.isFlipped ? top : content.bounds.height - top - height
        let names = NSRect(x: 0, y: y, width: TimelineView.inset - 8, height: height), lanes = NSRect(x: 200, y: y, width: 500, height: height)
        // The names must be there, or the comparison below holds with an empty column too.
        let bitmap = try XCTUnwrap(content.bitmapImageRepForCachingDisplay(in: names))
        content.cacheDisplay(in: names, to: bitmap)
        let written = try EditorShots.text(try XCTUnwrap(bitmap.cgImage)).lowercased()
        XCTAssertTrue(written.contains("clips"), "no lane names in: \(written)")
        let before = (names: try picture(names), lanes: try picture(lanes))
        let scroll = try XCTUnwrap(scroller(content))
        scroll.contentView.scroll(to: NSPoint(x: 300, y: 0))
        scroll.reflectScrolledClipView(scroll.contentView)
        pump(0.3)
        XCTAssertNotEqual(try picture(lanes), before.lanes, "the lanes scrolled")
        XCTAssertEqual(try picture(names), before.names)
    }

    func testAZoomedLaneDrawsOnlyTheBarsNearTheScrollView() {
        // 1,000 bars over 3,000 points; the window shows x 1,000 to 1,600 of them.
        let shown = TimelineScale.bars(x: 0, width: 3_000, count: 1_000, in: 1_000...1_600)
        XCTAssertLessThanOrEqual(shown.lowerBound, 333)
        XCTAssertGreaterThanOrEqual(shown.upperBound, 534)
        XCTAssertLessThan(shown.count, 210, "the bars far from the window are not drawn")
        XCTAssertEqual(TimelineScale.bars(x: 5_000, width: 300, count: 100, in: 0...1_000), 0..<0)
        XCTAssertEqual(TimelineScale.bars(x: 0, width: 300, count: 100, in: nil), 0..<100)
        XCTAssertEqual(TimelineScale.bars(x: 100, width: 300, count: 100, in: -600...1_200), 0..<100)
    }

    func testMarkerSelectionDeletesOnlyEditMarkersAndUndoRestoresThem() {
        let model = model(markers: [.init(id: "m1", atUs: 2_000_000, label: "Login")], rules: { project, op in
            var next = project
            if op["op"] as? String == "unmarker" {
                next.markers?.removeAll { $0.id == op["id"] as? String }
            }
            return next
        })
        model.selectMarker(id: "m1", atUs: 2_000_000)
        XCTAssertEqual(model.selection, .marker(id: "m1", atUs: 2_000_000))
        XCTAssertEqual(model.clock.outUs, 2_000_000)
        model.deleteSelection()
        XCTAssertEqual(service.sentOps.last as NSDictionary?, ["op": "unmarker", "id": "m1"] as NSDictionary)
        XCTAssertEqual(model.project.markers, [])
        XCTAssertEqual(model.selection, .none)
        model.undo()
        XCTAssertEqual(model.project.markers?.map(\.id), ["m1"])

        let count = service.sentOps.count
        model.selectMarker(id: nil, atUs: 3_000_000)
        model.deleteSelection()
        XCTAssertEqual(model.selection, .marker(id: nil, atUs: 3_000_000))
        XCTAssertEqual(service.sentOps.count, count, "a recording marker sends no delete op")
        XCTAssertTrue(model.notice?.contains("belongs to the recording") == true)
        XCTAssertEqual(model.noticeTone, .info, "a hint carries no green check")
    }

    // Regression test: deep test 2026-11-06 RE15 — a marker answered only on a 14 pt strip at its flag; a click on its
    // label moved the playhead instead of selecting it.
    func testAClickOnAMarkersLabelSelectsTheMarker() {
        let model = model(markers: [.init(id: "m1", atUs: 3_000_000, label: "Login")])
        let width: CGFloat = 1000
        let window = host(model, width: width)
        let x = scale(model, width: width).x(3_000_000)
        click(window, x: x + 17, y: TimelineLayout(model: model).marksTop + TimelineView.marksLaneHeight / 2)
        XCTAssertEqual(model.selection, .marker(id: "m1", atUs: 3_000_000))
    }

    func testAClickOnTheZoomLaneStartsTheZoomUnderThePointer() {
        for (width, pointsPerSecond) in [(CGFloat(640), 0.0), (1000, 0), (1440, 0), (900, 120)] {
            let model = model()
            model.pointsPerSecond = pointsPerSecond
            let window = host(model, width: width)
            let scale = scale(model, width: width)
            let x = scale.x(3_000_000)
            click(window, x: x, y: zoomLaneY)
            XCTAssertEqual(service.sentTags, ["zoom"], "width \(width): the click sends one zoom op")
            XCTAssertEqual(service.sentOps.first?["to"] as? Double, (service.sentOps.first?["from"] as? Double ?? 0) + 2, "two seconds long")
            XCTAssertEqual(model.project.zooms.count, 1, "width \(width): the click adds one zoom, got \(model.project.zooms.map { ($0.startUs, $0.endUs) })")
            XCTAssertEqual(model.selection, .zoom(model.project.zooms.first?.id ?? ""), "and selects the zoom the service added")
            guard let zoom = model.project.zooms.first else { continue }
            let drawnAt = scale.x(zoom.startUs)
            XCTAssertEqual(drawnAt, x, accuracy: 1, "width \(width), \(pointsPerSecond) pt/s: the zoom starts at the pointer, not \(drawnAt - x) pt right of it")
        }
    }

    func testAClickOnAZoomSelectsItAndDeleteRemovesItWithUndo() {
        let zoom = EditProject.Zoom(id: "z1", startUs: 6_000_000, endUs: 8_000_000, scale: 1.5)
        let model = model(zooms: [zoom])
        model.tool = .cut
        let width: CGFloat = 1000
        let window = host(model, width: width)
        let scale = scale(model, width: width)
        click(window, x: scale.x(7_000_000), y: zoomLaneY)
        XCTAssertEqual(model.selection, .zoom("z1"), "a click on the zoom selects it")
        XCTAssertEqual(model.tool, .zoom, "and opens it in its tool")
        XCTAssertEqual(model.project.zooms.count, 1, "a click on a zoom never adds another")

        model.deleteSelection()
        XCTAssertEqual(service.sentOps.last as NSDictionary?, ["op": "unzoom", "id": "z1"] as NSDictionary)
        XCTAssertTrue(model.project.zooms.isEmpty, "Delete removes the selected zoom")
        XCTAssertEqual(model.selection, .none)
        model.undo()
        XCTAssertEqual(service.count("edit.undo"), 1, "the service undoes it")
        XCTAssertEqual(model.project.zooms.map(\.id), ["z1"], "undo brings it back")
    }

    /// The Clips window chooses in its own list, so a page takes out what it shows and not what this editor has selected.
    func testAPageTakesOutWhatItShowsWhenNothingIsSelected() {
        let model = model(zooms: [EditProject.Zoom(id: "z1", startUs: 6_000_000, endUs: 8_000_000, scale: 1.5)])
        XCTAssertEqual(model.selection, .none)
        let clip = model.project.clips[0].id
        model.delete(.clip(clip))
        XCTAssertEqual(service.sentOps.last as NSDictionary?, ["op": "deleteClip", "clip": clip] as NSDictionary)
        model.selection = .zoom("z1")
        model.delete(.clip(clip))
        XCTAssertEqual(model.selection, .zoom("z1"), "what is selected stays when another thing goes")
    }

    /// What the service does with the two drags of the timeline.
    private static func dragged(_ project: EditProject, _ op: [String: Any]) throws -> EditProject {
        var next = project
        switch op["op"] as? String {
        case "retime":
            guard let index = next.zooms.firstIndex(where: { $0.id == op["id"] as? String }) else { throw FakeServiceLink.Refusal() }
            if op["from"] != nil { next.zooms[index].startUs = FakeRules.us(op["from"]) }
            if op["to"] != nil { next.zooms[index].endUs = FakeRules.us(op["to"]) }
        case "trim":
            guard let index = next.clips.firstIndex(where: { $0.id == op["clip"] as? String }) else { throw FakeServiceLink.Refusal() }
            if op["from"] != nil { next.clips[index].fromUs = FakeRules.us(op["from"]) }
            if op["to"] != nil { next.clips[index].toUs = FakeRules.us(op["to"]) }
        default:
            return try FakeRules.basic(project, op)
        }
        return next
    }

    /// A block that moves under the hand once measured the hand in its own points, and came only half of the way.
    func testABlockAndItsEndGoAsFarAsTheHand() throws {
        let model = model(zooms: [EditProject.Zoom(id: "z1", startUs: 2_000_000, endUs: 4_000_000)], rules: Self.dragged)
        let width: CGFloat = 1000, window = host(model, width: width), scale = scale(model, width: width)
        drag(window, fromX: scale.x(3_000_000), toX: scale.x(6_000_000), y: zoomLaneY)
        XCTAssertEqual(Double(try XCTUnwrap(model.project.zooms.first).startUs), 5_000_000, accuracy: 150_000)
        XCTAssertEqual(Double(try XCTUnwrap(model.project.zooms.first).endUs), 7_000_000, accuracy: 150_000)
        drag(window, fromX: scale.x(7_000_000) - 3, toX: scale.x(9_000_000) - 3, y: zoomLaneY)
        XCTAssertEqual(Double(try XCTUnwrap(model.project.zooms.first).startUs), 5_000_000, accuracy: 150_000, "the other end stays")
        XCTAssertEqual(Double(try XCTUnwrap(model.project.zooms.first).endUs), 9_000_000, accuracy: 150_000)
    }

    func testTheEndOfAPieceGoesAsFarAsTheHand() throws {
        let model = model(clips: [EditProject.Clip(id: "a", fromUs: 0, toUs: 9_000_000)], rules: Self.dragged)
        let width: CGFloat = 1000, window = host(model, width: width), scale = scale(model, width: width)
        drag(window, fromX: scale.x(9_000_000) - 6, toX: scale.x(6_000_000) - 6, y: clipLaneY(model))
        XCTAssertEqual(Double(try XCTUnwrap(model.project.clips.first).toUs), 6_000_000, accuracy: 150_000)
        XCTAssertNil(model.heldPointsPerSecond, "the timeline fits itself again after the release")
        XCTAssertGreaterThan(self.scale(model, width: width).pointsPerSecond, scale.pointsPerSecond)
    }

    func testAClickBesideAZoomAddsOneThereInsteadOfSelectingIt() {
        let zoom = EditProject.Zoom(id: "z1", startUs: 6_000_000, endUs: 8_000_000, scale: 1.5)
        let model = model(zooms: [zoom])
        let width: CGFloat = 1000
        let window = host(model, width: width)
        let scale = scale(model, width: width)
        // Where the zoom's hit area sat before the fix: at the lane's start, not where the zoom is drawn.
        click(window, x: scale.x(500_000), y: zoomLaneY)
        XCTAssertNotEqual(model.selection, .zoom("z1"))
        XCTAssertEqual(model.project.zooms.count, 2)
    }

    /// [ and ] with an item selected send `retime` to the playhead, and only while the playhead is inside the item;
    /// arrow-key moves of one item are one gesture whose op is the whole move so far.
    func testTrimAndMoveOfASelectedItemSendRetimeOps() {
        let model = model(zooms: [EditProject.Zoom(id: "z1", startUs: 1_000_000, endUs: 4_000_000)], rules: { project, _ in project })
        model.selection = .zoom("z1")
        model.seek(2_000_000)
        model.trimToPlayhead(.start)
        XCTAssertEqual(service.sentOps.last as NSDictionary?, ["op": "retime", "id": "z1", "from": 2] as NSDictionary)
        model.seek(6_000_000)
        model.trimToPlayhead(.end)
        XCTAssertEqual(service.count("edit.apply"), 1, "a playhead outside the selection sends nothing")
        XCTAssertEqual(model.notice, "Put the playhead inside the selection to trim it there.")

        model.moveSelectionInTime(byUs: 100_000)
        model.moveSelectionInTime(byUs: 100_000)
        XCTAssertEqual(service.count("gesture.begin"), 1, "two key presses are one move")
        model.finishGesture()
        XCTAssertEqual(service.sentOps.last as NSDictionary?, ["op": "retime", "id": "z1", "by": 0.2] as NSDictionary)
    }

    /// [ and ] with no item selected cut the clip under the playhead from its start (or to its end) as a `cut` op in
    /// source seconds, and the playhead lands on the frame it showed; at a clip's edge nothing is sent.
    func testTrimToThePlayheadOfAClipSendsACutOfItsSourceAndKeepsTheFrame() {
        let clips = [EditProject.Clip(id: "a", fromUs: 0, toUs: 2_000_000), EditProject.Clip(id: "b", fromUs: 4_000_000, toUs: 8_000_000, speed: 2)]
        let model = model(clips: clips, rules: { project, _ in
            // The service's answer: b starts where the playhead was, 6 s of the source.
            var next = project
            next.clips[1].fromUs = 6_000_000
            return next
        })
        model.seek(3_000_000)
        model.trimToPlayhead(.start)
        XCTAssertEqual(service.sentOps.last as NSDictionary?, ["op": "cut", "from": 4, "to": 6] as NSDictionary)
        XCTAssertEqual(model.clock.outUs, 2_000_000, "the frame under the playhead now plays where the clip starts")
        XCTAssertEqual(TimelineMap.sourceTime(atOutput: model.clock.outUs, in: model.project), 6_000_000)

        model.seek(2_000_000)
        model.trimToPlayhead(.start)
        XCTAssertEqual(service.count("edit.apply"), 1, "a clip's edge trims nothing")
    }

    func testAClickOnTheSecondClipSelectsThatClip() {
        let model = model(clips: [EditProject.Clip(id: "a", fromUs: 0, toUs: 4_000_000), EditProject.Clip(id: "b", fromUs: 4_000_000, toUs: 10_000_000)])
        let width: CGFloat = 1000
        let window = host(model, width: width)
        let scale = scale(model, width: width)
        click(window, x: scale.x(1_000_000), y: clipLaneY(model))
        XCTAssertEqual(model.selection, .clip("a"))
        click(window, x: scale.x(8_000_000), y: clipLaneY(model))
        XCTAssertEqual(model.selection, .clip("b"))
    }

    func testAClickOnAnAddedLaneAddsItsKindThereAndOnThatLane() throws {
        let model = model()
        model.addLane(kinds: [.hide, .spotlight])
        XCTAssertEqual(service.sentOps.last as NSDictionary?, ["op": "addLane", "kinds": ["hide", "spotlight"]] as NSDictionary)
        let lane = try XCTUnwrap(model.effectLanes.dropFirst().first).lane
        XCTAssertEqual(lane.kinds, [.hide, .spotlight])
        let width: CGFloat = 1000
        let window = host(model, width: width)
        let scale = scale(model, width: width)
        // Two kinds: a click asks which with a menu, so pick through the model the way the menu does.
        model.addEffect(.hide, fromOut: 2_000_000, toOut: nil, lane: lane.id)
        XCTAssertEqual(model.project.redactions?.first?.lane, lane.id)
        XCTAssertEqual(model.effectLanes[1].items.map(\.kind), [.hide])
        pump(0.2)
        // A click on the hidden part, where its lane draws it, selects it; twice, as the segment turns live under the
        // pointer after the first.
        for _ in 0..<2 {
            model.selection = .none
            click(window, x: scale.x(3_000_000), y: laneY(1, in: model))
            XCTAssertEqual(model.selection, .redaction(model.project.redactions?.first?.id ?? ""))
        }
        XCTAssertEqual(model.tab, .hide)
        model.undo()
        XCTAssertNil(model.project.redactions, "one undo takes the add back, lane and all")
    }

    func testADragOnTheFramesLaneSelectsTheRangeUnderThePointerAndItsActionsEditThere() {
        // The service's answer to the speed op: 2 s to 5 s of the source plays twice as fast (range.ts has the rule).
        let sped = [EditProject.Clip(id: "a", fromUs: 0, toUs: 2_000_000), EditProject.Clip(id: "b", fromUs: 2_000_000, toUs: 5_000_000, speed: 2),
                    EditProject.Clip(id: "c", fromUs: 5_000_000, toUs: 10_000_000)]
        let model = model(rules: { project, op in
            guard op["op"] as? String == "range" else { return try FakeRules.basic(project, op) }
            var next = project
            next.clips = sped
            return next
        })
        let width: CGFloat = 1000
        let window = host(model, width: width)
        let scale = scale(model, width: width)
        drag(window, fromX: scale.x(2_000_000), toX: scale.x(5_000_000), y: clipLaneY(model))
        let range = try? XCTUnwrap(model.timelineRange)
        XCTAssertEqual(Double(range?.fromUs ?? 0), 2_000_000, accuracy: 20_000)
        XCTAssertEqual(Double(range?.toUs ?? 0), 5_000_000, accuracy: 20_000)
        XCTAssertEqual(model.selection, .none, "a drag selects a range, not the clip it started on")

        let exact = TimelineRange(fromUs: 2_000_000, toUs: 5_000_000)
        model.applyRange(.speed, exact, speed: 2)
        XCTAssertNil(model.timelineRange, "an action clears the range")
        XCTAssertEqual(service.sentOps.last as NSDictionary?, ["op": "range", "action": "speed", "from": 2, "to": 5, "factor": 2] as NSDictionary)
        XCTAssertEqual(model.project.outputDurationUs, 8_500_000)
        // The zoom over what now plays from 2 s to 3.5 s covers the whole sped-up source part, 2 s to 5 s.
        model.applyRange(.zoom, TimelineRange(fromUs: 2_000_000, toUs: 3_500_000))
        XCTAssertEqual(service.sentOps.last?["from"] as? Double, 2)
        XCTAssertEqual(service.sentOps.last?["to"] as? Double, 5)
        XCTAssertEqual(model.project.zooms.map { [$0.startUs, $0.endUs] }, [[2_000_000, 5_000_000]])
        // A cut goes as the range op in output times, as the CLI's `range` takes them.
        model.applyRange(.cut, TimelineRange(fromUs: 0, toUs: 1_000_000))
        XCTAssertEqual(service.sentOps.last as NSDictionary?, ["op": "range", "action": "cut", "from": 0, "to": 1] as NSDictionary)
    }

    func testTheRangePopoverListsEveryActionWithTheRangesTimes() throws {
        let view = RangeActionsView(model: model(), range: TimelineRange(fromUs: 1_500_000, toUs: 4_000_000))
            .background(Color(white: 0.15)).environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: view)
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.cgImage)
        let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
        try png?.write(to: FileManager.default.temporaryDirectory.appendingPathComponent("recorder-range-popover.png"))
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: image, with: request)
        let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " | ")
        // OCR reads a small "s" as "S" at this size, so the words compare without case.
        for word in ["0:01.5", "0:04.0", "2.5 s", "Cut", "Speed", "Zoom", "Hide a part", "Spotlight", "Text", "Add a marker", "Comment", "Export this part"] {
            XCTAssertTrue(text.lowercased().contains(word.lowercased()), "\(word) missing from: \(text)")
        }
    }

    /// Add Marker sends the `range` op's marker action to the recorder service, the marker it adds shows in the marks
    /// lane, and one ⌘Z takes it back; without the service the same op goes through `tools recorder apply`. The
    /// edit.json TypeScript writes with markers decodes here and a save from the window keeps them.
    func testAddMarkerSendsTheRangeOpAndItsMarkerIsOneUndoStepInTheMarksLane() throws {
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: SharedEditorFixture.url("edit-markers.json"))) as? [String: Any])
        let written = try JSONSerialization.data(withJSONObject: try XCTUnwrap(fixture["edit"]))
        let fromTypeScript = try EditProject.decode(written, at: folder.appendingPathComponent("edit.json"))
        XCTAssertEqual(fromTypeScript.markers?.map(\.label), ["Login", "Marker 1"])
        XCTAssertEqual(fromTypeScript.markers?.map(\.atUs), [1_500_000, 2_000_000])
        XCTAssertEqual(try EditProject.decode(fromTypeScript.encoded(), at: folder.appendingPathComponent("edit.json")).markers, fromTypeScript.markers)

        // What the service answers for that op: the edit with the marker.
        let model = model(rules: { project, _ in
            var next = project
            next.markers = [EditProject.Marker(id: "m0000aaaa", atUs: 1_500_000, label: "Login")]
            return next
        })
        XCTAssertEqual(model.nextMarkerName, "Marker 1")
        model.addMarker(TimelineRange(fromUs: 1_500_000, toUs: 4_000_000), label: "  Login ")
        XCTAssertEqual(service.sentOps.last as NSDictionary?, ["op": "range", "from": 1.5, "to": 4, "action": "marker", "text": "Login"] as NSDictionary)
        XCTAssertEqual(model.markers.map(\.label), ["Login"])
        XCTAssertEqual(model.nextMarkerName, "Marker 2")
        XCTAssertEqual(model.undoName, "Add Marker")
        XCTAssertTrue(TimelineLayout(model: model).marks, "the marks lane shows for an edit marker")

        let lane = try EditorShots.write(TimelineView(model: model, viewportWidth: 800).frame(width: 800, height: 260, alignment: .topLeading),
                                         name: "timeline-edit-marker", width: 800)
        XCTAssertTrue(try EditorShots.text(lane).contains("Login"))
        let popover = try EditorShots.write(RangeActionsView(model: model, range: TimelineRange(fromUs: 5_000_000, toUs: 7_000_000)),
                                            name: "range-popover-add-marker", width: 300)
        XCTAssertTrue(try EditorShots.text(popover).contains("Add a marker"))

        model.undo()
        XCTAssertNil(model.project.markers, "one undo takes the marker back")
    }

    /// The stale save of the review (2026-11-05, finding 3): the window and another writer both load revision 1, the
    /// other writer saves a text as revision 2, and before the window's watcher sees it the window changes the volume.
    /// The window wrote its whole old copy as revision 2 and the text was gone. Now it never writes the file: the change
    /// goes as an op that the writer (here `tools recorder apply`, as the CLI does it) applies to the file as it is on
    /// disk, so both changes stay, the revision moves past the other writer's, and the window draws the text it missed.
    func testAWindowChangeAfterAnOutsideSaveItHasNotSeenKeepsBothChanges() throws {
        let url = folder.appendingPathComponent("edit.json")
        var project = EditProject.whole(video: folder.appendingPathComponent("none.mp4").path, durationUs: 10_000_000,
                                        width: 1920, height: 1080, cursor: nil, recording: nil)
        project.revision = 1
        try project.encoded().write(to: url, options: .atomic)
        let store = ProjectStore(url: url)
        let model = EditorModel(project: project, store: store, link: { nil })

        // The other writer: the text, saved as revision 2 while the window still shows revision 1.
        var outside = project
        outside.texts = [EditProject.TextNote(id: "t1", startUs: 1_000_000, endUs: 3_000_000, text: "From the service")]
        outside.revision = 2
        outside.updatedBy = "agent"
        try outside.encoded().write(to: url, options: .atomic)

        var writes = 0
        model.runTools = { argv, _, done in
            // `tools recorder apply`: the ops on the edit as the disk holds it, one revision on.
            guard argv.prefix(2) == ["recorder", "apply"],
                  let ops = try? JSONSerialization.jsonObject(with: Data(argv[3].utf8)) as? [[String: Any]],
                  var disk = try? EditProject.decode(Data(contentsOf: url), at: url) else { return done(1, "", "unexpected call\n") }
            for op in ops where op["op"] as? String == "volume" { disk.audio.volume = op["volume"] as? Double ?? disk.audio.volume }
            disk.revision += 1
            disk.updatedBy = "editor"
            try? disk.encoded().write(to: url, options: .atomic)
            writes += 1
            done(0, "{}", "")
        }
        model.setAudio { $0.volume = 0.3 }
        model.finishGesture()

        XCTAssertEqual(writes, 1, "the change went as an op, written by the CLI")
        let saved = try EditProject.decode(Data(contentsOf: url), at: url)
        XCTAssertEqual(saved.texts?.map(\.text), ["From the service"], "the other writer's text is still on disk")
        XCTAssertEqual(saved.audio.volume, 0.3, "and so is the window's volume")
        XCTAssertEqual(saved.revision, 3, "a revision past the other writer's, never a second revision 2")
        XCTAssertEqual(model.project.texts?.map(\.text), ["From the service"], "the window draws the text it had missed")
        XCTAssertEqual(model.project.audio.volume, 0.3)
    }

    /// Without the service the window sends the same op through `tools recorder apply` and reads the file it wrote.
    func testWithoutTheServiceAnOpGoesThroughToolsRecorderApply() throws {
        var project = EditProject.whole(video: folder.appendingPathComponent("none.mp4").path, durationUs: 10_000_000,
                                        width: 1920, height: 1080, cursor: nil, recording: nil)
        project.revision = 3
        let model = EditorModel(project: project, store: ProjectStore(url: folder.appendingPathComponent("edit.json")), link: { nil })
        var sent: [[String]] = []
        model.runTools = { argv, _, done in
            sent.append(argv)
            // What tools recorder apply and undo write: the edit with the marker, or without it, one revision on.
            var next = model.project
            next.markers = argv[1] == "apply" ? [EditProject.Marker(id: "m0000aaaa", atUs: 1_500_000, label: "Login")] : nil
            next.revision += 1
            try? next.encoded().write(to: model.store.url, options: .atomic)
            done(0, "{}", "")
        }
        model.addMarker(TimelineRange(fromUs: 1_500_000, toUs: 4_000_000), label: "Login")
        let apply = try XCTUnwrap(sent.first)
        XCTAssertEqual(Array(apply.prefix(3)), ["recorder", "apply", project.source.video])
        let op = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(apply[3].utf8)) as? NSDictionary)
        XCTAssertEqual(op, ["op": "range", "from": 1.5, "to": 4, "action": "marker", "text": "Login"] as NSDictionary)
        XCTAssertEqual(model.markers.map(\.label), ["Login"])
        XCTAssertEqual(model.undoName, "Add Marker")
        model.undo()
        XCTAssertEqual(sent.last, ["recorder", "undo", model.store.url.path])
        XCTAssertNil(model.project.markers, "the CLI's undo file takes it back")
        XCTAssertFalse(model.canRedo, "redo needs the service")
    }

    /// A display switch is one undo step: ⌘Z takes it back through the recorder's display undo (the REPL's
    /// undoDisplaySwitch() on the service, else `tools recorder proxy --undo-switch`), which the CLI and the REPL use
    /// too, ⇧⌘Z makes it again, and the edit's own steps keep their order.
    func testADisplaySwitchIsOneUndoStepThatMakesTheMovieAgainWithThePlanBeforeIt() throws {
        let recording = folder.appendingPathComponent("meeting-undo")
        try FileManager.default.createDirectory(at: recording, withIntermediateDirectories: true)
        let before = #"{"policy":"most-change","ranges":[{"displayId":1,"fromUs":0,"toUs":4000000},{"displayId":4,"fromUs":4000000,"toUs":10000000}],"version":1,"windowSec":10}"#
        let after = #"{"policy":"most-change","ranges":[{"displayId":1,"fromUs":0,"toUs":2500000},{"displayId":2,"fromUs":2500000,"toUs":6000000},{"displayId":4,"fromUs":6000000,"toUs":10000000}],"version":1,"windowSec":10}"#
        let planFile = recording.appendingPathComponent("proxy.json")
        try Data(before.utf8).write(to: planFile)
        try Data(#"{"displays":[{"id":1,"name":"Built-in"},{"id":2,"name":"Side"},{"id":4,"name":"Studio"}]}"#.utf8)
            .write(to: recording.appendingPathComponent("recording.json"))
        let project = EditProject.whole(video: recording.appendingPathComponent("proxy.mp4").path, durationUs: 10_000_000,
                                        width: 1920, height: 1080, cursor: nil, recording: nil)
        // The cut the service makes after the switch: 8 s to 9 s of the source goes.
        let service = FakeServiceLink(project: project, rules: { project, _ in
            var next = project
            next.clips = [EditProject.Clip(id: "a", fromUs: 0, toUs: 8_000_000), EditProject.Clip(id: "b", fromUs: 9_000_000, toUs: 10_000_000)]
            return next
        })
        let model = EditorModel.on(service, store: ProjectStore(url: recording.appendingPathComponent("edit.json")))
        let first = try XCTUnwrap(model.displayPlan)
        // The CLI, as the editor calls it: a switch and a redo write the plan after it, an undo the plan before it.
        var calls: [[String]] = []
        var fails = false
        model.runTools = { argv, _, done in
            calls.append(argv)
            if fails { return done(1, "", "ffmpeg failed\n") }
            try? Data((argv.contains("--undo-switch") ? before : after).utf8).write(to: planFile)
            done(0, "{}", "")
        }

        model.switchDisplay(fromUs: 2_500_000, toUs: 6_000_000, displayId: 2)
        XCTAssertEqual(calls.last, ["recorder", "proxy", recording.path, "--keep-plan", "--switch", "2.500-6.000=2"])
        XCTAssertEqual(model.displayPlan?.ranges.map(\.displayId), [1, 2, 4])
        XCTAssertEqual(model.undoName, "Display Switch")
        model.applyRange(.cut, TimelineRange(fromUs: 8_000_000, toUs: 9_000_000))
        XCTAssertEqual(model.project.outputDurationUs, 9_000_000)

        model.undo()
        XCTAssertEqual(model.project.outputDurationUs, 10_000_000, "the cut made after the switch goes back first")
        XCTAssertEqual(calls.count, 1, "an edit's undo needs no movie")
        model.undo()
        XCTAssertEqual(calls.last, ["recorder", "proxy", recording.path, "--undo-switch"])
        XCTAssertEqual(model.displayPlan, first, "the plan from before the switch is back")
        XCTAssertEqual(model.redoName, "Display Switch")

        model.redo()
        XCTAssertEqual(calls.last, ["recorder", "proxy", recording.path, "--redo-switch"])
        XCTAssertEqual(model.displayPlan?.ranges.map(\.displayId), [1, 2, 4])
        XCTAssertEqual(model.undoName, "Display Switch")

        fails = true
        model.undo()
        XCTAssertEqual(model.displayPlan?.ranges.map(\.displayId), [1, 2, 4], "a failed remake leaves the movie as it was")
        XCTAssertEqual(model.undoName, "Display Switch", "and keeps the step to try again")
        XCTAssertTrue(model.noticeIsError)

        // With a service that has the REPL's display undo, ⌘Z is that method, on the recording's folder.
        fails = false
        service.serviceMethods += ["movie.undoDisplaySwitch", "movie.redoDisplaySwitch"]
        service.movieAnswer = { name, _ in
            try? Data((name == "undoDisplaySwitch" ? before : after).utf8).write(to: planFile)
            return ["path": recording.appendingPathComponent("proxy.mp4").path]
        }
        let toolsCalls = calls.count
        model.undo()
        let undone = service.calls.filter { $0.method == "movie.undoDisplaySwitch" }
        XCTAssertEqual(undone.count, 1)
        XCTAssertEqual(undone.first?.params["recording"] as? String, recording.path)
        XCTAssertEqual(calls.count, toolsCalls, "no tools process while the service answers")
        XCTAssertEqual(model.displayPlan, first)
    }

    /// A frames recording whose display switch the fake CLI makes at once, while its undo and redo (`--undo-switch`,
    /// `--redo-switch`) wait in `held` until the test answers them, as a proxy rebuild of many seconds does. Zoom ops go
    /// to the fake service.
    private func displayModel() throws -> (model: EditorModel, held: () -> [() -> Void]) {
        let recording = folder.appendingPathComponent("meeting-held-\(UUID().uuidString.prefix(6))")
        try FileManager.default.createDirectory(at: recording, withIntermediateDirectories: true)
        let planFile = recording.appendingPathComponent("proxy.json")
        let before = #"{"policy":"most-change","ranges":[{"displayId":1,"fromUs":0,"toUs":10000000}],"version":1,"windowSec":10}"#
        let after = #"{"policy":"most-change","ranges":[{"displayId":1,"fromUs":0,"toUs":2000000},{"displayId":2,"fromUs":2000000,"toUs":10000000}],"version":1,"windowSec":10}"#
        try Data(before.utf8).write(to: planFile)
        try Data(#"{"displays":[{"id":1,"name":"Built-in"},{"id":2,"name":"Side"}]}"#.utf8).write(to: recording.appendingPathComponent("recording.json"))
        let project = EditProject.whole(video: recording.appendingPathComponent("proxy.mp4").path, durationUs: 10_000_000,
                                        width: 1920, height: 1080, cursor: nil, recording: nil)
        service = FakeServiceLink(project: project, rules: FakeRules.basic)
        let model = EditorModel.on(service, store: ProjectStore(url: recording.appendingPathComponent("edit.json")))
        var held: [() -> Void] = []
        model.runTools = { argv, _, done in
            let plan = argv.contains("--undo-switch") ? before : after
            let answer = {
                try? Data(plan.utf8).write(to: planFile)
                done(0, "{}", "")
            }
            if argv.contains("--undo-switch") || argv.contains("--redo-switch") { held.append(answer) } else { answer() }
        }
        return (model, { defer { held.removeAll() }; return held })
    }

    // Regression test: 2026-11-05 review of the editor gaps, R1.1. An edit made while a display undo rebuilds the
    // movie lost its own undo step when the rebuild answered.
    func testAnEditDuringADisplayUndoStaysTheStepThatUndoesNext() throws {
        let (model, held) = try displayModel()
        model.switchDisplay(fromUs: 2_000_000, toUs: 10_000_000, displayId: 2)
        XCTAssertEqual(model.undoName, "Display Switch")
        model.undo()
        model.addZoom(atOutput: 4_000_000)
        for answer in held() { answer() }
        XCTAssertEqual(model.undoName, "Add Zoom", "the zoom made during the rebuild is still the next undo")
        XCTAssertNil(model.redoName, "the new edit leaves nothing to redo")
    }

    // Regression test: 2026-11-05 review of the editor gaps, R1.1. An edit made while a display redo rebuilds the
    // movie emptied the redo list, and the rebuild's answer then popped the empty list: the editor crashed.
    func testAnEditDuringTheRedoOfADisplaySwitchKeepsBothSteps() throws {
        let (model, held) = try displayModel()
        model.switchDisplay(fromUs: 2_000_000, toUs: 10_000_000, displayId: 2)
        model.undo()
        for answer in held() { answer() }
        XCTAssertEqual(model.redoName, "Display Switch")
        model.redo()
        model.addZoom(atOutput: 4_000_000)
        for answer in held() { answer() }
        XCTAssertEqual(model.undoName, "Add Zoom")
        model.undo()
        XCTAssertEqual(model.undoName, "Display Switch", "under the zoom, the redone switch")
    }

    /// A model on the fake service whose movie has a camera bubble: a drag of the bubble is one continuous change,
    /// and its undo step goes on the list when the drag ends, before the service answers.
    private func cameraModel() -> EditorModel {
        var project = EditProject.whole(video: folder.appendingPathComponent("none.mp4").path, durationUs: 10_000_000,
                                        width: 1920, height: 1080, cursor: nil, recording: nil)
        project.camera = EditProject.Camera(file: "camera.mov")
        let own = folder.appendingPathComponent(UUID().uuidString)
        try? FileManager.default.createDirectory(at: own, withIntermediateDirectories: true)
        service = FakeServiceLink(project: project, rules: FakeRules.basic)
        return EditorModel.on(service, store: ProjectStore(url: own.appendingPathComponent("edit.json")))
    }

    // The plan's A7 (2026-11-04): a comment from a board names its annotation. The sheet sends the board's link and the
    // annotation's number; the recorder writes the annotation's link (board-comments.ts commentLink), which the comment opens.
    func testTheCommentSheetSendsTheBoardLinkAndTheAnnotationNumberAndAnAnnotationLinkOpensAsOne() throws {
        let model = cameraModel()
        service.serviceMethods.append("movie.comment")
        let board = "https://app.example.test/w/team/boards/demo?card=4"
        model.addComment(fromOut: 2_000_000, toOut: nil, text: "the cursor jumps", link: board, annotation: 12)
        let sent = try XCTUnwrap(service.calls.first { $0.method == "movie.comment" }?.params)
        XCTAssertEqual(sent["text"] as? String, "the cursor jumps")
        XCTAssertEqual(sent["link"] as? String, board)
        XCTAssertEqual((sent["annotation"] as? NSNumber)?.intValue, 12)
        model.addComment(fromOut: 3_000_000, toOut: nil, text: "no link", link: " ", annotation: nil)
        let plain = try XCTUnwrap(service.calls.last { $0.method == "movie.comment" }?.params)
        XCTAssertNil(plain["link"], "an empty link field sends no link")
        XCTAssertNil(plain["annotation"])

        XCTAssertEqual(try EditorModel.annotationNumber(""), nil)
        XCTAssertEqual(try EditorModel.annotationNumber(" #12 "), 12)
        XCTAssertEqual(try EditorModel.annotationNumber("7"), 7)
        XCTAssertThrowsError(try EditorModel.annotationNumber("twelve"))
        XCTAssertThrowsError(try EditorModel.annotationNumber("0"))

        func comment(_ link: String?) -> ReviewComment {
            ReviewComment(id: "c1", atUs: 0, text: "x", link: link, at: "2026-11-05T07:00:00Z")
        }
        XCTAssertEqual(comment("\(board)#annotation-12").linkTitle, "Open the Annotation")
        XCTAssertEqual(comment("https://github.example.test/acme/demo/pull/9").linkTitle, "Open Its Page")
    }

    // The lead's list of 2026-11-05 07:55, item 1: window.close closes the editor its path names, and refuses while a
    // drag is not saved yet, since closing would drop the drag.
    func testAnEditorWithADragNotSavedYetRefusesToCloseAndItsPathIsItsFolderEditOrMovie() {
        let model = cameraModel()
        XCTAssertNil(EditorWindows.closeRefusal(of: model))
        model.changeCamera(.init(size: 0.3))
        XCTAssertTrue(EditorWindows.closeRefusal(of: model)?.contains("drag") == true, "an open drag refuses the close")
        model.finishGesture()
        XCTAssertNil(EditorWindows.closeRefusal(of: model), "the drag is saved: the window may close")

        let folder = model.store.url.deletingLastPathComponent().path
        XCTAssertTrue(EditorWindows.names(model, folder))
        XCTAssertTrue(EditorWindows.names(model, folder + "/"))
        XCTAssertTrue(EditorWindows.names(model, model.store.url.path))
        XCTAssertTrue(EditorWindows.names(model, model.project.source.video))
        XCTAssertFalse(EditorWindows.names(model, folder + "-other"))
    }

    // Regression test: deep test 2026-11-06 RE13 — VoiceOver read a circle as "Arrow or Box, Circle", a zoom as
    // "Zoom, Zoom 160%" and a spotlight as "Spotlight, Spotlight".
    func testATimelineItemIsReadOnceByItsName() {
        XCTAssertEqual(laneItemName(kindTitle: "Arrow or Box", label: "Circle"), "Circle")
        XCTAssertEqual(laneItemName(kindTitle: "Zoom", label: "Zoom 160%"), "Zoom 160%")
        XCTAssertEqual(laneItemName(kindTitle: "Spotlight", label: "Spotlight"), "Spotlight")
        XCTAssertEqual(laneItemName(kindTitle: "Text", label: "Title"), "Text, Title")
    }

    // Regression test: deep test 2026-11-06 RE7 — a text added at the playhead faded in from there, so the paused frame
    // at the playhead showed none of it.
    func testATextAddedAtThePlayheadShowsFullyAtThePlayhead() throws {
        let model = model()
        model.seek(2_000_000)
        model.addText()
        let note = try XCTUnwrap(model.project.texts?.first)
        XCTAssertEqual(ZoomState.texts(atSourceUs: 2_000_000, project: model.project).first?.opacity, 1)
        XCTAssertEqual(note.endUs - note.startUs, 3_000_000, "it keeps its 3 s")
        // Regression test: the first word typed after it went to the keys of the window, and "A" drew an arrow.
        XCTAssertEqual(model.textToType, note.id, "its field takes the keys")
    }

    // Regression test: a second text at the same time was drawn over the first one, and nobody could read either.
    func testASecondTextStandsUnderTheFirst() {
        var project = EditProject.whole(video: "/none.mp4", durationUs: 20_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        XCTAssertNil(EditorModel.freeTextY(in: project, during: (0, 3_000_000)), "the usual place is free")
        project.texts = [EditProject.TextNote(id: "a", startUs: 0, endUs: 4_000_000, text: "Title")]
        XCTAssertEqual(EditorModel.freeTextY(in: project, during: (0, 3_000_000)) ?? 0, 0.212, accuracy: 0.002)
        XCTAssertNil(EditorModel.freeTextY(in: project, during: (4_000_000, 7_000_000)), "the first one is gone then")
        project.texts?[0].y = 0.5
        XCTAssertNil(EditorModel.freeTextY(in: project, during: (0, 3_000_000)), "it stands somewhere else")
    }

    // Regression test: deep test 2026-11-06 RE2 and RE3 — ⌥← stepped the playhead instead of moving the selection, B
    // and C did nothing, and with Single-Key Shortcuts off S still split the clip: the key monitor kept its own copy
    // of the menu's keys.
    func testEachKeyRunsItsMenuCommandAndSingleKeyShortcutsOffLetsLettersThrough() {
        let left = String(UnicodeScalar(NSLeftArrowFunctionKey)!)
        let right = String(UnicodeScalar(NSRightArrowFunctionKey)!)
        let up = String(UnicodeScalar(NSUpArrowFunctionKey)!)
        func title(_ key: String, _ modifiers: NSEvent.ModifierFlags = [], singleKeys: Bool = true) -> String? {
            EditorKeys.command(key: key, modifiers: modifiers, singleKeys: singleKeys)?.title
        }

        XCTAssertEqual(title(left, .option), "Move Selection Earlier")
        XCTAssertEqual(title(right, [.option, .shift]), "Move Selection a Second Later")
        XCTAssertEqual(title(left, [.option, .numericPad, .function]), "Move Selection Earlier", "an arrow key carries these flags")
        XCTAssertEqual(title(left), "Back One Frame (Mark: Nudge Left)")
        XCTAssertEqual(title(up), "Nudge Mark Up")
        XCTAssertEqual(title("b"), "Add Box at Playhead")
        XCTAssertEqual(title("c"), "Add Circle at Playhead")
        XCTAssertEqual(title("\u{7f}"), "Delete Selection", "the ⌫ key types DEL")
        XCTAssertEqual(title(String(UnicodeScalar(NSDeleteFunctionKey)!)), "Delete Selection", "and ⌦ deletes too")
        XCTAssertEqual(title("\u{7f}", .shift), "Delete In to Out")
        XCTAssertEqual(title("Z", [.command, .shift]), "Redo")
        XCTAssertNil(title("q", .command), "a key the editor has no command for goes on to the menu")

        XCTAssertNil(title("s", singleKeys: false), "Single-Key Shortcuts off: S is not Split")
        XCTAssertNil(title(" ", singleKeys: false))
        XCTAssertEqual(title(left, .shift, singleKeys: false), "Back One Second (Mark: Nudge More)", "⇧← stays")
        XCTAssertEqual(title("z", .command, singleKeys: false), "Undo")
    }

    // Regression test: deep test 2026-11-06 RE4 — in a reopened window ⌘Z did nothing, though the service still held
    // the steps of the edit.
    func testUndoInAReopenedWindowUndoesTheStepsTheServiceKeptAndRedoBringsThemBack() {
        let first = model()
        first.addZoom(atOutput: 2_000_000)
        XCTAssertEqual(service.project.zooms.count, 1)
        first.close()

        let reopened = EditorModel.on(service, store: ProjectStore(url: first.store.url))
        XCTAssertTrue(reopened.canUndo, "the service's step is this window's to undo")
        reopened.undo()
        XCTAssertEqual(service.count("edit.undo"), 1, "the undo reaches the service")
        XCTAssertTrue(reopened.project.zooms.isEmpty)
        XCTAssertFalse(reopened.canUndo, "the service held one step")
        reopened.undo()
        XCTAssertEqual(service.count("edit.undo"), 1, "with no step left nothing is sent")
        reopened.redo()
        XCTAssertEqual(reopened.project.zooms.count, 1, "redo brings it back")
    }

    // Regression test: deep test 2026-11-06 RE11 — at the window's minimum height the rail's ten tabs asked for 442 pt,
    // more than the row above the timeline had: the selected tab was cut off above, and the timeline below.
    func testTheTabRailFitsARowShorterThanItsTabs() {
        let rail = NSHostingController(rootView: IconRail(model: model()))
        let size = rail.sizeThatFits(in: CGSize(width: 54, height: 200))
        XCTAssertLessThanOrEqual(size.height, 200, "the rail scrolls instead of asking for every tab's height")
    }

    // Regression test: deep test 2026-11-06 RE10 (live re-check) — an agent's undo saves the file at once, and the
    // window's file watcher took that version before the notification's refetch answered: the banner said "agent" and
    // "⌘Z puts it back", and ⇧⌘Z could not make the step again.
    func testAnOutsideUndoThatTheFileWatcherSeesFirstStaysAnUndo() throws {
        let window = model()
        let path = window.store.url.path
        try service.outside("edit.apply", ops: [["op": "zoom", "from": 2.0, "to": 4.0]], path: path)
        XCTAssertEqual(window.project.zooms.count, 1, "the agent's zoom is on the timeline")

        service.holdAnswers = true
        try service.outside("edit.undo", path: path, action: "undo")
        window.fileChanged(service.project)
        service.deliver()

        XCTAssertTrue(window.project.zooms.isEmpty, "the undo took the zoom back")
        XCTAssertTrue(window.canRedo, "⇧⌘Z makes the agent's step again")
        XCTAssertEqual(window.changes.last?.title, "Undo by agent")
    }

    // Regression test: deep test 2026-11-06 RE1 — two editor windows of one edit held it as one on the app's
    // connection, so closing the second window ended the first window's session.
    func testEachEditorSessionHoldsTheEditUnderItsOwnHolderAndRereadsUnderIt() {
        let service = FakeServiceLink(project: .whole(video: "/fixture/movie.mp4", durationUs: 1_000_000, width: 1920, height: 1080,
                                                      cursor: nil, recording: nil))
        let first = EditorSession(path: "/fixture/rec/edit.json", host: { service })
        let second = EditorSession(path: "/fixture/rec/edit.json", host: { service })
        first.start()
        second.start()
        first.refetch { _ in }
        second.stop()

        let holders = { (method: String) in service.calls.filter { $0.method == method }.map { $0.params["holder"] as? String } }
        let opens = holders("session.open")
        XCTAssertEqual(opens.count, 3)
        XCTAssertNotNil(opens.first ?? nil)
        XCTAssertNotEqual(opens[0], opens[1], "each window holds the edit under its own holder")
        XCTAssertEqual(opens[2], opens[0], "a reread is the same window's holder, so it adds no hold")
        XCTAssertEqual(holders("session.close"), [opens[1]])
    }

    // Regression test: PR #507 review — two windows of one edit share the app's connection, so the service named both
    // windows' changes `editor` and each window ignored the other's: it lost the undo or redo and drew a stale edit.
    func testAnotherWindowsChangeOfTheSameEditIsAnOutsideChange() {
        let service = FakeServiceLink(project: .whole(video: "/fixture/movie.mp4", durationUs: 1_000_000, width: 1920, height: 1080,
                                                      cursor: nil, recording: nil))
        let session = EditorSession(path: "/fixture/rec/edit.json", host: { service })
        session.start()
        session.edit("edit.undo", [:]) { _ in }
        XCTAssertEqual(service.calls.last?.params["holder"] as? String, session.holder, "an edit call names the window")

        func change(by: String, holder: String?) -> RecorderProtocol.ProjectChanged {
            RecorderProtocol.ProjectChanged(path: "/fixture/rec/edit.json", revision: 2, by: by, holder: holder, action: "undo")
        }
        XCTAssertTrue(EditorSession.isOwn(change(by: "editor", holder: session.holder), holder: session.holder))
        XCTAssertFalse(EditorSession.isOwn(change(by: "editor", holder: "another-window"), holder: session.holder),
                       "another window's change reaches this window")
        XCTAssertFalse(EditorSession.isOwn(change(by: "agent", holder: nil), holder: session.holder))
        XCTAssertTrue(EditorSession.isOwn(change(by: "editor", holder: nil), holder: session.holder),
                      "a service too old to name the holder: every window's change looks like its own, as before")
    }

    // Regression test: PR #507 review — a first screen scan had 30 minutes on the service, but its CLI fallback ran on
    // the runner's 10-minute default and was killed while it read the movie.
    func testAScreenScanHasItsHalfHourOnTheServiceAndOnTheCLI() {
        let model = cameraModel()
        service.serviceMethods.append("movie.privateData")
        service.movieAnswer = { _, _ in [Any]() }
        var listed: [Result<[PrivateHitRow], FxListFailure>] = []
        model.fxList("privateData", argv: ["recorder", "private-data", model.fxRecordingPath, "--json"]) { listed.append($0) }
        XCTAssertEqual(service.timeouts["movie.privateData"], 30 * 60)

        var cliTimeout: TimeInterval?
        model.runTools = { _, timeout, done in
            cliTimeout = timeout
            done(0, "[]", "")
        }
        model.fxList("waits", argv: ["recorder", "waits", model.fxRecordingPath, "--json"]) { (_: Result<[WaitRow], FxListFailure>) in }
        XCTAssertEqual(cliTimeout, 30 * 60, "the service does not offer movie.waits: the CLI gets the same deadline")
        XCTAssertEqual(listed.count, 1)
    }

    // Regression test: PR #507 review — an agent's undo after a display switch took the switch off the list instead of
    // the agent's step: the switch could not be undone, and a later ⌘Z undid an earlier change.
    func testAnOutsideUndoAfterADisplaySwitchTakesTheEditStepAndKeepsTheSwitch() throws {
        let (model, held) = try displayModel()
        model.addZoom(atOutput: 4_000_000)
        model.switchDisplay(fromUs: 2_000_000, toUs: 10_000_000, displayId: 2)
        for answer in held() { answer() }
        XCTAssertEqual(model.undoName, "Display Switch")

        try service.outside("edit.undo", path: model.store.url.path, action: "undo")

        XCTAssertTrue(model.project.zooms.isEmpty, "the agent's undo took the zoom back")
        XCTAssertEqual(model.undoName, "Display Switch", "the switch is still the next undo")
        XCTAssertFalse(model.undoStack.contains(where: \.isEdit), "the zoom's step left the list")
        XCTAssertTrue(model.canRedo, "⇧⌘Z makes the agent's step again")
    }

    // Regression test: PR #507 review — an outside undo during a drag was kept as a bare flag: after the drag it came
    // back as a fresh edit, or not at all, and the window's list still held the step the agent had taken.
    func testAnOutsideUndoDuringADragMovesTheStepItTook() throws {
        let model = cameraModel()
        model.addZoom(atOutput: 4_000_000)
        model.changeCamera(.init(size: 0.3))
        try service.outside("edit.undo", path: model.store.url.path, action: "undo")
        model.finishGesture()

        XCTAssertTrue(model.project.zooms.isEmpty, "the agent's undo stays drawn")
        XCTAssertEqual(model.undoStack.count, 1, "only the drag's step: the agent took the zoom's")
        XCTAssertFalse(model.canRedo, "the drag came after the undo, so nothing is left to redo")
    }

    // Regression test: 2026-11-05 review of the editor gaps, R1.1, on the edit path. The undo's answer took the last
    // step off the list, and a drag that ended before the answer was that step: the drag could not be undone and the
    // zoom came back as a redo.
    func testADragEndedBeforeAnUndoIsAnsweredStaysTheStepThatUndoesNext() {
        let model = cameraModel()
        model.addZoom(atOutput: 4_000_000)
        let zoomed = model.project
        service.holdAnswers = true
        model.undo()
        model.changeCamera(.init(size: 0.3))
        model.finishGesture()
        service.deliver()
        XCTAssertEqual(model.undoStack, [.edit(zoomed)], "only the drag, from where it started")
        XCTAssertFalse(model.canRedo, "the drag came after the undo, so nothing is left to redo")
    }

    // Regression test: 2026-11-05 review of the editor gaps, R1.1, on the edit path. A drag ended while a redo was in
    // flight empties the redo list, and the redo's answer then took the last step off the empty list: the editor crashed.
    func testTheRedoOfAnEditAnsweredAfterADragKeepsBothSteps() {
        let model = cameraModel()
        model.addZoom(atOutput: 4_000_000)
        model.undo()
        XCTAssertTrue(model.canRedo)
        service.holdAnswers = true
        model.redo()
        model.changeCamera(.init(size: 0.3))
        model.finishGesture()
        service.deliver()
        XCTAssertEqual(model.undoStack.count, 2, "the redone zoom, and the drag above it")
        XCTAssertFalse(model.canRedo)
    }

    // Regression test: 2026-11-05 review of the editor gaps, R1.1, the failure side of the fix. A step leaves its list
    // when its undo or redo starts, so a remake that fails must put it back, and a redo that failed after a new edit
    // must not come back as a redo (the new edit emptied that list).
    func testAFailedRemakePutsTheSwitchBackAndAFailedRedoAfterAnEditLeavesNoRedo() throws {
        let (model, held) = try displayModel()
        model.switchDisplay(fromUs: 2_000_000, toUs: 10_000_000, displayId: 2)
        let remakes = model.runTools
        var failing: [() -> Void] = []
        let failRemakes = {
            model.runTools = { argv, timeout, done in
                if argv.contains("--undo-switch") || argv.contains("--redo-switch") {
                    failing.append { done(1, "", "the movie was not made\n") }
                } else {
                    remakes(argv, timeout, done)
                }
            }
        }
        failRemakes()

        model.undo()
        for answer in failing { answer() }
        failing.removeAll()
        XCTAssertEqual(model.undoName, "Display Switch", "the failed undo puts the switch back")
        XCTAssertFalse(model.canRedo, "and takes back the redo it offered")

        model.runTools = remakes
        model.undo()
        for answer in held() { answer() }
        XCTAssertEqual(model.redoName, "Display Switch")
        failRemakes()
        model.redo()
        model.addZoom(atOutput: 4_000_000)
        for answer in failing { answer() }
        XCTAssertEqual(model.undoName, "Add Zoom")
        XCTAssertEqual(model.undoStack.count, 1, "the failed redo took its switch off the list again")
        XCTAssertFalse(model.canRedo, "the zoom came after the redo, so the switch is not offered again")
    }

    func testADisplayPlanReadsItsRangesAndNamesAddsItsLaneAndSwitchesThroughTheCLI() throws {
        let recording = folder.appendingPathComponent("meeting")
        try FileManager.default.createDirectory(at: recording, withIntermediateDirectories: true)
        try Data(#"{"version":1,"policy":"most-change","windowSec":10,"ranges":[{"fromUs":0,"toUs":4000000,"displayId":1},{"fromUs":4000000,"toUs":10000000,"displayId":4}]}"#.utf8)
            .write(to: recording.appendingPathComponent("proxy.json"))
        try Data(#"{"displays":[{"id":1,"name":"Built-in Retina Display"},{"id":2,"name":"Side"},{"id":4,"name":"Studio"}]}"#.utf8)
            .write(to: recording.appendingPathComponent("recording.json"))
        XCTAssertNil(DisplayPlan.read(video: recording.appendingPathComponent("screen.mp4").path), "only the proxy movie has a plan")
        let plan = try XCTUnwrap(DisplayPlan.read(video: recording.appendingPathComponent("proxy.mp4").path))
        XCTAssertEqual(plan.ranges.map(\.displayId), [1, 4])
        XCTAssertEqual(plan.displays.map(\.name), ["Built-in Retina Display", "Side", "Studio"])
        XCTAssertEqual(plan.name(of: 9), "Display 9")
        XCTAssertEqual(DisplayPlan.switchArguments(folder: recording, fromUs: 2_500_000, toUs: 6_000_000, displayId: 2),
                       ["recorder", "proxy", recording.path, "--keep-plan", "--switch", "2.500-6.000=2"])

        let model = model()
        let before = TimelineLayout(model: model).clipTop
        model.displayPlan = plan
        let layout = TimelineLayout(model: model)
        XCTAssertTrue(layout.displays)
        XCTAssertEqual(plan.rows.map(\.id), [1, 2, 4], "recording.json lists no frames: every display it names is a row")
        XCTAssertEqual(plan.switches, [4_000_000])
        XCTAssertEqual(layout.clipTop, before + DisplayRowsView.height(rows: 3), "one row per display sits over the frames")
    }

    func testADisplayPlanSkipsManifestTimesOutsideTheInt64Range() throws {
        let recording = folder.appendingPathComponent("bad-display-times")
        try FileManager.default.createDirectory(at: recording, withIntermediateDirectories: true)
        try Data(#"{"version":1,"policy":"most-change","windowSec":10,"ranges":[{"fromUs":0,"toUs":4000000,"displayId":1}]}"#.utf8)
            .write(to: recording.appendingPathComponent("proxy.json"))
        try Data(#"{"frames":[{"displayId":1,"atMs":1e20},{"displayId":1,"atMs":-1e20},{"displayId":1,"atMs":1250}]}"#.utf8)
            .write(to: recording.appendingPathComponent("recording.json"))
        let plan = try XCTUnwrap(DisplayPlan.read(video: recording.appendingPathComponent("proxy.mp4").path))
        XCTAssertEqual(plan.firstFrameUs, [1: 1_250_000])
    }

    /// A recording of two displays: each display is its own row (a third that recording.json names but never captured
    /// is not), the switch points are the lines between them, and hiding a display or moving a switch runs the op of
    /// the same name in `tools recorder apply` (the REPL's hideDisplay / moveDisplaySwitch) as one undo step each.
    func testEachDisplayIsARowAndHideAndMoveRunAsOneUndoStepThroughTheApplyOps() throws {
        let recording = folder.appendingPathComponent("two-displays")
        try FileManager.default.createDirectory(at: recording, withIntermediateDirectories: true)
        let plan3 = #"{"policy":"most-change","ranges":[{"displayId":1,"fromUs":0,"toUs":10000000},{"displayId":2,"fromUs":10000000,"toUs":20000000},{"displayId":1,"fromUs":20000000,"toUs":30000000}],"version":1,"windowSec":10}"#
        let hidden = #"{"policy":"most-change","ranges":[{"displayId":1,"fromUs":0,"toUs":12000000},{"displayId":2,"fromUs":12000000,"toUs":20000000},{"displayId":1,"fromUs":20000000,"toUs":30000000}],"version":1,"windowSec":10}"#
        let planFile = recording.appendingPathComponent("proxy.json")
        try Data(plan3.utf8).write(to: planFile)
        try Data(#"{"displays":[{"id":1,"name":"Built-in"},{"id":2,"name":"Studio"},{"id":3,"name":"Never"}],"frames":[{"file":"a.jpg","atMs":0,"displayId":1},{"file":"b.jpg","atMs":4000,"displayId":2}]}"#.utf8)
            .write(to: recording.appendingPathComponent("recording.json"))
        let plan = try XCTUnwrap(DisplayPlan.read(video: recording.appendingPathComponent("proxy.mp4").path))
        XCTAssertEqual(plan.rows.map(\.name), ["Built-in", "Studio"])
        XCTAssertEqual(plan.switches, [10_000_000, 20_000_000])
        XCTAssertEqual(plan.firstFrameUs, [1: 0, 2: 4_000_000])
        XCTAssertFalse(plan.hasFrames(2, before: 4_000_000), "Studio has no picture before its first frame")
        XCTAssertTrue(plan.hasFrames(2, before: 10_000_000))
        XCTAssertEqual(plan.rangeIndex(atSource: 25_000_000), 2)

        let project = EditProject.whole(video: recording.appendingPathComponent("proxy.mp4").path, durationUs: 30_000_000,
                                        width: 1920, height: 1080, cursor: nil, recording: nil)
        service = FakeServiceLink(project: project, rules: { project, _ in project })
        let model = EditorModel.on(service, store: ProjectStore(url: recording.appendingPathComponent("edit.json")))
        XCTAssertEqual(TimelineLayout(model: model).displayRows, 2)
        var calls: [[String]] = []
        model.runTools = { argv, _, done in
            calls.append(argv)
            try? Data((argv.contains("--undo-switch") ? plan3 : hidden).utf8).write(to: planFile)
            done(0, "{}", "")
        }

        model.hideDisplay(fromUs: 10_000_000, toUs: 12_000_000, displayId: 2)
        XCTAssertEqual(calls.last, ["recorder", "apply", recording.path, #"{"display":2,"from":10,"op":"hideDisplay","to":12}"#])
        XCTAssertEqual(model.displayPlan?.ranges.first?.toUs, 12_000_000)
        XCTAssertEqual(model.undoName, "Display Switch")
        model.undo()
        XCTAssertEqual(calls.last, ["recorder", "proxy", recording.path, "--undo-switch"])
        XCTAssertEqual(model.displayPlan?.switches, [10_000_000, 20_000_000])

        model.moveDisplaySwitch(atUs: 10_000_000, toUs: 12_000_000)
        XCTAssertEqual(calls.last, ["recorder", "apply", recording.path, #"{"at":10,"op":"moveDisplaySwitch","to":12}"#])
        XCTAssertEqual(model.displayPlan?.switches, [12_000_000, 20_000_000])
        XCTAssertEqual(model.undoName, "Display Switch")
        model.undo()

        // A real click on the Studio row's faint slot in the first segment shows Studio there.
        FrameProbe.enabled = true
        defer { FrameProbe.enabled = false }
        let window = host(model, width: 900)
        let row = try XCTUnwrap(FrameProbe.frames["recorder.timeline.display.2"], "the Studio row is drawn")
        XCTAssertNotNil(FrameProbe.frames["recorder.timeline.display.1"])
        XCTAssertNil(FrameProbe.frames["recorder.timeline.display.3"], "a display with no frames has no row")
        XCTAssertNotNil(FrameProbe.frames["recorder.timeline.displaySwitch.20000000"], "each switch has its line")
        let switchLine = try XCTUnwrap(FrameProbe.frames["recorder.timeline.displaySwitch.10000000"])
        XCTAssertEqual(switchLine.midX, row.minX + TimelineView.scale(model, width: 900).x(10_000_000),
                       accuracy: 1.5, "the line's hit area sits where it is drawn")
        let scale = TimelineView.scale(model, width: 900)
        click(window, x: row.minX + scale.x(7_000_000), y: row.midY)
        XCTAssertEqual(calls.last, ["recorder", "proxy", recording.path, "--keep-plan", "--switch", "0.000-10.000=2"])

        // A real drag of the 10 s line to 12 s moves that switch through the apply op.
        model.undo()
        pump(0.2)
        let line = try XCTUnwrap(FrameProbe.frames["recorder.timeline.displaySwitch.10000000"], "the undo brought the 10 s line back")
        drag(window, fromX: line.midX, toX: line.midX + scale.x(12_000_000) - scale.x(10_000_000), y: row.midY)
        let moved = try XCTUnwrap(calls.last)
        XCTAssertEqual(Array(moved.prefix(3)), ["recorder", "apply", recording.path], "dragging the line moves the switch")
        let op = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(try XCTUnwrap(moved.last).utf8)) as? [String: Any])
        XCTAssertEqual(op["op"] as? String, "moveDisplaySwitch")
        XCTAssertEqual(op["at"] as? Double, 10)
        XCTAssertEqual(try XCTUnwrap(op["to"] as? Double), 12, accuracy: 0.05, "the switch goes as far as the hand")
    }
}

extension RecorderTimelineTests {
    /// A portrait phone recording's filmstrip tiles keep its shape: 1320×2868 at a 40 pt lane is about 18 pt wide,
    /// not the 64 pt of a 16:10 tile that stretched it.
    func testFilmstripTileKeepsTheFrameShape() {
        XCTAssertEqual(FilmstripCanvas.tileWidth(height: 40, frame: CGSize(width: 69, height: 150)), 40 * 69 / 150, accuracy: 0.001)
        XCTAssertEqual(FilmstripCanvas.tileWidth(height: 40, frame: CGSize(width: 240, height: 135)), 40 * 240 / 135, accuracy: 0.001)
        XCTAssertEqual(FilmstripCanvas.tileWidth(height: 40, frame: nil), 64, accuracy: 0.001)
    }
}
