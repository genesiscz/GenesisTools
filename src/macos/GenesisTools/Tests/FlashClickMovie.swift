import AVFoundation

/// A made movie that flashes white and clicks at the same moments, and what a viewer of another movie sees and hears of
/// them. It is like a recording: AAC sound in small pieces between the pictures.
struct FlashClickMovie {
    static let fps = 60, rate = 48_000, side = 64

    struct Failed: Error { let what: String }

    let moments: [Double]
    let seconds: Int

    /// The flash begins at each moment, and the middle of a burst of 10 ms lies on it.
    func write(to url: URL) async throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        let video = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: Self.side, AVVideoHeightKey: Self.side,
            // Each picture stands alone, so a copy can leave some out.
            AVVideoCompressionPropertiesKey: [AVVideoAllowFrameReorderingKey: false, AVVideoMaxKeyFrameIntervalKey: 1],
        ])
        guard let format = AVAudioFormat(standardFormatWithSampleRate: Double(Self.rate), channels: 1) else { throw Failed(what: "no sound format") }
        let audio = AVAssetWriterInput(mediaType: .audio, outputSettings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: Self.rate, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 96_000,
        ])
        for input in [video, audio] { input.expectsMediaDataInRealTime = false }
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: video, sourcePixelBufferAttributes: nil)
        writer.add(video)
        writer.add(audio)
        guard writer.startWriting() else { throw Failed(what: "the writer does not start: \(String(describing: writer.error))") }
        writer.startSession(atSourceTime: .zero)
        // The writer lays both streams between each other, and takes the one only as far as it has the other.
        async let pictures: Void = appendPictures(to: video, adaptor)
        async let sounds: Void = appendSound(to: audio, format: format)
        _ = try await (pictures, sounds)
        await writer.finishWriting()
        guard writer.status == .completed else { throw Failed(what: "the movie is not written: \(String(describing: writer.error))") }
    }

    private func appendPictures(to input: AVAssetWriterInput, _ adaptor: AVAssetWriterInputPixelBufferAdaptor) async throws {
        defer { input.markAsFinished() }
        for frame in 0..<seconds * Self.fps {
            let second = Double(frame) / Double(Self.fps)
            try await input.waitUntilReady()
            var raw: CVPixelBuffer?
            CVPixelBufferCreate(nil, Self.side, Self.side, kCVPixelFormatType_32BGRA, nil, &raw)
            guard let buffer = raw else { throw Failed(what: "no picture") }
            CVPixelBufferLockBaseAddress(buffer, [])
            let isLit = moments.contains { second > $0 - 0.004 && second < $0 + 0.05 }
            if let base = CVPixelBufferGetBaseAddress(buffer) { memset(base, isLit ? 235 : 20, CVPixelBufferGetDataSize(buffer)) }
            CVPixelBufferUnlockBaseAddress(buffer, [])
            guard adaptor.append(buffer, withPresentationTime: CMTime(value: Int64(frame), timescale: CMTimeScale(Self.fps))) else {
                throw Failed(what: "the picture of \(second) s is not written")
            }
        }
    }

    private func appendSound(to input: AVAssetWriterInput, format: AVAudioFormat) async throws {
        defer { input.markAsFinished() }
        var samples = [Float](repeating: 0, count: seconds * Self.rate)
        let half = Self.rate / 200
        for moment in moments where moment < Double(seconds) {
            let middle = Int(moment * Double(Self.rate))
            for offset in -half...half {
                let window = 0.5 + 0.5 * cos(Double.pi * Double(offset) / Double(half))
                samples[middle + offset] = Float(0.8 * window * sin(2 * Double.pi * 1_500 * Double(offset) / Double(Self.rate)))
            }
        }
        let piece = Self.rate / 10
        for start in stride(from: 0, to: samples.count, by: piece) {
            try await input.waitUntilReady()
            guard input.append(try soundBuffer(samples[start..<start + piece], at: start, format: format)) else {
                throw Failed(what: "the sound at sample \(start) is not written")
            }
        }
    }

    private func soundBuffer(_ samples: ArraySlice<Float>, at start: Int, format: AVAudioFormat) throws -> CMSampleBuffer {
        guard let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
              let out = pcm.floatChannelData?[0] else { throw Failed(what: "no sound buffer") }
        pcm.frameLength = AVAudioFrameCount(samples.count)
        for (index, sample) in samples.enumerated() { out[index] = sample }
        let scale = CMTimeScale(Self.rate)
        var timing = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: scale),
                                        presentationTimeStamp: CMTime(value: Int64(start), timescale: scale), decodeTimeStamp: .invalid)
        var sound: CMSampleBuffer?
        CMSampleBufferCreate(allocator: nil, dataBuffer: nil, dataReady: false, makeDataReadyCallback: nil, refcon: nil,
                             formatDescription: format.formatDescription, sampleCount: samples.count, sampleTimingEntryCount: 1,
                             sampleTimingArray: &timing, sampleSizeEntryCount: 0, sampleSizeArray: nil, sampleBufferOut: &sound)
        guard let made = sound, CMSampleBufferSetDataBufferFromAudioBufferList(made, blockBufferAllocator: nil, blockBufferMemoryAllocator: nil,
                                                                               flags: 0, bufferList: pcm.audioBufferList) == noErr else {
            throw Failed(what: "no sound sample")
        }
        return made
    }
}

