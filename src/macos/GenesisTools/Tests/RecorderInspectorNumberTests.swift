import GenesisKitEditing
import SwiftUI
import XCTest
@testable import GenesisToolsRecorder

/// Every slider of the recording editor has its number beside it, where it can be typed over: this walks all pages with every kind
/// of element chosen and asks each slider that is drawn.
@MainActor
final class RecorderInspectorNumberTests: XCTestCase {
    private var folder = FileManager.default.temporaryDirectory

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("sliders-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        SliderAudit.saw = nil
        try? FileManager.default.removeItem(at: folder)
    }

    /// An edit that has something of everything, so that no page is empty.
    private func model() throws -> EditorModel {
        let cursor = folder.appendingPathComponent("cursor.jsonl")
        try Data("{\"t\":0,\"x\":0.2,\"y\":0.2,\"shape\":\"arrow\"}\n{\"t\":500,\"x\":0.6,\"y\":0.5,\"click\":\"down\"}\n".utf8).write(to: cursor)
        var project = EditProject.whole(video: folder.appendingPathComponent("a.mp4").path, durationUs: 20_000_000, width: 1920, height: 1080, cursor: cursor.path, recording: nil)
        project.clips = [.init(id: "c1", fromUs: 0, toUs: 9_000_000), .init(id: "c2", fromUs: 10_000_000, toUs: 20_000_000)]
        project.zooms = [.init(id: "z1", startUs: 0, endUs: 4_000_000, track: [.init(atUs: 0, scale: 1.2, x: 0.5, y: 0.5, ease: .smooth), .init(atUs: 2_000_000, scale: 2, x: 0.5, y: 0.5, ease: .smooth)])]
        project.texts = [.init(id: "t1", startUs: 0, endUs: 4_000_000, text: "Title", animate: .init(kind: .slideUp, ms: 600), look: "plain"), .init(id: "t2", startUs: 0, endUs: 4_000_000, text: "Plate")]
        project.looks = ["plain": TextLook()]
        project.layers = .init(media: [.init(id: "l1", kind: .image, file: "logo.png", startUs: 0, endUs: 5_000_000), .init(id: "l2", kind: .video, file: "b.mp4", startUs: 0, endUs: 5_000_000)])
        project.shapes = [.init(id: "s1", startUs: 0, endUs: 3_000_000, kind: .arrow, x1: 0.1, y1: 0.1, x2: 0.4, y2: 0.4)]
        project.redactions = [.init(id: "r1", startUs: 0, endUs: 3_000_000, x: 0.1, y: 0.1, width: 0.2, height: 0.2, style: .spotlight), .init(id: "r2", startUs: 0, endUs: 3_000_000, x: 0.1, y: 0.1, width: 0.2, height: 0.2, style: .pixelate)]
        project.camera = .init(file: "camera.mov")
        project.captions = .init()
        project.keys = .init()
        project.cards = .init(intro: .init(title: "Hello"), end: .init(text: "Bye"))
        project.progress = .init(chapters: true)
        project.cursorSmooth = .init()
        project.clicks = .init()
        project.tilt = .init()
        project.lens = .init(items: [.init(id: "e1", startUs: 0, endUs: 2_000_000)])
        project.frame = .init()
        project.frame?.background.kind = .image
        project.transitions = .init(default: .init(kind: .crossfade, look: "crossfade", ms: 300))
        project.audio.music = .init(file: folder.appendingPathComponent("m.m4a").path)
        project.audio.voiceovers = [.init(id: "v1", atUs: 0, file: "v.m4a", durationUs: 1_000_000)]
        project.audio.denoise = .init()
        return EditorModel.on(FakeServiceLink(project: project), store: ProjectStore(url: folder.appendingPathComponent("edit.json")))
    }

    private struct Found { var typed = 0, without: [String] = [] }

