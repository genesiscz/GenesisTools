import AVFoundation
import GenesisKitEditing
import SwiftUI
import XCTest
@testable import GenesisToolsRecorder

/// The recording editor on the shell of tools: its table, what a choice opens, and the desk that another window gets.
@MainActor
final class RecorderToolsTests: XCTestCase {
    private var folder: URL!

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("tools-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: folder) }

    private func project() -> EditProject {
        var project = EditProject.whole(video: folder.appendingPathComponent("none.mp4").path, durationUs: 10_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        project.clips = [.init(id: "a", fromUs: 0, toUs: 4_000_000), .init(id: "b", fromUs: 5_000_000, toUs: 10_000_000)]
        project.zooms = [.init(id: "z", startUs: 6_000_000, endUs: 8_000_000)]
        project.texts = [.init(id: "t", startUs: 1_000_000, endUs: 2_000_000, text: "Hello")]
        project.shapes = [.init(id: "s", startUs: 1_000_000, endUs: 2_000_000, kind: .box, x1: 0.1, y1: 0.1, x2: 0.2, y2: 0.2)]
        return project
    }

    /// The rules of the new look, whatever look this Mac has saved.
    private func model() -> EditorModel {
        let model = EditorModel.on(FakeServiceLink(project: project(), rules: FakeRules.basic), store: ProjectStore(url: folder.appendingPathComponent("edit.json")))
        model.isCutout = true
        return model
    }

    /// No service, as in the window of another part; the movie file is not there, so the preview cannot be built.
    private func offline(_ project: EditProject) throws -> EditorModel {
        let file = folder.appendingPathComponent("edit.json")
        try JSONEncoder().encode(project).write(to: file)
        return EditorModel(project: project, store: ProjectStore(url: file), link: { nil })
    }

    private func wait(_ what: String, seconds: Double = 8, until ready: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(seconds)
        while !ready(), Date() < deadline { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(ready(), "timed out: \(what)")
    }

    func testTheClassicLookKeepsItsToolWhenSomethingIsChosen() {
        let model = model()
        model.isCutout = false
        model.selection = .text("t")
        XCTAssertNil(model.tool)
    }

    /// A replay shows the same footage a second time: the playhead on the first pass is not on the replay.
    func testChoosingAReplayGoesToItAlthoughItsFootagePlaysNow() throws {
        var edit = project()
        edit.clips = [.init(id: "a", fromUs: 0, toUs: 4_000_000), .init(id: "again", fromUs: 1_000_000, toUs: 3_000_000)]
        let model = EditorModel.on(FakeServiceLink(project: edit), store: ProjectStore(url: folder.appendingPathComponent("edit.json")))
        model.seek(2_000_000)
        model.choose(ItemRef(kind: "piece", id: "again"))
        XCTAssertEqual(model.clock.outUs, 4_000_000)
        model.close()
    }

    func testATimeThatNoMovieHasIsAnErrorAndNotATrap() {
        XCTAssertEqual(try RecorderRenders.microseconds(1.5), 1_500_000)
        for seconds in [1e30, -1e30, Double.infinity, Double.nan] { XCTAssertThrowsError(try RecorderRenders.microseconds(seconds)) }
    }

    // MARK: The picture

    func testAShapeIsClickedOnTheCopyOfTheMovieThatShowsIt() {
        var edit = project()
        edit.shapes = [.init(id: "s", startUs: 0, endUs: 9_000_000, kind: .box, x1: 0.1, y1: 0.1, x2: 0.2, y2: 0.2)]
        var copy = EditProject.MediaLayer(id: "copy", kind: .video, file: "", startUs: 0, endUs: 9_000_000)
        (copy.source, copy.x, copy.y, copy.width) = (.movie, 0.75, 0.75, 0.4)
        edit.layers = .init(media: [copy])
        let model = EditorModel.on(FakeServiceLink(project: edit), store: ProjectStore(url: folder.appendingPathComponent("edit.json")))
        // The middle of the shape, where the copy shows it.
        let hits = model.things(at: CGPoint(x: 0.61, y: 0.61), size: CGSize(width: 1920, height: 1080))
        XCTAssertEqual(hits.first, ItemRef(kind: "shape", id: "s"), "\(hits)")
        XCTAssertEqual(hits.last, ItemRef(kind: "layer", id: "copy"))
        model.close()
    }

    func testAShapeThatTheZoomCutOffIsNotClickedInThePadding() {
        var edit = project()
        edit.zooms = [.init(id: "z", startUs: 0, endUs: 10_000_000, scale: 2)]
        var frame = EditProject.Frame()
        frame.padding = 0.1
        edit.frame = frame
        // Left of what the zoom shows.
        edit.shapes = [.init(id: "s", startUs: 0, endUs: 10_000_000, kind: .box, x1: 0.18, y1: 0.45, x2: 0.21, y2: 0.55)]
        let model = EditorModel.on(FakeServiceLink(project: edit), store: ProjectStore(url: folder.appendingPathComponent("edit.json")))
        model.seek(5_000_000)
        let map = model.sourceToCanvas(atOutput: model.clock.outUs)
        let box = map.rect(CGRect(x: 0.18, y: 0.45, width: 0.03, height: 0.1))
        let at = CGPoint(x: box.midX, y: box.midY)
        XCTAssertFalse(map.shown.contains(at), "the test needs a point outside the picture: \(at) in \(map.shown)")
        XCTAssertFalse(model.things(at: at, size: CGSize(width: 1920, height: 1080)).contains(ItemRef(kind: "shape", id: "s")))
        model.close()
    }

    // MARK: The preview

    func testAFailedRenderHoldsNoPositionAndAFailedItemIsNotDrawn() async throws {
        let model = try offline(project())
        try await wait("the render of a missing movie fails") { model.previewProblem != nil }
        XCTAssertNil(model.keptUs, "no movie is being built")
        let item = AVPlayerItem(url: folder.appendingPathComponent("missing.mp4"))
        model.player.replaceCurrentItem(with: item)
        model.waitForPicture(of: item)
        try await wait("the player refuses the item") { item.status == .failed }
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertFalse(model.isDrawn)
        model.close()
    }

    func testADeskThatCannotShowTheChangeSaysSo() async throws {
        let before = project(), model = try offline(before), desk = RecorderDesk(model)
        try await wait("the first render fails") { model.previewProblem != nil }
        var theirs = before
        theirs.revision += 1
        theirs.clips.removeLast()
        try JSONEncoder().encode(theirs).write(to: model.store.url)
        do {
            try await desk.readAgain()
            XCTFail("there is no picture of the change")
        } catch {}
        desk.close()
    }

    // MARK: Saving

    func testTypedWordsReachTheirWriterBeforeASaveAndAClose() async throws {
        let model = try offline(project()), desk = RecorderDesk(model)
        var written: [WordsFix] = []
        desk.onWords = { written.append($0) }
        let first = CaptionTrack.Line(fromUs: 1_000_000, toUs: 2_000_000, text: "one"), second = CaptionTrack.Line(fromUs: 3_000_000, toUs: 4_000_000, text: "two")
        model.typeCaption(first, text: "won")
        await desk.saved()
        XCTAssertEqual(written, [.line(atSec: 1, text: "won")])
        model.typeCaption(first, text: "wan")
        model.typeCaption(second, text: "too")
        XCTAssertEqual(written.last, .line(atSec: 1, text: "wan"), "typing in another line keeps the first")
        desk.close()
        XCTAssertEqual(written.last, .line(atSec: 3, text: "too"))
    }

    /// Longer than the ten seconds after which it once gave up.
    func testASaveIsNotReportedWhileACommandStillRuns() async throws {
        let model = try offline(project())
        var finish: (() -> Void)?
        model.runTools = { _, _, done in finish = { done(1, "", "no\n") } }
        model.addZoom(atOutput: 1_000_000)
        var saved = false
        let waiting = Task { @MainActor in
            await model.saved()
            saved = true
        }
        try await Task.sleep(for: .milliseconds(10_500))
        XCTAssertFalse(saved)
        try XCTUnwrap(finish)()
        await waiting.value
        model.close()
    }

    func testAnAgentsZoomDuringALayerDragStaysOutOfTheDrag() throws {
        var start = project()
        start.zooms = []
        start.layers = .init(media: [.init(id: "art", kind: .image, file: "art.png", startUs: 0, endUs: 9_000_000)])
        let service = FakeServiceLink(project: start, rules: { project, op in
            // The fake draws no layer op; only what the answer holds of other writers matters here.
            op["op"] as? String == "layer" ? project : try FakeRules.basic(project, op)
        })
        let model = EditorModel.on(service, store: ProjectStore(url: folder.appendingPathComponent("edit.json")))
        service.holdAnswers = true
        model.changeLayer("art") { $0.x = 0.3 }
        service.deliver()
        try service.outside("edit.apply", ops: [["op": "zoom", "from": 5.0, "to": 6.0]], path: model.store.url.path)
        model.changeLayer("art") { $0.x = 0.35 }
        service.deliver()
        XCTAssertEqual(model.project.zooms.count, 1, "the preview's answer shows the agent's zoom")
        model.changeLayer("art") { $0.x = 0.4 }
        XCTAssertFalse(model.notice?.contains("cannot be sent") == true, "notice: \(model.notice ?? "none")")
        let last = try XCTUnwrap(service.calls.last { $0.method == "gesture.preview" })
        XCTAssertEqual((last.params["ops"] as? [[String: Any]])?.compactMap { $0["op"] as? String }, ["layer"])
        model.close()
    }

    // MARK: Export

    func testAFailedCheckIsShownAndGoesWithTheNextAnswer() async throws {
        let model = try offline(project())
        var answer: (Int32, String, String) = (1, "", "the check broke\n")
        model.runTools = { _, _, done in done(answer.0, answer.1, answer.2) }
        model.issues = [.init(severity: "fix", item: "text t", message: "old", fix: nil, at: nil, target: nil, action: nil)]
        model.refreshIssues()
        XCTAssertEqual(model.checkFailure, "the check broke")
        XCTAssertEqual(model.issues, [], "an old list would describe an earlier edit")
        answer = (0, "not json", "")
        model.refreshIssues()
        XCTAssertNotNil(model.checkFailure)
        answer = (0, #"{"ok":true,"issues":[]}"#, "")
        model.refreshIssues()
        XCTAssertNil(model.checkFailure)
        model.close()
    }

    func testSubtitlesAndChaptersAreMadeFromTheExportedEdit() throws {
        let model = try offline(project())
        var exported = project()
        exported.export.subtitles = .srt
        var argv: [String] = [], read: EditProject?
        model.runTools = { command, _, done in
            argv = command
            read = try? EditProject.decode(Data(contentsOf: URL(fileURLWithPath: command[2])))
            done(0, "{}", "")
        }
        model.finishExport(folder.appendingPathComponent("out.mp4"), part: nil, of: exported, hasMarkers: false)
        XCTAssertEqual(argv.prefix(2), ["recorder", "finish"])
        XCTAssertNotEqual(argv.dropFirst(2).first, model.store.url.path, "the file may have moved on since the render")
        XCTAssertEqual(read?.export.subtitles, .srt)
        model.close()
    }

    func testTheToolsOfAnotherPartStandBetweenTheSharedOnes() {
        let model = model(), other = [EditorToolID.check, .layout].map { id in EditorTool(id) { _ in AnyView(EmptyView()) } }
        let table = ToolTable([RecorderTools.all(model), other])
        XCTAssertEqual(table.problems, [], "each id and each kind of element has one tool")
        XCTAssertEqual(table.shown(model.toolContext).map(\.id), [.cut, .transitions, .layout, .frame, .zoom, .words, .captions, .text, .notes, .picture, .mark, .hide, .colour, .sound, .check],
                       "without a cursor track and without screen text Cursor and Find have no sign, and Export stands in the head")
        XCTAssertEqual(RecorderTools.all(model).map(\.id), RecorderTools.ids)
        model.screenTextKnown = true
        XCTAssertTrue(table.shown(model.toolContext).contains { $0.id == .find })
        let twice = ToolTable([RecorderTools.all(model), RecorderTools.all(model)])
        XCTAssertEqual(twice.problems.count, RecorderTools.ids.count, "a second tool with an id is a problem")
    }

    func testEveryTabOfTheClassicLookHasItsToolsAndEveryToolItsTab() {
        XCTAssertEqual(Set(ClassicTab.allCases.flatMap(\.tools)), Set(RecorderTools.ids))
        for tab in ClassicTab.allCases { XCTAssertEqual(ClassicTab.of(tab.tools[0]), tab) }
        XCTAssertEqual(ClassicTab.of(nil), .zoom, "it opens as it always did")
        for old in ["zoom", "clip", "hide", "text", "style", "cursor", "captions", "audio", "export", "find"] { XCTAssertNotNil(RecorderTools.named(old), "\(old) still opens a page") }
        XCTAssertEqual(RecorderTools.named("clip"), .cut)
        XCTAssertEqual(RecorderTools.named("mark"), .mark)
        XCTAssertEqual(RecorderTools.named("colour"), .colour)
        XCTAssertNil(RecorderTools.named("glitter"))
    }

    func testAChoiceOpensTheToolOfItsKind() {
        let model = model(), table = ToolTable([RecorderTools.all(model)])
        XCTAssertNil(model.tool, "an edit opens with the list of all tools")
        let choices: [EditorSelection] = [.zoom("z"), .text("t"), .shape("s"), .clip("b"), .join("b"), .redaction("r"), .layer("l"), .cameraHide("k")]
        for choice in choices {
            model.selection = choice
            let ref = choice.ref
            XCTAssertEqual(model.tool, ref.flatMap { table.tool(owning: $0.kind)?.id }, "\(choice)")
            XCTAssertEqual(ref.flatMap(EditorSelection.init), choice)
        }
        model.choose(ItemRef(kind: "zoom", id: "z"))
        XCTAssertEqual(model.clock.outUs, 5_000_000 + Int64(model.project.zooms[0].easeInMs) * 1000, "the playhead goes to a zoom that does not play now, where it is as large as it gets")
        model.seek(6_500_000)
        model.choose(ItemRef(kind: "zoom", id: "z"))
        XCTAssertEqual(model.clock.outUs, 6_500_000, "and stays when it plays")
        model.selection = .marker(id: nil, atUs: 0)
        XCTAssertEqual(model.tool, .zoom, "a marker has no tool")
    }

    // Regression test: a mark that was chosen in the list stood at its first picture, where only a dot of it is drawn.
    func testAnElementChosenInAListIsSeenWhole() {
        let model = model()
        for from in [0, 1_050_000] as [Int64] {
            model.seek(from)
            model.choose(ItemRef(kind: "shape", id: "s"))
            XCTAssertEqual(model.clock.outUs, 1_300_000)
        }
    }

    func testEscapeChoosesNothingAndThenShowsAllTools() {
        let model = model()
        model.selection = .text("t")
        model.stepBack()
        XCTAssertEqual(model.selection, .none)
        XCTAssertEqual(model.tool, .text)
        model.stepBack()
        XCTAssertNil(model.tool)
    }

    func testAChangeOpensTheToolThatShowsIt() {
        let model = model()
        model.announce("Undid", ("Transitions", .cut))
        XCTAssertEqual(model.tool, .cut)
        var fade = project()
        fade.transitions = .init(default: .init(kind: .crossfade, ms: 400))
        XCTAssertEqual(EditorModel.changeName(from: project(), to: fade).tool, .transitions)
        XCTAssertEqual(model.cuts.count, 1)
        XCTAssertEqual(model.cuts.awayUs, 1_000_000)
    }

    /// The strip of the title bar over the tools and the picture belongs to the window: it moves with it and zooms.
    func testTheStripOverTheEditorMovesTheWindow() {
        let model = model()
        let window = EditorWindows.makeWindow(model: model, size: NSSize(width: 1200, height: 760))
        window.alphaValue = 0
        window.orderBack(nil)
        defer { window.orderOut(nil) }
        for tool in [nil, EditorToolID.zoom] {
            model.tool = tool
            RunLoop.main.run(until: Date().addingTimeInterval(0.3))
            window.contentView?.layoutSubtreeIfNeeded()
            let audit = WindowTitlebar.audit(window)
            XCTAssertGreaterThan(audit.width(of: .zone), 500, "\(tool?.rawValue ?? "all tools"): \(audit.line)")
        }
        XCTAssertLessThanOrEqual(window.contentView?.fittingSize.width ?? 0, 1200)
    }

    // MARK: The desk

    func testADeskKnowsOnlyTheKindsOfTheSharedTools() {
        let desk = RecorderDesk(model())
        desk.chosen = ItemRef(kind: "text", id: "t")
        XCTAssertEqual(desk.model.selection, .text("t"))
        desk.chosen = ItemRef(kind: "scene", id: "1")
        XCTAssertNil(desk.chosen, "an element of the other part is not chosen here")
        XCTAssertEqual(desk.outUs(ofSource: 6_000_000), 5_000_000)
        XCTAssertNil(desk.outUs(ofSource: 4_500_000), "that moment is cut out")
        XCTAssertEqual(desk.sourceUs(atOut: 5_000_000), 6_000_000)
        XCTAssertEqual(desk.shape, 16.0 / 9, accuracy: 0.001)
        XCTAssertEqual(desk.durationUs, 9_000_000)
        XCTAssertFalse(desk.isPlaying)
    }

    /// Without the service, as in the window of another part: the change is an op of a command, which writes the file.
    func testADeskSaysEachChangeAndWaitsUntilItIsInTheFile() async throws {
        let file = folder.appendingPathComponent("edit.json"), before = project()
        try JSONEncoder().encode(before).write(to: file)
        let model = EditorModel(project: before, store: ProjectStore(url: file), link: { nil })
        var after = before
        after.revision += 1
        after.zooms.append(.init(id: "n", startUs: 1_000_000, endUs: 2_000_000))
        model.runTools = { argv, _, done in
            XCTAssertTrue(["apply", "undo"].contains(argv[1]))
            Task { @MainActor in
                try? JSONEncoder().encode(after).write(to: file)
                // The watch of the file sees the change while the command still runs.
                try? await Task.sleep(for: .milliseconds(500))
                done(0, "{}", "")
            }
        }
        let desk = RecorderDesk(model)
        var said: [String] = []
        desk.onChange = { said.append($0) }
        model.addZoom(atOutput: 1_000_000)
        XCTAssertEqual(said, [], "nothing is saved yet")
        await desk.saved()
        XCTAssertEqual(said, ["Add Zoom"])
        XCTAssertEqual(model.undoStack.count, 1, "one change is one step back, whoever saw the file first")
        XCTAssertEqual(desk.undoName, "Add Zoom")
        XCTAssertEqual(try JSONDecoder().decode(EditProject.self, from: Data(contentsOf: file)).zooms.map(\.id), ["z", "n"])
        XCTAssertEqual(desk.chosen, ItemRef(kind: "zoom", id: "n"))
        after.revision += 1
        after.zooms = []
        model.undo()
        await desk.saved()
        XCTAssertTrue(model.project.zooms.isEmpty)
        XCTAssertEqual(model.undoStack.count, 0, "the file that an undo wrote is not a new step")
        desk.close()
    }

    /// Another writer changes the file while a command of this window runs, and the command fails.
    func testTheChangeOfAnotherWriterDuringAFailedCommandIsTaken() async throws {
        let file = folder.appendingPathComponent("edit.json"), before = project()
        try JSONEncoder().encode(before).write(to: file)
        let model = EditorModel(project: before, store: ProjectStore(url: file), link: { nil })
        var theirs = before
        theirs.revision += 1
        theirs.texts?[0].text = "Good evening"
        model.runTools = { _, _, done in
            Task { @MainActor in
                try? JSONEncoder().encode(theirs).write(to: file)
                try? await Task.sleep(for: .milliseconds(500))
                done(1, "", "no\n")
            }
        }
        model.addZoom(atOutput: 1_000_000)
        await model.saved()
        XCTAssertEqual(model.project.texts?.first?.text, "Good evening")
        XCTAssertEqual(model.project.zooms.count, 1, "the refused zoom is not there")
        XCTAssertEqual(model.undoStack.count, 1)
        model.close()
    }

    @Observable final class Shelf {
        var showsAll = false
        /// Where the values begin: under the field with the ready choices.
        @ObservationIgnored var values: CGFloat = 0
    }

    private struct Row: Identifiable { let id: Int }

    /// "All 41" of the effects puts a search field over the tiles. Only the first of the two had room, and the tiles lay over it in a strip.
    func testAPageWithTwoReadyPartsHasRoomForBoth() async throws {
        let shelf = Shelf()
        struct Page: View {
            let shelf: Shelf
            var body: some View {
                ToolPage(.effects) {
                    if shelf.showsAll { Color.gray.frame(height: 32) }
                    ToolTiles((0..<(shelf.showsAll ? 41 : 4)).map(Row.init), chosen: nil, height: 62, title: { "Tile \($0.id)" }, pick: { _ in }) { _ in Color.gray }
                } chosen: {
                    Color.clear.frame(height: 20).onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .global).minY }) { shelf.values = $0 }
                }
            }
        }
        let host = NSHostingView(rootView: Page(shelf: shelf).frame(width: 380, height: 800))
        host.frame = NSRect(x: 0, y: 0, width: 380, height: 800)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil }
        try await waitUntil("one row of tiles") { host.layoutSubtreeIfNeeded(); return shelf.values > 120 && shelf.values < 190 }
        let low = shelf.values
        shelf.showsAll = true
        try await waitUntil("half of the page for all of them, and not \(low)") { host.layoutSubtreeIfNeeded(); return shelf.values > 380 }
        shelf.showsAll = false
        try await waitUntil("one row again") { host.layoutSubtreeIfNeeded(); return abs(shelf.values - low) < 2 }
    }

    private func waitUntil(_ what: String, _ holds: () -> Bool) async throws {
        for _ in 0..<60 where !holds() { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertTrue(holds(), what)
    }
}