/// A copy with holes.
extension FlashClickMovie {
    /// Copies a movie without the packets that begin in these seconds, as a loader that loses a part leaves them out. The
    /// others keep their times: the file says of the last one before a hole that it lasts until the next one.
    static func copy(_ whole: URL, to url: URL, withoutSound sound: [Range<Double>], withoutPicture picture: [Range<Double>]) async throws {
        let asset = AVURLAsset(url: whole), reader = try AVAssetReader(asset: asset), writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        var copies: [(from: AVAssetReaderTrackOutput, to: AVAssetWriterInput)] = []
        for track in try await asset.load(.tracks) {
            let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
            let input = AVAssetWriterInput(mediaType: track.mediaType, outputSettings: nil, sourceFormatHint: try await track.load(.formatDescriptions).first)
            input.expectsMediaDataInRealTime = false
            reader.add(output)
            writer.add(input)
            copies.append((output, input))
        }
        guard reader.startReading(), writer.startWriting() else { throw Failed(what: "the copy does not start") }
        writer.startSession(atSourceTime: .zero)
        try await withThrowingTaskGroup(of: Void.self) { group in
            for (from, to) in copies {
                group.addTask { try await copy(from, to: to, without: to.mediaType == .audio ? sound : picture) }
            }
            try await group.waitForAll()
        }
        await writer.finishWriting()
        guard writer.status == .completed else { throw Failed(what: "the copy is not written: \(String(describing: writer.error))") }
    }

    private static func copy(_ from: AVAssetReaderTrackOutput, to input: AVAssetWriterInput, without holes: [Range<Double>]) async throws {
        defer { input.markAsFinished() }
        var held: CMSampleBuffer?, isAfterHole = false
        while let sample = from.copyNextSampleBuffer() {
            for index in 0..<CMSampleBufferGetNumSamples(sample) {
                var one: CMSampleBuffer?
                CMSampleBufferCopySampleBufferForRange(allocator: nil, sampleBuffer: sample, sampleRange: CFRange(location: index, length: 1),
                                                       sampleBufferOut: &one)
                guard let packet = one else { throw Failed(what: "no packet \(index)") }
                let at = CMSampleBufferGetPresentationTimeStamp(packet)
                if holes.contains(where: { $0.contains(at.seconds) }) {
                    isAfterHole = true
                    continue
                }
                // The packet before a hole goes out when the one behind the hole says how long it has to last.
                if let held { try await append(isAfterHole ? lasting(held, until: at) : held, to: input) }
                (held, isAfterHole) = (packet, false)
            }
        }
        if let held { try await append(held, to: input) }
    }

    private static func append(_ packet: CMSampleBuffer, to input: AVAssetWriterInput) async throws {
        try await input.waitUntilReady()
        guard input.append(packet) else { throw Failed(what: "the packet at \(CMSampleBufferGetPresentationTimeStamp(packet).seconds) s is not written") }
    }

