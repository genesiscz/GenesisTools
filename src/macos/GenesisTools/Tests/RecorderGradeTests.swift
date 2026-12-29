import AppKit
import CoreImage
import XCTest
@testable import GenesisToolsRecorder

/// grade.cases.json (grade.ts) holds the Swift colour to the TypeScript one.
final class RecorderGradeTests: XCTestCase {
    private struct Cases: Decodable {
        struct Preset: Decodable {
            let id: String
            let title: String
            let values: GradeValues
        }

        struct At: Decodable {
            let us: Int64
            let values: GradeValues?
        }

        let presets: [Preset]
        let grade: EditProject.Grade
        let at: [At]
    }

    private func cases() throws -> Cases {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../utils/recording-editor/grade.cases.json").standardizedFileURL
        return try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url))
    }

    func testReadyGradesAndTimesAreTheOnesOfTheCases() throws {
        let cases = try cases()
        XCTAssertEqual(GradePreset.all.map { $0.id }, cases.presets.map { $0.id })
        XCTAssertEqual(GradePreset.all.map { $0.title }, cases.presets.map { $0.title })
        XCTAssertEqual(GradePreset.all.map { $0.values }, cases.presets.map { $0.values })
        for row in cases.at { XCTAssertEqual(cases.grade.values(atSourceUs: row.us), row.values, "at \(row.us)") }
    }

    private func pixel(_ image: CIImage) -> [UInt8] {
        var bytes = [UInt8](repeating: 0, count: 4)
        CIContext().render(image, toBitmap: &bytes, rowBytes: 4, bounds: CGRect(x: 0, y: 0, width: 1, height: 1), format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB))
        return bytes
    }

    func testSaturationZeroIsGreyAndNothingElseMovesTheOtherWay() {
        let orange = CIImage(color: CIColor(red: 0.8, green: 0.45, blue: 0.2)).cropped(to: CGRect(x: 0, y: 0, width: 4, height: 4))
        let grey = pixel(GradeValues(saturation: 0).draw(on: orange))
        XCTAssertLessThanOrEqual(abs(Int(grey[0]) - Int(grey[1])), 1)
        XCTAssertLessThanOrEqual(abs(Int(grey[1]) - Int(grey[2])), 1)
        let before = pixel(orange), warm = pixel(GradeValues(warmth: 0.5).draw(on: orange)), bright = pixel(GradeValues(exposure: 0.5).draw(on: orange))
        XCTAssertGreaterThan(Int(warm[0]) - Int(warm[2]), Int(before[0]) - Int(before[2]))
        XCTAssertGreaterThan(bright[1], before[1])
        XCTAssertEqual(pixel(GradeValues.neutral.draw(on: orange)), before)
    }

    @MainActor
    func testTheKeyOfTheComparisonIsOfItsWindowAndItsReleaseAlwaysEndsIt() {
        let key = CompareKey(), own = NSObject(), other = NSObject()
        key.window = own
        var shown: [Bool] = []
        let press = { (isDown: Bool, window: AnyObject, modifiers: NSEvent.ModifierFlags, isTyping: Bool) in
            key.take(.init(isDown: isDown, characters: "\\", keyCode: 42, modifiers: modifiers, window: window, isTyping: isTyping), show: { shown.append($0) })
        }
        XCTAssertFalse(press(true, other, [], false), "another window keeps its key")
        XCTAssertFalse(press(true, own, .command, false))
        XCTAssertFalse(press(true, own, [], true))
        XCTAssertEqual(shown, [])
        XCTAssertTrue(press(true, own, [], false))
        XCTAssertTrue(press(false, own, .command, true), "the release with a key held and in a field")
        XCTAssertEqual(shown, [true, false])
        XCTAssertFalse(press(false, own, [], false), "a release without its press goes on")
        XCTAssertTrue(press(true, own, [], false))
        key.release { shown.append($0) }
        XCTAssertEqual(shown, [true, false, true, false])
    }

    @MainActor
    func testGradePicturesThatDidNotComeSaySo() async {
        let project = EditProject.whole(video: "/none.mp4", durationUs: 20_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        let model = EditorModel.on(FakeServiceLink(project: project), store: ProjectStore(url: FileManager.default.temporaryDirectory.appendingPathComponent("grade-\(UUID().uuidString).json")))
        let pictures = GradePictures()
        await pictures.show(model)
        XCTAssertNotNil(pictures.failure)
        XCTAssertTrue(pictures.graded.isEmpty)
    }

}
