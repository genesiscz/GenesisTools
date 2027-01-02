import GenesisKitEditing
import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// A clip that is open in the shape of a full video: what the window asks for, what a change changes, and what it draws.
@MainActor
final class ClipsShapeTests: ClipsWindowCase {
    private static let wide = ClipShape(format: "16x9", title: "Wide", ratio: 16.0 / 9, video: "best-of", name: "Best of the week", entry: "e1")

    override func tearDown() async throws {
        EditorParts.openDesk = nil
        try await super.tearDown()
    }

    private func openWide(_ backend: FaceBackend) async throws -> ClipsWindowModel {
        let model = ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults)
        model.start()
        try await until("the overview") { model.effects.rows.value != nil && model.overview.value != nil }
        model.open(clip: "the-bridge", in: Self.wide)
        try await until("the clip") { model.clip.value != nil }
        return model
    }

    func testEveryQuestionAndEveryChangeNamesTheShape() async throws {
        let backend = FaceBackend(try fixture()), model = try await openWide(backend)
        XCTAssertEqual(backend.asked("compilation.face").first?["entry"] as? String, "e1", "the shape is made before it is read")
        XCTAssertEqual(backend.asked("clip.get").map { $0["format"] as? String }, ["16x9"])
        XCTAssertTrue(model.isWide)
        XCTAssertEqual(Self.wide.numbers, "16:9")

        let idea = try XCTUnwrap(model.clip.value?.proposals.first { $0.state == .proposed })
        model.set(idea, on: true)
        await model.changing?.value
        XCTAssertEqual(backend.asked("proposal.set").map { $0["format"] as? String }, ["16x9"])
        model.undo()
        await model.changing?.value
        XCTAssertEqual(backend.asked("clip.undo").last?["format"] as? String, "16x9")
        XCTAssertTrue(backend.asked("effects.list").allSatisfy { $0["format"] == nil }, "what is no question about this clip has no shape")
    }

    func testTheUprightClipHasStepsOfItsOwn() async throws {
        let backend = FaceBackend(try fixture()), model = try await openWide(backend)
        model.set(try XCTUnwrap(model.clip.value?.proposals.first { $0.state == .proposed }), on: true)
        await model.changing?.value
        XCTAssertNotNil(model.undoTitle)
        model.openUpright()
        try await until("the upright clip") { model.clip.value != nil }
        XCTAssertNil(model.shape)
        XCTAssertFalse(model.isWide)
        XCTAssertTrue(model.steps.isEmpty, "a step of the wide picture is not on this one")
        XCTAssertNil(backend.asked("clip.get").last?["format"])
    }

    func testAClipInAVideoGoesOutWithTheVideo() async throws {
        let backend = FaceBackend(try fixture()), model = try await openWide(backend)
        XCTAssertTrue(model.isPartOfVideo())
        XCTAssertTrue(try XCTUnwrap(model.notice?.text).contains("Best of the week"))
        model.openUpright()
        XCTAssertFalse(model.isPartOfVideo())
    }

    func testEveryChoiceThatMeetsHisHandAsksAndTakesTheYes() async throws {
        let backend = FaceBackend(try fixture()), model = try await openWide(backend)
        let look = try XCTUnwrap(model.look), idea = try XCTUnwrap(model.clip.value?.proposals.first { $0.state == .proposed })
        func other(_ part: ClipsLook.Part) throws -> String { try XCTUnwrap(look[part].options.first { $0.id != look[part].value && $0.blocked == nil }?.id, part.rawValue) }
        let zooms = try other(.zooms), mode = try other(.mode), captions = try other(.captions)
        let choices: [(String, String, () -> Void)] = [
            ("zooms", "clip.look", { model.set(.zooms, to: zooms) }), ("effects", "clip.look", { model.set(.mode, to: mode) }),
            ("captions of the clip", model.gallery.style(captions) == nil ? "clip.look" : "captions.set", { model.set(.captions, to: captions) }),
            ("captions off", "captions.set", { model.turnCaptions(on: false) }), ("an idea", "proposal.set", { model.set(idea, on: true) }),
        ]
        for (name, method, choose) in choices {
            backend.inner.failures[method] = ClipsFailure(sentence: "“Captions” was changed in the editor. Say replace to use its controls again.", code: ClipsWindowModel.changedByHand)
            choose()
            await model.changing?.value
            let notice = try XCTUnwrap(model.notice, name)
            XCTAssertEqual(notice.link, .writeOver, name)
            XCTAssertFalse(notice.leavesByItself, "\(name): a question stays until it is answered")
            XCTAssertFalse(notice.text.contains("replace"), "\(name): the words of the program are not for him")
            XCTAssertNil(backend.asked(method).last?["replace"], name)
            backend.inner.failures = [:]
            model.follow(.writeOver)
            await model.changing?.value
            XCTAssertEqual(backend.asked(method).last?["replace"] as? Bool, true, name)
            XCTAssertEqual(backend.asked(method).last?["format"] as? String, "16x9", name)
            XCTAssertNil(model.notice, name)
        }
        XCTAssertTrue(ClipsWindowModel.Notice(text: "The words are saved.").leavesByItself)
    }

    func testTheTimelineShowsTheWideLayout() async throws {
        let inner = try fixture()
        var clip = try XCTUnwrap(inner.entry("clips", "the-bridge") as? [String: Any]), spans = try XCTUnwrap(clip["spans"] as? [[String: Any]])
        func box(_ x: Double) -> [String: Any] { ["x": x, "y": 0.1, "width": 0.2, "height": 0.3] }
        spans[0].merge(["layout": "two-halves", "boxes": ["camera-person": box(0.7), "camera-person-2": box(0.4)]]) { _, new in new }
        spans[1].merge(["layout": "face-beside", "values": ["share": 0.3, "swap": true], "boxes": ["camera": box(0.1), "game": box(0.6)]]) { _, new in new }
        clip["spans"] = spans
        inner.put(whole: clip, clip: "the-bridge")
        let model = try await openWide(FaceBackend(inner)), cuts = model.stripCuts
        XCTAssertEqual(cuts[0].canvas, 16.0 / 9, accuracy: 0.001)
        XCTAssertEqual(cuts[0].parts.map(\.place.minX), [0.5, 0], "the two stand as they sit in the stream")
        XCTAssertEqual(cuts[1].parts[0].place, CGRect(x: 0.7, y: 0, width: 0.3, height: 1), "his face is on the other side")
        XCTAssertEqual(ClipsWords.layout("two-halves"), "Two people")
        XCTAssertEqual(ClipsWords.title("We played for 100 000 Kč in 20 min"), "We played for 100\u{00A0}000\u{00A0}Kč in 20 min")
        XCTAssertEqual(ClipsWords.title("Top 10 2026 clips"), "Top 10 2026 clips")
    }

    func testAChangeOfASharedToolIsAStepOfTheShape() async throws {
        let desk = DeskFake()
        EditorParts.openDesk = { path in
            desk.path = path
            return desk
        }
        let backend = FaceBackend(try fixture()), model = try await openWide(backend)
        try await until("the desk") { model.desk != nil }
        XCTAssertEqual(desk.path, "/faces/16x9/edit.json", "the edit of the shape, and not the one of the clip")
        desk.onChange?("Move Text")
        await model.changing?.value
        XCTAssertEqual(backend.asked("clip.settle").first?["name"] as? String, "Move Text")
        XCTAssertEqual(backend.asked("clip.settle").first?["format"] as? String, "16x9")
        XCTAssertEqual(model.undoTitle, "Undo Move Text")
    }

    func testACorrectionOnTheSharedPageGoesThroughTheClip() async throws {
        let desk = DeskFake()
        EditorParts.openDesk = { _ in desk }
        let backend = FaceBackend(try fixture()), model = try await openWide(backend)
        try await until("the words") { model.desk != nil && model.saidLines != nil }
        let line = try XCTUnwrap(model.saidLines?.first)
        XCTAssertEqual(desk.heard[Int((line.fromSec * 1000).rounded())], line.words.map(\.text), "the page shows the words as the clip has them")
        desk.onWords?(.line(atSec: line.fromSec, text: line.text))
        XCTAssertTrue(backend.asked("clip.words.set").isEmpty, "the same words are no change")
        desk.onWords?(.line(atSec: line.fromSec, text: line.text + " alice"))
        await model.changing?.value
        XCTAssertEqual(backend.asked("clip.words.set").first?["n"] as? Int, line.n)
        XCTAssertEqual(backend.asked("clip.words.set").first?["format"] as? String, "16x9")
        XCTAssertEqual(desk.heard[Int((line.fromSec * 1000).rounded())]?.last, "alice")
        desk.onWords?(.everywhere(find: "alice", replace: "Alice"))
        await model.changing?.value
        XCTAssertEqual(backend.asked("clip.words.replace").first?["find"] as? String, "alice")
    }
}

