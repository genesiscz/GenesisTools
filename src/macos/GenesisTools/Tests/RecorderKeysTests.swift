import CoreImage
import GenesisKitEditing
import XCTest
@testable import GenesisToolsRecorder

/// Keys over time of a text, a layer and a zoom: what each has at a time, what a hand does with them, and what is drawn.
final class RecorderKeysTests: XCTestCase {
    // MARK: The same numbers as the engine

    private struct Cases<Item: Decodable>: Decodable {
        let name: String
        let item: Item
        let cases: [[String: Double]]
    }

    private struct File: Decodable {
        let texts: [Cases<EditProject.TextNote>]
        let layers: [Cases<EditProject.MediaLayer>]
        let zooms: [Cases<Zoom>]
    }

    /// A zoom of the file leaves out what has a default there.
    private struct Zoom: Decodable {
        let zoom: EditProject.Zoom
        enum Words: String, CodingKey { case id, startUs, endUs, scale, focusX, focusY, track }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: Words.self)
            var zoom = EditProject.Zoom(id: try c.decode(String.self, forKey: .id), startUs: try c.decode(Int64.self, forKey: .startUs), endUs: try c.decode(Int64.self, forKey: .endUs))
            (zoom.scale, zoom.focusX, zoom.focusY) = (try c.decode(Double.self, forKey: .scale), try c.decode(Double.self, forKey: .focusX), try c.decode(Double.self, forKey: .focusY))
            zoom.track = try c.decode([EditProject.ZoomKey].self, forKey: .track)
            self.zoom = zoom
        }
    }

    private func check<Thing: KeyedThing>(_ thing: Thing, _ cases: [[String: Double]], drawn: (Int64) -> Thing, size: String, name: String) {
        for wanted in cases {
            let us = Int64(wanted["atUs"] ?? 0)
            // The renderer and the editor each have a way to the same numbers.
            for place in [thing.placed(atSourceUs: us).place, drawn(us).place] {
                let now = ["x": place.x, "y": place.y, size: place.size, "opacity": place.opacity, "turn": place.turn]
                for (word, value) in wanted where word != "atUs" { XCTAssertEqual(now[word] ?? .nan, value, accuracy: 1e-6, "\(name): \(word) at \(us)") }
            }
        }
    }

    func testAThingHasTheSameNumbersAsInTheEngine() throws {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../utils/recording-editor/keys.cases.json").standardizedFileURL
        let file = try JSONDecoder().decode(File.self, from: Data(contentsOf: url))
        XCTAssertFalse(file.texts.isEmpty || file.layers.isEmpty || file.zooms.isEmpty)
        for row in file.texts { check(row.item, row.cases, drawn: { MotionKeys.placed(row.item, atSourceUs: $0) }, size: "size", name: row.name) }
        for row in file.layers { check(row.item, row.cases, drawn: { MotionKeys.placed(row.item, atSourceUs: $0) }, size: "width", name: row.name) }
        for row in file.zooms { check(row.item.zoom, row.cases, drawn: { MotionKeys.placed(row.item.zoom, atSourceUs: $0) }, size: "scale", name: row.name) }
    }

    // MARK: A hand

    private let layer = EditProject.MediaLayer(id: "l1", kind: .image, file: "logo.png", startUs: 0, endUs: 4_000_000)

    func testALayerFadesInAndTurns() {
        var picture = layer
        picture.toggleKey(atSourceUs: 0)
        picture = picture.changed(atSourceUs: 5_000) { $0.opacity = 0 }
        XCTAssertEqual(picture.track?.count, 1, "a change beside a key changes that key")
        picture = picture.changed(atSourceUs: 1_000_000) { ($0.opacity, $0.turn) = (1, 10) }
        XCTAssertEqual(picture.track?.map(\.opacity), [0, 1])
        XCTAssertEqual(picture.track?.map(\.turn), [0, 10])
        XCTAssertEqual(picture.opacity, 1, "what it has without keys stays")
        XCTAssertEqual(picture.placed(atSourceUs: 500_000).opacity, 0.5, accuracy: 1e-9)

        // A value that keys do not know is of the whole layer, also between two keys.
        let round = picture.changed(atSourceUs: 500_000) { $0.corner = 0.2 }
        XCTAssertEqual(round.corner, 0.2)
        XCTAssertEqual(round.track, picture.track)

        let later = picture.changed(atSourceUs: 0) { ($0.startUs, $0.endUs) = (2_000_000, 6_000_000) }
        XCTAssertEqual(later.track?.map(\.atUs), [2_000_000, 3_000_000], "it takes its keys along")
        var followed = picture
        followed.source = .movie
        XCTAssertEqual(followed.changed(atSourceUs: 0) { ($0.startUs, $0.endUs) = (2_000_000, 6_000_000) }.track?.map(\.atUs), [0, 1_000_000])

        picture.toggleKey(atSourceUs: 1_000_000)
        picture.toggleKey(atSourceUs: 0)
        XCTAssertNil(picture.track)
        XCTAssertEqual(picture.opacity, 0, "with the last key gone it stays as that key had it")
    }

    func testAMeasuredMovementEndsWithANewPlaceAndKeepsItsCrop() {
        var part = layer
        part.track = (0..<30).map { .init(atUs: Int64($0) * 100_000, x: Double($0) / 30, y: 0.5, width: 0.4, crop: .init(x: 0, y: 0, width: 0.5, height: 1)) }
        XCTAssertEqual(part.motion?.isByHand, false)
        XCTAssertEqual(part.changed(atSourceUs: 0) { $0.opacity = 0.5 }.track?.count, 30)
        XCTAssertNil(part.changed(atSourceUs: 0) { $0.x = 0.9 }.track)
        var again = part
        again.motion = part.motion
        XCTAssertEqual(again, part, "what the keys do not say stays unsaid, and the crop stays")
    }

    func testTheOpsOfAChangeSayTheKeys() throws {
        var before = EditProject.whole(video: "/a.mov", durationUs: 9_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        before.layers = .init(media: [layer])
        before.texts = [.init(id: "t1", startUs: 1_000_000, endUs: 5_000_000, text: "Title", track: [.init(atUs: 1_000_000, x: 0.2, y: 0.2)])]
        before.zooms = [.init(id: "z1", startUs: 0, endUs: 4_000_000)]
        func ops(_ change: (inout EditProject) -> Void) throws -> [EditOp] {
            var after = before
            change(&after)
            return try XCTUnwrap(EditOpDiff.ops(from: before, to: after))
        }
        XCTAssertEqual(try ops { $0.layers?.media[0].toggleKey(atSourceUs: 1_000_000) },
                       [.layer(.init(id: "l1", track: .some([.init(atUs: 1_000_000, x: 0.5, y: 0.5, width: 0.35, ease: .smooth)])))])
        XCTAssertEqual(try ops { $0.zooms[0].toggleKey(atSourceUs: 0) }, [.setZoom(.init(id: "z1", track: [.init(at: 0, scale: 1.5, x: 0.5, y: 0.5, ease: .smooth)]))])
        XCTAssertEqual(try ops { $0.texts?[0].turn = 5 }, [.setText(.init(id: "t1", turn: 5, track: .some([.init(at: 1, x: 0.2, y: 0.2)])))])
        XCTAssertEqual(try ops { $0.texts?[0].clearKeys(atSourceUs: 0) }, [.setText(.init(id: "t1", x: 0.2, y: 0.2, track: EditOp.OrNone.none))])
        // Moved in time the service takes the keys along, so they are not sent again.
        let title = try XCTUnwrap(before.texts?.first)
        let moved = try ops { $0.texts = [title.changed(atSourceUs: 0) { ($0.startUs, $0.endUs) = (3_000_000, 7_000_000) }] }
        XCTAssertEqual(moved, [.retime(.init(id: "t1", at: 3))])
    }

    // MARK: The picture

    /// A white square of 40 on a black canvas of 100, drawn by the layers of the renderer.
    private func drawn(_ layer: EditProject.MediaLayer, atUs us: Int64) async throws -> [UInt8] {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("keys-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let context = CIContext(options: [.workingColorSpace: NSNull(), .outputColorSpace: NSNull()]), white = CIImage(color: .white).cropped(to: CGRect(x: 0, y: 0, width: 80, height: 80))
        try context.writePNGRepresentation(of: white, to: dir.appendingPathComponent("logo.png"), format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!)
        var project = EditProject.whole(video: dir.appendingPathComponent("a.mov").path, durationUs: 9_000_000, width: 100, height: 100, cursor: nil, recording: nil)
        project.layers = .init(media: [layer])
        let canvas = CGSize(width: 100, height: 100), black = CIImage(color: .black).cropped(to: CGRect(origin: .zero, size: canvas))
        let image = await MediaLayers(project: project, warnings: RenderWarnings()).draw(layer, at: us, on: black, canvas: canvas)
        var pixels = [UInt8](repeating: 0, count: 100 * 100 * 4)
        context.render(image, toBitmap: &pixels, rowBytes: 400, bounds: CGRect(origin: .zero, size: canvas), format: .RGBA8, colorSpace: nil)
        return pixels
    }

    private func level(_ pixels: [UInt8], _ x: Int, _ y: Int) -> Int { Int(pixels[(y * 100 + x) * 4]) }

    func testALayerIsDrawnWithTheOpacityAndTheTurnOfItsMoment() async throws {
        var square = layer
        square.width = 0.4
        square.track = [.init(atUs: 0, x: 0.5, y: 0.5, width: 0.4, opacity: 0, turn: 0, ease: .linear), .init(atUs: 1_000_000, x: 0.5, y: 0.5, width: 0.4, opacity: 1, turn: 45, ease: .linear)]
        let start = try await drawn(square, atUs: 0), half = try await drawn(square, atUs: 500_000), end = try await drawn(square, atUs: 1_000_000)
        XCTAssertEqual(level(start, 50, 50), 0)
        XCTAssertEqual(level(half, 50, 50), 128, accuracy: 3)
        XCTAssertEqual(level(end, 50, 50), 255, accuracy: 2)
        // Turned by 45 degrees its corner reaches where its side was not, and its old corner is empty.
        XCTAssertEqual(level(end, 50, 75), 255, accuracy: 3)
        XCTAssertEqual(level(end, 67, 67), 0, accuracy: 3)
        square.track = nil
        square.turn = 20
        let clockwise = try await drawn(square, atUs: 0)
        // A right side that turns clockwise goes down: its upper end is further right than its lower one.
        let row = { (y: Int) in (0..<100).last { self.level(clockwise, $0, y) > 128 } ?? 0 }
        XCTAssertGreaterThan(row(43), row(57))
    }

    func testATextGrowsTurnsAndFadesWithoutNewLines() throws {
        var note = EditProject.TextNote(id: "t1", startUs: 0, endUs: 4_000_000, text: "a title that needs two lines", size: 0.08, look: "plain")
        note.track = [.init(atUs: 1_000_000, x: 0.5, y: 0.5, size: 0.04, opacity: 0.2, turn: 0, ease: .linear), .init(atUs: 2_000_000, x: 0.5, y: 0.5, size: 0.12, opacity: 1, turn: 30, ease: .linear)]
        let scene = try XCTUnwrap(TextCardScene(note, looks: ["plain": TextLook()], atSourceUs: 1_500_000, speed: 1))
        XCTAssertEqual(scene.drawnSize, 0.12)
        XCTAssertEqual(scene.wraps, 1.5, accuracy: 1e-9)
        XCTAssertEqual(scene.scale, 0.08 / 0.12, accuracy: 1e-9)
        XCTAssertEqual(scene.place.opacity, 0.6, accuracy: 1e-9)
        note.track?[0].opacity = 1
        note.track?[1].turn = 0
        let ink = TextCardInk(), canvas = CGRect(x: 0, y: 0, width: 540, height: 960), black = CIImage(color: .black).cropped(to: canvas), context = CIContext()
        /// The first and the last lit column and row.
        let lit = [Int64(1_000_000), 2_000_000].map { us -> CGRect in
            guard let scene = TextCardScene(note, looks: ["plain": TextLook()], atSourceUs: us, speed: 1) else { return .zero }
            let drawn = Looks.drawCard(note, scene: scene, ink: ink, on: black, size: canvas.size)
            var pixels = [UInt8](repeating: 0, count: 540 * 960 * 4), box = CGRect.null
            context.render(drawn, toBitmap: &pixels, rowBytes: 540 * 4, bounds: canvas, format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB))
            for y in 0..<960 { for x in 0..<540 where pixels[(y * 540 + x) * 4] > 120 { box = box.union(CGRect(x: x, y: y, width: 1, height: 1)) } }
            return box
        }
        XCTAssertEqual(lit[1].width / lit[0].width, 3, accuracy: 0.15, "three times the size, with the same lines")
        XCTAssertEqual(lit[1].height / lit[0].height, 3, accuracy: 0.25)
        XCTAssertEqual(lit[0].midX, 270, accuracy: 6)
        // A text without a look is a plate, and it grows and turns the same way.
        note.look = nil
        note.track?[1].turn = 30
        let plate = ShownText.plate(note, atSourceUs: 1_500_000)
        XCTAssertEqual(plate.pose.turn, -15, accuracy: 1e-9)
        XCTAssertEqual(plate.note.size, 0.12)
        XCTAssertEqual(plate.note.block?.width ?? 0, 0.95, accuracy: 1e-9)
    }

    func testAZoomGoesCloserWithItsKeysInsideItsWays() {
        var edit = EditProject.whole(video: "/a.mov", durationUs: 9_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        var zoom = EditProject.Zoom(id: "z1", startUs: 0, endUs: 4_000_000, easeInMs: 0, easeOutMs: 0, target: .canvas)
        zoom.track = [.init(atUs: 0, scale: 1.2, x: 0.5, y: 0.5), .init(atUs: 2_000_000, scale: 2.2, x: 0.5, y: 0.5)]
        edit.zooms = [zoom]
        XCTAssertEqual(ZoomCurve.canvasView(atSource: 1_000_000, project: edit).scale, 1.7, accuracy: 1e-9)
        XCTAssertEqual(ZoomCurve.canvasView(atSource: 3_000_000, project: edit).scale, 2.2, accuracy: 1e-9)
        edit.zooms[0].easeInMs = 1000
        XCTAssertLessThan(ZoomCurve.canvasView(atSource: 50_000, project: edit).scale, 1.2, "it still comes in")
    }

    // MARK: The look of one for others

    func testTheLookOfOneGoesWithItsKeysToThePlaceAndTheTimeOfAnother() throws {
        var project = EditProject.whole(video: "/none.mp4", durationUs: 20_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        project.looks = ["neon": TextLook()]
        project.texts = [.init(id: "a", startUs: 1_000_000, endUs: 5_000_000, text: "One", x: 0.2, y: 0.2, size: 0.09, look: "neon", track: [.init(atUs: 1_000_000, x: 0.2, y: 0.2, opacity: 0, ease: .linear), .init(atUs: 4_000_000, x: 0.5, y: 0.2, opacity: 1, ease: .linear)]),
                         .init(id: "b", startUs: 10_000_000, endUs: 12_000_000, text: "Two", x: 0.6, y: 0.8), .init(id: "c", startUs: 0, endUs: 1_000_000, text: "Three")]
        let ops = EditorModel.lookOps(of: ItemRef(kind: "text", id: "a"), to: ["a", "b"], in: project)
        guard case .setText(let op)? = ops.first, ops.count == 1 else { return XCTFail("one op for the one other text, and none for itself: \(ops)") }
        XCTAssertEqual([op.id, op.look], ["b", "neon"])
        XCTAssertEqual(op.size, 0.09)
        XCTAssertNil(op.text, "its words stay")
        XCTAssertNil(op.x, "its place stays")
        guard case .some(let track)? = op.track.map({ $0 }) else { return XCTFail("its keys go with it") }
        let written = try XCTUnwrap(EditOp.objects(ops)[0]["track"] as? [[String: Any]], "\(track)")
        // The other one is two seconds long and gets all of the three seconds, only faster: else it would never be seen.
        XCTAssertEqual(written.map { $0["at"] as? Double }, [10, 12])
        XCTAssertEqual(written.map { $0["opacity"] as? Double }, [0, 1])
        XCTAssertEqual(written[0]["x"] as? Double ?? 0, 0.6, accuracy: 1e-9)
    }

    func testEveryKeyOpOfTheServiceIsKnownHere() { XCTAssertTrue(Set(["key", "unkey", "moveKey"]).isSubset(of: EditOp.tags)) }

    func testTheLookOfAStillTextStopsAnotherAndColoursItsMarkedWord() throws {
        var project = EditProject.whole(video: "/none.mp4", durationUs: 20_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        project.looks = ["neon": TextLook()]
        project.texts = [.init(id: "a", startUs: 1_000_000, endUs: 5_000_000, text: "One", look: "neon"),
                         .init(id: "b", startUs: 6_000_000, endUs: 8_000_000, text: "Two words", track: [.init(atUs: 6_000_000, x: 0.2, y: 0.2), .init(atUs: 7_000_000, x: 0.5, y: 0.2)]),
                         .init(id: "c", startUs: 9_000_000, endUs: 10_000_000, text: "Still")]
        project.texts?[1].accent = .init(word: 1, color: "#FF0000")
        let ops = EditOp.objects(EditorModel.lookOps(of: ItemRef(kind: "text", id: "a"), to: ["b", "c"], in: project))
        XCTAssertEqual(ops[0]["track"] as? String, "none")
        XCTAssertNil(ops[1]["track"], "nothing moves, so nothing to stop")
        let accent = try XCTUnwrap(ops[0]["accent"] as? [String: Any])
        XCTAssertEqual(accent["word"] as? Int, 1)
        XCTAssertNil(accent["color"])
        XCTAssertNil(ops[1]["accent"])
        project.texts?[0].accent = .init(word: 0, color: "#00FF00")
        let coloured = EditOp.objects(EditorModel.lookOps(of: ItemRef(kind: "text", id: "a"), to: ["b"], in: project))
        XCTAssertEqual((coloured[0]["accent"] as? [String: Any])?["color"] as? String, "#00FF00")
        XCTAssertEqual((coloured[0]["accent"] as? [String: Any])?["word"] as? Int, 1)
    }

}
