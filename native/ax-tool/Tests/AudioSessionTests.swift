import AVFoundation
import CoreAudio
import CoreMedia
import Foundation
import SnapshotSupport
import XCTest
@testable import ax_tool

final class AudioSessionTests: XCTestCase {
    func testAStalledWriterFailsTheRecordingOnceInsteadOfHoldingEverySystemBuffer() {
        let backlog = AudioBacklog(sampleRate: 48_000, limitSeconds: 1)
        XCTAssertEqual(backlog.add(24_000), .queue)
        XCTAssertEqual(backlog.add(24_000), .queue)
        guard case .overflow(let reason) = backlog.add(480) else { return XCTFail("the second past the limit fails") }
        XCTAssertTrue(reason.contains("1 s behind"), reason)
        XCTAssertEqual(backlog.add(480), .drop, "the failure is reported once")

        let draining = AudioBacklog(sampleRate: 48_000, limitSeconds: 1)
        for _ in 0..<10 {
            XCTAssertEqual(draining.add(24_000), .queue)
            draining.written(24_000)
        }
    }

    private func closedRows(_ lines: [Data]) throws -> [[String: Any]] {
        try lines.map { line in
            XCTAssertEqual(line.last, 0x0a)
            return try XCTUnwrap(JSONSerialization.jsonObject(with: line) as? [String: Any])
        }.filter { $0["event"] == nil }
    }

    private func pcm(samples: Int, at: CMTime) throws -> CMSampleBuffer {
        var description = AudioStreamBasicDescription(mSampleRate: 48_000, mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
            mBytesPerPacket: 4, mFramesPerPacket: 1, mBytesPerFrame: 4, mChannelsPerFrame: 1, mBitsPerChannel: 32, mReserved: 0)
        var format: CMAudioFormatDescription?
        XCTAssertEqual(CMAudioFormatDescriptionCreate(allocator: kCFAllocatorDefault, asbd: &description,
            layoutSize: 0, layout: nil, magicCookieSize: 0, magicCookie: nil, extensions: nil,
            formatDescriptionOut: &format), noErr)
        let audioFormat = try XCTUnwrap(format)
        var block: CMBlockBuffer?
        XCTAssertEqual(CMBlockBufferCreateWithMemoryBlock(allocator: kCFAllocatorDefault, memoryBlock: nil,
            blockLength: samples * 4, blockAllocator: kCFAllocatorDefault, customBlockSource: nil,
            offsetToData: 0, dataLength: samples * 4, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block), noErr)
        let data = try XCTUnwrap(block)
        XCTAssertEqual(CMBlockBufferFillDataBytes(with: 0, blockBuffer: data, offsetIntoDestination: 0, dataLength: samples * 4), noErr)
        var buffer: CMSampleBuffer?
        XCTAssertEqual(CMAudioSampleBufferCreateReadyWithPacketDescriptions(allocator: kCFAllocatorDefault,
            dataBuffer: data, formatDescription: audioFormat, sampleCount: samples, presentationTimeStamp: at,
            packetDescriptions: nil, sampleBufferOut: &buffer), noErr)
        return try XCTUnwrap(buffer)
    }

    /// Exact in Float32 and different for every frame and channel, so a copy from the wrong offset fails.
    private func ramp(_ channel: Int, _ frame: Int) -> Float {
        channel == 0 ? Float(frame) / 16384 : -0.25 - Float(frame) / 32768
    }

    private func planes(_ buffer: CMSampleBuffer) throws -> [[Float]] {
        var block: CMBlockBuffer?
        let list = AudioBufferList.allocate(maximumBuffers: 2)
        defer { free(list.unsafeMutablePointer) }
        XCTAssertEqual(CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(buffer,
            bufferListSizeNeededOut: nil, bufferListOut: list.unsafeMutablePointer,
            bufferListSize: MemoryLayout<AudioBufferList>.size + MemoryLayout<AudioBuffer>.size,
            blockBufferAllocator: kCFAllocatorDefault, blockBufferMemoryAllocator: kCFAllocatorDefault,
            flags: 0, blockBufferOut: &block), noErr)
        return try list.map { plane in
            let data = try XCTUnwrap(plane.mData).assumingMemoryBound(to: Float.self)
            return Array(UnsafeBufferPointer(start: data, count: Int(plane.mDataByteSize) / 4))
        }
    }

