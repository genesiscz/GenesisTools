import AVFoundation
import CoreImage
import CoreImage.CIFilterBuiltins
import Foundation
import ImageIO

/// A composition's video decoder. Sequential frames advance one reader; only a seek starts another.
final class MediaFeed: @unchecked Sendable {
    let asset: AVURLAsset
    let durationUs: Int64
    private let track: AVAssetTrack
    private let transform: CGAffineTransform
    private let camera: Bool
    /// The numbers of the picture count and not their colour: a matte's grey is a share, which a colour space would bend.
    private let grey: Bool
    private let sampleCursors: Bool
    private let warnings: RenderWarnings?
    private let lock = NSLock()
    private var reader: AVAssetReader?
    private var output: AVAssetReaderTrackOutput?
    private var current: (us: Int64, image: CIImage)?
    private var upcoming: (us: Int64, image: CIImage)?
    private var requestedUs: Int64?
    private var finished = false

    init(asset: AVURLAsset, track: AVAssetTrack, durationUs: Int64 = 0, transform: CGAffineTransform = .identity,
         sampleCursors: Bool = false, camera: Bool = false, grey: Bool = false, warnings: RenderWarnings? = nil) {
        self.asset = asset
        self.track = track
        self.durationUs = durationUs
        self.transform = transform
        self.sampleCursors = sampleCursors
        self.camera = camera
        self.grey = grey
        self.warnings = warnings
    }

    static func open(_ url: URL, warnings: RenderWarnings? = nil, grey: Bool = false) async throws -> MediaFeed? {
        let asset = AVURLAsset(url: url)
        guard let track = try await asset.loadTracks(withMediaType: .video).first else { return nil }
        let duration = try await asset.load(.duration)
        guard duration.isNumeric, duration > .zero else { return nil }
        let (transform, cursors) = try await track.load(.preferredTransform, .canProvideSampleCursors)
        let us = duration.convertScale(1_000_000, method: .roundHalfAwayFromZero).value
        guard us > 0 else { return nil }
        return MediaFeed(asset: asset, track: track, durationUs: us, transform: transform, sampleCursors: cursors,
                         grey: grey, warnings: warnings)
    }

    /// Both the picture and the sound start at this instant of the video. Reduce an unbounded offset before
    /// converting milliseconds to microseconds, also when the very first frame is already on a later loop.
    func startUs(for layer: EditProject.MediaLayer) -> Int64 {
        let ms = Int64(max(0, layer.videoStartMs))
        if layer.loop {
            return (ms % durationUs) * 1000 % durationUs
        }
        return ms > durationUs / 1000 ? durationUs : min(durationUs, ms * 1000)
    }

    func frame(at us: Int64) -> CIImage? {
        guard us >= 0 else { return nil }
        if camera, durationUs > 0, us > durationUs, us - durationUs > 100_000 { return nil }
        lock.lock()
        defer { lock.unlock() }
        let seek: Bool = camera
            ? (current.map { us < $0.us || us - $0.us > 2_000_000 } ?? (reader == nil))
            : (requestedUs.map { us < $0 || us - $0 > 2_000_000 } ?? true)
        if seek {
            restart(at: us)
        }
        requestedUs = us
        while true {
            if upcoming == nil { upcoming = read() }
            guard let next = upcoming, next.us <= us else { break }
            current = next
            upcoming = nil
        }
        // The camera vanishes at EOF. An ordinary video layer holds its last picture.
        if camera, let current, finished, upcoming == nil, us - current.us > 100_000 { return nil }
        return current?.image
    }

