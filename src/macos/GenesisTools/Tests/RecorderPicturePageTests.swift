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

    /// The window of a clip named a lost picture nowhere but on its own page.
    func testADeskNamesThePicturesWhoseFileIsGoneUntilTheyAreBack() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("lost-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        try Data().write(to: folder.appendingPathComponent("here.png"))
        let (model, _) = link { project in
            project.source.video = folder.appendingPathComponent("movie.mp4").path
            project.layers = .init(media: [.init(id: "here", kind: .image, file: "here.png", startUs: 0, endUs: 1_000_000),
                                           .init(id: "gone", kind: .image, file: "gone.png", startUs: 0, endUs: 1_000_000)])
        }
        let desk = RecorderDesk(model)
        try await until("the look at the files") { !desk.lost.isEmpty }
        XCTAssertEqual(desk.lost.map(\.id), ["gone"])
        XCTAssertEqual(desk.lost.first?.name, "gone.png")
        try Data().write(to: folder.appendingPathComponent("gone.png"))
        let built = model.renderID
        desk.lookForFiles()
        try await until("the file that is back") { desk.lost.isEmpty }
        XCTAssertNotEqual(model.renderID, built, "the movie is built again, now with the file")
        try FileManager.default.removeItem(at: folder.appendingPathComponent("gone.png"))
        let whole = model.renderID
        desk.lookForFiles()
        try await until("the file that went away") { !desk.lost.isEmpty }
        XCTAssertNotEqual(model.renderID, whole, "the stage does not show a picture that the export would not have")
    }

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

    /// "Corner" was pressed first and a square file chosen after it: it stood partly above a wide movie.
    func testAPlaceThatIsTakenFirstFitsTheFileThatIsChosenAfterIt() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("place-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder.appendingPathComponent("from"), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let square = try XCTUnwrap(CGContext(data: nil, width: 40, height: 40, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)?.makeImage())
        let file = folder.appendingPathComponent("from/square.png")
        try XCTUnwrap(NSBitmapImageRep(cgImage: square).representation(using: .png, properties: [:])).write(to: file)
        let (model, link) = link { $0.source.video = folder.appendingPathComponent("movie.mp4").path }
        let place = try XCTUnwrap(LayerPlace.all.first { $0.id == "corner" })
        XCTAssertTrue(model.acceptLayerFile(file, in: place))
        for _ in 0..<300 where !link.sentTags.contains("layerAdd") { try await Task.sleep(for: .milliseconds(10)) }
        let op = try XCTUnwrap(link.sentOps.last), y = try XCTUnwrap(op["y"] as? Double), height = 0.3 * 16 / 9
        XCTAssertEqual(op["width"] as? Double, 0.3)
        XCTAssertEqual(y - height / 2, 0.04, accuracy: 0.001, "its room over it, and nothing above the movie")
    }

    func testANumberUnderTheHandIsOneOpAndEndsAMovement() throws {
        // Measured in the movie: many places, and none says how it is reached.
        let (model, link) = link { $0.layers?.media[0].track = (0..<20).map { .init(atUs: Int64($0) * 100_000, x: 0.1, y: 0.1, width: 0.2) } }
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

    // MARK: The preview

    func testANoteKeepsItsHandlesInTheToolOfTheNotes() throws {
        try XCTSkipUnless(RecorderSkin.isCutout, "the classic look has no tool of its own for notes")
        let (model, _) = link()
        model.tool = .notes
        XCTAssertEqual(PreviewView.handles(model), .marks)
    }

    func testAClickChoosesUnlessTheSettingSaysItOnlyPlays() throws {
        let (model, _) = link(), suite = "preview-click-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var clicks = 0
        model.onClick = { _, _ in clicks += 1; return true }
        let size = CGSize(width: 200, height: 100), at = CGPoint(x: 50, y: 50)
        XCTAssertTrue(PreviewView.clickTakes(model, at: at, size: size, alwaysChooses: false, defaults: defaults))
        defaults.set(false, forKey: PreviewView.clickSelectsKey)
        XCTAssertFalse(PreviewView.clickTakes(model, at: at, size: size, alwaysChooses: false, defaults: defaults))
        XCTAssertEqual(clicks, 1, "the picture was not asked, so the click goes on to play")
        XCTAssertTrue(PreviewView.clickTakes(model, at: at, size: size, alwaysChooses: true, defaults: defaults), "a window with no play on a click")
    }

    func testThePreviewIsComparedByWhatItShows() {
        let (model, _) = link(), (other, _) = link()
        XCTAssertTrue(PreviewView(model: model, still: nil, clickNothing: {}) == PreviewView(model: model, still: nil, clickNothing: {}))
        XCTAssertFalse(PreviewView(model: model, still: nil) == PreviewView(model: model, still: nil, clickNothing: {}))
        XCTAssertFalse(PreviewView(model: model, still: nil) == PreviewView(model: other, still: nil))
    }

    func testAPictureIsNeverShownForAnotherKeyAndAnOvertakenReadIsDropped() async {
        let pictures = LatestPicture<String, String>()
        await pictures.read("a") { "first" }
        XCTAssertEqual(pictures.picture(for: "a"), "first")
        XCTAssertNil(pictures.picture(for: "b"), "the read of b has not started: a's picture is not b's")
        var release: CheckedContinuation<Void, Never>?
        let slow = Task { await pictures.read("b") { await withCheckedContinuation { release = $0 }; return "late" } }
        while release == nil { await Task.yield() }
        XCTAssertNil(pictures.picture(for: "a"), "nothing of the old key stays while the new one is read")
        await pictures.read("c") { "third" }
        release?.resume()
        await slow.value
        XCTAssertEqual(pictures.picture(for: "c"), "third", "the read that was overtaken changes nothing")
        XCTAssertNil(pictures.picture(for: "b"))
    }

    // MARK: The rows of the classic lists

    func testARowComparesByWhatItShowsAndItsClickReadsTheElementAsItIsNow() throws {
        XCTAssertTrue(TextNoteLine(words: "Hi", range: "0:01", selected: false, choose: {}, delete: {})
            == TextNoteLine(words: "Hi", range: "0:01", selected: false, choose: {}, delete: {}))
        XCTAssertFalse(TextNoteLine(words: "Hi", range: "0:01", selected: false, choose: {}, delete: {})
            == TextNoteLine(words: "Hi", range: "0:01", selected: true, choose: {}, delete: {}))
        let (model, _) = link { $0.redactions = [.init(id: "r", startUs: 3_000_000, endUs: 4_000_000, x: 0.1, y: 0.1, width: 0.2, height: 0.2)] }
        model.toggleRedaction("r")
        XCTAssertEqual(model.selectedRedaction, "r")
        XCTAssertEqual(model.clock.outUs, 3_000_000, accuracy: 50_000)
        model.toggleRedaction("r")
        XCTAssertNil(model.selectedRedaction)
    }

}