/// The invented data with what a video adds, and every question that was asked.
@MainActor
private final class FaceBackend: ClipsBackend {
    let inner: FixtureBackend
    private var calls: [(name: String, params: [String: Any])] = []

    init(_ inner: FixtureBackend) { self.inner = inner }

    var onSignal: ((ClipsSignal) -> Void)? {
        get { inner.onSignal }
        set { inner.onSignal = newValue }
    }
    var methods: Set<String> { inner.methods }
    func start() { inner.start() }
    func run(_ method: String, _ params: [String: ClipsJSON]) async throws { try await inner.run(method, params) }
    func asked(_ name: String) -> [[String: Any]] { calls.filter { $0.name == name }.map(\.params) }

    func call<M: ClipsMethod>(_ method: M.Type, _ params: M.Params) async throws -> M.Result {
        let asked = try JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any] ?? [:]
        calls.append((M.name, asked))
        if M.name == "compilation.face" {
            return try JSONDecoder().decode(M.Result.self, from: Data(#"{"clipId":"the-bridge","format":"16x9","edit":"/faces/16x9/edit.json","face":"/faces/16x9/face.json"}"#.utf8))
        }
        let answer = try await inner.call(method, params)
        guard asked["format"] != nil, var detail = answer as? ClipsDetail else { return answer }
        detail.shape = .init(format: "16x9", edit: "/faces/16x9/edit.json", byHand: [], left: [])
        return detail as? M.Result ?? answer
    }
}

final class ClockFake: TimelineClock { var outUs: Int64 = 0 }

final class DeskFake: EditorDesk {
    var path = ""
    var tools: [EditorTool] = []
    let clock: any TimelineClock = ClockFake()
    let durationUs: Int64 = 1_000_000
    let isDrawn = true, isPlaying = false
    var rate: Float = 1
    var isMuted = false
    func play() {}
    func pause() {}
    func seek(outUs: Int64) {}
    func sourceUs(atOut us: Int64) -> Int64 { us }
    func outUs(ofSource us: Int64) -> Int64? { us }
    var chosen: ItemRef?
    let shape: CGFloat = 16.0 / 9
    let undoName: String? = nil, redoName: String? = nil
    func undo() {}
    func redo() {}
    func saved() async {}
    func readAgain() async throws {}
    var onWords: ((WordsFix) -> Void)?
    var heard: [Int: [String]] = [:]
    var words: [DeskWord] = []
    var chosenWords: ClosedRange<Double>?
    var lost: [DeskLoss] = []
    func lookForFiles() {}
    var onChange: ((String) -> Void)?
    var onClick: ((CGPoint, CGSize) -> Bool)?
    var copyPanel: ((ItemRef, @escaping () -> Void) -> CopyLookPanel?)?
    func things(at point: CGPoint) -> [ItemRef] { [] }
    func stage(open: EditorToolID?) -> AnyView { AnyView(EmptyView()) }
    func timeline(width: CGFloat) -> AnyView { AnyView(EmptyView()) }
    func timelineHeight(window: CGFloat) -> CGFloat { 0 }
    func close() {}
}
