import AVFoundation
import AppKit
import GenesisKitBase
import Observation

/// The filmstrip's thumbnails: one every `spacingUs` of the SOURCE, so a clip shows the frames of its own source
/// range wherever it sits on the timeline. Made on a background task with a generous tolerance (a tile needs a
/// nearby frame, not the exact one), smallest first, and published in one step.
@MainActor
@Observable
public final class Filmstrip {
    public struct Tile: Identifiable {
        public let id: Int
        public let sourceUs: Int64
        public let image: CGImage
    }

    public private(set) var tiles: [Tile] = []
    public private(set) var spacingUs: Int64 = 1_000_000
    /// Every tile of the last load arrived (or failed); a bench waits for it.
    @ObservationIgnored public private(set) var loaded = false
    @ObservationIgnored private let span: String
    /// The movie that `tiles` belong to, or will.
    @ObservationIgnored private var movie: URL?
    private var task: Task<Void, Never>?

    /// `span` names its load in the perf log.
    public init(span: String = "editing.filmstrip") {
        self.span = span
    }

    /// A strip of pictures that are already there: one every `spacingUs`, the first at zero.
    public convenience init(images: [CGImage], spacingUs: Int64) {
        self.init()
        self.spacingUs = max(1, spacingUs)
        tiles = images.enumerated().map { Tile(id: $0.offset, sourceUs: Int64($0.offset) * self.spacingUs, image: $0.element) }
        loaded = true
    }

    public func load(video: URL, durationUs: Int64, count: Int = 60) {
        task?.cancel()
        loaded = false
        if video != movie { tiles = [] }
        movie = video
        let spacing = max(100_000, durationUs / Int64(max(1, count)))
        // The tiles on screen keep their own spacing until tiles of the new one replace them.
        if tiles.isEmpty { spacingUs = spacing }
        let label = span
        task = Task.detached(priority: .utility) { [weak self] in
            let span = PerfSpans.begin(label, "\(video.lastPathComponent) every \(spacing / 1000) ms")
            let generator = AVAssetImageGenerator(asset: AVURLAsset(url: video))
            generator.maximumSize = CGSize(width: 240, height: 150)
            generator.appliesPreferredTrackTransform = true
            // A strip needs a frame near each time, not that frame: snapping to a keyframe skips the decode from the
            // keyframe to the time. With x264's 4 s keyframe interval and half a tile of tolerance, a 60 s 4K movie
            // showed no strip after 8 s.
            let tolerance = CMTime(value: max(spacing, 2_000_000), timescale: 1_000_000)
            generator.requestedTimeToleranceBefore = tolerance
            generator.requestedTimeToleranceAfter = tolerance
            let times = stride(from: Int64(0), to: durationUs, by: Int(spacing)).map { CMTime(value: $0, timescale: 1_000_000) }
            var made: [Tile] = []
            // One decoding pass over the movie for every tile; asking for one image at a time seeks for each.
            for await result in generator.images(for: times) {
                if Task.isCancelled { break }
                guard let image = try? result.image else { continue }
                let requested = Int64((result.requestedTime.seconds * 1_000_000).rounded())
                made.append(Tile(id: Int(requested / spacing), sourceUs: requested, image: image))
                // The strip fills in as tiles arrive instead of all at the end.
                if made.count % 12 == 0 {
                    let partial = made.sorted { $0.sourceUs < $1.sourceUs }
                    await MainActor.run {
                        guard !Task.isCancelled else { return }
                        self?.publish(partial, every: spacing)
                    }
                }
            }
            made.sort { $0.sourceUs < $1.sourceUs }
            span.end()
            let tiles = made
            // A load that a newer one replaced publishes nothing: its tiles are the old movie's, and `loaded` belongs
            // to the newer load. The check runs on the main actor, where `load` cancels, so no publish slips past it.
            await MainActor.run {
                guard !Task.isCancelled else { return }
                self?.publish(tiles, every: spacing)
                self?.loaded = true
            }
        }
    }

    /// A slot is counted in the spacing of its tiles, so the two change together.
    private func publish(_ made: [Tile], every spacing: Int64) {
        (tiles, spacingUs) = (made, spacing)
    }

    /// The tile at or before a source time, by its slot: the list can lack slots (a frame that did not decode, or a
    /// strip still loading), so a position in the array is not the slot.
    public func tile(atSource us: Int64) -> Tile? {
        let slot = Int((Double(us) / Double(spacingUs)).rounded(.down))
        return tiles.last(where: { $0.id <= slot }) ?? tiles.first
    }
}
