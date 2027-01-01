import AVFoundation
import GenesisKit
import GenesisKitBase
import Observation

/// The loudest sample per bucket of each of the movie's audio tracks, for the timeline's audio lane. Every track is read
/// in one pass, so a mute or an unmute in the Audio tab redraws the lane without reading the file again.
@MainActor
@Observable
public final class Waveform {
    /// One bucket array per audio track, in the movie's track order (the index `audio.mutedTracks` uses), 0...1 of full
    /// scale.
    public private(set) var peaks: [[Float]] = []
    /// The loudest bucket of each track.
    private var loudest: [Float] = []
    public private(set) var hasAudio = false
    public private(set) var durationUs: Int64 = 0
    @ObservationIgnored public var onLoaded: (() -> Void)?
    /// The read finished; with `hasAudio` false the movie has no sound track.
    public private(set) var loaded = false
    @ObservationIgnored private let span: String
    /// The movie that `peaks` belong to, or will.
    @ObservationIgnored private var movie: URL?
    private var task: Task<Void, Never>?

    /// `span` names its read in the perf log.
    public init(span: String = "editing.waveform") {
        self.span = span
    }

    /// The audio tracks the last read found.
    public var trackCount: Int { peaks.count }

    public func cancel() { task?.cancel() }

    public func load(video: URL, buckets: Int = 1200) {
        task?.cancel()
        loaded = false
        // The sound of one movie never stands for the sound of another one, not even until that one is read.
        if video != movie { (peaks, loudest, hasAudio, durationUs) = ([], [], false, 0) }
        movie = video
        let label = span
        task = Task.detached(priority: .utility) { [weak self] in
            let span = PerfSpans.begin(label, video.lastPathComponent)
            defer { span.end() }
            let movie = AVURLAsset(url: video), asset = (try? await SoundHoles.filled(movie)) ?? movie
            guard let tracks = try? await asset.loadTracks(withMediaType: .audio), !tracks.isEmpty,
                  let duration = try? await asset.load(.duration), duration.seconds > 0,
                  let reader = try? AVAssetReader(asset: asset) else {
                await MainActor.run {
                    guard !Task.isCancelled else { return }
                    self?.publish([])
                }
                return
            }
            let outputs = tracks.map { track in
                let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
                    AVFormatIDKey: kAudioFormatLinearPCM, AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false,
                    AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsNonInterleaved: false, AVNumberOfChannelsKey: 1,
                    AVSampleRateKey: 8000,
                ])
                output.alwaysCopiesSampleData = false
                return output
            }
            // A reader that cannot start still ends the load: the lane waits for `loaded`, and stayed blank for good.
            guard outputs.allSatisfy({ reader.canAdd($0) }) else {
                await MainActor.run {
                    guard !Task.isCancelled else { return }
                    self?.publish([])
                }
                return
            }
            outputs.forEach { reader.add($0) }
            guard reader.startReading() else {
                await MainActor.run {
                    guard !Task.isCancelled else { return }
                    self?.publish([])
                }
                return
            }
            let total = max(1, Int(duration.seconds * 8000))
            var peaks = [[Float]](repeating: [Float](repeating: 0, count: buckets), count: outputs.count)
            var positions = [Int](repeating: 0, count: outputs.count)
            var open = [Bool](repeating: true, count: outputs.count)
            // One reader feeds every track, so the tracks are read in turn: reading one to its end first makes the
            // reader hold the others' samples meanwhile.
            while !Task.isCancelled, open.contains(true) {
                for index in outputs.indices where open[index] {
                    guard let buffer = outputs[index].copyNextSampleBuffer() else {
                        open[index] = false
                        continue
                    }
                    // A buffer's samples start at its time in the movie: a microphone track that starts after the
                    // video, or has a gap, is drawn where the preview plays it (EditRenderer inserts each track at its
                    // own time range), not packed from 0.
                    let at = CMSampleBufferGetPresentationTimeStamp(buffer)
                    if at.isNumeric { positions[index] = max(0, Int((at.seconds * 8000).rounded())) }
                    var length = 0
                    var pointer: UnsafeMutablePointer<Int8>?
                    guard let block = CMSampleBufferGetDataBuffer(buffer),
                          CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &length, dataPointerOut: &pointer) == noErr,
                          let pointer else { continue }
                    pointer.withMemoryRebound(to: Int16.self, capacity: length / 2) { samples in
                        Self.fold(UnsafeBufferPointer(start: samples, count: length / 2), total: total,
                                  into: &peaks[index], position: &positions[index])
                    }
                }
            }
            let read = peaks
            // A replaced read stops early with partial peaks: publish nothing, as the filmstrip does.
            await MainActor.run {
                guard !Task.isCancelled else { return }
                self?.durationUs = duration.convertScale(1_000_000, method: .roundHalfAwayFromZero).value
                self?.publish(read)
            }
        }
    }

    /// Each sample's level into the buckets of its time, by the same proportion that `peak` reads with. A track of
    /// fewer samples than buckets gives each sample more than one, so that no bucket stays silent between two.
    private nonisolated static func fold(_ samples: UnsafeBufferPointer<Int16>, total: Int, into peaks: inout [Float],
                                         position: inout Int) {
        let count = peaks.count
        for sample in samples {
            let first = min(count - 1, position * count / total)
            let last = min(count - 1, max(first, (position + 1) * count / total - 1))
            let value = Float(abs(Int32(sample))) / 32768
            for bucket in first...last where value > peaks[bucket] { peaks[bucket] = value }
            position += 1
        }
    }

    private func publish(_ read: [[Float]]) {
        peaks = read
        loudest = read.map { $0.max() ?? 0 }
        hasAudio = !read.isEmpty
        loaded = true
        onLoaded?()
    }

    /// A row reads one track for every bar, with no temporary collection of tracks per bar.
    public func peak(fromUs: Int64, toUs: Int64, track: Int) -> Float {
        guard peaks.indices.contains(track) else { return 0 }
        let value = Self.peak(in: peaks[track], fromUs: fromUs, toUs: toUs, durationUs: durationUs)
        return loudest[track] > 0.0005 ? value / loudest[track] : value
    }

    public nonisolated static func peak(in samples: [Float], fromUs: Int64, toUs: Int64, durationUs: Int64) -> Float {
        guard !samples.isEmpty, durationUs > 0 else { return 0 }
        let scale = Double(samples.count) / Double(durationUs)
        let first = min(samples.count - 1, max(0, Int(Double(fromUs) * scale)))
        let last = min(samples.count - 1, max(first, Int(Double(toUs) * scale)))
        return samples[first...last].max() ?? 0
    }

    /// The peak over a source range of the given tracks, 0...1: the loudest of them there, scaled to the loudest moment
    /// of those tracks, so the tracks keep their level against each other and a quiet recording still shows its shape.
    public func peak(fromUs: Int64, toUs: Int64, durationUs: Int64, tracks: IndexSet) -> Float {
        let shown = tracks.filter { $0 < peaks.count }
        guard let any = shown.first, !peaks[any].isEmpty, durationUs > 0 else { return 0 }
        let count = peaks[any].count
        let first = Int(Double(fromUs) / Double(durationUs) * Double(count))
        let last = Int(Double(toUs) / Double(durationUs) * Double(count))
        let low = min(max(0, first), count - 1)
        let high = min(max(low, last), count - 1)
        var peak: Float = 0
        var scale: Float = 0
        for track in shown {
            peak = max(peak, peaks[track][low...high].max() ?? 0)
            scale = max(scale, loudest[track])
        }
        return scale > 0.0005 ? peak / scale : peak
    }
}