    private func restart(at us: Int64) {
        reader?.cancelReading()
        reader = nil
        output = nil
        current = nil
        upcoming = nil
        finished = true
        guard let reader = try? AVAssetReader(asset: asset) else {
            warnings?.skipped(asset.url)
            return
        }
        // Pick a presentation sample at or before the request. With no usable cursor, AVFoundation's image seek
        // supplies the preceding frame without draining every decoded frame from the beginning of the asset.
        let requested = EditRenderer.us(us)
        var preceding: CMTime?
        if sampleCursors, let cursor = track.makeSampleCursor(presentationTimeStamp: requested) {
            if cursor.presentationTimeStamp > requested { _ = cursor.stepInPresentationOrder(byCount: -1) }
            if cursor.presentationTimeStamp.isNumeric, cursor.presentationTimeStamp <= requested {
                preceding = CMTimeMaximum(.zero, cursor.presentationTimeStamp)
            }
        }
        if preceding == nil, us > 0 {
            let generator = AVAssetImageGenerator(asset: asset)
            generator.requestedTimeToleranceBefore = .positiveInfinity
            generator.requestedTimeToleranceAfter = .zero
            if camera { generator.maximumSize = CGSize(width: 720, height: 720) }
            var actual = CMTime.invalid
            if let pixels = try? generator.copyCGImage(at: requested, actualTime: &actual),
               actual.isNumeric, actual <= requested {
                current = (actual.convertScale(1_000_000, method: .roundHalfAwayFromZero).value,
                           displayImage(CIImage(cgImage: pixels, options: options)))
            }
        }
        reader.timeRange = CMTimeRange(start: preceding ?? requested, duration: .positiveInfinity)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        ])
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else {
            warnings?.skipped(asset.url)
            return
        }
        reader.add(output)
        guard reader.startReading() else {
            if current == nil || reader.status == .failed { reportReadFailure(reader.error) }
            return
        }
        self.reader = reader
        self.output = output
        finished = false
    }

    private func read() -> (us: Int64, image: CIImage)? {
        guard !finished else { return nil }
        guard let sample = output?.copyNextSampleBuffer() else {
            finished = true
            if reader?.status == .failed { reportReadFailure(reader?.error) }
            return nil
        }
        let time = CMSampleBufferGetPresentationTimeStamp(sample)
        guard let buffer = CMSampleBufferGetImageBuffer(sample), time.isNumeric, time.seconds.isFinite else {
            reportReadFailure(nil)
            finished = true
            return nil
        }
        return (time.convertScale(1_000_000, method: .roundHalfAwayFromZero).value, displayImage(CIImage(cvPixelBuffer: buffer, options: options)))
    }

    private func reportReadFailure(_ error: Error?) {
        current = nil
        warnings?.decodeFailed(asset.url, error: error)
    }

    private var options: [CIImageOption: Any]? { grey ? [.colorSpace: NSNull()] : nil }
    private func displayImage(_ input: CIImage) -> CIImage {
        var image = input
        if camera {
            let longest = max(image.extent.width, image.extent.height)
            if longest > 720 {
                image = image.transformed(by: CGAffineTransform(scaleX: 720 / longest, y: 720 / longest))
            }
        } else if !transform.isIdentity {
            // A movie's display transform counts y from the top. Placement below normalizes its origin.
            let flip = CGAffineTransform(scaleX: 1, y: -1)
            image = image.transformed(by: flip.concatenating(transform).concatenating(flip))
        }
        return image
    }
}

final class RenderWarnings: @unchecked Sendable {
    struct Entry: Hashable, Sendable {
        let file: URL
        let message: String
    }

    private let lock = NSLock()
    private var files = Set<URL>()
    private var stored: [Entry] = []
    private let changed: (@Sendable ([Entry]) -> Void)?

    init(changed: (@Sendable ([Entry]) -> Void)? = nil) { self.changed = changed }

    var entries: [Entry] { lock.withLock { stored } }

    func skipped(_ url: URL) {
        warn(url, "Skipped \(url.lastPathComponent). The file is missing or unreadable.")
    }

    func noAudio(_ url: URL) {
        warn(url, "\(url.lastPathComponent) has no audio track.")
    }

    func decodeFailed(_ url: URL, error: Error? = nil) {
        let reason = error.map { " \($0.localizedDescription)" } ?? ""
        warn(url, "Could not decode \(url.lastPathComponent).\(reason)")
    }

    private func warn(_ url: URL, _ message: String) {
        let file = url.standardizedFileURL
        let snapshot = lock.withLock { () -> [Entry]? in
            guard files.insert(file).inserted else { return nil }
            stored.append(Entry(file: file, message: message))
            return stored
        }
        guard let snapshot else { return }
        HubPerf.log("recorder: \(message)")
        changed?(snapshot)
    }
}

struct MediaLayers {
    /// Open the container with the other files, but decode its pixels only when a visible frame needs them.
    private final class Still: @unchecked Sendable {
        private let lock = NSLock()
        private let url: URL
        private let warnings: RenderWarnings
        private var source: CGImageSource?
        private let orientedSize: CGSize
        private var cached: CIImage?
        private var decodedLimit = 0

