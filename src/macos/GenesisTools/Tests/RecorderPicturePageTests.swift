import CoreImage
import GenesisKitEditing
import SwiftUI
import XCTest
@testable import GenesisToolsRecorder

/// The Picture and Hide tools: where a layer stands, which part of it is shown, its shadow, and the numbers of a hidden part.
@MainActor
final class RecorderPicturePageTests: XCTestCase {
    private func link(_ change: (inout EditProject) -> Void = { _ in }) -> (EditorModel, FakeServiceLink) {
        var project = EditProject.whole(video: "/none.mp4", durationUs: 20_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        project.layers = .init(media: [.init(id: "l", kind: .image, file: "logo.png", startUs: 1_000_000, endUs: 5_000_000)])
        change(&project)
        let link = FakeServiceLink(project: project)
        return (EditorModel.on(link, store: ProjectStore(url: FileManager.default.temporaryDirectory.appendingPathComponent("picture-\(UUID().uuidString).json"))), link)
    }

    private func layer(_ model: EditorModel) throws -> EditProject.MediaLayer { try XCTUnwrap(model.project.layers?.media.first) }

    // MARK: Places

    func testAPlaceKeepsItsRoomOnAWideAndOnAnUprightPicture() throws {
        for canvas in [16.0 / 9, 9.0 / 16, 1] {
            for place in LayerPlace.all {
                let aspect = 4.0 / 3, middle = place.middle(aspect: aspect, canvas: canvas), height = place.width * canvas / aspect
                XCTAssertGreaterThanOrEqual(middle.x - place.width / 2, -0.0001, place.id)
                XCTAssertLessThanOrEqual(middle.x + place.width / 2, 1.0001, place.id)
                if place.id != "full" { XCTAssertGreaterThanOrEqual(middle.y - height / 2, 0, place.id) }
                var layer = EditProject.MediaLayer(id: "l", kind: .image, file: "a.png", startUs: 0, endUs: 1)
                (layer.x, layer.y, layer.width) = (middle.x, middle.y, place.width)
                XCTAssertEqual(LayerPlace.all.filter { $0.fits(layer, aspect: aspect, canvas: canvas) }.map(\.id), [place.id])
            }
        }
    }

    func testANumberUnderTheHandIsOneOpAndEndsAMovement() throws {
        let (model, link) = link { $0.layers?.media[0].track = [.init(atUs: 0, x: 0.1, y: 0.1, width: 0.2)] }
        model.changeLayer("l") { $0.shadow = 0.3 }
        model.changeLayer("l") { $0.shadow = 0.6 }
        XCTAssertNotNil(try layer(model).track, "a shadow leaves it moving")
        model.changeLayer("l") { $0.x = 0.8 }
        XCTAssertNil(try layer(model).track)
        model.finishGesture()
        XCTAssertEqual(link.count("gesture.commit"), 1)
        XCTAssertEqual(link.sentTags, ["layer"])
        XCTAssertEqual(link.sentOps[0]["shadow"] as? Double, 0.6)
        XCTAssertEqual(link.sentOps[0]["x"] as? Double, 0.8)
        XCTAssertNil(link.sentOps[0]["width"])
    }

    // MARK: The part that is shown

    func testACropStaysInThePictureAndAllOfItIsNone() {
        let size = CGSize(width: 200, height: 100), start = CGRect(x: 40, y: 20, width: 100, height: 50)
        XCTAssertEqual(PictureCrop.moved(start, CGSize(width: 500, height: -500), in: size), CGRect(x: 100, y: 0, width: 100, height: 50))
        XCTAssertEqual(PictureCrop.pulled(start, .topLeft, CGSize(width: -10, height: 10), in: size), CGRect(x: 30, y: 30, width: 110, height: 40))
        XCTAssertEqual(PictureCrop.pulled(start, .bottomRight, CGSize(width: -500, height: -500), in: size), CGRect(x: 40, y: 20, width: 10, height: 5), "something is left to take hold of")
        XCTAssertEqual(PictureCrop.crop(start, in: size), .init(x: 0.2, y: 0.2, width: 0.5, height: 0.5))
        XCTAssertNil(PictureCrop.crop(CGRect(origin: .zero, size: size), in: size))
    }

    // MARK: The shadow

    func testAShadowIsUnderThePictureAndHasItsShape() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("shadow-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        // The left half is red and the right one is empty, as in a cut-out picture.
        let context = CIContext(), canvas = CGSize(width: 400, height: 400), whole = CGRect(x: 0, y: 0, width: 200, height: 200)
        let half = CIImage(color: CIColor(red: 1, green: 0, blue: 0)).cropped(to: CGRect(x: 0, y: 0, width: 100, height: 200)).composited(over: CIImage(color: .clear).cropped(to: whole))
        try context.writePNGRepresentation(of: half, to: folder.appendingPathComponent("half.png"), format: .RGBA8, colorSpace: XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB)))
        var project = EditProject.whole(video: folder.appendingPathComponent("none.mp4").path, durationUs: 2_000_000, width: 400, height: 400, cursor: nil, recording: nil)
        var layer = EditProject.MediaLayer(id: "l", kind: .image, file: "half.png", startUs: 0, endUs: 2_000_000)
        layer.width = 0.5
        project.layers = .init(media: [layer])
        let media = await MediaLayers(project: project, warnings: RenderWarnings()), white = CIImage(color: .white).cropped(to: CGRect(origin: .zero, size: canvas))
        let level = { (picture: CIImage, x: Int, y: Int) -> Int in
            var pixel = [UInt8](repeating: 0, count: 4)
            context.render(picture, toBitmap: &pixel, rowBytes: 4, bounds: CGRect(x: x, y: y, width: 1, height: 1), format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB))
            return Int(pixel[1])
        }
        let plain = media.draw(layer, at: 0, on: white, canvas: canvas)
        layer.shadow = 1
        let shaded = media.draw(layer, at: 0, on: white, canvas: canvas)
        // Under the red half, a little lower than it (Core Image counts from the bottom; the layer stands at 100 to 300).
        XCTAssertEqual(level(plain, 150, 94), 255)
        XCTAssertLessThan(level(shaded, 150, 94), 200, "dark right under the picture")
        XCTAssertGreaterThan(level(shaded, 280, 94), 245, "and no box under the empty half")
        XCTAssertEqual(level(shaded, 150, 200), level(plain, 150, 200), "nothing of it is on the picture")
    }

    // MARK: Hidden parts

    func testAStyleMakesANewPartOrChangesTheChosenOne() {
        let (model, link) = link { $0.redactions = [.init(id: "r", startUs: 0, endUs: 1_000_000, x: 0.1, y: 0.1, width: 0.2, height: 0.2)] }
        model.updateRedaction("r") { $0.style = .black }
        model.finishGesture()
        XCTAssertEqual(link.sentTags, ["setRedaction"])
        XCTAssertEqual(link.sentOps[0]["style"] as? String, "black")
        XCTAssertEqual(HidePage.name(.init(id: "x", startUs: 0, endUs: 1, x: 0, y: 0, width: 1, height: 1, style: .pixelate)), "Pixels")
        XCTAssertEqual(HidePage.name(.init(id: "x", startUs: 0, endUs: 1, x: 0, y: 0, width: 1, height: 1, label: "A token")), "A token")
    }

    func testTheCardsBelongToThePictureTool() {
        var before = EditProject.whole(video: "/none.mp4", durationUs: 1, width: 1, height: 1, cursor: nil, recording: nil), after = before
        after.cards = .init(intro: .init(title: "Hello"))
        XCTAssertEqual(EditorModel.changeName(from: before, to: after).tool, .picture)
        before.cards = after.cards
        XCTAssertEqual(PicturePage.tool(link { $0.cards = after.cards }.0).says(link().0.toolContext)?.contains("an intro"), true)
    }
}
