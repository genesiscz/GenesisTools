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

    private func model() -> EditorModel { EditorModel.on(FakeServiceLink(project: project(), rules: FakeRules.basic), store: ProjectStore(url: folder.appendingPathComponent("edit.json"))) }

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
        XCTAssertEqual(model.clock.outUs, 5_000_000, "the playhead goes to a zoom that does not play now, behind the cut")
        model.seek(5_500_000)
        model.choose(ItemRef(kind: "zoom", id: "z"))
        XCTAssertEqual(model.clock.outUs, 5_500_000, "and stays when it plays")
        model.selection = .marker(id: nil, atUs: 0)
        XCTAssertEqual(model.tool, .zoom, "a marker has no tool")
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
}