        init?(_ url: URL, warnings: RenderWarnings) {
            let read = [kCGImageSourceShouldCache: false] as CFDictionary
            guard let source = CGImageSourceCreateWithURL(url as CFURL, read), CGImageSourceGetCount(source) > 0 else { return nil }
            self.url = url
            self.warnings = warnings
            self.source = source
            let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
            let width = (properties?[kCGImagePropertyPixelWidth] as? NSNumber)?.doubleValue ?? 1
            let height = (properties?[kCGImagePropertyPixelHeight] as? NSNumber)?.doubleValue ?? 1
            let orientation = (properties?[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1
            orientedSize = (5...8).contains(orientation) ? CGSize(width: height, height: width) : CGSize(width: width, height: height)
        }

        func image(width: CGFloat, square: Bool, canvas: CGSize) -> CIImage? {
            lock.lock()
            defer { lock.unlock() }
            let longest = max(1, orientedSize.width, orientedSize.height)
            let fittedSide = max(1, square ? min(orientedSize.width, orientedSize.height) : orientedSize.width)
            let needed = min(longest, width * longest / fittedSide, 2 * max(canvas.width, canvas.height))
            let limit = max(1, Int((needed / 64).rounded(.up)) * 64)
            guard let source, limit > decodedLimit else { return cached }
            let span = HubPerf.begin("recorder.layer.thumbnail", "\(url.lastPathComponent) \(limit) px")
            defer { span.end() }
            let options = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceThumbnailMaxPixelSize: limit,
            ] as CFDictionary
            if let pixels = CGImageSourceCreateThumbnailAtIndex(source, 0, options) {
                cached = CIImage(cgImage: pixels)
                decodedLimit = limit
            } else {
                self.source = nil
                warnings.decodeFailed(url)
            }
            return cached
        }
    }

    private var images: [String: Still] = [:]
    private var videos: [String: (file: String, feed: MediaFeed)] = [:]
    private var drawings: [String: DrawnLayer] = [:]
    private let folder: URL

    /// Committed placement or source changes replace the player item. Pure appearance changes can use its live frame.
    static func needsNewMovie(_ before: EditProject, _ after: EditProject) -> Bool {
        if before.camera?.corner != after.camera?.corner || before.camera?.x != after.camera?.x
            || before.camera?.y != after.camera?.y || before.camera?.margin != after.camera?.margin { return true }
        if (before.layers?.order ?? []) != (after.layers?.order ?? []) || before.matte != after.matte { return true }
        let old = before.layers?.media ?? [], new = after.layers?.media ?? []
        guard old != new else { return false }
        guard old.count == new.count else { return true }
        for (a, b) in zip(old, new) {
            if a.id != b.id || a.file != b.file || a.kind != b.kind || a.source != b.source { return true }
            if a.x != b.x || a.y != b.y || a.startUs != b.startUs || a.endUs != b.endUs { return true }
            let oldSound = a.kind == .video && a.videoSound && !a.hidden
            let newSound = b.kind == .video && b.videoSound && !b.hidden
            if oldSound != newSound { return true }
            if newSound, a.videoStartMs != b.videoStartMs || a.loop != b.loop { return true }
        }
        return false
    }

    init(project: EditProject, warnings: RenderWarnings) async {
        folder = URL(fileURLWithPath: project.source.video).deletingLastPathComponent()
        var cached: [URL: Still] = [:]
        for layer in project.layers?.media ?? [] where layer.source != .movie {
            let url = fileURL(layer.file)
            switch layer.kind {
            case .image:
                if let image = cached[url] ?? Still(url, warnings: warnings) {
                    cached[url] = image
                    images[layer.file] = image
                } else {
                    warnings.skipped(url)
                }
            case .video:
                if let feed = try? await MediaFeed.open(url, warnings: warnings) {
                    videos[layer.id] = (layer.file, feed)
                } else {
                    warnings.skipped(url)
                }
            case .drawing where drawings[layer.file] == nil:
                do {
                    drawings[layer.file] = try DrawnLayer(url)
                } catch {
                    warnings.decodeFailed(url, error: error)
                }
            case .drawing:
                break
            }
        }
    }

    func fileURL(_ file: String) -> URL {
        URL(fileURLWithPath: file, relativeTo: folder).standardizedFileURL
    }

