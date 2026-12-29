@testable import GenesisKitEditing
import XCTest
@testable import GenesisToolsRecorder

/// The Look page on the edit of the recording editor: a change is one step of one element, and a style keeps its origin.
@MainActor
final class RecorderLookPageTests: XCTestCase {
    /// The ops of looks as text-look-ops.ts applies them.
    private static func rules(_ project: EditProject, _ op: [String: Any]) throws -> EditProject {
        var next = project
        let id = op["id"] as? String ?? ""
        switch op["op"] as? String {
        case "look": next.looks = (next.looks ?? [:]).merging([id: try JSONDecoder().decode(TextLook.self, from: JSONSerialization.data(withJSONObject: XCTUnwrap(op["look"])))]) { $1 }
        case "captionsStyle": next.captionsLook = op["look"] as? String
        case "captions": next.captions = EditProject.Captions(show: op["show"] as? Bool == true)
        case "text":
            next = try FakeRules.basic(project, op)
            if let last = next.texts?.indices.last { next.texts?[last].look = op["look"] as? String }
        case "setText":
            guard let at = next.texts?.firstIndex(where: { $0.id == id }) else { return next }
            if let look = op["look"] as? String { next.texts?[at].look = look }
            if op["color"] as? String == "none" { next.texts?[at].color = nil }
            if op["animate"] != nil { next.texts?[at].animate = nil }
        default: return try FakeRules.basic(project, op)
        }
        return next
    }

