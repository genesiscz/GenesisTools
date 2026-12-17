import Darwin
@testable import GenesisKit
import GenesisKitBase
import XCTest

/// The note's file watcher: an event that changes no byte (an extended attribute, the write access) reads nothing
/// again, and a write is still read.
@MainActor
final class MarkdownDocumentDiskEventTests: XCTestCase {
    private var folder: URL?

    override func setUp() {
        super.setUp()
        RenderProbe.enabled = true
    }

    override func tearDown() {
        RenderProbe.enabled = false
        if let folder { try? FileManager.default.removeItem(at: folder) }
        super.tearDown()
    }

    private func note(_ text: String) throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("md-disk-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        self.folder = folder
        let url = folder.appendingPathComponent("Note.md")
        try text.write(to: url, atomically: true, encoding: .utf8)
        return url
    }

    private func count(_ name: String) -> Int { RenderProbe.snapshot()[name] ?? 0 }

    private func wait(_ what: String, seconds: TimeInterval = 10, until done: () -> Bool) {
        let end = Date().addingTimeInterval(seconds)
        while !done(), Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
        XCTAssertTrue(done(), what)
    }

    func testAnAttributeChangeReadsNoTextAgain() throws {
        let url = try note("# Note\n")
        let doc = MarkdownDocument(url: url)
        let reloads = count("md.doc.reload")
        let events = count("md.doc.diskEvent")
        let value = Array("1".utf8)
        XCTAssertEqual(setxattr(url.path, "dev.foltyn.test", value, value.count, 0, 0), 0)
        wait("the watcher saw the attribute") { count("md.doc.diskEvent") > events }
        XCTAssertEqual(count("md.doc.reload"), reloads, "no byte changed, so the file is not read")
        XCTAssertEqual(doc.text, "# Note\n")

        XCTAssertTrue(doc.writable)
        try FileManager.default.setAttributes([.posixPermissions: 0o444], ofItemAtPath: url.path)
        wait("the write access is read again") { !doc.writable }
        XCTAssertEqual(count("md.doc.reload"), reloads, "still without a read of the text")
    }

    func testAWriteIsStillRead() throws {
        let url = try note("# Note\n")
        let doc = MarkdownDocument(url: url)
        // In place: the same file, more bytes.
        let handle = try FileHandle(forWritingTo: url)
        try handle.seekToEnd()
        try handle.write(contentsOf: Data("more\n".utf8))
        try handle.close()
        wait("an in-place write shows") { doc.text == "# Note\nmore\n" }
        // Replaced by a new file of the same size, as an editor's atomic save does.
        try "# Mote\nmore\n".write(to: url, atomically: true, encoding: .utf8)
        wait("an atomic save shows") { doc.text == "# Mote\nmore\n" }
    }

    /// A writer that keeps the size and puts the old modification time back before the watcher runs: the stamp says
    /// nothing changed, and only the watcher's write flag says the bytes did.
    func testAWriteThatRestoresTheModificationTimeIsStillRead() throws {
        let url = try note("# Note\n")
        let doc = MarkdownDocument(url: url)
        var before = stat()
        XCTAssertEqual(stat(url.path, &before), 0)
        let handle = try FileHandle(forWritingTo: url)
        try handle.write(contentsOf: Data("# Mote\n".utf8))
        try handle.close()
        var times = [before.st_atimespec, before.st_mtimespec]
        XCTAssertEqual(utimensat(AT_FDCWD, url.path, &times, 0), 0)
        var after = stat()
        XCTAssertEqual(stat(url.path, &after), 0)
        XCTAssertEqual(after.st_size, before.st_size)
        XCTAssertEqual(after.st_mtimespec.tv_sec, before.st_mtimespec.tv_sec)
        XCTAssertEqual(after.st_mtimespec.tv_nsec, before.st_mtimespec.tv_nsec)
        wait("the rewritten text shows") { doc.text == "# Mote\n" }
    }
}