    /// Draws a view and returns the sliders that were asked for a number.
    private func sliders(of view: some View, on name: String) -> Found {
        var found = Found()
        SliderAudit.saw = { number, range in
            switch number {
            case .none: found.without.append("\(name): \(range.lowerBound)...\(range.upperBound)")
            case .typed: found.typed += 1
            case .needless: break
            }
        }
        // High enough that nothing of a page waits below a scroll.
        let host = NSHostingView(rootView: view.frame(width: 380, height: 4000).environment(\.editorSkin, RecorderSkin.current))
        host.frame = CGRect(x: 0, y: 0, width: 380, height: 4000)
        // On a loaded Mac a page is not drawn after one turn. A page without a slider costs all five.
        for _ in 0..<5 where found.typed == 0 && found.without.isEmpty {
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        SliderAudit.saw = nil
        return found
    }

    func testEverySliderOfEveryPageHasANumber() throws {
        let model = try model(), tools = RecorderTools.all(model)
        var typed: [EditorToolID: Int] = [:], without: [String] = []
        let elements: [EditorSelection] = [.none, .zoom("z1"), .text("t1"), .text("t2"), .layer("l1"), .layer("l2"), .layer(EditProject.cameraLayerID), .shape("s1"), .redaction("r1"), .redaction("r2"), .clip("c1"), .join("c2"), .sound("v1")]
        for tool in tools {
            for element in elements {
                model.selection = element
                model.tool = tool.id
                let ref = model.ref(of: element)
                guard element == .none || ref.map({ tool.owns.contains($0.kind) }) == true || [.sound, .captions].contains(tool.id) else { continue }
                let context = ToolContext(editPath: "/a.json", chosen: ref, clock: model.clock, choose: { _ in }, open: { _ in })
                let found = sliders(of: tool.page(context), on: "\(tool.id.rawValue) \(element)")
                typed[tool.id, default: 0] += found.typed
                without += found.without
                if let list = tool.list { without += sliders(of: list(context), on: "\(tool.id.rawValue) list \(element)").without }
            }
        }
        XCTAssertEqual(Array(Set(without)).sorted(), [])
        // The walk has to see the pages that are known to have sliders, or it would pass on nothing.
        for id in [EditorToolID.zoom, .picture, .text, .captions, .hide, .sound, .frame, .cursor, .mark, .transitions] { XCTAssertGreaterThan(typed[id] ?? 0, 0, "no slider was seen on \(id.rawValue)") }
    }

    func testEverySliderOfTheClassicTabsHasANumber() throws {
        let model = try model()
        var without: [String] = [], typed = 0
        func walk(_ view: some View, _ name: String) {
            let found = sliders(of: ScrollView { VStack(alignment: .leading) { view } }, on: name)
            (without, typed) = (without + found.without, typed + found.typed)
        }
        model.selection = .zoom("z1")
        walk(ZoomInspector(model: model), "zoom")
        walk(StyleInspector(model: model), "style")
        walk(CursorInspector(model: model), "cursor")
        walk(CaptionsInspector(model: model), "captions")
        walk(AudioInspector(model: model), "audio")
        walk(LayerDropSettings(), "drop settings")
        for (selection, name) in [(EditorSelection.redaction("r1"), "hide"), (.redaction("r2"), "hide")] {
            model.selection = selection
            walk(HideInspector(model: model), name)
        }
        for selection in [EditorSelection.text("t2"), .shape("s1")] {
            model.selection = selection
            walk(TextInspector(model: model), "text \(selection)")
        }
        for id in ["l1", EditProject.cameraLayerID] {
            model.tool = .picture
            model.selection = .layer(id)
            walk(LayerInspector(model: model), "layer \(id)")
        }
        XCTAssertEqual(Array(Set(without)).sorted(), [])
        XCTAssertGreaterThan(typed, 15)
    }

    func testANumberIsReadInTheWordsOfItsSlider() {
        func times(_ words: @escaping (Double) -> String, _ range: ClosedRange<Double>) -> Double { InspectorRow.Number(range.lowerBound, in: range, step: 0, words: words, move: { _ in }).shownTimes }
        XCTAssertEqual(times(NumberWords.percent, 0...1), 100)
        XCTAssertEqual(times(NumberWords.share, 0.02...0.15), 100)
        XCTAssertEqual(times(NumberWords.ms, 0...5000), 1)
        XCTAssertEqual(times({ String(format: "%.1f s", $0 / 1000) }, 250...10_000), 0.001, accuracy: 1e-12)
        XCTAssertEqual(times({ $0 == 0 ? "never" : String(format: "%.1f s", $0) }, 0...10), 1)
        XCTAssertEqual(times({ "\(Int($0.rounded())) s" }, 0...12.4), 1, "words that round are no other unit")
        XCTAssertEqual(times({ _ in "1:05" }, 0...65), 1, "a clock is no number to compare")
    }

    /// The numbers of a picture, typed: in per cent, held inside their range.
    func testThePictureFromItsPage() throws {
        let model = try model()
        model.selection = .layer("l1")
        let number = InspectorRow.Number(0.5, in: 0...1, step: 0.005, words: NumberWords.share, move: { value in model.changeLayer("l1") { $0.x = value } })
        number.move(number.fitted((InspectorNumberField.read("37,5 %") ?? 0) / number.shownTimes))
        XCTAssertEqual(try XCTUnwrap(model.project.layers?.media[0].x), 0.375, accuracy: 1e-9)
    }
}