    private static func lasting(_ packet: CMSampleBuffer, until next: CMTime) throws -> CMSampleBuffer {
        var timing = CMSampleTimingInfo(), longer: CMSampleBuffer?
        CMSampleBufferGetSampleTimingInfo(packet, at: 0, timingInfoOut: &timing)
        timing.duration = next - timing.presentationTimeStamp
        CMSampleBufferCreateCopyWithNewTiming(allocator: nil, sampleBuffer: packet, sampleTimingEntryCount: 1, sampleTimingArray: &timing,
                                              sampleBufferOut: &longer)
        guard let longer else { throw Failed(what: "a packet cannot last longer") }
        return longer
    }
}

/// What a viewer of a movie sees and hears.
extension FlashClickMovie {
    /// The seconds at which the picture turns white.
    static func flashTimes(_ asset: AVAsset) async throws -> [Double] {
        let samples = try await read(asset, .video, [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
        var times: [Double] = [], wasLit = false
        for sample in samples {
            guard let buffer = CMSampleBufferGetImageBuffer(sample) else { continue }
            CVPixelBufferLockBaseAddress(buffer, .readOnly)
            defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
            guard let base = CVPixelBufferGetBaseAddress(buffer)?.assumingMemoryBound(to: UInt8.self) else { continue }
            let row = CVPixelBufferGetHeight(buffer) / 2 * CVPixelBufferGetBytesPerRow(buffer)
            let isLit = base[row + CVPixelBufferGetWidth(buffer) / 2 * 4] > 128
            if isLit, !wasLit { times.append(CMSampleBufferGetPresentationTimeStamp(sample).seconds) }
            wasLit = isLit
        }
        return times
    }

    /// The samples at their own times, so that a sound that begins late or has a hole is not pushed together.
    static func sound(_ asset: AVAsset) async throws -> [Float] {
        let buffers = try await read(asset, .audio, [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate, AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true, AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsNonInterleaved: false,
        ])
        var samples: [Float] = []
        for buffer in buffers {
            guard let block = CMSampleBufferGetDataBuffer(buffer) else { continue }
            var part = [Float](repeating: 0, count: CMBlockBufferGetDataLength(block) / 4)
            part.withUnsafeMutableBytes { bytes in
                if let base = bytes.baseAddress { CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: bytes.count, destination: base) }
            }
            let start = Int((CMSampleBufferGetPresentationTimeStamp(buffer).seconds * Double(rate)).rounded())
            samples += [Float](repeating: 0, count: max(0, start - samples.count))
            samples += part.dropFirst(max(0, samples.count - start))
        }
        return samples
    }

    /// Where the energy of the click near a second has its middle: a stretch spreads a click, so its loudest sample says little.
    static func click(near second: Double, within reach: Double, in samples: [Float]) -> Double? {
        let from = max(0, Int((second - reach) * Double(rate))), to = min(samples.count, Int((second + reach) * Double(rate)))
        guard from < to, let top = samples[from..<to].map({ $0 * $0 }).max(), top > 0.0025 else { return nil }
        var energy = 0.0, moment = 0.0
        for index in from..<to where samples[index] * samples[index] > top * 0.02 {
            let value = Double(samples[index] * samples[index])
            energy += value
            moment += value * Double(index)
        }
        return moment / energy / Double(rate)
    }

    private static func read(_ asset: AVAsset, _ media: AVMediaType, _ settings: [String: Any]) async throws -> [CMSampleBuffer] {
        guard let track = try await asset.loadTracks(withMediaType: media).first else { throw Failed(what: "the movie has no \(media.rawValue)") }
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: settings)
        reader.add(output)
        guard reader.startReading() else { throw Failed(what: "the movie does not read: \(String(describing: reader.error))") }
        var samples: [CMSampleBuffer] = []
        while let sample = output.copyNextSampleBuffer() { samples.append(sample) }
        guard reader.status == .completed else { throw Failed(what: "the movie does not read to its end: \(String(describing: reader.error))") }
        return samples
    }
}
