import XCTest
@testable import GenesisToolsHost

final class AnswerPipeTests: XCTestCase {
    /// The service that asked for a picture has stopped: no exception, and the process is told that nobody listens.
    func testAnAnswerToAProgramThatIsGoneEndsQuietly() {
        let old = signal(SIGPIPE, SIG_IGN)
        defer { signal(SIGPIPE, old) }
        let pipe = Pipe()
        var isGone = false
        AnswerPipe.write(Data("one".utf8), to: pipe.fileHandleForWriting) { isGone = true }
        XCTAssertFalse(isGone)
        XCTAssertEqual(pipe.fileHandleForReading.availableData, Data("one".utf8))
        try? pipe.fileHandleForReading.close()
        AnswerPipe.write(Data("two".utf8), to: pipe.fileHandleForWriting) { isGone = true }
        XCTAssertTrue(isGone)
    }
}
