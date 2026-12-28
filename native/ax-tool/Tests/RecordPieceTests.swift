import CoreMedia
import CoreVideo
import ScreenCaptureKit
import XCTest
@testable import ax_tool

/// An `--until-stop` piece and the pieces of the recorder around it, fed with made buffers: no stream, no capture.
@available(macOS 14.0, *)
final class RecordPieceTests: XCTestCase {
    private func directory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("record-piece-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    private func recorder(out: URL, frameJpeg: Double? = nil, activeFps: Double = 1, idleFps: Double = 1,
                          configuration: SCStreamConfiguration = SCStreamConfiguration()) -> NativeRecorder {
        let selection = CaptureSelectionOptions(windowIDs: [], apps: [], canvas: "desktop", outputSize: nil,
                                                outputScale: nil, transparent: false, codec: "h264",
                                                movieQuality: .standard, indicator: false, excludedWindowIDs: [])
        let options = RecordOptions(
            selection: selection, mode: "screen", screenIndex: nil, app: nil, windowTitle: nil, windowIndex: nil,
            windowID: nil, region: nil, duration: 3, activeFps: activeFps, idleFps: idleFps, threshold: 2.5, videoOut: nil,
            outDir: out.path, maxFrames: 10, displayID: nil, followFocus: false, maxLongSide: nil, quietMs: nil,
            heartbeatSec: 1, maxMb: nil, frameJpeg: frameJpeg, controlStdin: false, untilStop: true, keepOverlays: false,
            frameSource: .stream, audioSources: [], micDevice: nil, audioSidecar: false, systemAudioScope: .all,
            startWarnings: [])
        return NativeRecorder(options: options, configuration: configuration)
    }

    private func buffer() throws -> CVPixelBuffer {
        var made: CVPixelBuffer?
        CVPixelBufferCreate(nil, 64, 64, kCVPixelFormatType_32BGRA, nil, &made)
        let buffer = try XCTUnwrap(made)
        CVPixelBufferLockBaseAddress(buffer, [])
        memset(CVPixelBufferGetBaseAddress(buffer), 0x80, CVPixelBufferGetDataSize(buffer))
        CVPixelBufferUnlockBaseAddress(buffer, [])
        return buffer
    }

    func testTheCarriedFrameOfARotateDoesNotMakeDroppedFramesNegative() throws {
        let recorder = recorder(out: try directory())
        let frame = try buffer()
        recorder.frameQueue.sync { recorder.consume(frame, timestamp: CMClockGetTime(CMClockGetHostTimeClock())) }
        _ = recorder.rotate(to: try directory().path, warnings: [])
        let tally = recorder.tally
        XCTAssertEqual(tally.kept.count, 1)
        XCTAssertEqual(tally.captured, 0)
        XCTAssertEqual(tally.droppedFrames, 0)
    }

    func testAKeptFrameIsAJPEGOfThePixelsOnlyWhenItWasAskedFor() throws {
        for (quality, name, type) in [(nil, "keep-0001.png", "public.png"), (0.75, "keep-0001.jpg", "public.jpeg")]
            as [(Double?, String, String)] {
            let out = try directory()
            let recorder = recorder(out: out, frameJpeg: quality)
            let frame = try buffer()
            recorder.frameQueue.sync { recorder.consume(frame, timestamp: CMClockGetTime(CMClockGetHostTimeClock())) }
            recorder.drainFrames()
            XCTAssertEqual(recorder.tally.kept.map(\.file), [name])
            let url = out.appendingPathComponent(name)
            let source = try XCTUnwrap(CGImageSourceCreateWithURL(url as CFURL, nil))
            XCTAssertEqual(CGImageSourceGetType(source) as String?, type)
            let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
            XCTAssertEqual([image.width, image.height], [64, 64])
            // A folder with such a frame holds a recording, so no rotate may write into it.
            XCTAssertNotNil(rotateTargetProblem(out.path, open: try directory().path))
        }
    }

    func testAJPEGQualityOfZeroIsAccepted() {
        XCTAssertTrue(frameJpegQualityRange.contains(0))
        XCTAssertTrue(frameJpegQualityRange.contains(1))
        XCTAssertFalse(frameJpegQualityRange.contains(1.01))
    }

