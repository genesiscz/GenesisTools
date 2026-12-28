import Foundation
import GenesisKit
import XCTest
@testable import GenesisToolsHost

/// A window has one lock per home, and a later launch hands its request to the window that holds it. The request is a
/// distributed notification, which every process of the login session sees, so its name has to hold the home too: a window
/// on a scratch home opened and changed the owner's window (2026-12-28).
final class WindowRequestHomeTests: XCTestCase {
    func testARequestReachesOnlyTheWindowOfItsOwnHome() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("window-homes-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        for window in ["hub", "review", "markdown", "clips"] {
            let real = NativePreview.requestPrefix(window, home: "/Users/alice", realHome: "/Users/alice")
            let scratch = NativePreview.requestPrefix(window, home: "/tmp/scratch", realHome: "/Users/alice")
            XCTAssertEqual(real, NativePreview.namespace + "." + window, "a window of an older build still hears its own home")
            // The names carry this run, so that no window of this Mac hears the test.
            let run = "." + UUID().uuidString
            func instance(_ prefix: String, _ lock: String) -> SingleInstance {
                SingleInstance(name: "test", lockFile: folder.appendingPathComponent(window + lock), notificationPrefix: prefix + run, retryHint: "", log: { _ in })
            }
            let owner = instance(real, ".real.lock"), other = instance(scratch, ".scratch.lock")
            XCTAssertTrue(owner.claim())
            XCTAssertTrue(other.claim())
            var heard: [String] = []
            let reached = expectation(description: "the window of its own home")
            owner.serve { heard.append("the real home: \($0)") }
            other.serve {
                heard.append("scratch: \($0)")
                reached.fulfill()
            }
            instance(scratch, ".scratch.lock").handOff(["--ready"])
            wait(for: [reached], timeout: 5)
            XCTAssertEqual(heard, ["scratch: [\"--ready\"]"], window)
        }
    }

    /// The next window that starts from a copied line would open the hole again.
    func testEveryWindowNamesItsHome() throws {
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../Sources").standardizedFileURL
        let files = FileManager.default.enumerator(at: sources, includingPropertiesForKeys: nil)?.compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" } ?? []
        // The recorder's name holds a key of its lock file, which stands in the home.
        let safe = ["NativePreview.requestPrefix(", "meetingsNotificationPrefix(", "recorderAddressKey"]
        var found = 0
        for file in files {
            for line in try String(contentsOf: file, encoding: .utf8).split(separator: "\n") where line.contains("notificationPrefix:") {
                found += 1
                XCTAssertTrue(safe.contains(where: line.contains), "\(file.lastPathComponent): \(line.trimmingCharacters(in: .whitespaces))")
            }
        }
        XCTAssertGreaterThanOrEqual(found, 6)
    }
}
