import AVFoundation
import CoreImage
import XCTest
@testable import GenesisToolsRecorder

/// A layer that shows a part of the movie itself, and the frame's camera path.
final class RecorderMoviePartTests: XCTestCase {
    func testTheCameraPathIsWhatTypeScriptComputes() throws {
        struct Cases: Decodable {
            struct Row: Decodable { let atUs: Int64; let x: Double; let y: Double }
            let track: [EditProject.FocusKey]
            let cases: [Row]
        }
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../utils/recording-editor/focus-track.cases.json").standardizedFileURL
        let file = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url))
        for row in file.cases {
            let point = try XCTUnwrap(FocusTrack.point(file.track, atUs: row.atUs))
            XCTAssertEqual(point.x, row.x, accuracy: 1e-6, "x at \(row.atUs)")
            XCTAssertEqual(point.y, row.y, accuracy: 1e-6, "y at \(row.atUs)")
        }
        XCTAssertNil(FocusTrack.point([], atUs: 0))
    }

    func testTheCameraPathMovesACoverCropAndAGrownPicture() throws {
        let picture = CGSize(width: 1920, height: 1080), canvas = CGSize(width: 1080, height: 1920)
        var frame = EditProject.Frame(aspect: .portrait, fit: .cover, padding: 0)
        let cover = Looks.framePlacement(frame, picture: picture, canvas: canvas, kept: CGPoint(x: 0.7, y: 0.5))
        XCTAssertEqual(try XCTUnwrap(cover.crop).midX, 0.7 * 1920, accuracy: 0.5)
        frame.fit = nil
        frame.layout = .init(align: .bottom, scale: 1.9)
        let grown = Looks.framePlacement(frame, picture: picture, canvas: canvas, kept: CGPoint(x: 0.6, y: 0.5))
        XCTAssertEqual(try XCTUnwrap(grown.crop).midX, 0.6 * 1920, accuracy: 0.5)
        XCTAssertEqual(grown.inner.minY, 0, accuracy: 0.5)
    }

    /// The crop counts from the top left and Core Image from the bottom: the drawn part must be the top right corner.
    func testAMoviePartDrawsItsCropAndNothingElse() async throws {
        let white = CIImage(color: .white).cropped(to: CGRect(x: 0, y: 0, width: 160, height: 90))
        let corner = CIImage(color: .red).cropped(to: CGRect(x: 120, y: 60, width: 40, height: 30))
        let movie = corner.composited(over: white)
        let canvas = CGSize(width: 90, height: 160)
        let base = CIImage(color: .blue).cropped(to: CGRect(origin: .zero, size: canvas))
        let project = EditProject.whole(video: "/tmp/none.mp4", durationUs: 1_000_000, width: 160, height: 90, cursor: nil, recording: nil)
        var layer = EditProject.MediaLayer(id: "face", kind: .video, file: "none.mp4", startUs: 0, endUs: 500_000)
        layer.source = .movie
        layer.crop = .init(x: 0.75, y: 0, width: 0.25, height: 1.0 / 3)
        layer.width = 1
        layer.y = 67.5 / 2 / 160
        let layers = await MediaLayers(project: project, warnings: RenderWarnings())
        let drawn = layers.draw(layer, at: 0, on: base, canvas: canvas, movie: movie)
        XCTAssertEqual(colour(drawn, x: 45, fromTop: 30, canvas: canvas), [255, 0, 0])
        XCTAssertEqual(colour(drawn, x: 0, fromTop: 0, canvas: canvas), [255, 0, 0], "no soft line at the canvas edge")
        XCTAssertEqual(colour(drawn, x: 45, fromTop: 80, canvas: canvas), [0, 0, 255], "the picture under it")
        let after = layers.draw(layer, at: 500_000, on: base, canvas: canvas, movie: movie)
        XCTAssertEqual(colour(after, x: 45, fromTop: 30, canvas: canvas), [0, 0, 255], "its span is over")
    }

    /// The background of a wide picture is the light of its room: lifted, without the shape of anything, darker than the
    /// lamp. A cover over a part of the picture has no edge that anybody could see.
    func testASoftCopyKeepsTheLightAndNoShapeAndACoverFadesOut() async throws {
        let canvas = CGSize(width: 160, height: 90)
        let dark = CIImage(color: CIColor(red: 0.1, green: 0.1, blue: 0.1)).cropped(to: CGRect(origin: .zero, size: canvas))
        let movie = CIImage(color: .white).cropped(to: CGRect(x: 65, y: 30, width: 30, height: 30)).composited(over: dark)
        let base = CIImage(color: .blue).cropped(to: CGRect(origin: .zero, size: canvas))
        let project = EditProject.whole(video: "/tmp/none.mp4", durationUs: 1_000_000, width: 160, height: 90, cursor: nil, recording: nil)
        let layers = await MediaLayers(project: project, warnings: RenderWarnings())
        var layer = EditProject.MediaLayer(id: "copy", kind: .video, file: "none.mp4", startUs: 0, endUs: 500_000)
        layer.source = .movie
        layer.crop = .init(x: 0, y: 0, width: 1, height: 1)
        layer.width = 1
        layer.soft = 0.6
        let soft = layers.draw(layer, at: 0, on: base, canvas: canvas, movie: movie)
        let row = (0..<160).map { Int(colour(soft, x: $0, fromTop: 45, canvas: canvas)[0]) }
        XCTAssertGreaterThan(row[2], 30, "the dark wall is lifted")
        XCTAssertLessThan(try XCTUnwrap(row.max()), 190, "white words stay readable on it")
        XCTAssertLessThan(try XCTUnwrap(zip(row, row.dropFirst()).map { abs($0 - $1) }.max()), 8, "no edge of the lamp is left")

        layer.width = 0.5
        layer.soft = 0.18
        layer.corner = 0.22
        let cover = layers.draw(layer, at: 0, on: base, canvas: canvas, movie: movie)
        XCTAssertGreaterThan(colour(cover, x: 80, fromTop: 45, canvas: canvas)[0], 90, "it covers what lies under it")
        XCTAssertGreaterThan(colour(cover, x: 41, fromTop: 45, canvas: canvas)[2], 170, "its rim lets the picture through")
        XCTAssertEqual(colour(cover, x: 20, fromTop: 45, canvas: canvas), [0, 0, 255], "beside it nothing changes")
    }

    func testASlowSecondPassIsMarkedAsAReplay() {
        var project = EditProject.whole(video: "/tmp/none.mp4", durationUs: 4_000_000, width: 160, height: 90, cursor: nil, recording: nil)
        project.autoSpeed = .init()
        project.clips = [.init(id: "a", fromUs: 0, toUs: 4_000_000), .init(id: "b", fromUs: 2_000_000, toUs: 4_000_000, speed: 0.5)]
        XCTAssertNil(SpeedBadge.badge(atOutput: 3_000_000, project: project))
        XCTAssertEqual(SpeedBadge.badge(atOutput: 6_000_000, project: project)?.speed, 0.5)
        XCTAssertEqual(SpeedBadge.label(0.5), "⏪ REPLAY")
        project.clips[0].toUs = 2_000_000
        XCTAssertNil(SpeedBadge.badge(atOutput: 4_000_000, project: project), "slow motion that plays once is no replay")
    }

    private func colour(_ image: CIImage, x: Int, fromTop y: Int, canvas: CGSize) -> [UInt8] {
        var pixel = [UInt8](repeating: 0, count: 4)
        let context = CIContext(options: [.workingColorSpace: NSNull(), .outputColorSpace: NSNull()])
        context.render(image, toBitmap: &pixel, rowBytes: 4, bounds: CGRect(x: x, y: Int(canvas.height) - 1 - y, width: 1, height: 1),
                       format: .RGBA8, colorSpace: nil)
        return Array(pixel.prefix(3))
    }
}
