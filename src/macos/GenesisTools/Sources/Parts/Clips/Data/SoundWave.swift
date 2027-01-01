import AVFoundation

/// The sound of a movie as peaks, so that a change which only the ear hears can be seen too.
enum SoundWave {
    static let perSecond = 50.0
    private static let rate = 8000

    /// Peaks of the movie's own seconds; empty for a movie without sound or one that cannot be read.
    static func peaks(of url: URL) async -> [Float] {
        let asset = AVURLAsset(url: url)
        guard let track = try? await asset.loadTracks(withMediaType: .audio).first, let reader = try? AVAssetReader(asset: asset) else { return [] }
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate, AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true, AVLinearPCMIsNonInterleaved: false, AVLinearPCMIsBigEndianKey: false,
        ])
        reader.add(output)
        guard reader.startReading() else { return [] }
        let size = Int(Double(rate) / perSecond)
        var peaks: [Float] = [], high: Float = 0, filled = 0
        while let sample = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(sample) else { continue }
            var samples = [Float](repeating: 0, count: CMBlockBufferGetDataLength(block) / MemoryLayout<Float>.size)
            let status = samples.withUnsafeMutableBytes { bytes -> OSStatus in
                guard let base = bytes.baseAddress else { return -1 }
                return CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: bytes.count, destination: base)
            }
            guard status == kCMBlockBufferNoErr else { continue }
            for value in samples {
                high = max(high, abs(value))
                filled += 1
                if filled == size {
                    peaks.append(high)
                    (high, filled) = (0, 0)
                }
            }
        }
        return peaks
    }

    /// `count` bars over the seconds `from` to `to` of the clip, read where the movie shows each of them.
    @MainActor static func bars(_ peaks: [Float], spans: [ClipsSpan], from: Double, to: Double, count: Int) -> [Float] {
        guard count > 0, !peaks.isEmpty, to > from else { return [] }
        let step = (to - from) / Double(count)
        return (0..<count).map { index in
            let start = ClipsPlayer.playedSecond(from + Double(index) * step, in: spans)
            let end = ClipsPlayer.playedSecond(from + Double(index + 1) * step, in: spans)
            let first = min(peaks.count - 1, max(0, Int(start * perSecond)))
            let last = min(peaks.count, max(first + 1, Int(end * perSecond)))
            return peaks[first..<last].max() ?? 0
        }
    }
}