    private static let library: [LookStyle] = {
        var up = URL(fileURLWithPath: #filePath)
        while up.path.count > 1, up.lastPathComponent != "src" { up.deleteLastPathComponent() }
        struct Cases: Decodable { let looks: [String: LookValue] }
        let cases = (try? Data(contentsOf: up.appendingPathComponent("utils/recording-editor/__fixtures__/text-layout.json"))).flatMap { try? JSONDecoder().decode(Cases.self, from: $0) }
        return (cases?.looks ?? [:]).sorted { $0.key < $1.key }.map { LookStyle(id: $0.key, title: $0.value["title"]?.text ?? $0.key, look: $0.value) }
    }()

    private func style(_ id: String) throws -> LookStyle { try XCTUnwrap(Self.library.first { $0.id == id }) }

    private func editor(_ change: (inout EditProject) -> Void = { _ in }) -> (EditorModel, FakeServiceLink) {
        var project = EditProject.whole(video: "/tmp/none.mp4", durationUs: 20_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        project.texts = [EditProject.TextNote(id: "t1", startUs: 1_000_000, endUs: 4_000_000, text: "alice\nplays today"), EditProject.TextNote(id: "t2", startUs: 5_000_000, endUs: 8_000_000, text: "streamer-a")]
        change(&project)
        let service = FakeServiceLink(project: project, rules: Self.rules)
        return (EditorModel.on(service, store: ProjectStore(url: FileManager.default.temporaryDirectory.appendingPathComponent("look-\(UUID().uuidString).json"))), service)
    }

    private func shelf(_ model: EditorModel, _ use: LookUse, _ text: String? = nil) -> RecorderStyleShelf {
        if let text { model.selection = .text(text) }
        return RecorderStyleShelf(model, use, library: LookLibrary(use) { _, _ in ["styles": []] })
    }

    func testATextGetsTheNoteStyleAndAChangeIsOneStep() throws {
        let (model, service) = editor(), shelf = shelf(model, .note, "t1")
        shelf.choose(try style("bar-plate"))
        XCTAssertEqual(service.sentTags, ["look", "setText"])
        XCTAssertEqual(shelf.look?["from.style"]?.text, "bar-plate")
        XCTAssertEqual(shelf.look?["box.bar.color"]?.text, "#F7C531", "the bar of the style is in the edit")
        XCTAssertEqual(shelf.look?["rows.1.size"]?.number, 0.6)
        for width in [0.2, 0.25, 0.3] { change(shelf, "box.bar.width", .number(width), isHeld: true) }
        XCTAssertEqual(model.undoStack.count, 1, "a hand that still moves is no step yet")
        change(shelf, "box.bar.width", 0.3, isHeld: false)
        XCTAssertEqual(model.undoStack.count, 2)
        XCTAssertEqual(service.project.looks?["bar-plate"]?.box?.bar?.width, 0.3)
        model.undo()
        XCTAssertEqual(shelf.look?["box.bar.width"]?.number, 0.15)
    }

    func testAChangeOfOneTextLeavesTheOtherAlone() throws {
        let (model, service) = editor(), shelf = shelf(model, .text, "t1")
        shelf.choose(try style("candy"))
        model.selection = .text("t2")
        shelf.choose(try style("candy"))
        XCTAssertEqual(service.project.looks?.count, 1, "the same look stands in the edit once")
        change(shelf, "fill.color", "#123456", isHeld: true)
        change(shelf, "fill.color", "#1234AA", isHeld: false)
        XCTAssertEqual(service.project.texts?.map(\.look), ["candy", "candy-2"])
        XCTAssertEqual(shelf.look?["fill.color"]?.text, "#1234AA")
        XCTAssertEqual(shelf.look?["from.style"]?.text, "candy")
        XCTAssertEqual(model.undoName, "Colour of the letters")
        model.selection = .text("t1")
        XCTAssertNotEqual(shelf.look?["fill.color"]?.text, "#1234AA")
    }

    func testALookThatAnOpNamedIsTheStyleOfThatName() async throws {
        let candy = try style("candy")
        let (model, _) = editor { project in
            project.looks = ["candy": try! candy.look.decoded()]
            project.texts?[0].look = "candy"
        }
        model.selection = .text("t1")
        let library = LookLibrary(.text) { _, _ in ["styles": [["id": "candy", "title": "Candy", "owner": "built-in", "revision": 1, "look": candy.look]]] }
        await library.load()
        let shelf = RecorderStyleShelf(model, .text, library: library)
        XCTAssertEqual(shelf.look?["from.style"]?.text, "candy")
        change(shelf, "fill.color", "#1234AA", isHeld: false)
        XCTAssertEqual(model.project.looks?["candy"]?.from?.style, "candy", "and it is written down with the first change")
    }

    func testTheOlderValuesOfATextGoIntoItsLook() throws {
        let (model, service) = editor { project in
            project.looks = ["plain": TextLook()]
            project.texts?[0].look = "plain"
            project.texts?[0].color = "#FF0000"
            project.texts?[0].animate = EditProject.TextAnimate(kind: .slideUp, ms: 700)
        }
        let shelf = shelf(model, .text, "t1")
        XCTAssertEqual(shelf.look?["fill.color"]?.text, "#FF0000", "the page shows what the picture shows")
        XCTAssertEqual([shelf.look?["come.how"]?.text, shelf.look?["come.ms"]?.number.map { "\($0)" }], ["rise", "700.0"])
        change(shelf, "come.how", "pop", isHeld: false)
        let note = try XCTUnwrap(service.project.texts?.first)
        XCTAssertNil(note.color)
        XCTAssertNil(note.animate, "an older way in would play over the new one")
        XCTAssertEqual(service.project.looks?["plain"]?.come.how, .pop)
        XCTAssertEqual(service.project.looks?["plain"]?.fill.color, "#FF0000")
    }

    func testTheCaptionsTakeAStyleAndANewNoteHasTwoLines() throws {
        let (model, service) = editor(), captions = shelf(model, .caption)
        XCTAssertNil(captions.look, "captions that are off have no values")
        captions.choose(try style("yellow-punch"))
        XCTAssertEqual(service.project.captionsLook, "yellow-punch")
        XCTAssertEqual(service.project.captions?.show, true, "a style brings them back")
        XCTAssertEqual(captions.look?["type.font"]?.text, "kanit")
        model.selection = .none
        shelf(model, .note).choose(try style("strip"))
        let note = try XCTUnwrap(service.project.texts?.last)
        XCTAssertEqual([note.look, note.text], ["strip", "Name\nWho it is"])
        XCTAssertEqual(model.tool, .notes, "the new note is chosen, and its tool is open")
        XCTAssertEqual(model.ref(of: model.selection), ItemRef(kind: "note", id: note.id))
        model.selection = .text("t1")
        XCTAssertEqual(model.tool, .text)
    }

    func testEveryPartThatThePageAddsIsALookThatTheRendererReads() throws {
        for use in ["candy", "bar-plate", "plain"] {
            let look = try style(use).look
            for (path, value) in LookStart.all {
                let at = path.replacingOccurrences(of: "speakers.#", with: "speakers.\(look["speakers"]?.list?.count ?? 0)").replacingOccurrences(of: "#", with: "0")
                let read: TextLook = try look.setting(at, to: value).decoded()
                XCTAssertNoThrow(try LookValue(read), path)
            }
        }
    }

    private func change(_ shelf: RecorderStyleShelf, _ path: String, _ value: LookValue, isHeld: Bool) {
        let look = (shelf.look ?? [:]).setting(path, to: value)
        shelf.change(LookChange(path: path, value: value, look: look, name: path, isHeld: isHeld))
    }

    // MARK: A library that answers later

    /// A shelf whose save waits for `answer`.
    private final class Slow {
        var waiting: CheckedContinuation<LookValue, Never>?
    }

    private func savingShelf(_ model: EditorModel, _ slow: Slow) throws -> RecorderStyleShelf {
        let saved = try style("bar-plate")
        let row: LookValue = ["id": "mine", "title": "Mine", "owner": "own", "revision": 1, "look": saved.look]
        return RecorderStyleShelf(model, .note, library: LookLibrary(.note) { method, _ in
            method == "styles.save" ? await withCheckedContinuation { slow.waiting = $0 } : ["styles": .list([row])]
        })
    }

    private func saved(_ slow: Slow) throws -> LookValue {
        ["style": ["id": "mine", "title": "Mine", "owner": "own", "revision": 1, "look": try style("bar-plate").look]]
    }

    func testAStyleThatWasSavedGoesToTheTextItWasSavedFrom() async throws {
        let (model, _) = editor(), slow = Slow(), shelf = try savingShelf(model, slow)
        model.selection = .text("t1")
        shelf.choose(try style("bar-plate"))
        shelf.save(as: "Mine", over: nil)
        try await until("the library is asked") { slow.waiting != nil }
        model.selection = .text("t2")
        slow.waiting?.resume(returning: try saved(slow))
        try await until("the style is on the first text") { model.note(.text("t1")).flatMap { $0.look.flatMap { model.project.looks?[$0] } }?.from?.style == "mine" }
        XCTAssertNil(model.note(.text("t2"))?.look, "the chosen text of now keeps its own")
        XCTAssertEqual(model.project.texts?.count, 2)
    }

    func testALookThatWasChangedWhileTheStyleWasSavedStays() async throws {
        let (model, service) = editor(), slow = Slow(), shelf = try savingShelf(model, slow)
        model.selection = .text("t1")
        shelf.choose(try style("bar-plate"))
        shelf.save(as: "Mine", over: nil)
        try await until("the library is asked") { slow.waiting != nil }
        change(shelf, "box.bar.width", 0.3, isHeld: false)
        let sent = service.sentTags.count
        slow.waiting?.resume(returning: try saved(slow))
        try await until("the save is told") { model.notice != nil }
        XCTAssertEqual(service.sentTags.count, sent)
        XCTAssertEqual(shelf.look?["box.bar.width"]?.number, 0.3)
    }

    func testATextOfBeforeLooksKeepsWhatChangedWhileItsStyleWasSaved() async throws {
        let (model, service) = editor(), slow = Slow()
        model.selection = .text("t2")
        let note = try XCTUnwrap(model.note(.text("t2")))
        XCTAssertNil(note.look, "an old text has a style and no look")
        let row: LookValue = ["id": .text(note.style.rawValue), "title": "Old", "owner": "app", "revision": 1, "look": try style("bar-plate").look]
        let shelf = RecorderStyleShelf(model, .note, library: LookLibrary(.note) { method, _ in
            method == "styles.save" ? await withCheckedContinuation { slow.waiting = $0 } : ["styles": .list([row])]
        })
        await shelf.load()
        shelf.save(as: "Mine", over: nil)
        try await until("the library is asked") { slow.waiting != nil }
        model.updateText("t2") { $0.color = "#FF0000" }
        try await until("the colour is in the edit") { model.note(.text("t2"))?.color == "#FF0000" }
        let sent = service.sentTags.count
        slow.waiting?.resume(returning: try saved(slow))
        try await until("the save is told") { model.notice != nil }
        XCTAssertEqual(service.sentTags.count, sent)
        XCTAssertNil(model.note(.text("t2"))?.look, "the answer came too late for this text")
    }

    func testAListThatWasAskedForBeforeAForgetDoesNotBringTheStyleBack() async throws {
        let slow = Slow(), old: LookValue = ["styles": .list([["id": "mine", "title": "Mine", "owner": "own", "revision": 1, "look": try style("bar-plate").look]])]
        var lists = 0
        let library = LookLibrary(.note) { method, _ in
            guard method == "styles.list" else { return [:] }
            lists += 1
            return lists == 1 ? await withCheckedContinuation { slow.waiting = $0 } : ["styles": []]
        }
        let loading = Task { await library.load() }
        try await until("the library is asked") { slow.waiting != nil }
        await library.forget(LookStyle(id: "mine", title: "Mine", about: nil, isOwn: true, revision: 1, basedOn: nil, look: try style("bar-plate").look, earlier: []))
        slow.waiting?.resume(returning: old)
        await loading.value
        XCTAssertEqual(library.styles?.map(\.id), [])
    }

}
