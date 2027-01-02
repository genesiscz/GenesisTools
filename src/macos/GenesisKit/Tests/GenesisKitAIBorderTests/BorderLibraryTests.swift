import GenesisKitAIBorder
import GenesisKitAITestSupport
import XCTest

/// The border is what every other assistant library stands on, so it takes nothing with it: no screen framework and no library
/// of its own. CoreGraphics is there for the frame of a window alone.
final class BorderLibraryTests: XCTestCase {
    func testTheBorderImportsNoModuleButFoundationCryptoKitAndCoreGraphics() throws {
        let files = try KitSources.swiftFiles(in: ["Sources/GenesisKitAIBorder"])

        XCTAssertFalse(files.isEmpty, "the border's folder was not read")
        XCTAssertEqual(KitSources.forbiddenImports(in: files) { !["Foundation", "CryptoKit", "CoreGraphics"].contains($0) }, [])
    }
}
