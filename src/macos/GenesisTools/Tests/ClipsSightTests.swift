import GenesisKitTestSupport
import XCTest
@testable import GenesisToolsClips

/// Where he is in a recording that nobody scanned. The boxes are 0...1 from the top left.
final class ClipsSightTests: XCTestCase {
    private let corner = ClipsBox(x: 0.74, y: 0.7, width: 0.26, height: 0.3)
    private func seen(_ faces: CGRect..., camera: ClipsBox?) -> CameraSight.Seen { CameraSight.seen(faces, camera: camera, aspect: 16.0 / 9) }

    func testHeSitsInTheCornerThatIsKnownForHim() {
        let game = CGRect(x: 0.3, y: 0.3, width: 0.05, height: 0.09), own = CGRect(x: 0.84, y: 0.78, width: 0.06, height: 0.12)
        XCTAssertEqual(seen(game, own, camera: corner), .corner)
    }

    func testAFaceThatFillsThePictureIsShownWhole() {
        guard case .large(let part) = seen(CGRect(x: 0.5, y: 0.2, width: 0.2, height: 0.36), camera: corner) else { return XCTFail("he fills the picture") }
        XCTAssertEqual(part.height, 1)
        XCTAssertEqual(part.x + part.width / 2, 0.6, accuracy: 0.001)
        XCTAssertEqual(part.width * 16 / 9, 9.0 / 16, accuracy: 0.001, "as wide as the stage is, so that nothing is pressed")
        guard case .large(let edge) = seen(CGRect(x: 0.86, y: 0.5, width: 0.14, height: 0.3), camera: corner) else { return XCTFail("larger than his corner") }
        XCTAssertLessThanOrEqual(edge.x + edge.width, 1.0001)
    }

    func testAnUnknownCornerIsFoundByHisFace() {
        guard case .small(let part) = seen(CGRect(x: 0.8, y: 0.75, width: 0.05, height: 0.1), camera: nil) else { return XCTFail("the largest face is he") }
        XCTAssertTrue(part.x < 0.8 && part.x + part.width > 0.85 && part.y < 0.75 && part.y + part.height > 0.85 && part.y + part.height <= 1.0001)
        XCTAssertEqual(seen(CGRect(x: 0.4, y: 0.4, width: 0.02, height: 0.03), camera: nil), .nobody, "a face on a poster in the game")
    }

    func testEachReasonOfAMomentIsASentenceOfItsOwn() {
        XCTAssertEqual(["they called it \"xddd\"", "9 people laughed in chat", "he said \"no.\""].map(RecordingPanel.sentence).joined(separator: " "),
                       "They called it \"xddd\". 9 people laughed in chat. He said \"no.\"")
    }

    func testThePictureStaysWhileNobodyIsSeen() {
        XCTAssertEqual(seen(camera: corner), .nobody)
        let other = CGRect(x: 0.2, y: 0.2, width: 0.05, height: 0.1)
        XCTAssertEqual(seen(other, camera: corner), .nobody, "somebody in the game is not he")
        guard case .small = CameraSight.seen([other], camera: corner, isSure: false, aspect: 16.0 / 9) else { return XCTFail("nobody said that this corner is his camera") }
    }
}
