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

    /// The repair of a movie that needs it: the `sync` group is added, frames past the first GOP read, and the audio tracks
    /// keep their volume, their enabled state and their alternate group.
    func testAnOpenGOPMovieIsRepairedAndKeepsItsAudioSelection() async throws {
        let url = folder.appendingPathComponent("open-gop.mov")
        try XCTUnwrap(Data(base64Encoded: Self.openGOPMovie, options: .ignoreUnknownCharacters)).write(to: url)
        XCTAssertFalse(OpenGOPRepair.hasSyncGroup(url))

        let repaired = await OpenGOPRepair.repairIfNeeded(url)

        XCTAssertTrue(repaired)
        XCTAssertTrue(OpenGOPRepair.hasSyncGroup(url))
        let asset = AVURLAsset(url: url)
        let audio = try await asset.loadTracks(withMediaType: .audio)
        XCTAssertEqual(audio.count, 2)
        var enabled: [Bool] = []
        var volumes: [Float] = []
        for track in audio {
            let (isEnabled, volume) = try await track.load(.isEnabled, .preferredVolume)
            enabled.append(isEnabled)
            volumes.append(volume)
        }
        XCTAssertEqual(enabled, [true, false])
        XCTAssertEqual(volumes, [0.25, 1])
        let groups = try await asset.load(.trackGroups)
        XCTAssertEqual(groups.map { $0.trackIDs.count }, [2])
        let generator = AVAssetImageGenerator(asset: asset)
        generator.videoComposition = try await AVMutableVideoComposition.videoComposition(withPropertiesOf: asset)
        generator.requestedTimeToleranceBefore = .zero
        generator.requestedTimeToleranceAfter = .zero
        let (image, _) = try await generator.image(at: CMTime(value: 15, timescale: 10))
        XCTAssertEqual(image.width, 64)
    }

    /// 2 s of 64 × 64 HEVC with open GOPs of 6 frames and no `sync` group, and two silent AAC tracks in one alternate
    /// group, the second disabled. Made with ffmpeg (libx265 `open-gop=1:keyint=6:bframes=3`, `anullsrc` at 8 kHz), and
    /// the first audio track's volume set to 0.25 in its `tkhd` box.
    private static let openGOPMovie = """
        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
        Bw==
        """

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
