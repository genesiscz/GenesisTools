import Darwin
import Foundation
import SnapshotSupport
import XCTest

/// Processes that take pictures at the same time each need a program path of their own, because macOS keeps one
/// capture client for each path. Two opens of one lock file exclude each other in one process too, so no test here
/// starts a second one.
final class CaptureSlotTests: XCTestCase {
    private var base: URL!
    private var program: URL!
    private var folder: URL!

    override func setUpWithError() throws {
        base = FileManager.default.temporaryDirectory.appendingPathComponent("capture-slot-\(UUID().uuidString)")
        program = base.appendingPathComponent("ax-tool")
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        try Data("binary".utf8).write(to: program)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: program.path)
        folder = try CaptureSlot.folder(for: program, under: base)
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(at: base)
    }

    func testProcessesAtTheSameTimeGetDifferentPrograms() throws {
        let first = try XCTUnwrap(CaptureSlot.take(in: folder))
        let second = try XCTUnwrap(CaptureSlot.take(in: folder))
        defer { [first, second].forEach { close($0.descriptor) } }
        let own = try CaptureSlot.program(of: first.number, copying: program, in: folder)
        let copy = try CaptureSlot.program(of: second.number, copying: program, in: folder)

        XCTAssertEqual(own, program, "a process that is alone runs from the program itself")
        XCTAssertNotEqual(copy.path, program.path)
        XCTAssertEqual(try Data(contentsOf: copy), try Data(contentsOf: program))
        XCTAssertTrue(FileManager.default.isExecutableFile(atPath: copy.path))
    }

    func testASlotIsFreeAgainWhenItsProcessEnds() throws {
        let first = try XCTUnwrap(CaptureSlot.take(in: folder, count: 1))
        XCTAssertNil(try CaptureSlot.take(in: folder, count: 1), "all slots are in use")
        close(first.descriptor)

        let next = try XCTUnwrap(CaptureSlot.take(in: folder, count: 1))
        close(next.descriptor)
        XCTAssertEqual(next.number, first.number)
    }

    func testACopyStaysForTheNextProcess() throws {
        let copy = try CaptureSlot.program(of: 1, copying: program, in: folder)
        let made = try FileManager.default.attributesOfItem(atPath: copy.path)[.systemFileNumber] as? Int
        let again = try CaptureSlot.program(of: 1, copying: program, in: folder)

        XCTAssertEqual(again, copy)
        XCTAssertEqual(try FileManager.default.attributesOfItem(atPath: again.path)[.systemFileNumber] as? Int, made, "macOS checks a new program for longer than a look takes")
    }

    func testAnotherBuildGetsOtherCopies() throws {
        let copy = try CaptureSlot.program(of: 1, copying: program, in: folder)
        try Data("a newer binary".utf8).write(to: program)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: program.path)
        let next = try CaptureSlot.program(of: 1, copying: program, in: CaptureSlot.folder(for: program, under: base))

        XCTAssertNotEqual(next, copy)
        XCTAssertEqual(try Data(contentsOf: next), Data("a newer binary".utf8))
    }

    func testTheProgramItselfIsOneSlotForEveryBuildAtItsPath() throws {
        let zero = CaptureSlot.pathLock(for: program, under: base)
        let old = try XCTUnwrap(CaptureSlot.take(in: folder, zero: zero))
        try Data("a newer binary".utf8).write(to: program)
        let newer = try CaptureSlot.folder(for: program, under: base)
        let next = try XCTUnwrap(CaptureSlot.take(in: newer, zero: CaptureSlot.pathLock(for: program, under: base)))
        defer { [old, next].forEach { close($0.descriptor) } }

        XCTAssertNotEqual(newer, folder)
        XCTAssertEqual([old.number, next.number], [0, 1])
    }

    func testASlotIsGivenBackWhenItsProgramCannotRun() throws {
        let own = try XCTUnwrap(CaptureSlot.take(in: folder))
        let copy = try XCTUnwrap(CaptureSlot.take(in: folder))
        defer { close(own.descriptor) }

        XCTAssertThrowsError(try CaptureSlot.continueIn(copy, copying: program, in: folder) { _ in throw POSIXError(.ENOEXEC) })
        let again = try XCTUnwrap(CaptureSlot.take(in: folder))
        defer { close(again.descriptor) }
        XCTAssertEqual(again.number, copy.number)
    }

    func testOnlyASlotOfOursIsInherited() {
        XCTAssertEqual(CaptureSlot.inherited("3:7"), 7)
        for value in [nil, "", "3", "3:", "3:1", "a:7", "3:7:1"] {
            XCTAssertNil(CaptureSlot.inherited(value), value ?? "nil")
        }
    }
}
