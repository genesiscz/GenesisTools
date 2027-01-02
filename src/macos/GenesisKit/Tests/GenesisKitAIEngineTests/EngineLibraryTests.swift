import GenesisKitAIEngine
import GenesisKitAITestSupport
import XCTest

/// The manifest alone does not keep a library apart: where the other module is built already, an import of it compiles.
final class EngineLibraryTests: XCTestCase {
    private static func isForbidden(_ module: String) -> Bool {
        (module.hasPrefix("GenesisKit") && module != "GenesisKitAIBorder") || ["SwiftUI", "AppKit"].contains(module)
    }

    func testTheEngineImportsNoScreenAndNoKitLibraryButTheBorder() throws {
        let files = try KitSources.swiftFiles(in: ["Sources/GenesisKitAIEngine"])

        XCTAssertFalse(files.isEmpty, "the engine's folder was not read")
        XCTAssertEqual(KitSources.forbiddenImports(in: files, isForbidden: Self.isForbidden), [])
    }

    func testAnImportIsSeenInEachForm() {
        let text = """
        // import AppKit is only named here
        import Foundation
        @preconcurrency import AppKit
        package import GenesisKitBase
        import GenesisKitAIBorder
        @_spi(Release) import struct GenesisKit.Badge
            import SwiftUI
        let important = 1
        """

        XCTAssertEqual(KitSources.imports(in: text), ["Foundation", "AppKit", "GenesisKitBase", "GenesisKitAIBorder", "GenesisKit", "SwiftUI"])
        XCTAssertEqual(
            KitSources.forbiddenImports(in: [.init(path: "Turn.swift", text: text)], isForbidden: Self.isForbidden),
            ["AppKit", "GenesisKitBase", "GenesisKit", "SwiftUI"].map { "Turn.swift imports \($0)" })
    }
}