    func testAnAudioReceiverMadeWhilePausedStartsPaused() throws {
        let recorder = recorder(out: try directory())
        XCTAssertFalse(recorder.newAudio().isPaused)
        recorder.setPaused(true)
        XCTAssertTrue(recorder.newAudio().isPaused)
    }

    func testARotateRefusesTheOpenFolderItsAliasAndAFolderWithARecording() throws {
        let root = try directory()
        let open = root.appendingPathComponent("open")
        let used = root.appendingPathComponent("used")
        let empty = root.appendingPathComponent("empty")
        for folder in [open, used, empty] {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        }
        try Data().write(to: used.appendingPathComponent("keep-0001.png"))
        let alias = root.appendingPathComponent("alias")
        try FileManager.default.createSymbolicLink(at: alias, withDestinationURL: open)

        for target in [open.path, open.path + "/", alias.path] {
            XCTAssertNotNil(rotateTargetProblem(target, open: open.path), target)
        }
        XCTAssertNotNil(rotateTargetProblem(used.path, open: open.path))
        XCTAssertNil(rotateTargetProblem(empty.path, open: open.path))
        XCTAssertNil(rotateTargetProblem(root.appendingPathComponent("new").path, open: open.path))
    }

    func testAPausedRecordingTakesNoScreenshotAndRunsItsStreamAtTheIdleRate() throws {
        let configuration = SCStreamConfiguration()
        let recorder = recorder(out: try directory(), activeFps: 2, idleFps: 0.1, configuration: configuration)
        let feed = ScreenshotFeed(filter: SCContentFilter(), configuration: configuration, recorder: recorder) { _ in }
        func fps() -> Double {
            recorder.frameQueue.sync {}
            return 1 / CMTimeGetSeconds(configuration.minimumFrameInterval)
        }
        recorder.setPaused(true)
        XCTAssertEqual(fps(), 0.1, accuracy: 0.001)
        XCTAssertTrue(recorder.isPausedNow)
        feed.tick()
        XCTAssertEqual(feed.shotNumber, 0)
        // A new rate during the pause counts from the resume on.
        _ = recorder.setFrameRates(active: 4, idle: 0.2)
        XCTAssertEqual(fps(), 0.2, accuracy: 0.001)
        recorder.setPaused(false)
        XCTAssertEqual(fps(), 4, accuracy: 0.001)
        XCTAssertFalse(recorder.isPausedNow)
    }

    func testAScreenshotThatFailsAfterItsFeedStoppedDoesNotEndTheRecording() async throws {
        let recorder = recorder(out: try directory())
        let feed = ScreenshotFeed(filter: SCContentFilter(), configuration: SCStreamConfiguration(),
                                  recorder: recorder) { _ in }
        try await feed.stopCapture()
        for _ in 0..<ScreenshotFeed.failuresToEnd {
            feed.failed(NSError(domain: "test", code: 1))
        }
        XCTAssertFalse(recorder.streamHasFailed)
    }

    func testAStopCannotPassBetweenAPictureCheckAndItsHandoff() throws {
        let feed = ScreenshotFeed(filter: SCContentFilter(), configuration: SCStreamConfiguration(),
                                  recorder: recorder(out: try directory())) { _ in }
        let stopped = DispatchSemaphore(value: 0)
        var handedOff = 0
        feed.admit(generation: 0) {
            handedOff += 1
            Task.detached {
                try? await feed.stopCapture()
                stopped.signal()
            }
            XCTAssertEqual(stopped.wait(timeout: .now() + 0.3), .timedOut)
        }
        XCTAssertEqual(stopped.wait(timeout: .now() + 5), .success)
        feed.admit(generation: 0) { handedOff += 1 }
        XCTAssertEqual(handedOff, 1)
    }

    @MainActor
    func testARefusedStreamChangeIsReportedBeforeTheStreamIsPutBack() async throws {
        var order: [String] = []
        let started = Date()
        var reportedAfter: TimeInterval = .infinity
        await answerStreamChange(
            within: 0.1,
            apply: { try await Task.sleep(nanoseconds: 3_000_000_000) },
            done: { order.append("done") },
            refused: { _ in
                order.append("refused")
                reportedAfter = Date().timeIntervalSince(started)
            },
            rollBack: { await MainActor.run { order.append("rollBack") } })
        XCTAssertEqual(order, ["refused", "rollBack"])
        XCTAssertLessThan(reportedAfter, 2)
    }
}
