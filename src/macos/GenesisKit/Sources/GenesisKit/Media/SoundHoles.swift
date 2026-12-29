import AVFoundation

/// Where the sound of a movie is missing, and that movie with silence there.
///
/// A file that lost a stretch of its sound says so only with the times of its packets. AVFoundation plays the packets one
/// after the other and does not look at those times, so after such a hole every sound was early by its length: in the
/// player, in an export and in everything that listens. A hole in the picture needs nothing, the last frame stays.
public enum SoundHoles {
    /// A smaller step comes from the rounding of the times when a movie is rewritten, and nobody hears it.
    private static let shortest = CMTime(value: 10, timescale: 1000)

    private static let sliver = CMTime(value: 1, timescale: 1000)

    /// The movie with its sound at the times of its file. Without a hole it is the asset itself, so nothing changes then.
    public static func filled(_ asset: AVAsset) async throws -> AVAsset {
        let sounds = try await asset.loadTracks(withMediaType: .audio)
        var holes: [[CMTimeRange]] = []
        for sound in sounds { holes.append(try await ranges(of: sound)) }
        guard holes.contains(where: { !$0.isEmpty }) else { return asset }
        let filled = AVMutableComposition()
        for picture in try await asset.loadTracks(withMediaType: .video) { try await copy(picture, without: [], to: filled) }
        for (sound, holes) in zip(sounds, holes) { try await copy(sound, without: holes, to: filled) }
        return filled
    }

    /// The holes inside a sound track, in its own time and as long as nothing is heard: a decoder needs the packet before
    /// the one it plays, and beside a hole that is the wrong one. So a packet on each side is silent too, and a quarter
    /// of one keeps the cut away from the edge of a packet, where the next one would come along.
    ///
    /// Measured with macOS 27.2 at 160 places in AAC-LC: every click behind a hole within 0.1 ms, in every run. HE-AAC reads
    /// further ahead, and there a sound can still come 53 ms late.
    ///
    /// A sound that only begins late or ends early has none: its track says that itself and is played so.
    public static func ranges(of track: AVAssetTrack) async throws -> [CMTimeRange] {
        let (canStep, segments) = try await track.load(.canProvideSampleCursors, .segments)
        guard canStep, let first = track.makeSampleCursorAtFirstSampleInDecodeOrder(), let step = usualStep(from: first), canCount(with: step) else { return [] }
        let edge = CMTimeMultiplyByRatio(step, multiplier: 5, divisor: 4)
        let holes = gaps(from: first, step: step, pace: pace(of: firstSteps(from: first), around: step)).map { CMTimeRange(start: $0.start - edge, end: $0.end + edge) }
        guard !holes.isEmpty else { return [] }
        // Packets have the time of the file, and an edit list moves them: AAC hides its first packet that way.
        return segments.filter { !$0.isEmpty }.map(\.timeMapping).flatMap { place in
            holes.map { $0.intersection(place.source) }.filter { $0.duration > .zero }.map { hole in
                CMTimeRange(start: CMTimeMapTimeFromRangeToRange(hole.start, fromRange: place.source, toRange: place.target),
                            end: CMTimeMapTimeFromRangeToRange(hole.end, fromRange: place.source, toRange: place.target))
            }
        }
    }

    private static func copy(_ track: AVAssetTrack, without holes: [CMTimeRange], to movie: AVMutableComposition) async throws {
        let (range, transform) = try await track.load(.timeRange, .preferredTransform)
        guard let out = movie.addMutableTrack(withMediaType: track.mediaType, preferredTrackID: kCMPersistentTrackID_Invalid) else {
            throw AVError(.operationNotAllowed)
        }
        out.preferredTransform = transform
        var from = range.start
        // A composition drops silence at the end of a track, so a hole up to the end would cut the track short. A sliver
        // of the file behind it, too short to be heard, keeps the length.
        let last = range.end - sliver
        for hole in holes + [CMTimeRange(start: range.end, duration: .zero)] {
            if hole.start > from { try out.insertTimeRange(CMTimeRange(start: from, end: hole.start), of: track, at: from) }
            from = CMTimeMaximum(from, hole.duration > .zero ? CMTimeMinimum(hole.end, last) : hole.end)
        }
    }

    /// The holes in the time of the file. This reads the table of the packets and no sound: a second at a time, and packet
    /// by packet only where a second takes too long.
    private static func gaps(from first: AVSampleCursor, step: CMTime, pace: Double) -> [CMTimeRange] {
        guard let cursor = first.copy() as? AVSampleCursor else { return [] }
        let second = max(1, Int64(1 / step.seconds))
        var holes: [CMTimeRange] = []
        while let start = cursor.copy() as? AVSampleCursor {
            let stepped = cursor.stepInDecodeOrder(byCount: second)
            guard stepped > 0 else { break }
            guard isLate(cursor.presentationTimeStamp - start.presentationTimeStamp, packets: stepped, pace: pace) else { continue }
            for _ in 0..<stepped {
                let end = start.presentationTimeStamp + step
                start.stepInDecodeOrder(byCount: 1)
                if start.presentationTimeStamp - end > shortest { holes.append(CMTimeRange(start: end, end: start.presentationTimeStamp)) }
            }
        }
        return holes
    }

    /// Whether packets of that length can be counted: a stream may say that it does not know.
    static func canCount(with step: CMTime) -> Bool { step.isNumeric && step > .zero }

    /// How long a packet lasts on the average, in seconds. The middle one is rounded to the ticks of the file (12.8 ticks
    /// read as 13), and over a second that adds up to as much as a lost packet. A packet before a hole does not count.
    static func pace(of steps: [CMTime], around step: CMTime) -> Double {
        let tick = 1 / Double(step.timescale)
        let ordinary = steps.filter(\.isNumeric).map(\.seconds).filter { abs($0 - step.seconds) <= tick * 1.5 }
        return ordinary.isEmpty ? step.seconds : ordinary.reduce(0, +) / Double(ordinary.count)
    }

    /// Whether so many packets took longer than they last, so that one of them may be missing.
    static func isLate(_ elapsed: CMTime, packets: Int64, pace: Double) -> Bool {
        elapsed.seconds - pace * Double(packets) > shortest.seconds
    }

    private static func firstSteps(from first: AVSampleCursor) -> [CMTime] {
        guard let cursor = first.copy() as? AVSampleCursor else { return [] }
        var steps: [CMTime] = []
        repeat { steps.append(cursor.currentSampleDuration) } while steps.count < 101 && cursor.stepInDecodeOrder(byCount: 1) == 1
        return steps
    }

    /// How long a packet lasts: the middle of the first hundred, because the one before a hole lasts until the next one.
    private static func usualStep(from first: AVSampleCursor) -> CMTime? {
        let steps = firstSteps(from: first)
        return steps.isEmpty ? nil : steps.sorted()[steps.count / 2]
    }
}
