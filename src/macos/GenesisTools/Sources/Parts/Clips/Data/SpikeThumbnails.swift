import AVFoundation
import AppKit
import CoreImage
import Observation

/// Small pictures of the spikes, read one after the other from the address that plays. A file answers at once; a web
/// recording is asked at its lowest quality, for one frame each.
@MainActor
@Observable
final class SpikeThumbnails {
    private(set) var pictures: [Int: NSImage] = [:]
    @ObservationIgnored private var source: URL?
    @ObservationIgnored private var wanted: [Int] = []
    @ObservationIgnored private var work: Task<Void, Never>?
    /// He stopped all work, so nothing is loaded from the site until he goes on. The movie of a clip is on this Mac.
    @ObservationIgnored var isHeld = false {
        didSet {
            guard isHeld != oldValue else { return }
            if isHeld, source?.isFileURL == false {
                work?.cancel()
                work = nil
            }
            pump()
        }
    }
    var isReading: Bool { work != nil }

    func picture(at second: Double) -> NSImage? { pictures[Int(second)] }

    /// Another recording: its pictures replace these.
    func use(_ url: URL?) {
        guard url != source else { return }
        work?.cancel()
        work = nil
        source = url
        pictures = [:]
        pump()
    }

    func want(_ second: Double) {
        let key = Int(second)
        guard pictures[key] == nil, !wanted.contains(key) else { return }
        wanted.append(key)
        pump()
    }

    func forget() {
        use(nil)
        wanted = []
    }

    private func pump() {
        guard work == nil, let source, !wanted.isEmpty, !isHeld || source.isFileURL else { return }
        work = Task { [weak self] in
            let reader: any FrameReader = source.pathExtension == "m3u8" ? StreamFrames(source) : FileFrames(source)
            while !Task.isCancelled, let self, let second = self.wanted.first {
                // The spike starts before the laugh, so the picture is taken a little into it.
                let picture = await reader.frame(at: Double(second) + 4)
                guard !Task.isCancelled, self.source == source else { return }
                self.wanted.removeAll { $0 == second }
                if let picture { self.pictures[second] = NSImage(cgImage: picture, size: .zero) }
            }
            if !Task.isCancelled { self?.work = nil }
        }
    }
}

@MainActor
private protocol FrameReader { func frame(at second: Double) async -> CGImage? }

private struct FileFrames: FrameReader {
    private let generator: AVAssetImageGenerator

    init(_ url: URL) {
        generator = AVAssetImageGenerator(asset: AVURLAsset(url: url))
        generator.maximumSize = CGSize(width: 264, height: 264)
        generator.appliesPreferredTrackTransform = true
        generator.requestedTimeToleranceBefore = CMTime(value: 2, timescale: 1)
        generator.requestedTimeToleranceAfter = CMTime(value: 2, timescale: 1)
    }

    func frame(at second: Double) async -> CGImage? {
        let span = HubPerf.begin("clips.thumbnail.frame", "file \(second)", awaits: true)
        defer { span.end() }
        do {
            return try await generator.image(at: CMTime(seconds: second, preferredTimescale: 600)).image
        } catch {
            HubPerf.log("clips.thumbnail: no frame at \(second): \(error.localizedDescription)")
            return nil
        }
    }
}

/// AVAssetImageGenerator reads no HLS, so a second, silent player seeks and its output is copied.
@MainActor
private final class StreamFrames: FrameReader {
    private let player = AVPlayer()
    private let output = AVPlayerItemVideoOutput(pixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])

    init(_ url: URL) {
        let item = AVPlayerItem(url: url)
        item.preferredPeakBitRate = 300_000
        item.preferredMaximumResolution = CGSize(width: 320, height: 180)
        item.preferredForwardBufferDuration = 1
        item.add(output)
        player.isMuted = true
        player.replaceCurrentItem(with: item)
    }

    func frame(at second: Double) async -> CGImage? {
        let span = HubPerf.begin("clips.thumbnail.frame", "stream \(second)", awaits: true)
        defer { span.end() }
        guard let item = player.currentItem else { return nil }
        for _ in 0..<50 where item.status == .unknown { try? await Task.sleep(for: .milliseconds(100)) }
        guard item.status == .readyToPlay,
              await item.seek(to: CMTime(seconds: second, preferredTimescale: 600), toleranceBefore: CMTime(value: 4, timescale: 1),
                              toleranceAfter: CMTime(value: 4, timescale: 1)) else { return nil }
        for _ in 0..<50 {
            if Task.isCancelled { return nil }
            let time = item.currentTime()
            if output.hasNewPixelBuffer(forItemTime: time), let buffer = output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: nil) {
                let picture = CIImage(cvPixelBuffer: buffer)
                let scale = min(1, 264 / picture.extent.width)
                let small = picture.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
                return CIContext().createCGImage(small, from: small.extent.integral)
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return nil
    }
}
