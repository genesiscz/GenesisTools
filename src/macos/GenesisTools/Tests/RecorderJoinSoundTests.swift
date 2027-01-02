import AVFoundation
import XCTest
@testable import GenesisToolsRecorder

/// The sound at a join with a transition: it crosses over with equal power, as the exported file has it.
final class RecorderJoinSoundTests: XCTestCase {
    private static let rate = Double(FlashClickMovie.rate)
    private static let amplitude = 0.5

    private func project(_ clips: [EditProject.Clip], sound: EditProject.TransitionSound? = nil, video: String = "/movies/demo.mov") -> EditProject {
        var project = EditProject.whole(video: video, durationUs: 8_000_000, width: 64, height: 36, cursor: nil, recording: nil)
        project.clips = clips
        project.transitions = EditProject.Transitions(default: .init(kind: .crossfade, ms: 400, sound: sound))
        return project
    }

    private static let cutOut: [EditProject.Clip] = [.init(id: "a", fromUs: 0, toUs: 3_000_000), .init(id: "b", fromUs: 5_000_000, toUs: 8_000_000)]

    func testAWindowReachesOnlyAsFarAsTheSourceHasSound() {
        let all = JoinSound.crossings(in: project(Self.cutOut))
        XCTAssertEqual(all.map(\.atUs), [3_000_000])
        let whole = JoinSound.windows(all, sound: 0..<8_000_000)
        XCTAssertEqual(whole.map { [$0.fromUs, $0.toUs] }, [[2_800_000, 3_200_000]])
        let short = JoinSound.windows(all, sound: 0..<3_050_000)
        XCTAssertEqual(short.map { [$0.fromUs, $0.toUs] }, [[2_800_000, 3_050_000]], "the leaving piece has 50 ms left")
        let swapped = project([.init(id: "a", fromUs: 5_000_000, toUs: 8_000_000), .init(id: "b", fromUs: 0, toUs: 3_000_000)])
        XCTAssertTrue(JoinSound.windows(JoinSound.crossings(in: swapped), sound: 0..<8_000_000).isEmpty,
                      "no more sound on either side: the join stays a hard cut with its dip")
        var fast = Self.cutOut
        fast[1].speed = 2
        let twice = JoinSound.windows(JoinSound.crossings(in: project(fast)), sound: 0..<8_000_000)
        XCTAssertEqual(JoinSound.handles(of: fast[1], windows: twice).headUs, 400_000, "200 ms at double speed take 400 ms of source")
    }

    func testOnlyAJoinWithATransitionAndASoundThatBreaksCrosses() {
        XCTAssertTrue(JoinSound.crossings(in: project(Self.cutOut, sound: .cut)).isEmpty)
        var none = project(Self.cutOut)
        none.transitions = nil
        XCTAssertTrue(JoinSound.crossings(in: none).isEmpty)
        var split = project([.init(id: "a", fromUs: 0, toUs: 3_000_000), .init(id: "b", fromUs: 3_000_000, toUs: 8_000_000)])
        split.transitions?.joins = ["b": .init(kind: .crossfade, ms: 400)]
        XCTAssertTrue(JoinSound.crossings(in: split).isEmpty, "the sound goes straight on")
    }

    func testAPieceAfterCutWordsStartsAtOnceUnlessThatJoinSaysFade() throws {
        var marked = Self.cutOut
        marked[1].joinSound = .cut
        var edit = project(marked)
        XCTAssertTrue(JoinSound.crossings(in: edit).isEmpty)
        XCTAssertTrue(JoinSound.sound(atJoinOf: "b", in: edit) == (.cut, true))
        XCTAssertTrue(EditorModel.needsNewMovie(project(Self.cutOut), edit))
        XCTAssertEqual(try EditProject.decode(edit.encoded()).clips.map(\.joinSound), [nil, .cut])
        var faded = edit
        faded.transitions?.joins = ["b": .init(kind: .crossfade, ms: 400, sound: .fade)]
        XCTAssertEqual(JoinSound.crossings(in: faded).map(\.atUs), [3_000_000], "one join's own fade wins")
        XCTAssertTrue(JoinSound.sound(atJoinOf: "b", in: faded) == (.fade, false))
        XCTAssertEqual(EditOpDiff.ops(from: edit, to: faded),
                       [.transition(EditOp.Transition(kind: .crossfade, ms: 400, clip: "b", sound: .fade))])
        edit.clips = [.init(id: "a", fromUs: 0, toUs: 5_000_000), marked[1]]
        edit.transitions?.joins = ["b": .init(kind: .crossfade, ms: 400)]
        XCTAssertTrue(JoinSound.sound(atJoinOf: "b", in: edit) == (.fade, false), "a piece that goes straight on is no cut")
    }