    func video(_ layer: EditProject.MediaLayer) -> MediaFeed? {
        guard let entry = videos[layer.id], entry.file == layer.file else { return nil }
        return entry.feed
    }

    /// A soft layer at full strength. The blur, as a share of its width, leaves light and no shape. The lift opens the
    /// dark parts, the colour keeps them from going grey, and the stops keep it darker than the picture, so that white
    /// words are readable on it.
    private static let softest = (blur: 0.235, lift: 1.1, color: 1.0, stops: 1.55, walls: 0.7)

    /// Whoever sits in the middle would leave a grey brown spot of skin. The colours of the wall on both sides meet there.
    private static func walls(_ light: CIImage, share: Double, rect: CGRect) -> CIImage {
        func side(from x: Double) -> CIImage {
            let part = CGRect(x: rect.minX + x * rect.width, y: rect.minY, width: 0.16 * rect.width, height: rect.height)
            return light.applyingFilter("CIAreaAverage", parameters: [kCIInputExtentKey: CIVector(cgRect: part)])
                .clampedToExtent().cropped(to: rect).applyingFilter("CIColorControls", parameters: [kCIInputSaturationKey: 1.5])
        }
        // Over the whole width and smooth at both ends, or the end of the way would show as a line.
        let way = CIFilter.smoothLinearGradient()
        way.point0 = CGPoint(x: rect.minX, y: rect.midY)
        way.point1 = CGPoint(x: rect.maxX, y: rect.midY)
        way.color0 = .black
        way.color1 = .white
        let blend = CIFilter.blendWithMask()
        blend.inputImage = side(from: 0.84)
        blend.backgroundImage = side(from: 0)
        blend.maskImage = way.outputImage?.cropped(to: rect)
        guard let wall = blend.outputImage else { return light }
        return light.applyingFilter("CIDissolveTransition", parameters: [kCIInputTargetImageKey: wall, kCIInputTimeKey: share])
    }

    private static func softened(_ image: CIImage, by soft: Double, rect: CGRect) -> CIImage {
        // Its own edge goes on past it, or the blur would mix the black around it into the picture.
        let light = image.clampedToExtent().applyingGaussianBlur(sigma: soft * softest.blur * rect.width).cropped(to: rect)
        // A cover is a piece of the wall already, and only a backdrop is as soft as this.
        return (soft < 0.4 ? light : walls(light, share: softest.walls, rect: rect))
            .applyingFilter("CIGammaAdjust", parameters: ["inputPower": 1 / (1 + soft * softest.lift)])
            .applyingFilter("CIColorControls", parameters: [kCIInputSaturationKey: 1 + soft * softest.color])
            .applyingFilter("CIExposureAdjust", parameters: [kCIInputEVKey: -soft * softest.stops])
    }

    private static func mask(_ layer: EditProject.MediaLayer, rect: CGRect) -> CIImage? {
        if let shape = layer.shape { return CameraFeed.shapeMask(shape, rect: rect) }
        guard let corner = layer.corner, corner > 0 else { return nil }
        let radius = min(0.5, corner) * min(rect.width, rect.height)
        // The edge of a soft layer fades out over its corner: a cover must not show where it ends.
        let fades = (layer.soft ?? 0) > 0
        let generator = CIFilter.roundedRectangleGenerator()
        generator.extent = fades ? rect.insetBy(dx: radius / 2, dy: radius / 2) : rect
        generator.radius = Float(radius)
        generator.color = CIColor.white
        guard let shape = generator.outputImage else { return nil }
        return (fades ? shape.applyingGaussianBlur(sigma: radius / 4) : shape).cropped(to: rect)
    }

