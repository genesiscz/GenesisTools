import AppKit
import GenesisKitTestHooks
import XCTest

/// The sandbox that GenesisKitTestHome.m puts around every Swift test process.
final class TestHomeTests: XCTestCase {
    func testTheToolsHomeIsATemporaryFolder() throws {
        let home = try XCTUnwrap(ProcessInfo.processInfo.environment["GENESIS_TOOLS_HOME"])
        XCTAssertTrue(home.hasPrefix(FileManager.default.temporaryDirectory.path), home)
    }

    func testASuiteWithAPlainNameLeavesNoPreferencesFile() throws {
        let name = "test-home-probe-\(UUID().uuidString)"
        let suite = try XCTUnwrap(UserDefaults(suiteName: name))
        suite.set("kept", forKey: "key")
        suite.synchronize()

        // It still works as a suite: a second instance reads it, and removing the domain empties it.
        XCTAssertEqual(UserDefaults(suiteName: name)?.string(forKey: "key"), "kept")
        XCTAssertEqual(suite.persistentDomain(forName: name)?["key"] as? String, "kept")
        suite.removePersistentDomain(forName: name)
        XCTAssertNil(UserDefaults(suiteName: name)?.string(forKey: "key"))

        let preferences = NSHomeDirectory() + "/Library/Preferences/\(name).plist"
        XCTAssertFalse(FileManager.default.fileExists(atPath: preferences))
    }

    func testTheGeneralPasteboardIsNotTheUsers() {
        XCTAssertNotEqual(NSPasteboard.general.name, .general)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString("only here", forType: .string)
        XCTAssertEqual(NSPasteboard.general.string(forType: .string), "only here")
    }

    func testAStartedProgramKnowsThatItBelongsToATest() throws {
        let program = Process()
        let output = Pipe()
        program.executableURL = URL(fileURLWithPath: "/bin/sh")
        program.arguments = ["-c", "echo $GENESIS_TOOLS_TEST_RUNTIME $NODE_ENV"]
        program.standardOutput = output
        try program.run()
        program.waitUntilExit()

        let text = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        XCTAssertEqual(text.trimmingCharacters(in: .whitespacesAndNewlines), "1 test")
    }
}