    func testTheTwoLanesKeepThePowerAndTheRampsNeverOverlap() {
        let windows = JoinSound.windows(JoinSound.crossings(in: project(Self.cutOut)), sound: 0..<8_000_000)
        for us in stride(from: Int64(2_700_000), through: 3_300_000, by: 10_000) {
            let first = JoinSound.level(lane: 0, atUs: us, windows: windows), second = JoinSound.level(lane: 1, atUs: us, windows: windows)
            XCTAssertEqual(first * first + second * second, 1, accuracy: 1e-9, "at \(us)")
        }
        let dips = Declick.ramps(at: [2_820_000], lengthUs: 6_000_000)
        let points = JoinSound.envelope(lane: 1, windows: windows, dips: dips, lengthUs: 6_000_000)
        XCTAssertTrue(zip(points, points.dropFirst()).allSatisfy { $0.us < $1.us })
        XCTAssertEqual(points.first?.volume, 0)
        XCTAssertEqual(points.last?.volume, 1)
    }

    func testThePreviewMovieIsMadeAgainWhenTheCrossingChanges() {
        let fading = project(Self.cutOut)
        var longer = fading
        longer.transitions?.default.ms = 600
        XCTAssertTrue(EditorModel.needsNewMovie(fading, longer))
        XCTAssertTrue(EditorModel.needsNewMovie(fading, project(Self.cutOut, sound: .cut)))
    }

    func testTheSoundChoiceBecomesAnOpBothWays() {
        let fading = project(Self.cutOut), cut = project(Self.cutOut, sound: .cut)
        XCTAssertEqual(EditOpDiff.ops(from: fading, to: cut), [.transition(EditOp.Transition(kind: .crossfade, ms: 400, sound: .cut))])
        XCTAssertEqual(EditOpDiff.ops(from: cut, to: fading), [.transition(EditOp.Transition(kind: .crossfade, ms: 400, sound: .fade))])
    }

    func testTheExportCrossesTwoTonesWithinOneDecibelAndNoSampleJumps() async throws {
        let (source, folder) = try await movie()
        let samples = try await exported(project(Self.cutOut, video: source.path), to: folder.appendingPathComponent("fade.mp4"))
        let steady = Self.amplitude / 2.0.squareRoot()
        for start in stride(from: 2.6, to: 3.38, by: 0.02) {
            let level = rms(samples, start, 0.02)
            XCTAssertEqual(20 * log10(level / steady), 0, accuracy: 1, "the level at \(start) s")
        }
        XCTAssertLessThan(largestStep(samples, 2.5, 3.5), 0.1)
        XCTAssertGreaterThan(tone(samples, 3.0, 440), 0.25, "the leaving tone is still there at the join")
        XCTAssertGreaterThan(tone(samples, 3.0, 1000), 0.25, "and the next one is there already")
        XCTAssertLessThan(tone(samples, 2.6, 1000), 0.02)
        XCTAssertLessThan(tone(samples, 3.35, 440), 0.02)
        let cut = try await exported(project(Self.cutOut, sound: .cut, video: source.path), to: folder.appendingPathComponent("cut.mp4"))
        XCTAssertLessThan(rms(cut, 2.995, 0.01), 0.1, "sound cut keeps the short dip of a hard cut")
        XCTAssertLessThan(tone(cut, 2.9, 1000), 0.02)
    }

    /// The leaving piece ends with the movie, so only the next one has more sound: the fade is over what there is.
    func testAJoinAtTheEndOfTheSourceFadesWithoutAClick() async throws {
        let (source, folder) = try await movie()
        let edit = project([.init(id: "a", fromUs: 5_000_000, toUs: 8_000_000), .init(id: "b", fromUs: 1_000_000, toUs: 3_000_000)],
                           video: source.path)
        let samples = try await exported(edit, to: folder.appendingPathComponent("edge.mp4"))
        XCTAssertLessThan(largestStep(samples, 2.5, 3.5), 0.1)
        XCTAssertGreaterThan(tone(samples, 2.9, 440), 0.1, "the next tone comes up before the join")
    }

    private func exported(_ project: EditProject, to url: URL) async throws -> [Float] {
        _ = try await EditExporter.export(project: project, to: url) { _ in }
        return try await FlashClickMovie.sound(AVURLAsset(url: url))
    }

    private func slice(_ samples: [Float], _ from: Double, _ seconds: Double) -> ArraySlice<Float> {
        samples[Int(from * Self.rate)..<Int((from + seconds) * Self.rate)]
    }

    private func rms(_ samples: [Float], _ from: Double, _ seconds: Double) -> Double {
        let part = slice(samples, from, seconds)
        return (part.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(part.count)).squareRoot()
    }