    /// `movie` is the source picture of the frame, which a layer with source `.movie` shows a part of. `moment` is for a drawing.
    func draw(_ asked: EditProject.MediaLayer, at us: Int64, on base: CIImage, canvas: CGSize, movie: CIImage? = nil,
              moment: DrawnLayer.Moment = .init()) -> CIImage {
        let layer = MotionKeys.placed(asked, atSourceUs: us)
        guard !layer.hidden, layer.opacity > 0, us >= layer.startUs, us < layer.endUs else { return base }
        let frame: CIImage?
        switch layer.kind {
        case _ where layer.source == .movie:
            frame = movie
        case .image:
            // The picture is decoded for the widest that it is drawn at, and a crop draws it that much larger.
            frame = images[layer.file]?.image(width: (asked.track?.map(\.width).max() ?? layer.width) * canvas.width / (layer.crop?.width ?? 1), square: layer.shape != nil, canvas: canvas)
        case .video:
            guard let feed = video(layer) else { return base }
            let elapsed = us - layer.startUs
            let start = feed.startUs(for: layer)
            let at = layer.loop ? (elapsed % feed.durationUs + start) % feed.durationUs
                : min(start + min(elapsed, feed.durationUs - start), feed.durationUs - 1)
            frame = feed.frame(at: at)
        case .drawing:
            frame = drawings[layer.file]?.picture(at: us, canvas: canvas, moment: .init(clip: moment.clip, onCanvas: layer.on == nil ? nil : moment.onCanvas))
        }
        guard var image = frame, image.extent.width > 0, image.extent.height > 0 else { return base }
        // A crop that moves takes its exact place: whole pixels of the source would make a slow move tremble.
        let moves = layer.track != nil
        let extent = layer.crop.map { moves ? $0.exactRect(in: image.extent) : $0.rect(in: image.extent) } ?? image.extent
        guard extent.width > 0, extent.height > 0 else { return base }
        let width = layer.width * canvas.width
        let height = layer.shape == nil ? width * extent.height / extent.width : width
        var rect = CGRect(x: layer.x * canvas.width - width / 2, y: (1 - layer.y) * canvas.height - height / 2,
                          width: width, height: height)
        if layer.crop != nil {
            // Whole pixels, with the crop's own edge repeated past it: a crop often meets the canvas edge or another
            // picture, where a half transparent row, or a row of what lies beside the crop, shows as a line.
            rect = rect.integral
            image = moves ? image.clampedToExtent() : image.cropped(to: extent).clampedToExtent()
        }
        let scale = max(width / extent.width, height / extent.height)
        image = image.transformed(by: CGAffineTransform(translationX: -extent.midX, y: -extent.midY))
            .transformed(by: CGAffineTransform(scaleX: scale, y: scale))
            .transformed(by: CGAffineTransform(translationX: rect.midX, y: rect.midY)).cropped(to: rect)
        if let soft = layer.soft, soft > 0 {
            image = Self.softened(image, by: soft, rect: rect)
        }
        if let mask = Self.mask(layer, rect: rect) {
            let blend = CIFilter.blendWithMask()
            blend.inputImage = image
            blend.maskImage = mask
            blend.backgroundImage = CIImage.empty()
            image = blend.outputImage ?? image
        }
        if let turn = layer.turn, turn != 0 {
            // Core Image counts y from the bottom, so clockwise is a turn below zero there.
            image = image.transformed(by: CGAffineTransform(translationX: -rect.midX, y: -rect.midY).concatenating(CGAffineTransform(rotationAngle: -turn * .pi / 180))
                .concatenating(CGAffineTransform(translationX: rect.midX, y: rect.midY)))
        }
        if layer.opacity < 1 {
            image = image.applyingFilter("CIColorMatrix", parameters: [
                "inputAVector": CIVector(x: 0, y: 0, z: 0, w: layer.opacity),
            ])
        }
        let shaded = layer.shadow.map { Self.shadow(under: image, $0, canvas: canvas).composited(over: base) } ?? base
        return image.composited(over: shaded).cropped(to: CGRect(origin: .zero, size: canvas))
    }

    /// The picture as a dark soft shape a little lower. It is made of what is seen, so a cut-out PNG has its own shadow and
    /// no box. Its size follows the canvas: a small layer and a large one stand at the same height over the movie.
    private static func shadow(under image: CIImage, _ strength: Double, canvas: CGSize) -> CIImage {
        guard strength > 0 else { return CIImage.empty() }
        let side = min(canvas.width, canvas.height), none = CIVector(x: 0, y: 0, z: 0, w: 0)
        return image.applyingFilter("CIColorMatrix", parameters: [
            "inputRVector": none, "inputGVector": none, "inputBVector": none, "inputAVector": CIVector(x: 0, y: 0, z: 0, w: min(1, strength) * 0.95),
        ]).applyingGaussianBlur(sigma: side * 0.02).transformed(by: CGAffineTransform(translationX: 0, y: -side * 0.016))
    }
}