    private func stereo(samples: Int, at: CMTime,
                        value: (Int, Int) -> Float = { channel, _ in channel == 0 ? 0.25 : -0.5 }) throws -> CMSampleBuffer {
        let format = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48_000,
            channels: 2, interleaved: false))
        let pcm = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples)))
        pcm.frameLength = AVAudioFrameCount(samples)
        let channels = try XCTUnwrap(pcm.floatChannelData)
        for channel in 0..<2 {
            for sample in 0..<samples { channels[channel][sample] = value(channel, sample) }
        }
        var timing = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: 48_000),
            presentationTimeStamp: at, decodeTimeStamp: .invalid)
        var buffer: CMSampleBuffer?
        var sampleSize = 8
        XCTAssertEqual(CMSampleBufferCreate(allocator: kCFAllocatorDefault, dataBuffer: nil, dataReady: false,
            makeDataReadyCallback: nil, refcon: nil, formatDescription: format.formatDescription,
            sampleCount: samples, sampleTimingEntryCount: 1, sampleTimingArray: &timing,
            sampleSizeEntryCount: 1, sampleSizeArray: &sampleSize, sampleBufferOut: &buffer), noErr)
        let result = try XCTUnwrap(buffer)
        XCTAssertEqual(CMSampleBufferSetDataBufferFromAudioBufferList(result, blockBufferAllocator: kCFAllocatorDefault,
            blockBufferMemoryAllocator: kCFAllocatorDefault, flags: 0, bufferList: pcm.mutableAudioBufferList), noErr)
        return result
    }

    private func directory() throws -> URL {
        let result = FileManager.default.temporaryDirectory.appendingPathComponent("audio-session-judge-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: result, withIntermediateDirectories: true)
        // Removed after the test, also when it throws.
        addTeardownBlock { try? FileManager.default.removeItem(at: result) }
        return result
    }

    func testMeterReadsBothStereoPlanesAndMonitorKeepsNoAudioFile() async throws {
        let folder = try directory()
        let buffer = try stereo(samples: 4800, at: .zero)
        let power = try XCTUnwrap(audioSamplePower(buffer))
        XCTAssertEqual(power.count, 9600)
        XCTAssertEqual(sqrt(power.sum / Double(power.count)), sqrt(0.15625), accuracy: 0.00001)
        let delivered = expectation(description: "monitor publishes the appended stereo microphone samples")
        let audio = SegmentedAudio(directory: folder, seconds: 60, emit: { data in
            guard let row = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  row["event"] as? String == "levels", let mic = row["mic"] as? Double else { return }
            XCTAssertEqual(mic, sqrt(0.15625), accuracy: 0.00001)
            XCTAssertTrue(row["system"] is NSNull)
            delivered.fulfill()
        }, monitorOnly: true, metering: true)
        audio.queue.sync { audio.append(buffer, source: .mic) }
        await fulfillment(of: [delivered], timeout: 3)
        try await audio.finish()
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path), [])
    }

    func testLaunchMuteSilencesFirstStereoBufferAndLaunchPauseWritesNothingUntilResume() async throws {
        let directory = try directory()
        let host = CMTime(value: 123, timescale: 1)
        var mutedRows: [Data] = []
        let muted = SegmentedAudio(directory: directory, seconds: 60, emit: { mutedRows.append($0) }, muted: [.system])
        let first = try stereo(samples: 4800, at: host)
        muted.queue.sync { muted.append(first, source: .system) }
        try await muted.finish()
        let row = try XCTUnwrap(closedRows(mutedRows).first)
        XCTAssertEqual(row["mutedSpans"] as? [[Int]], [[0, 100]])
        let file = try AVAudioFile(forReading: directory.appendingPathComponent(try XCTUnwrap(row["file"] as? String)))
        let decoded = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
        try file.read(into: decoded)
        let channels = try XCTUnwrap(decoded.floatChannelData)
        for channel in 0..<2 {
            XCTAssertTrue((0..<Int(decoded.frameLength)).allSatisfy { abs(channels[channel][$0]) < 0.001 })
        }
        let pausedDirectory = try self.directory()
        var pausedRows: [Data] = []
        let paused = SegmentedAudio(directory: pausedDirectory, seconds: 60, emit: { pausedRows.append($0) }, paused: true,
            clock: { (host, Date(timeIntervalSince1970: 1_700_000_000)) })
        paused.queue.sync { paused.append(first, source: .system) }
        XCTAssertEqual(pausedRows.count, 0)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: pausedDirectory.path), [])
        paused.setPaused(false)
        let resumed = try stereo(samples: 4800, at: CMTimeAdd(host, CMTime(value: 1, timescale: 1)))
        paused.queue.sync { paused.append(resumed, source: .system) }
        try await paused.finish()
        let resumedRow = try XCTUnwrap(closedRows(pausedRows).first)
        XCTAssertEqual(resumedRow["zeroAt"] as? String, "2023-11-14T22:13:21.000Z")
        XCTAssertEqual(resumedRow["durationMs"] as? Int, 100)
    }

    func testRefusedOffsetCopyGivesTheNextWrittenSampleItsOwnZero() async throws {
        let directory = try directory()
        var lines: [Data] = []
        let host = CMTime(value: 123, timescale: 1)
        let wall = Date(timeIntervalSince1970: 1_700_000_000)
        let audio = SegmentedAudio(directory: directory, seconds: 0.1, emit: { lines.append($0) }, clock: { (host, wall) })
        audio.rangeCopy = { _, _ in (-12700, nil) }
        for offset in [0, 3840, 8640] {
            let time = CMTimeAdd(host, CMTime(value: Int64(offset), timescale: 48_000))
            let buffer = try stereo(samples: 4800, at: time)
            audio.queue.sync { audio.append(buffer, source: .system) }
        }
        try await audio.finish()
        let rows = try closedRows(lines).sorted { ($0["file"] as? String ?? "") < ($1["file"] as? String ?? "") }
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows.last?["file"] as? String, "audio-000002-system.m4a")
        XCTAssertEqual(rows.last?["zeroAt"] as? String, "2023-11-14T22:13:20.180Z")
        let started = try lines.compactMap { try JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            .filter { $0["event"] as? String == "segment-started" }
        XCTAssertEqual(started.last?["zeroAt"] as? String, rows.last?["zeroAt"] as? String)
    }

    func testNewSegmentReanchorsAfterWallClockSleepAndKeepsItsAnnouncedZero() async throws {
        let directory = try directory()
        var lines: [Data] = []
        let host = CMTime(value: 123, timescale: 1)
        let wall = Date(timeIntervalSince1970: 1_700_000_000)
        var anchor = (host: host, wall: wall)
        let audio = SegmentedAudio(directory: directory, seconds: 0.1, emit: { lines.append($0) }, clock: { anchor })
        let first = try stereo(samples: 4800, at: host)
        audio.queue.sync { audio.append(first, source: .system) }
        anchor = (CMTimeAdd(host, CMTime(value: 100, timescale: 1000)), wall.addingTimeInterval(60.1))
        let second = try stereo(samples: 2400, at: anchor.host)
        audio.queue.sync { audio.append(second, source: .system) }
        anchor.wall = wall.addingTimeInterval(120)
        try await audio.finish()
        let rows = try closedRows(lines).sorted { ($0["file"] as? String ?? "") < ($1["file"] as? String ?? "") }
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows.first?["zeroAt"] as? String, "2023-11-14T22:13:20.000Z")
        XCTAssertEqual(rows.last?["zeroAt"] as? String, "2023-11-14T22:14:20.100Z")
        let started = try lines.compactMap { try JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            .filter { $0["event"] as? String == "segment-started" }
        XCTAssertEqual(started.last?["zeroAt"] as? String, rows.last?["zeroAt"] as? String)
    }

    func testRefusedTrimReportsTheSourceStatusAndLostSpanIncludingTheFinalBuffer() async throws {
        let directory = try directory()
        let track = AudioTrack(source: .system, movieInput: nil, sidecarURL: directory.appendingPathComponent("system.m4a"))
        track.sidecarReady = ready
        let host = CMTime(value: 123, timescale: 1)
        track.appendSidecar(try stereo(samples: 4800, at: host), at: host)
        track.rangeCopy = { _, _ in (-12700, nil) }
        let overlap = CMTimeAdd(host, CMTime(value: 3840, timescale: 48_000))
        track.appendSidecar(try stereo(samples: 4800, at: overlap), at: overlap)
        XCTAssertTrue(track.failures.contains { $0.contains("system") && $0.contains("trim") && $0.contains("-12700") })
        track.finishSidecar()
        XCTAssertTrue(track.sidecarWritten, "\(track.failures)")
        XCTAssertEqual(track.fileTimeline.durationMs, 180)
        XCTAssertEqual(track.lostSpans, [[100, 180]])
    }

    func testStereoPlanarSplitMuteAndSilenceKeepBothChannelsAndSampleTime() async throws {
        let directory = try directory()
        let host = CMTime(value: 123, timescale: 1)
        let input = try stereo(samples: 9600, at: host, value: ramp)
        let expected = (0..<2).map { channel in (2400..<7200).map { ramp(channel, $0) } }
        let cut = try XCTUnwrap(copyAudioRange(input, CFRange(location: 2400, length: 4800)).buffer)
        XCTAssertEqual(try planes(cut), expected, "the range copy starts at frame 2400 of each channel")
        let fallback = copyPCMFrames(input, CFRange(location: 2400, length: 4800), refused: -12700)
        XCTAssertEqual(fallback.status, noErr)
        let planeCopy = try XCTUnwrap(fallback.buffer)
        XCTAssertTrue(CMSampleBufferDataIsReady(planeCopy), "the per-plane copy is ready before it is returned")
        XCTAssertEqual(try planes(planeCopy), expected, "the per-plane copy starts at frame 2400 of each channel")
        XCTAssertEqual(CMSampleBufferGetNumSamples(planeCopy), 4800)
        XCTAssertEqual(CMTimeCompare(CMSampleBufferGetPresentationTimeStamp(planeCopy),
            CMTimeAdd(host, CMTime(value: 2400, timescale: 48_000))), 0)
        XCTAssertEqual(copyPCMFrames(input, CFRange(location: 9000, length: 4800), refused: -12700).status, -12700)
        let silent = try planes(try XCTUnwrap(silentCopy(input)))
        XCTAssertEqual(silent.map(\.count), [9600, 9600])
        XCTAssertTrue(silent.allSatisfy { $0.allSatisfy { $0 == 0 } })
        var lines: [Data] = []
        let audio = SegmentedAudio(directory: directory, seconds: 0.1, emit: { lines.append($0) })
        audio.setMuted(.system, true)
        audio.queue.sync { audio.append(input, source: .system) }
        try await audio.finish()
        let rows = try closedRows(lines)
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows.compactMap { $0["durationMs"] as? Int }, [100, 100])
        XCTAssertTrue(rows.allSatisfy { $0["mutedSpans"] as? [[Int]] == [[0, 100]] })
        let track = AudioTrack(source: .system, movieInput: nil, sidecarURL: directory.appendingPathComponent("gap.m4a"))
        track.sidecarReady = ready
        track.appendSidecar(try stereo(samples: 4800, at: host), at: host)
        let next = CMTimeAdd(host, CMTime(value: 200, timescale: 1000))
        track.appendSidecar(try stereo(samples: 4800, at: next), at: next)
        track.finishSidecar()
        XCTAssertTrue(track.sidecarWritten, "\(track.failures)")
        XCTAssertEqual(track.fileTimeline.durationMs, 300)
        XCTAssertEqual(track.lostSpans, [[100, 200]])
        let file = try AVAudioFile(forReading: directory.appendingPathComponent("gap.m4a"))
        XCTAssertEqual(file.processingFormat.channelCount, 2)
        let decoded = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
        try file.read(into: decoded)
        let channels = try XCTUnwrap(decoded.floatChannelData)
        for channel in 0..<2 {
            XCTAssertLessThan(abs(channels[channel][7200]), 0.01)
            XCTAssertGreaterThan(abs(channels[channel][2400]), 0.1)
        }
    }

    func testSampleRotationAndMutedSpanWithoutADevice() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("audio-session-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        var lines: [Data] = []
        var failures: [String] = []
        let audio = SegmentedAudio(directory: directory, seconds: 0.1, emit: { lines.append($0) })
        audio.failed = { failures.append($0) }
        let zero = CMClockGetTime(CMClockGetHostTimeClock())
        let first = try pcm(samples: 1200, at: zero)
        audio.queue.sync { audio.append(first, source: .mic) }
        audio.setMuted(.mic, true)
        let muted = try pcm(samples: 2400, at: CMTimeAdd(zero, CMTime(value: 1200, timescale: 48_000)))
        audio.queue.sync { audio.append(muted, source: .mic) }
        audio.setMuted(.mic, false)
        let rest = try pcm(samples: 10800, at: CMTimeAdd(zero, CMTime(value: 3600, timescale: 48_000)))
        audio.queue.sync { audio.append(rest, source: .mic) }
        try await audio.finish()
        XCTAssertEqual(failures, [])
        var rows = try closedRows(lines)
        rows.sort { ($0["zeroAt"] as? String ?? "") < ($1["zeroAt"] as? String ?? "") }
        XCTAssertEqual(rows.count, 3)
        XCTAssertEqual(rows.compactMap { $0["durationMs"] as? Int }, [100, 100, 100])
        XCTAssertEqual(rows.first?["mutedSpans"] as? [[Int]], [[25, 75]])
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let starts = rows.compactMap { $0["zeroAt"] as? String }.compactMap { formatter.date(from: $0) }
        XCTAssertEqual(starts.count, 3)
        for index in 1..<starts.count {
            XCTAssertEqual(starts[index].timeIntervalSince(starts[index - 1]), 0.1, accuracy: 0.001)
        }
        for row in rows {
            let data = try JSONSerialization.data(withJSONObject: row)
            let decoded = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            XCTAssertEqual(Set(decoded.keys), Set(["file", "source", "at", "zeroAt", "durationMs", "mutedSpans", "lostSpans", "kept"]))
            let file = try XCTUnwrap(row["file"] as? String)
            XCTAssertTrue(FileManager.default.fileExists(atPath: directory.appendingPathComponent(file).path))
        }
    }

    func testPauseClosesAPartialSegmentAndResumeKeepsWallTime() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("audio-pause-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        var lines: [Data] = []
        let audio = SegmentedAudio(directory: directory, seconds: 60, emit: { lines.append($0) })
        let zero = CMClockGetTime(CMClockGetHostTimeClock())
        let first = try pcm(samples: 1200, at: zero)
        audio.queue.sync { audio.append(first, source: .mic) }
        audio.setPaused(true)
        let skipped = try pcm(samples: 1200, at: CMTimeAdd(zero, CMTime(value: 1, timescale: 1)))
        audio.queue.sync { audio.append(skipped, source: .mic) }
        audio.setPaused(false)
        let resumed = try pcm(samples: 1200, at: CMTimeAdd(zero, CMTime(value: 2, timescale: 1)))
        audio.queue.sync { audio.append(resumed, source: .mic) }
        try await audio.finish()
        try await audio.finish()
        let rows = try closedRows(lines)
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows.compactMap { $0["durationMs"] as? Int }, [25, 25])
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let starts = rows.compactMap { $0["zeroAt"] as? String }.compactMap { formatter.date(from: $0) }.sorted()
        XCTAssertEqual(starts.count, 2)
        if starts.count == 2 { XCTAssertEqual(starts[1].timeIntervalSince(starts[0]), 2, accuracy: 0.001) }
    }

    /// Generated PCM arrives faster than real time. Wait on the encoder's event, with a deadline, in tests only.
    private func ready(_ input: AVAssetWriterInput) -> Bool {
        if input.isReadyForMoreMediaData { return true }
        let ready = DispatchSemaphore(value: 0)
        let observation = input.observe(\.isReadyForMoreMediaData, options: [.initial, .new]) { input, _ in
            if input.isReadyForMoreMediaData { ready.signal() }
        }
        defer { observation.invalidate() }
        return ready.wait(timeout: .now() + 5) == .success
    }

    func testTimestampJumpAndBothWriterRefusalsPreserveFileTime() async throws {
        for refusal in ["timestamp-jump", "not-ready", "append-false", "final-not-ready"] {
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent("audio-loss-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: directory) }
            let url = directory.appendingPathComponent("mic.m4a")
            let track = AudioTrack(source: .mic, movieInput: nil, sidecarURL: url)
            track.sidecarReady = ready
            let zero = CMTime(value: 123, timescale: 1)
            track.appendSidecar(try pcm(samples: 4800, at: zero), at: zero)
            if refusal != "timestamp-jump" {
                let at = CMTimeAdd(zero, CMTime(value: 4800, timescale: 48_000))
                if refusal == "append-false" {
                    track.sidecarAppend = { _, _ in false }
                } else {
                    track.sidecarReady = { _ in false }
                }
                track.appendSidecar(try pcm(samples: 79_200, at: at), at: at)
                track.sidecarAppend = { $0.append($1) }
                track.sidecarReady = ready
            }
            if refusal != "final-not-ready" {
                let at = CMTimeAdd(zero, CMTime(value: 84_000, timescale: 48_000))
                track.appendSidecar(try pcm(samples: 4800, at: at), at: at)
            }
            track.finishSidecar()
            XCTAssertTrue(track.sidecarWritten, "\(refusal): \(track.failures)")
            let duration = try await AVURLAsset(url: url).load(.duration)
            let expectedMs = refusal == "final-not-ready" ? 1750 : 1850
            XCTAssertEqual(CMTimeGetSeconds(duration) * 1000, Double(expectedMs), accuracy: 25, refusal)
            XCTAssertEqual(track.fileTimeline.durationMs, expectedMs, refusal)
            XCTAssertEqual(track.lostSpans.count, 1, refusal)
            let span = try XCTUnwrap(track.lostSpans.first)
            XCTAssertEqual(span[0], 100, accuracy: 25, refusal)
            XCTAssertEqual(span[1] - span[0], 1650, accuracy: 25, refusal)
        }
    }

    private func sessionRows(seconds: Double, buffers: [(offsetMs: Int, samples: Int)]) async throws -> [[String: Any]] {
        let directory = try directory()
        var lines: [Data] = []
        var failures: [String] = []
        let host = CMTime(value: 123, timescale: 1)
        let audio = SegmentedAudio(directory: directory, seconds: seconds, emit: { lines.append($0) },
            clock: { (host, Date(timeIntervalSince1970: 1_700_000_000)) })
        audio.failed = { failures.append($0) }
        for (offsetMs, samples) in buffers {
            let buffer = try pcm(samples: samples, at: CMTimeAdd(host, CMTime(value: Int64(offsetMs), timescale: 1000)))
            audio.queue.sync { audio.append(buffer, source: .mic) }
        }
        try await audio.finish()
        XCTAssertEqual(failures, [])
        return try closedRows(lines).sorted { ($0["file"] as? String ?? "") < ($1["file"] as? String ?? "") }
    }

    func testAJumpPastTheSegmentEndRotatesBeforeTheResumedBuffer() async throws {
        // Three minutes after a 100 ms start: the first file keeps only its own samples.
        let jumped = try await sessionRows(seconds: 60, buffers: [(0, 4800), (180_000, 4800)])
        XCTAssertEqual(jumped.compactMap { $0["durationMs"] as? Int }, [100, 100])
        XCTAssertEqual(jumped.compactMap { $0["zeroAt"] as? String }, ["2023-11-14T22:13:20.000Z", "2023-11-14T22:16:20.000Z"])
        XCTAssertEqual(jumped.first?["lostSpans"] as? [[Int]], [])
        // Five seconds inside a 60 s segment is longer than one callback may fill: the next file starts there.
        let stalled = try await sessionRows(seconds: 60, buffers: [(0, 4800), (5000, 4800)])
        XCTAssertEqual(stalled.compactMap { $0["durationMs"] as? Int }, [100, 100])
        XCTAssertEqual(stalled.last?["zeroAt"] as? String, "2023-11-14T22:13:25.000Z")
        // A short gap across the boundary fills the first file to its end and opens the next at the resumed sample.
        let crossing = try await sessionRows(seconds: 0.1, buffers: [(0, 4320), (150, 4800)])
        XCTAssertEqual(crossing.compactMap { $0["durationMs"] as? Int }, [100, 100])
        XCTAssertEqual(crossing.first?["lostSpans"] as? [[Int]], [[90, 100]])
        XCTAssertEqual(crossing.last?["zeroAt"] as? String, "2023-11-14T22:13:20.150Z")
    }

    func testASmallOverlapWithTheRetiredFileIsTrimmedToItsLastSample() async throws {
        // The second buffer starts 3 ms (144 samples) before the first file's end.
        let rows = try await sessionRows(seconds: 0.1, buffers: [(0, 4800), (97, 4800)])
        XCTAssertEqual(rows.compactMap { $0["zeroAt"] as? String }, ["2023-11-14T22:13:20.000Z", "2023-11-14T22:13:20.100Z"])
        XCTAssertEqual(rows.compactMap { $0["durationMs"] as? Int }, [100, 97])
    }

    func testALongGapIsFilledAtMostTwoSecondsPerCallbackAndKeepsFileTime() async throws {
        let url = try directory().appendingPathComponent("mic.m4a")
        let track = AudioTrack(source: .mic, movieInput: nil, sidecarURL: url)
        track.sidecarReady = ready
        let zero = CMTime(value: 123, timescale: 1)
        track.appendSidecar(try pcm(samples: 4800, at: zero), at: zero)
        // A 5 s stall: two callbacks fill two seconds each and drop their own audio, the third catches up.
        for (offsetMs, fileMs) in [(5100, 2100), (5200, 4100), (5300, 5400)] {
            let at = CMTimeAdd(zero, CMTime(value: Int64(offsetMs), timescale: 1000))
            track.appendSidecar(try pcm(samples: 4800, at: at), at: at)
            XCTAssertEqual(track.fileTimeline.durationMs, fileMs, "after the callback at \(offsetMs) ms")
        }
        track.finishSidecar()
        XCTAssertTrue(track.sidecarWritten, "\(track.failures)")
        XCTAssertEqual(track.fileTimeline.durationMs, 5400)
        XCTAssertEqual(track.lostSpans, [[100, 5300]])
        let duration = try await AVURLAsset(url: url).load(.duration)
        XCTAssertEqual(CMTimeGetSeconds(duration) * 1000, 5400, accuracy: 25)
    }

    func testOverlappingBuffersAreTrimmedWithoutShiftingOrShorteningTheFile() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("audio-overlap-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent("mic.m4a")
        let track = AudioTrack(source: .mic, movieInput: nil, sidecarURL: url)
        track.sidecarReady = ready
        let zero = CMTime(value: 123, timescale: 1)
        for (offset, samples) in [(0, 4800), (2400, 4800), (0, 1200), (7200, 2400)] {
            let at = CMTimeAdd(zero, CMTime(value: Int64(offset), timescale: 48_000))
            track.appendSidecar(try pcm(samples: samples, at: at), at: at)
        }
        track.finishSidecar()
        XCTAssertTrue(track.sidecarWritten, "\(track.failures)")
        XCTAssertEqual(track.fileTimeline.durationMs, 200)
        XCTAssertEqual(track.lostSpans, [])
        let duration = try await AVURLAsset(url: url).load(.duration)
        XCTAssertEqual(CMTimeGetSeconds(duration) * 1000, 200, accuracy: 25)
    }

    func testRefusedSoundShorterThanTheDriftAllowanceStaysLost() throws {
        // The refused buffer is the last one, or more sound follows it.
        for soundFollows in [false, true] {
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).m4a")
            defer { try? FileManager.default.removeItem(at: url) }
            let track = AudioTrack(source: .mic, movieInput: nil, sidecarURL: url)
            track.sidecarReady = ready
            let zero = CMTime(value: 123, timescale: 1)
            let at = { (ms: Int) in CMTimeAdd(zero, CMTime(value: Int64(ms), timescale: 1000)) }
            track.appendSidecar(try pcm(samples: 4800, at: zero), at: zero)
            let append = track.sidecarAppend
            track.sidecarAppend = { _, _ in false }
            track.appendSidecar(try pcm(samples: 192, at: at(100)), at: at(100))
            track.sidecarAppend = append
            if soundFollows { track.appendSidecar(try pcm(samples: 4800, at: at(104)), at: at(104)) }
            track.finishSidecar()
            XCTAssertEqual(track.lostSpans, [[100, 104]], "sound follows: \(soundFollows)")
        }
    }

    func testAPaddingToASegmentBoundaryShorterThanTheDriftAllowanceIsKept() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).m4a")
        defer { try? FileManager.default.removeItem(at: url) }
        let track = AudioTrack(source: .mic, movieInput: nil, sidecarURL: url)
        track.sidecarReady = ready
        let zero = CMTime(value: 123, timescale: 1)
        track.appendSidecar(try pcm(samples: 4704, at: zero), at: zero)
        track.extendSidecar(to: CMTimeAdd(zero, CMTime(value: 100, timescale: 1000)))
        track.finishSidecar()
        XCTAssertEqual(track.lostSpans, [[98, 100]], "\(track.failures)")
    }

    func testThreeMinuteSegmentsKeepCaptureTimeAndALateFirstSample() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("audio-clock-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        var lines: [Data] = []
        let host = CMTime(value: 123, timescale: 1)
        let wall = Date(timeIntervalSince1970: 1_700_000_000)
        let audio = SegmentedAudio(directory: directory, seconds: 60, emit: { lines.append($0) }, clock: { (host, wall) })
        let first = CMTimeAdd(host, CMTime(value: 700, timescale: 1000))
        let buffer = try pcm(samples: 3 * 60 * 48_000, at: first)
        audio.queue.sync { audio.append(buffer, source: .mic) }
        let duplicate = try pcm(samples: 480, at: CMTimeAdd(first, CMTime(value: 179, timescale: 1)))
        audio.queue.sync { audio.append(duplicate, source: .mic) }
        try await audio.finish()
        let rows = try closedRows(lines)
            .sorted { ($0["zeroAt"] as? String ?? "") < ($1["zeroAt"] as? String ?? "") }
        XCTAssertEqual(rows.count, 3)
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let starts = try rows.map { try XCTUnwrap(formatter.date(from: XCTUnwrap($0["zeroAt"] as? String))) }
        XCTAssertEqual(try XCTUnwrap(starts.first).timeIntervalSince(wall), 0.7, accuracy: 0.020)
        for index in rows.indices {
            let file = try XCTUnwrap(rows[index]["file"] as? String)
            let duration = try await AVURLAsset(url: directory.appendingPathComponent(file)).load(.duration)
            XCTAssertEqual(CMTimeGetSeconds(duration), 60, accuracy: 0.020)
            XCTAssertEqual(rows[index]["durationMs"] as? Int, 60_000)
            if index + 1 < starts.count {
                XCTAssertEqual(starts[index + 1].timeIntervalSince(starts[index]), CMTimeGetSeconds(duration), accuracy: 0.020)
            }
        }
    }

    func testFirstSampleClockIsEmittedBeforeTheSegmentCloses() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("audio-open-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        var lines: [Data] = []
        let host = CMTime(value: 123, timescale: 1)
        let wall = Date(timeIntervalSince1970: 1_700_000_000)
        let audio = SegmentedAudio(directory: directory, seconds: 60, emit: { lines.append($0) }, clock: { (host, wall) })
        let first = CMTimeAdd(host, CMTime(value: 700, timescale: 1000))
        let buffer = try pcm(samples: 4800, at: first)
        audio.queue.sync { audio.append(buffer, source: .mic) }
        let next = try pcm(samples: 4800, at: CMTimeAdd(first, CMTime(value: 100, timescale: 1000)))
        audio.queue.sync { audio.append(next, source: .mic) }
        XCTAssertTrue(audio.output.drain(timeout: 3))
        XCTAssertEqual(lines.count, 1, "the open segment is announced once before finish")
        let started = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(lines.first)) as? [String: Any])
        XCTAssertEqual(started["event"] as? String, "segment-started")
        XCTAssertEqual(started["file"] as? String, "audio-000001-mic.m4a")
        XCTAssertEqual(started["source"] as? String, "mic")
        XCTAssertEqual(started["zeroAt"] as? String, "2023-11-14T22:13:20.700Z")
        XCTAssertEqual(started["primingFrames"] as? Int, 2112)
        try await audio.finish()
        let closed = try XCTUnwrap(closedRows(lines).first)
        XCTAssertEqual(closed["zeroAt"] as? String, started["zeroAt"] as? String)
    }

    func testRowOutputDropsTheOldestLevelRowsKeepsEveryOtherRowAndCountsTheDrops() {
        let lock = NSLock()
        var written: [String] = []
        func record(_ name: String) {
            lock.lock()
            written.append(name)
            lock.unlock()
        }
        let output = AudioRowOutput(droppableLimit: 2) { record("dropped \($0)") }
        let writing = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)
        output.send(droppable: false) {
            writing.signal()
            _ = release.wait(timeout: .now() + 5)
            record("segment-1")
        }
        XCTAssertEqual(writing.wait(timeout: .now() + 3), .success, "the first row is being written")
        for name in ["level-1", "level-2"] { output.send(droppable: true) { record(name) } }
        output.send(droppable: false) { record("segment-2") }
        for name in ["level-3", "level-4"] { output.send(droppable: true) { record(name) } }
        output.send(droppable: false) { record("final") }
        XCTAssertFalse(output.drain(timeout: 0.1), "the reader is still blocked")
        release.signal()
        XCTAssertTrue(output.drain(timeout: 3))
        lock.lock()
        XCTAssertEqual(written, ["segment-1", "dropped 2", "segment-2", "level-3", "level-4", "final"])
        lock.unlock()
    }

    func testRowOutputRefusesReliableRowsBeyondItsLimitReportsOnceAndDrainFails() {
        let lock = NSLock()
        var written: [String] = []
        var overflows: [Int] = []
        let output = AudioRowOutput(droppableLimit: 2, reliableLimit: 2) { _ in }
        output.overflowed = { limit in
            lock.lock()
            overflows.append(limit)
            lock.unlock()
        }
        let writing = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)
        output.send(droppable: false) {
            writing.signal()
            _ = release.wait(timeout: .now() + 5)
        }
        XCTAssertEqual(writing.wait(timeout: .now() + 3), .success, "the first row is being written")
        for name in ["segment-2", "segment-3", "segment-4", "segment-5"] {
            output.send(droppable: false) {
                lock.lock()
                written.append(name)
                lock.unlock()
            }
        }
        release.signal()
        XCTAssertFalse(output.drain(timeout: 3), "a refused row means not every row was written")
        lock.lock()
        XCTAssertEqual(written, ["segment-2", "segment-3"])
        XCTAssertEqual(overflows, [2], "the overflow is reported once, with the limit")
        lock.unlock()
    }

    func testABlockedReaderHoldsNeitherTheSampleQueueNorPauseAndMuteAndFinishWritesItsRows() async throws {
        let directory = try directory()
        let lock = NSLock()
        var lines: [Data] = []
        let release = DispatchSemaphore(value: 0)
        let audio = SegmentedAudio(directory: directory, seconds: 60, emit: { data in
            _ = release.wait(timeout: .now() + 10)
            lock.lock()
            lines.append(data)
            lock.unlock()
        })
        let host = CMTime(value: 123, timescale: 1)
        let started = Date()
        let first = try pcm(samples: 4800, at: host)
        audio.queue.sync { audio.append(first, source: .mic) }
        let next = try pcm(samples: 4800, at: CMTimeAdd(host, CMTime(value: 100, timescale: 1000)))
        audio.queue.sync { audio.append(next, source: .mic) }
        audio.setMuted(.mic, true)
        audio.setPaused(true)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2, "no call waited for the blocked reader")
        // Finish retires the segment while the reader is still blocked, and must wait for its rows.
        let finished = DispatchSemaphore(value: 0)
        let finishing = Task {
            defer { finished.signal() }
            try await audio.finish()
        }
        XCTAssertFalse(audio.output.drain(timeout: 0.2))
        XCTAssertEqual(finished.wait(timeout: .now()), .timedOut, "finish waits for the blocked reader")
        lock.lock()
        XCTAssertEqual(lines.count, 0, "no row was written while the reader was blocked")
        lock.unlock()
        release.signal()
        release.signal()
        try await finishing.value
        lock.lock()
        let rows = lines
        lock.unlock()
        XCTAssertEqual(rows.count, 2, "the segment start and the closed segment are both written")
        XCTAssertEqual(try closedRows(rows).first?["durationMs"] as? Int, 200)
    }

    func testEncoderReportsPrimingInFramesAtEachSampleRate() throws {
        for rate in [32_000.0, 44_100.0, 48_000.0] {
            for channels in [1, 2] {
                var settings = aacSettings(channels: channels)
                settings[AVSampleRateKey] = rate
                let frames = try XCTUnwrap(sessionEncoderPrimingFrames(settings: settings))
                XCTAssertEqual(frames, 2112)
                if rate == 44_100 {
                    XCTAssertEqual(Double(frames) / rate, 0.047891156, accuracy: 0.000000001)
                }
            }
        }
    }

    // MARK: - The microphone follows the call

    private func pcm(rate: Double, seconds: Double, at: CMTime, level: Float = 0.25) throws -> CMSampleBuffer {
        let format = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false))
        let samples = Int(rate * seconds)
        let pcm = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples)))
        pcm.frameLength = AVAudioFrameCount(samples)
        let channel = try XCTUnwrap(pcm.floatChannelData)[0]
        for sample in 0..<samples { channel[sample] = level }
        var timing = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: CMTimeScale(rate)), presentationTimeStamp: at,
                                        decodeTimeStamp: .invalid)
        var buffer: CMSampleBuffer?
        XCTAssertEqual(CMSampleBufferCreate(allocator: kCFAllocatorDefault, dataBuffer: nil, dataReady: false,
            makeDataReadyCallback: nil, refcon: nil, formatDescription: format.formatDescription, sampleCount: samples,
            sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleSizeEntryCount: 0, sampleSizeArray: nil,
            sampleBufferOut: &buffer), noErr)
        let result = try XCTUnwrap(buffer)
        XCTAssertEqual(CMSampleBufferSetDataBufferFromAudioBufferList(result, blockBufferAllocator: kCFAllocatorDefault,
            blockBufferMemoryAllocator: kCFAllocatorDefault, flags: 0, bufferList: pcm.mutableAudioBufferList), noErr)
        CMSampleBufferSetDataReady(result)
        return result
    }

    private static let mac = InputDevice(id: "mac", name: "Mac Microphone", transport: "built-in")
    private static let desk = InputDevice(id: "desk", name: "Desk Microphone", transport: "usb")
    private static let pods = InputDevice(id: "pods", name: "Headphones", transport: "bluetooth")
    private static let callApp = "com.example.call"

    /// Core Audio and AVFoundation from a script. Each open device gives sound when the test says so.
    private final class ScriptedMicrophones: MicrophoneHardware {
        final class Connection: MicrophoneConnection {
            let id: String
            let queue: DispatchQueue
            let deliver: (CMSampleBuffer) -> Void
            let lost: (String) -> Void
            var closed = false
            init(_ id: String, _ queue: DispatchQueue, _ deliver: @escaping (CMSampleBuffer) -> Void, _ lost: @escaping (String) -> Void) {
                (self.id, self.queue, self.deliver, self.lost) = (id, queue, deliver, lost)
            }
            func close() { closed = true }
        }

        private let lock = NSLock()
        private var now: InputScene
        private var opened: [Connection] = []
        private(set) var watching: (() -> Void)?
        var refuses: Set<String> = []

        init(_ scene: InputScene) { now = scene }
        func scene() -> InputScene { lock.withLock { now } }
        func watch(_ changed: @escaping () -> Void) { watching = changed }
        func unwatch() { watching = nil }
        func open(_ id: String, queue: DispatchQueue, deliver: @escaping (CMSampleBuffer) -> Void,
                  lost: @escaping (String) -> Void) throws -> MicrophoneConnection {
            if refuses.contains(id) { throw audioInputError("busy") }
            let connection = Connection(id, queue, deliver, lost)
            lock.withLock { opened.append(connection) }
            return connection
        }

        var all: [Connection] { lock.withLock { opened } }
        var open: [String] { all.filter { !$0.closed }.map(\.id) }

        /// A change as Core Audio reports it: the scene is another one, and the listeners fire.
        func change(_ edit: (inout InputScene) -> Void) {
            lock.withLock { edit(&now) }
            watching?()
        }

        /// Sound from every open device whose id is `id`.
        func sound(_ id: String, _ buffer: CMSampleBuffer) {
            for connection in all where connection.id == id && !connection.closed {
                connection.queue.sync { connection.deliver(buffer) }
            }
        }
    }

    /// A recording with a scripted microphone. `seconds` of its clock are written in steps of 0.1 s.
    private final class Take {
        let hardware: ScriptedMicrophones
        let microphone: FollowedMicrophone
        let audio: SegmentedAudio
        let folder: URL
        private let lock = NSLock()
        private var rows: [[String: Any]] = []
        private(set) var failures: [String] = []

        init(_ hardware: ScriptedMicrophones, rule: CallInputRule?, fixed: String? = nil, folder: URL,
             now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
            self.hardware = hardware
            self.folder = folder
            var sink: ((Data) -> Void)?
            let audio = SegmentedAudio(directory: folder, seconds: 60, emit: { sink?($0) },
                                       clock: { (.zero, Date(timeIntervalSince1970: 1_800_000_000)) })
            self.audio = audio
            microphone = FollowedMicrophone(hardware: hardware, rule: rule, fixed: fixed, samples: audio.queue, settleSeconds: 0.2, now: now) {
                audio.append($0, source: .mic)
            }
            microphone.changed = { audio.microphoneChanged($0) }
            microphone.lost = { audio.microphoneLost($0) }
            microphone.failed = { [weak self] in self?.failures.append($0) }
            sink = { [weak self] data in
                guard let self, let row = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
                lock.withLock { self.rows.append(row) }
            }
        }

        var events: [[String: Any]] { lock.withLock { rows } }
        func events(_ name: String) -> [[String: Any]] { events.filter { $0["event"] as? String == name } }
        var used: [String] { events("microphone").compactMap { "\($0["id"] ?? "")/\($0["reason"] ?? "")" } }
        var segments: [[String: Any]] { events.filter { $0["event"] == nil } }
    }

    private func scene(_ devices: [InputDevice], standard: InputDevice?, call: InputDevice? = nil) -> InputScene {
        InputScene(devices: devices, defaultInput: standard?.id,
                   listeners: call.map { [ListeningProcess(bundleIds: [Self.callApp], devices: [$0.id])] } ?? [])
    }

    private func follow(_ mode: MicrophoneFollow = .call, fixed: String? = nil) -> CallInputRule {
        CallInputRule(follow: mode, fixed: fixed, callApps: [Self.callApp])
    }

    private struct NeverHeld: Error { let what: String }

    private func until(_ what: String, _ holds: @escaping () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(10)
        while !holds() {
            guard Date() < deadline else {
                XCTFail("never: \(what)")
                // The callers go on to use what they waited for, so the test must end here.
                throw NeverHeld(what: what)
            }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
    }

    private func at(_ seconds: Double) -> CMTime { CMTime(seconds: seconds, preferredTimescale: 48_000) }

    /// The defect of 2026-12-22, kept as the behaviour of a caller that asks for no follow (`tools recorder`): another
    /// default input is not noticed, and after the device is gone nothing says that the track is silent.
    func testWithoutFollowTheMicrophoneOfTheStartStaysAndAGoneDeviceIsNotReported() async throws {
        let hardware = ScriptedMicrophones(scene([Self.mac, Self.desk], standard: Self.mac))
        let take = Take(hardware, rule: nil, folder: try directory())
        try take.microphone.start()
        hardware.sound("mac", try pcm(rate: 48_000, seconds: 0.1, at: at(0)))
        try await until("the first microphone is reported") { take.used == ["mac/default"] }
        hardware.change { $0.defaultInput = "desk" }
        hardware.change { $0.devices = [Self.desk] }
        try await Task.sleep(nanoseconds: 400_000_000)
        XCTAssertNil(hardware.watching, "nothing listens")
        XCTAssertEqual(hardware.all.map(\.id), ["mac"], "the default changed and the recorder kept its device")
        XCTAssertEqual(take.failures, [])
        XCTAssertEqual(take.events("microphone-lost").count, 0, "the track is silent and nobody says so")
        // AVFoundation may report the end instead; then the whole recording fails with it.
        hardware.all[0].lost("it was disconnected")
        try await until("the end is a failure") { take.failures == ["it was disconnected"] }
        take.microphone.stop()
        try await take.audio.finish()
    }

    func testTheMicrophoneFollowsTheCallAppAndTheNewDeviceOpensBeforeTheOldOneCloses() async throws {
        let hardware = ScriptedMicrophones(scene([Self.mac, Self.pods], standard: Self.mac, call: Self.mac))
        let take = Take(hardware, rule: follow(), folder: try directory())
        try take.microphone.start()
        for step in 0..<10 { hardware.sound("mac", try pcm(rate: 48_000, seconds: 0.1, at: at(Double(step) / 10))) }
        // Headphones on: the call app has their microphone open.
        hardware.change { $0 = self.scene([Self.mac, Self.pods], standard: Self.pods, call: Self.pods) }
        try await until("the headphones are open") { hardware.open == ["mac", "pods"] }
        for step in 10..<15 { hardware.sound("mac", try pcm(rate: 48_000, seconds: 0.1, at: at(Double(step) / 10))) }
        // Their first sound overlaps the Mac's last one.
        for step in 0..<10 { hardware.sound("pods", try pcm(rate: 48_000, seconds: 0.1, at: at(1.45 + Double(step) / 10), level: 0.5)) }
        try await until("the Mac's microphone is closed") { hardware.open == ["pods"] }
        try await until("both are reported") { take.used == ["mac/call", "pods/call"] }
        XCTAssertNil(take.events("microphone")[1]["lostMs"], "no sound is lost")
        XCTAssertEqual(take.events("microphone")[1]["transport"] as? String, "bluetooth")
        take.microphone.stop()
        try await take.audio.finish()
        XCTAssertEqual(take.segments.count, 1, "the segment goes on")
        XCTAssertEqual(take.segments[0]["durationMs"] as? Int, 2450)
        XCTAssertEqual((take.segments[0]["lostSpans"] as? [[Int]])?.count, 0)
    }

    func testAFollowedDefaultChangesTheMicrophoneOnceItIsStable() async throws {
        let hardware = ScriptedMicrophones(scene([Self.mac, Self.desk], standard: Self.mac))
        let take = Take(hardware, rule: follow(.system), folder: try directory())
        try take.microphone.start()
        hardware.sound("mac", try pcm(rate: 48_000, seconds: 0.1, at: at(0)))
        try await until("the Mac records") { take.used == ["mac/default"] }
        // A flapping device: each state is shorter than the time a change must hold.
        for step in 0..<8 {
            // Core Audio reports one state more than once.
            for _ in 0..<2 {
                hardware.change { $0.defaultInput = step.isMultiple(of: 2) ? "desk" : "mac" }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            try await Task.sleep(nanoseconds: 40_000_000)
        }
        try await Task.sleep(nanoseconds: 400_000_000)
        XCTAssertEqual(hardware.all.map(\.id), ["mac"], "no device opened while the default flapped")
        hardware.change { $0.defaultInput = "desk" }
        try await until("the desk microphone is open") { hardware.open == ["mac", "desk"] }
        hardware.sound("desk", try pcm(rate: 48_000, seconds: 0.1, at: at(0.1)))
        try await until("it is reported") { take.used == ["mac/default", "desk/default"] }
        take.microphone.stop()
        try await take.audio.finish()
    }

    func testADeviceThatGoesAwayIsReplacedAtOnceAndTheTimeBetweenIsLost() async throws {
        let hardware = ScriptedMicrophones(scene([Self.mac, Self.pods], standard: Self.pods, call: Self.pods))
        let take = Take(hardware, rule: follow(), folder: try directory())
        try take.microphone.start()
        for step in 0..<10 { hardware.sound("pods", try pcm(rate: 48_000, seconds: 0.1, at: at(Double(step) / 10))) }
        try await until("the headphones record") { take.used == ["pods/call"] }
        hardware.change { $0 = self.scene([Self.mac], standard: Self.mac) }
        try await until("the Mac's microphone is open") { hardware.open == ["mac"] }
        for step in 0..<5 { hardware.sound("mac", try pcm(rate: 48_000, seconds: 0.1, at: at(1.4 + Double(step) / 10))) }
        try await until("the change is reported") { take.used == ["pods/call", "mac/gone"] }
        XCTAssertEqual(take.events("microphone")[1]["lostMs"] as? Int, 400)
        XCTAssertEqual(take.events("microphone")[1]["cause"] as? String, "Headphones went away")
        XCTAssertEqual(take.events("microphone-lost").count, 0)
        take.microphone.stop()
        try await take.audio.finish()
        XCTAssertEqual(take.segments.count, 1)
        XCTAssertEqual(take.segments[0]["lostSpans"] as? [[Int]], [[1000, 1400]])
    }

    func testTheOnlyMicrophoneGoesAwayAndComesBack() async throws {
        let hardware = ScriptedMicrophones(scene([Self.desk], standard: Self.desk))
        let take = Take(hardware, rule: follow(), folder: try directory())
        try take.microphone.start()
        hardware.sound("desk", try pcm(rate: 48_000, seconds: 0.1, at: at(0)))
        try await until("it records") { take.used == ["desk/default"] }
        hardware.change { $0 = self.scene([], standard: nil) }
        try await until("the silence is reported") { take.events("microphone-lost").count == 1 }
        XCTAssertEqual(take.events("microphone-lost")[0]["cause"] as? String, "Desk Microphone went away")
        hardware.change { $0 = self.scene([Self.desk], standard: Self.desk) }
        try await until("it is open again") { hardware.open == ["desk"] }
        hardware.sound("desk", try pcm(rate: 48_000, seconds: 0.1, at: at(1)))
        try await until("it is reported again") { take.used == ["desk/default", "desk/gone"] }
        XCTAssertEqual(take.failures, [], "the recording goes on")
        take.microphone.stop()
        try await take.audio.finish()
    }

    /// A device that stays in the list and stops anyway, and one that refuses to open: another one records.
    func testADeviceThatStopsOrRefusesIsLeftForAnotherOne() async throws {
        let hardware = ScriptedMicrophones(scene([Self.mac, Self.desk], standard: Self.desk))
        hardware.refuses = ["desk"]
        let take = Take(hardware, rule: follow(), folder: try directory())
        try take.microphone.start()
        hardware.sound("mac", try pcm(rate: 48_000, seconds: 0.1, at: at(0)))
        try await until("the Mac records") { take.used == ["mac/no-default"] }
        hardware.refuses = []
        hardware.all[0].lost("the device had an error")
        try await until("nothing else may open for now") { take.events("microphone-lost").count == 1 }
        XCTAssertEqual(take.failures, [])
        take.microphone.stop()
        try await take.audio.finish()
    }

    /// Nothing was recorded before this device took over, so only the take-over can say how long that was.
    func testADeviceThatTakesOverFromASilentOneSaysWhatIsMissingAndANormalStartDoesNot() async throws {
        for fails in [true, false] {
            let hardware = ScriptedMicrophones(scene([Self.mac, Self.desk], standard: Self.desk))
            var clock = 100.0
            let take = Take(hardware, rule: follow(), folder: try directory(), now: { clock })
            try take.microphone.start()
            clock = 104
            if fails {
                hardware.all[0].lost("it gave no sound")
                try await until("the Mac's microphone is open") { hardware.open == ["mac"] }
            }
            hardware.sound(fails ? "mac" : "desk", try pcm(rate: 48_000, seconds: 0.1, at: at(4)))
            try await until("the first sound is reported") { take.events("microphone").count == 1 }
            XCTAssertEqual(take.events("microphone")[0]["lostMs"] as? Int, fails ? 4000 : nil)
            take.microphone.stop()
            try await take.audio.finish()
        }
    }

    /// The order of the two queues: the old device's loss is queued before the new one's take-over, and runs after the
    /// new one's first buffer.
    func testALossAfterTheNextDevicesFirstBufferKeepsTheNextDevice() async throws {
        for rule in [follow(.system), nil] {
            let hardware = ScriptedMicrophones(scene([Self.mac, Self.desk], standard: Self.mac))
            let take = Take(hardware, rule: rule, folder: try directory())
            try take.microphone.start()
            hardware.sound("mac", try pcm(rate: 48_000, seconds: 0.1, at: at(0)))
            try await until("the Mac records") { take.used == ["mac/default"] }
            if rule == nil { try take.microphone.choose("desk") } else { hardware.change { $0.defaultInput = "desk" } }
            try await until("both are open") { hardware.open == ["mac", "desk"] }
            let old = hardware.all[0], new = hardware.all[1]
            let first = try pcm(rate: 48_000, seconds: 0.1, at: at(0.1))
            old.queue.sync {
                old.lost("it was disconnected")
                new.deliver(first)
            }
            try await until("the desk took over") { take.used.count == 2 }
            for step in 2..<5 { hardware.sound("desk", try pcm(rate: 48_000, seconds: 0.1, at: at(Double(step) / 10))) }
            XCTAssertEqual(take.failures, [])
            take.microphone.stop()
            try await take.audio.finish()
            XCTAssertEqual(take.segments.first?["durationMs"] as? Int, 500)
        }
    }

    func testWithoutFollowAFirstDeviceThatStopsBeforeItsFirstSoundEndsTheRecording() async throws {
        let hardware = ScriptedMicrophones(scene([Self.mac, Self.desk], standard: Self.mac))
        let take = Take(hardware, rule: nil, folder: try directory())
        try take.microphone.start()
        hardware.all[0].lost("it was disconnected")
        try await until("the end is a failure") { take.failures == ["it was disconnected"] }
        take.microphone.stop()
        try await take.audio.finish()
    }

    func testWithoutFollowAChoiceThatDoesNotOpenBeforeAnySoundEndsTheRecording() async throws {
        let hardware = ScriptedMicrophones(scene([Self.mac, Self.desk], standard: Self.mac))
        let take = Take(hardware, rule: nil, folder: try directory())
        try take.microphone.start()
        hardware.refuses = ["desk"]
        XCTAssertThrowsError(try take.microphone.choose("desk"))
        XCTAssertEqual(take.failures.count, 1)
        take.microphone.stop()
        try await take.audio.finish()
    }

    func testAChangedPropertyIsFoundAtAnyPlaceOfTheReport() {
        let report = [kAudioHardwarePropertyDevices, kAudioHardwarePropertyProcessObjectList].map {
            AudioObjectPropertyAddress(mSelector: $0, mScope: kAudioObjectPropertyScopeGlobal,
                                       mElement: kAudioObjectPropertyElementMain)
        }
        XCTAssertTrue(audioAddresses(report, count: 2, name: kAudioHardwarePropertyProcessObjectList))
        XCTAssertFalse(audioAddresses(report, count: 1, name: kAudioHardwarePropertyProcessObjectList))
    }

    func testAnotherSampleRateStartsANewSegmentWithoutAFailure() async throws {
        let folder = try directory()
        var rows: [Data] = []
        var failures: [String] = []
        let audio = SegmentedAudio(directory: folder, seconds: 60, emit: { rows.append($0) },
                                   clock: { (.zero, Date(timeIntervalSince1970: 1_800_000_000)) })
        audio.failed = { failures.append($0) }
        audio.queue.sync {
            for step in 0..<10 { audio.append(try! self.pcm(rate: 48_000, seconds: 0.1, at: self.at(Double(step) / 10)), source: .mic) }
            for step in 10..<20 { audio.append(try! self.pcm(rate: 24_000, seconds: 0.1, at: self.at(Double(step) / 10)), source: .mic) }
        }
        try await audio.finish()
        XCTAssertEqual(failures, [])
        let closed = try closedRows(rows).sorted { ($0["file"] as? String ?? "") < ($1["file"] as? String ?? "") }
        XCTAssertEqual(closed.map { $0["durationMs"] as? Int }, [1000, 1000])
        XCTAssertEqual(closed.map { $0["zeroAt"] as? String }, ["2027-01-15T08:00:00.000Z", "2027-01-15T08:00:01.000Z"])
    }

    /// The buffers of a real device on the host clock: each one starts a few microseconds later than the last one ended.
    func testTheDriftOfADeviceClockIsNoLostSound() async throws {
        var rows: [Data] = []
        let audio = SegmentedAudio(directory: try directory(), seconds: 60, emit: { rows.append($0) },
                                   clock: { (.zero, Date(timeIntervalSince1970: 1_800_000_000)) })
        audio.queue.sync {
            for step in 0..<20 {
                let time = CMTime(seconds: Double(step) * 0.100_01, preferredTimescale: 1_000_000_000)
                audio.append(try! self.pcm(rate: 48_000, seconds: 0.1, at: time), source: .mic)
            }
        }
        try await audio.finish()
        let row = try XCTUnwrap(try closedRows(rows).first)
        XCTAssertEqual((row["lostSpans"] as? [[Int]])?.count, 0)
        XCTAssertEqual(row["durationMs"] as? Int, 2000)
    }

    func testTheRuleOfTheMicrophone() {
        func pick(_ rule: CallInputRule, _ scene: InputScene, current: String? = nil) -> String {
            rule.choose(in: scene, current: current).map { "\($0.device.id)/\($0.reason.rawValue)" } ?? "none"
        }
        let all = [Self.mac, Self.desk, Self.pods]
        XCTAssertEqual(pick(follow(), scene(all, standard: Self.mac, call: Self.pods)), "pods/call", "the call app opened them first")
        XCTAssertEqual(pick(follow(.system), scene(all, standard: Self.mac, call: Self.desk)), "mac/default")
        XCTAssertEqual(pick(follow(.off), scene(all, standard: Self.desk, call: Self.desk), current: "mac"), "mac/default")
        XCTAssertEqual(pick(follow(.off), scene([Self.desk], standard: Self.desk), current: "mac"), "desk/default", "it went away")
        for mode in MicrophoneFollow.allCases {
            XCTAssertEqual(pick(follow(mode, fixed: "desk"), scene(all, standard: Self.mac, call: Self.pods), current: "mac"), "desk/fixed")
        }
        XCTAssertEqual(pick(follow(fixed: "desk"), scene([Self.mac], standard: Self.mac)), "mac/default", "the named one is not here")

        // Never the first to open a Bluetooth microphone.
        for mode in MicrophoneFollow.allCases {
            XCTAssertEqual(pick(follow(mode), scene(all, standard: Self.pods)), "mac/bluetooth-idle")
        }
        XCTAssertEqual(pick(follow(.system), scene(all, standard: Self.pods), current: "desk"), "desk/bluetooth-idle", "it stays where it is")
        XCTAssertEqual(pick(follow(.system), scene(all, standard: Self.pods, call: Self.pods), current: "mac"), "pods/default")
        XCTAssertEqual(pick(follow(), scene([Self.pods], standard: Self.pods)), "none")
        XCTAssertEqual(pick(follow(fixed: "pods"), scene(all, standard: Self.mac)), "pods/fixed", "a person named it")
        // The call ended and only this recorder still holds the headphones: they get their good sound back.
        var ours = scene(all, standard: Self.pods)
        ours.listeners = [ListeningProcess(bundleIds: [], devices: ["pods"], isOurs: true)]
        XCTAssertEqual(pick(follow(), ours, current: "pods"), "mac/bluetooth-idle")
        // Teams opens its loopback device while it shares sound.
        let loop = InputDevice(id: "loop", name: "Call Audio", transport: "virtual")
        XCTAssertEqual(pick(follow(), scene(all + [loop], standard: Self.mac, call: loop)), "mac/default")
        XCTAssertEqual(pick(follow(), scene(all + [loop], standard: loop, call: loop)), "loop/call", "the person chose it")
        // Another app than a call app: its device is not followed.
        var other = scene(all, standard: Self.mac)
        other.listeners = [ListeningProcess(bundleIds: ["com.example.dictation"], devices: ["desk"])]
        XCTAssertEqual(pick(follow(), other), "mac/default")
    }

    func testARefusedDeviceIsAskedAgainLaterAndEachTimeLater() {
        var follower = InputFollower(rule: follow(.system))
        let both = scene([Self.mac, Self.desk], standard: Self.desk)
        XCTAssertEqual(follower.look(at: both, now: 0), .open(InputChoice(device: Self.desk, reason: .system)))
        follower.refused("desk", now: 0)
        XCTAssertEqual(follower.look(at: both, now: 0), .open(InputChoice(device: Self.mac, reason: .noDefault)))
        follower.opened("mac")
        XCTAssertEqual(follower.look(at: both, now: 1), .wait(until: 5))
        XCTAssertEqual(follower.look(at: both, now: 5), .wait(until: 6), "the default again, once it is stable")
        XCTAssertEqual(follower.look(at: both, now: 6), .open(InputChoice(device: Self.desk, reason: .system)))
        follower.refused("desk", now: 6)
        XCTAssertEqual(follower.look(at: both, now: 7), .wait(until: 16))
        XCTAssertEqual(follower.look(at: scene([Self.mac], standard: Self.mac), now: 8), .keep, "it is not here any more")
    }
}