    /// The amplitude of the sine of `hz` in the 40 ms around `at`.
    private func tone(_ samples: [Float], _ at: Double, _ hz: Double) -> Double {
        var cosine = 0.0, sine = 0.0
        let part = slice(samples, at - 0.02, 0.04)
        for (index, sample) in part.enumerated() {
            let angle = 2 * .pi * hz * Double(index) / Self.rate
            cosine += Double(sample) * cos(angle)
            sine += Double(sample) * sin(angle)
        }
        return 2 * (cosine * cosine + sine * sine).squareRoot() / Double(part.count)
    }

    private func largestStep(_ samples: [Float], _ from: Double, _ to: Double) -> Float {
        let part = slice(samples, from, to - from)
        return zip(part, part.dropFirst()).map { abs($1 - $0) }.max() ?? 0
    }

    /// 8 s of a black picture: 440 Hz for the first half of the sound, 1000 Hz for the second.
    private func movie() async throws -> (URL, URL) {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("join-sound-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appendingPathComponent("tones.mov"), rate = Int(Self.rate)
        var description = AudioStreamBasicDescription(mSampleRate: Self.rate, mFormatID: kAudioFormatLinearPCM,
                                                      mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
                                                      mBytesPerPacket: 2, mFramesPerPacket: 1, mBytesPerFrame: 2,
                                                      mChannelsPerFrame: 1, mBitsPerChannel: 16, mReserved: 0)
        var described: CMAudioFormatDescription?
        CMAudioFormatDescriptionCreate(allocator: nil, asbd: &description, layoutSize: 0, layout: nil, magicCookieSize: 0,
                                       magicCookie: nil, extensions: nil, formatDescriptionOut: &described)
        let format = try XCTUnwrap(described)
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        let picture = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 64, AVVideoHeightKey: 36,
        ])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: picture, sourcePixelBufferAttributes: nil)
        let sound = AVAssetWriterInput(mediaType: .audio, outputSettings: nil, sourceFormatHint: format)
        writer.add(picture)
        writer.add(sound)
        XCTAssertTrue(writer.startWriting())
        writer.startSession(atSourceTime: .zero)
        let chunk = rate / 10
        var frames = 0, parts = 0
        let deadline = Date().addingTimeInterval(60)
        // Each input takes its samples when it asks: a writer holds one input back until the other has caught up, so
        // waiting for one of them in a fixed order can wait for ever.
        while frames < 240 || parts < 80 {
            var appended = false
            if frames < 240, picture.isReadyForMoreMediaData {
                var buffer: CVPixelBuffer?
                CVPixelBufferCreate(nil, 64, 36, kCVPixelFormatType_32BGRA, nil, &buffer)
                let made = try XCTUnwrap(buffer)
                CVPixelBufferLockBaseAddress(made, [])
                memset(CVPixelBufferGetBaseAddress(made), 0, CVPixelBufferGetDataSize(made))
                CVPixelBufferUnlockBaseAddress(made, [])
                XCTAssertTrue(adaptor.append(made, withPresentationTime: CMTime(value: Int64(frames), timescale: 30)))
                frames += 1
                appended = true
                if frames == 240 { picture.markAsFinished() }
            }
            if parts < 80, sound.isReadyForMoreMediaData {
                let start = parts * chunk
                let samples = (0..<chunk).map { offset -> Int16 in
                    let time = Double(start + offset) / Self.rate
                    return Int16(Self.amplitude * 32767 * sin(2 * .pi * (time < 4 ? 440 : 1000) * time))
                }
                var allocated: CMBlockBuffer?
                CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: chunk * 2, blockAllocator: nil,
                                                   customBlockSource: nil, offsetToData: 0, dataLength: chunk * 2, flags: 0,
                                                   blockBufferOut: &allocated)
                let block = try XCTUnwrap(allocated)
                let copied = samples.withUnsafeBytes { raw in
                    CMBlockBufferReplaceDataBytes(with: raw.baseAddress!, blockBuffer: block, offsetIntoDestination: 0, dataLength: chunk * 2)
                }
                XCTAssertEqual(copied, noErr)
                var packed: CMSampleBuffer?
                CMAudioSampleBufferCreateReadyWithPacketDescriptions(allocator: nil, dataBuffer: block, formatDescription: format,
                                                                     sampleCount: chunk,
                                                                     presentationTimeStamp: CMTime(value: Int64(start), timescale: Int32(rate)),
                                                                     packetDescriptions: nil, sampleBufferOut: &packed)
                XCTAssertTrue(sound.append(try XCTUnwrap(packed)))
                parts += 1
                appended = true
                if parts == 80 { sound.markAsFinished() }
            }
            if !appended {
                guard Date() < deadline, writer.status == .writing else {
                    XCTFail("the fixture movie stopped at frame \(frames), sound \(parts): \(String(describing: writer.error))")
                    break
                }
                try await Task.sleep(for: .milliseconds(10))
            }
        }
        await writer.finishWriting()
        XCTAssertEqual(writer.status, .completed, "the fixture movie is written: \(String(describing: writer.error))")
        return (url, folder)
    }
}
