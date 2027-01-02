import GenesisKitAIAssistant
import GenesisKitAIAssistantComponents
import GenesisKitAITestSupport
import XCTest

final class AssistantLibraryTests: XCTestCase {
    private static let folders = [
        "Sources/GenesisKitAIBorder", "Sources/GenesisKitAIEngine", "Sources/GenesisKitAIAssistantComponents",
        "Sources/GenesisKitAIAssistant", "Sources/GenesisKitAITestSupport", "Tests/GenesisKitAIBorderTests",
        "Tests/GenesisKitAIEngineTests", "Tests/GenesisKitAIAssistantTests",
    ]

    /// An app with a server of its own takes the screens and no engine. An app that takes the screens compiles no viewer, no
    /// diagrams and no hub.
    func testTheScreensImportNoEngineAndNotTheWholeKit() throws {
        let screens = try KitSources.swiftFiles(in: ["Sources/GenesisKitAIAssistantComponents", "Sources/GenesisKitAIAssistant"])
        let blocks = screens.filter { $0.path.hasPrefix("Sources/GenesisKitAIAssistantComponents/") }

        XCTAssertFalse(blocks.isEmpty, "the folder of the building blocks was not read")
        XCTAssertGreaterThan(screens.count, blocks.count, "the folder of the whole assistant was not read")
        XCTAssertEqual(KitSources.forbiddenImports(in: screens) { ["GenesisKitAIEngine", "GenesisKit"].contains($0) }, [])
        XCTAssertEqual(KitSources.forbiddenImports(in: blocks) { $0 == "GenesisKitAIAssistant" }, [])
    }

    func testACopiedFileSaysWhereItComesFromInFull() throws {
        let files = try KitSources.swiftFiles(in: Self.folders).filter { !$0.path.hasSuffix("/AssistantLibraryTests.swift") }

        XCTAssertEqual(CopiedHeader.broken(in: files.filter { !$0.path.hasSuffix("/CopiedHeader.swift") }), [])
    }

    func testAHeaderThatLacksAPartIsRefused() {
        let commit = String(repeating: "0a1b2c3d", count: 5)
        let whole = "// Copied from Rewinder/apps/demo/Ask/Skeleton.swift at 2027-01-01T22:45:07+01:00 at commit hash \(commit)"

        XCTAssertTrue(CopiedHeader.isWhole(whole))

        for broken in [
            whole.replacingOccurrences(of: "Rewinder/", with: "/Volumes/work/Rewinder/"),
            whole.replacingOccurrences(of: "+01:00", with: ""),
            whole.replacingOccurrences(of: "T22:45:07+01:00", with: " 22:45"),
            whole.replacingOccurrences(of: commit, with: "0a1b2c3d"),
        ] {
            XCTAssertFalse(CopiedHeader.isWhole(broken), broken)
            XCTAssertEqual(CopiedHeader.broken(in: [.init(path: "Skeleton.swift", text: broken + "\nimport SwiftUI\n")]).count, 1)
        }
    }
}
