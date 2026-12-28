import XCTest
@testable import GenesisToolsRecorder

/// check() lays texts out and counts frames on the export's canvas and rate from exportPlanOf (project.ts), a mirror
/// of EditRenderer.plannedOutput. export-size.cases.json pins the rule: recording-editor.test.ts holds exportPlanOf to
/// it, and this test holds plannedOutput to the same rows, so a change on one side fails until the other follows.
final class RecorderHuntR2CheckExportCanvasTests: XCTestCase {
    func testPlannedOutputGivesTheCanvasAndRateTheCasesRecord() throws {
        let file = try JSONDecoder().decode(ExportSizeCases.self, from: Data(contentsOf: Self.casesURL))
        XCTAssertFalse(file.cases.isEmpty)
        for row in file.cases {
            var settings = EditProject.ExportSettings()
            settings.codec = row.export.codec == "hevc" ? .hevc : .h264
            settings.maxHeight = row.export.maxHeight
            settings.size = row.export.size.map { EditProject.OutputSize(width: $0.width, height: $0.height) }
            let aspect = row.aspect.flatMap { EditProject.CanvasAspect(rawValue: $0) }
            let plan = EditRenderer.plannedOutput(export: settings,
                                                  source: CGSize(width: row.source.width, height: row.source.height),
                                                  aspect: aspect, nominalFps: row.nominalFps)
            XCTAssertEqual(plan.fps, row.fps, row.name)
            XCTAssertEqual(plan.canvas, CGSize(width: row.canvas.width, height: row.canvas.height), row.name)
        }
    }

    /// A 1080 × 1920 movie at 9:16 was drawn at 608 × 1080 and made larger again: soft, with a line of the background at
    /// the edges. The cases hold the canvas; this holds the picture that the renderer draws on it.
    func testAnUprightMovieOnAnUprightCanvasIsDrawnWithAllItsPixels() {
        let asked = EditProject.OutputSize(width: 1080, height: 1920)
        let full = CGSize(width: 1080, height: 1920)
        let filling: [(source: CGSize, maxHeight: Int, fixed: EditProject.OutputSize?, size: CGSize)] = [
            (full, 0, nil, full), (full, 0, asked, full), (full, 1080, nil, full),
            (full, 720, nil, CGSize(width: 720, height: 1280)),
            (CGSize(width: 720, height: 1280), 0, nil, CGSize(width: 720, height: 1280)),
            (CGSize(width: 720, height: 1280), 0, asked, full),
            // 9:16 up to the rounding: a cut out of a 1080p stream, and odd sides.
            (CGSize(width: 608, height: 1080), 0, asked, full),
            (CGSize(width: 1081, height: 1921), 0, nil, full), (CGSize(width: 1081, height: 1921), 1080, nil, full),
            (CGSize(width: 1081, height: 1921), 0, asked, full),
        ]
        var frame = EditProject.Frame()
        frame.padding = 0
        for row in filling {
            let sizes = EditRenderer.outputSizes(source: row.source, maxHeight: row.maxHeight, aspect: .portrait, fixed: row.fixed)
            XCTAssertEqual(sizes.canvas, row.size, "\(row)")
            XCTAssertEqual(sizes.picture, row.size, "\(row)")
            let placement = Looks.framePlacement(frame, picture: sizes.picture, canvas: sizes.canvas)
            XCTAssertEqual(placement.inner, CGRect(origin: .zero, size: row.size), "no line of the background: \(row)")
        }
    }

    /// Another shape than the canvas's: the whole movie is on it, and a wide or square movie keeps the sizes it had.
    func testAMovieOfAnotherShapeKeepsItsPixelsAndAWideOneItsSizes() {
        let rows: [(source: CGSize, aspect: EditProject.CanvasAspect, fixed: EditProject.OutputSize?, picture: CGSize, canvas: CGSize)] = [
            (CGSize(width: 1080, height: 1350), .portrait, nil, CGSize(width: 1080, height: 1350), CGSize(width: 1080, height: 1920)),
            (CGSize(width: 886, height: 1920), .portrait, nil, CGSize(width: 886, height: 1920), CGSize(width: 1080, height: 1920)),
            (CGSize(width: 1920, height: 1080), .portrait, nil, CGSize(width: 1920, height: 1080), CGSize(width: 1080, height: 1920)),
            (CGSize(width: 1920, height: 1080), .portrait, .init(width: 1080, height: 1920), CGSize(width: 1920, height: 1080),
             CGSize(width: 1080, height: 1920)),
            (CGSize(width: 1080, height: 1080), .portrait, nil, CGSize(width: 1080, height: 1080), CGSize(width: 1080, height: 1920)),
            (CGSize(width: 1080, height: 1920), .wide, nil, CGSize(width: 1080, height: 1920), CGSize(width: 3412, height: 1920)),
            (CGSize(width: 1080, height: 1920), .wide, .init(width: 1920, height: 1080), CGSize(width: 608, height: 1080),
             CGSize(width: 1920, height: 1080)),
        ]
        for row in rows {
            let sizes = EditRenderer.outputSizes(source: row.source, maxHeight: 0, aspect: row.aspect, fixed: row.fixed)
            XCTAssertEqual(sizes.picture, row.picture, "\(row)")
            XCTAssertEqual(sizes.canvas, row.canvas, "\(row)")
        }
    }

    private static var casesURL: URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("utils/recording-editor/export-size.cases.json")
    }
}

/// export-size.cases.json: a source, export settings, a frame aspect and a movie rate, with the canvas and the rate.
private struct ExportSizeCases: Decodable {
    struct Size: Decodable {
        var width: Double
        var height: Double
    }

    struct Side: Decodable {
        var width: Int?
        var height: Int?
    }

    struct Export: Decodable {
        var codec: String
        var maxHeight: Int
        var size: Side?
    }

    struct Row: Decodable {
        var name: String
        var source: Size
        var export: Export
        var aspect: String?
        var nominalFps: Double
        var fps: Double
        var canvas: Size
    }

    var cases: [Row]
}
