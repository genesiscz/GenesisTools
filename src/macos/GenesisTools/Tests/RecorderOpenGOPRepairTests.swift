import AVFoundation
import XCTest
@testable import GenesisToolsRecorder

/// The open-GOP repair reads a movie's boxes without trusting their sizes, replaces a movie only with a copy that keeps
/// all of it, and leaves no track waiting after a failure.
final class RecorderOpenGOPRepairTests: XCTestCase {
    private var folder: URL!

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("open-gop-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: folder)
    }

    private func file(_ bytes: [UInt8]) throws -> URL {
        let url = folder.appendingPathComponent("\(UUID().uuidString).mov")
        try Data(bytes).write(to: url)
        return url
    }

    private func box(_ type: String, _ body: [UInt8] = []) -> [UInt8] {
        let size = UInt32(8 + body.count)
        return [UInt8(size >> 24), UInt8(size >> 16 & 0xff), UInt8(size >> 8 & 0xff), UInt8(size & 0xff)] + Array(type.utf8) + body
    }

    /// A 1 s, 64 × 64 movie with a title and no sound.
    private func makeMovie(at url: URL, title: String) async throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        let item = AVMutableMetadataItem()
        item.identifier = .quickTimeMetadataTitle
        item.value = title as NSString
        item.dataType = kCMMetadataBaseDataType_UTF8 as String
        writer.metadata = [item]
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264,
                                                                          AVVideoWidthKey: 64, AVVideoHeightKey: 64])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: nil)
        writer.add(input)
        writer.startWriting()
        writer.startSession(atSourceTime: .zero)
        for frame in 0..<30 {
            try await input.waitUntilReady()
            var buffer: CVPixelBuffer?
            CVPixelBufferCreate(nil, 64, 64, kCVPixelFormatType_32BGRA, nil, &buffer)
            guard let buffer else { continue }
            CVPixelBufferLockBaseAddress(buffer, [])
            memset(CVPixelBufferGetBaseAddress(buffer), Int32(60 + frame), CVPixelBufferGetDataSize(buffer))
            CVPixelBufferUnlockBaseAddress(buffer, [])
            adaptor.append(buffer, withPresentationTime: CMTime(value: Int64(frame), timescale: 30))
        }
        input.markAsFinished()
        await writer.finishWriting()
        XCTAssertEqual(writer.status, .completed)
    }

    /// A box size past the end of the file, or shorter than its header, reads as nothing to repair instead of trapping on
    /// an overflow or repairing a cut-off movie box; a whole movie box is still read.
    func testABoxSizeThatDoesNotFitTheFileSkipsTheRepair() throws {
        let extendedPastTheEnd = box("free") + [0, 0, 0, 1] + Array("free".utf8) + [UInt8](repeating: 0xff, count: 8)
        XCTAssertTrue(OpenGOPRepair.hasSyncGroup(try file(extendedPastTheEnd)))
        XCTAssertTrue(OpenGOPRepair.hasSyncGroup(try file([0, 0, 0, 4] + Array("free".utf8))))
        XCTAssertTrue(OpenGOPRepair.hasSyncGroup(try file(box("free") + [0, 0, 0, 64] + Array("moov".utf8))))
        XCTAssertFalse(OpenGOPRepair.hasSyncGroup(try file(box("ftyp", [0, 0, 0, 0]) + box("moov", [UInt8](repeating: 0, count: 8)))))
        XCTAssertTrue(OpenGOPRepair.hasSyncGroup(try file(box("moov", box("sgpd", [0, 0, 0, 0] + Array("sync".utf8))))))
    }

    /// A movie with a track the copy does not carry (subtitles, a chapter or timecode track, timed metadata) is left as it
    /// is; one of video and audio alone is repaired.
    func testOnlyAMovieOfVideoAndAudioIsReplaced() {
        XCTAssertTrue(OpenGOPRepair.copyCarriesEveryTrack([.video]))
        XCTAssertTrue(OpenGOPRepair.copyCarriesEveryTrack([.video, .audio, .audio]))
        for other: AVMediaType in [.subtitle, .text, .closedCaption, .timecode, .metadata] {
            XCTAssertFalse(OpenGOPRepair.copyCarriesEveryTrack([.video, .audio, other]), other.rawValue)
        }
    }

    /// The copy keeps the movie's metadata, so replacing the original with it loses none.
    func testTheCopyKeepsTheMovieMetadata() async throws {
        let source = folder.appendingPathComponent("source.mov")
        try await makeMovie(at: source, title: "Standup demo")
        let copy = folder.appendingPathComponent("copy.mov")
        try await OpenGOPRepair.rewrite(asset: AVURLAsset(url: source), to: copy, type: .mov)
        let repaired = AVURLAsset(url: copy)
        let titles = AVMetadataItem.metadataItems(from: try await repaired.load(.metadata), filteredByIdentifier: .quickTimeMetadataTitle)
        let title = try await titles.first?.load(.stringValue)
        XCTAssertEqual(title, "Standup demo")
        let tracks = try await repaired.loadTracks(withMediaType: .video)
        XCTAssertEqual(tracks.count, 1)
    }

    /// A failure ends every track still waiting, each once: a track that is not ready when the writer fails gets no
    /// readiness block again, and a block that runs after the failure resumes nothing a second time.
    func testAFailureEndsEveryWaitingTrackOnce() async throws {
        let waits = OpenGOPRepair.TrackWaits()
        let first = Task { await withCheckedContinuation { done in _ = waits.wait(0, done) } }
        let second = Task { await withCheckedContinuation { done in _ = waits.wait(1, done) } }
        try await until("both tracks wait") { waits.isWaiting(0) && waits.isWaiting(1) }
        waits.end(0)
        await first.value
        waits.fail()
        await second.value
        XCTAssertFalse(waits.isWaiting(1))
        waits.end(1)
        waits.fail()
        var started = true
        await withCheckedContinuation { done in started = waits.wait(2, done) }
        XCTAssertFalse(started, "a track that starts after a failure ends at once")
    }
}
