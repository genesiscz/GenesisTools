import GenesisKitEditing
import SwiftUI
import XCTest
@testable import GenesisToolsRecorder

/// The editor in the look of the Clips window. What the classic look draws is compared picture by picture, not here.
final class RecorderLookTests: XCTestCase {
    func testTheLookIsColourfulUntilSomebodySaysClassic() throws {
        let suite = "recorder.look.\(UUID().uuidString)", defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
        XCTAssertEqual(EditorLook.load(defaults), .cutout)
        defaults.set("classic", forKey: EditorLook.key)
        XCTAssertEqual(EditorLook.load(defaults).skin, .classic)
        defaults.set("a look of tomorrow", forKey: EditorLook.key)
        XCTAssertEqual(EditorLook.load(defaults), .cutout)
    }

    func testABlockSaysItsValueInWords() {
        func label(_ kind: EffectKind, _ label: String) -> String { EffectItem(id: "1", kind: kind, startUs: 0, endUs: 1, label: label, lane: nil).plainLabel }
        XCTAssertEqual(label(.zoom, "Zoom 200%"), "Zoom 2.0×")
        XCTAssertEqual(label(.zoom, "Zoom 135%"), "Zoom 1.4×")
        XCTAssertEqual(label(.hide, "Blur"), "Hidden: blur")
        XCTAssertEqual(label(.speed, speedLabel(2)), "Twice as fast")
        XCTAssertEqual(label(.speed, speedLabel(1.5)), "Speed 1.5×")
        XCTAssertEqual(label(.text, "100% sure"), "100% sure", "his own words stay as he wrote them")
    }

    func testTheHillStandsOnTheWholePieceAndKeepsItsQuietParts() {
        let piece = WaveformBars.Piece(x: 20, width: 400)
        let hill = WaveformBars.hill(piece, index: 0, height: 50) { _, from, _ in .init(from < 0.5 ? 1 : 0.2, muted: from >= 0.75) }
        let whole = hill.sounding.boundingBox.union(hill.muted.boundingBox)
        XCTAssertEqual(whole.minX, 20, accuracy: 0.5)
        XCTAssertEqual(whole.maxX, 420, accuracy: 0.5)
        XCTAssertEqual(whole.maxY, 50, accuracy: 0.01, "it stands on the ground")
        XCTAssertEqual(whole.minY, 0, accuracy: 0.5)
        XCTAssertEqual(hill.muted.boundingBox.minX, 320, accuracy: 4)
        XCTAssertGreaterThan(hill.muted.boundingBox.minY, 35)
        let window = WaveformBars.hill(piece, index: 0, height: 50, window: 0...100) { _, _, _ in .init(1) }
        XCTAssertLessThan(window.sounding.boundingBox.maxX, 140, "only what is on screen is built")
        XCTAssertTrue(WaveformBars.hill(piece, index: 0, height: 50, window: 600...700) { _, _, _ in .init(1) }.sounding.isEmpty)
    }
}
