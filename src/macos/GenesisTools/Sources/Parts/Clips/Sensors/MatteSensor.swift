import AVFoundation
import Foundation
import GenesisToolsHost

/// The person of a clip as a grey movie beside it: white is the person, one matte frame for each frame of the clip.
/// Each stretch shows only its own box (the webcam window, or the whole picture when the person fills it), stretched to
/// the size of the matte, so a small window keeps all of its detail. The JSON beside it says which box stands when.
/// The recording editor reads both (Recorder/Render/MatteLayers.swift).
struct MatteSensor {
    struct Span: Equatable {
        var fromSec: Double
        var toSec: Double
        /// 0...1 of the picture, from the top left.
        var box: CGRect
    }

    static let longestSide = 960.0
    /// The model sees at most this many frames a second; a frame between two of them gets the mean of their masks.
    static let modelFps = 31.0

    let movie: URL
    /// `<movie>.matte.json`; the grey movie has the same name with "mov".
    let target: URL
    let spans: [Span]
    let lines: ScanLines
    let pace: Pace

    func run(asset: AVURLAsset) async throws -> [String: Any] {
        let sampler = try await FrameSampler(asset: asset, fps: 1000, longestSide: 1920)
        let scale = min(1, Self.longestSide / max(sampler.display.width, sampler.display.height))
        let even = { (side: CGFloat) in max(2, Int((side * scale / 2).rounded()) * 2) }
        let frames = MatteFrames(sampler: sampler, spans: spans, width: even(sampler.display.width),
                                 height: even(sampler.display.height), lines: lines, pace: pace)
        let grey = target.deletingPathExtension().appendingPathExtension("mov")
        let part = grey.deletingPathExtension().appendingPathExtension("part.mov")
        try? FileManager.default.removeItem(at: part)
        do {
            try await MatteWriter(url: part, width: frames.width, height: frames.height).write(frames)
        } catch {
            try? FileManager.default.removeItem(at: part)
            throw error
        }
        _ = try FileManager.default.replaceItemAt(grey, withItemAt: part)
        let steady = SteadySpans.find(frames.readings)
        for stretch in steady {
            lines.fact("matte", ["fromSec": seconds(stretch.fromSec), "toSec": seconds(stretch.toSec),
                                 "box": stretch.box.boxFields, "score": seconds(stretch.score),
                                 "tops": stretch.tops.map { ["atSec": seconds($0.atSec), "y": seconds($0.y)] }])
        }
        let flicker = ["model": seconds(frames.model.mean), "held": seconds(frames.held.mean)]
        let file: [String: Any] = [
            "version": 1, "movie": grey.lastPathComponent, "source": movie.lastPathComponent,
            "width": frames.width, "height": frames.height, "flicker": flicker,
            "spans": frames.shown.map { ["fromUs": Int64($0.fromSec * 1_000_000), "toUs": Int64($0.toSec * 1_000_000), "box": $0.box.boxFields] },
        ]
        try JSONSerialization.data(withJSONObject: file, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
            .write(to: target, options: .atomic)
        return ["frames": frames.count, "masked": frames.masked, "flicker": flicker]
    }
}

/// The matte's frames in order, made when the writer asks for them.
final class MatteFrames {
    let width: Int
    let height: Int
    private(set) var readings: [SteadySpans.Reading] = []
    /// The spans as they were drawn: each starts at its first frame.
    private(set) var shown: [MatteSensor.Span] = []
    private(set) var model = SteadyMask.Flicker()
    private(set) var held = SteadyMask.Flicker()
    private(set) var count = 0
    private(set) var masked = 0

    private let sampler: FrameSampler
    private let spans: [MatteSensor.Span]
    private let lines: ScanLines
    private let pace: Pace
    private let masker = PersonMasker()
    private var steady = SteadyMask()
    private var ready: [(time: CMTime, mask: Plane)] = []
    private var waiting: [CMTime] = []
    private var last: (time: CMTime, mask: Plane)?
    private var span: Int?
    private var tenth = 0
    private var ended = false

    init(sampler: FrameSampler, spans: [MatteSensor.Span], width: Int, height: Int, lines: ScanLines, pace: Pace) {
        self.sampler = sampler
        self.spans = spans
        self.width = width
        self.height = height
        self.lines = lines
        self.pace = pace
    }

    func next() throws -> (time: CMTime, mask: Plane)? {
        while ready.isEmpty, !ended {
            guard let frame = try pace.work("decode", { try sampler.next() }) else {
                release(until: nil)
                ended = true
                break
            }
            try autoreleasepool { try take(frame) }
        }
        guard !ready.isEmpty else { return nil }
        count += 1
        return ready.removeFirst()
    }

    private func take(_ frame: SampledFrame) throws {
        let now = spans.firstIndex { frame.atSec >= $0.fromSec && frame.atSec < $0.toSec }
        if now != span {
            release(until: nil)
            last = nil
            masker.startScene()
            steady.startScene()
            span = now
            if let now { shown.append(.init(fromSec: frame.atSec, toSec: spans[now].toSec, box: spans[now].box)) }
        }
        guard let now else {
            ready.append((frame.time, Plane(width: width, height: height, pixels: [UInt8](repeating: 0, count: width * height))))
            return
        }
        if let last, (frame.time - last.time).seconds < 1 / MatteSensor.modelFps {
            waiting.append(frame.time)
            return
        }
        let box = spans[now].box
        let step = try pace.work("matte") { () -> SteadyMask.Step in
            guard let mask = try masker.mask(frame.pixels, box: box) else {
                return steady.next(Plane(width: width, height: height, pixels: [UInt8](repeating: 0, count: width * height)),
                                   grey: try Plane(frame.pixels, box: box, width: width, height: height))
            }
            return steady.next(try Plane(mask, width: width, height: height),
                               grey: try Plane(frame.pixels, box: box, width: width, height: height))
        }
        masked += 1
        model = model + step.raw
        held = held + step.held
        readings.append(.init(atSec: frame.atSec, box: box, cover: step.cover, flicker: step.held,
                              top: step.mask.top.map { box.minY + $0 * box.height }))
        release(until: (frame.time, step.mask))
        ready.append((frame.time, step.mask))
        last = (frame.time, step.mask)
        let done = Int(frame.atSec / max(0.1, sampler.durationSec) * 10)
        if done > tenth {
            tenth = done
            lines.write(["type": "progress", "percent": min(100, done * 10)])
        }
    }

    /// The frames between two masks: a mix of both by time. Without a second one they hold the first.
    private func release(until next: (time: CMTime, mask: Plane)?) {
        guard let last else { return }
        for time in waiting {
            guard let next else {
                ready.append((time, last.mask))
                continue
            }
            let share = Float((time - last.time).seconds / (next.time - last.time).seconds)
            ready.append((time, last.mask.mixed(with: next.mask, share: share)))
        }
        waiting = []
    }
}

/// Writes the grey frames as a small HEVC movie with the times of the clip.
private struct MatteWriter {
    let url: URL
    let width: Int
    let height: Int

    func write(_ frames: MatteFrames) async throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.hevc, AVVideoWidthKey: width, AVVideoHeightKey: height,
            AVVideoCompressionPropertiesKey: [AVVideoQualityKey: 0.8, AVVideoMaxKeyFrameIntervalDurationKey: 1],
        ])
        input.expectsMediaDataInRealTime = false
        input.mediaTimeScale = 90_000
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
            kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height,
            kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any],
        ])
        writer.add(input)
        guard writer.startWriting() else { throw writer.error ?? ScanError("the matte could not be started") }
        writer.startSession(atSourceTime: .zero)
        let queue = DispatchQueue(label: "clips.matte", qos: .utility)
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
            var finished = false
            let finish = { (result: Result<Void, Error>) in
                guard !finished else { return }
                finished = true
                input.markAsFinished()
                done.resume(with: result)
            }
            input.requestMediaDataWhenReady(on: queue) {
                while !finished, input.isReadyForMoreMediaData {
                    do {
                        guard let frame = try frames.next() else { return finish(.success(())) }
                        guard let pool = adaptor.pixelBufferPool, adaptor.append(try Self.buffer(frame.mask, pool: pool), withPresentationTime: frame.time)
                        else { return finish(.failure(writer.error ?? ScanError("a matte frame could not be written"))) }
                    } catch {
                        return finish(.failure(error))
                    }
                }
            }
        }
        await writer.finishWriting()
        guard writer.status == .completed else { throw writer.error ?? ScanError("the matte could not be finished") }
    }

    private static func buffer(_ mask: Plane, pool: CVPixelBufferPool) throws -> CVPixelBuffer {
        var made: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(nil, pool, &made)
        guard let buffer = made else { throw ScanError("no memory for a matte frame") }
        CVPixelBufferLockBaseAddress(buffer, [])
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        guard let bright = CVPixelBufferGetBaseAddressOfPlane(buffer, 0), let colour = CVPixelBufferGetBaseAddressOfPlane(buffer, 1) else {
            throw ScanError("a matte frame has no planes")
        }
        let rowBytes = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
        mask.pixels.withUnsafeBytes { raw in
            for row in 0..<mask.height {
                bright.advanced(by: row * rowBytes).copyMemory(from: raw.baseAddress!.advanced(by: row * mask.width), byteCount: mask.width)
            }
        }
        memset(colour, 128, CVPixelBufferGetBytesPerRowOfPlane(buffer, 1) * CVPixelBufferGetHeightOfPlane(buffer, 1))
        return buffer
    }
}

/// The stretches in which the mask is good enough to cut the person out: somebody is there, and the edge holds still.
enum SteadySpans {
    struct Reading {
        var atSec: Double
        var box: CGRect
        var cover: Double
        var flicker: SteadyMask.Flicker
        /// Where the person ends above, 0...1 of the picture from its top. The face sensor knows nothing of a cap.
        var top: Double?
    }

    struct Top: Equatable {
        var atSec: Double
        var y: Double
    }

    struct Stretch: Equatable {
        var fromSec: Double
        var toSec: Double
        var box: CGRect
        /// 1 for an edge that does not move at all, 0 at the most flicker that still passes.
        var score: Double
        /// The upper end of the person, a few times a second.
        var tops: [Top] = []
    }

    static let topEverySec = 0.2
    static let windowSec = 0.5
    static let shortestSec = 1.0
    /// Grey levels of 255 that the soft edge may change from mask to mask where the picture is still. Looked at on a real
    /// clip: up to 8 the edge of cap, glasses and beard reads as calm, from 10 the brim of the cap comes and goes.
    static let mostFlicker = 8.0
    static let cover = 0.05...0.8
    /// A person does not grow or shrink by this share of the picture in half a second; a mask that takes the chair in does.
    static let mostGrowth = 0.12

    static func find(_ readings: [Reading]) -> [Stretch] {
        var stretches: [(stretch: Stretch, flicker: SteadyMask.Flicker)] = []
        var index = 0
        while index < readings.count {
            let first = readings[index]
            let end = readings[index...].firstIndex { $0.atSec >= first.atSec + windowSec || $0.box != first.box } ?? readings.count
            let window = readings[index..<end]
            let flicker = window.reduce(SteadyMask.Flicker()) { $0 + $1.flicker }
            let covers = window.map(\.cover)
            let low = covers.min() ?? 0, high = covers.max() ?? 0
            let toSec = end < readings.count ? readings[end].atSec : (window.last?.atSec ?? first.atSec) + 1 / MatteSensor.modelFps
            index = end
            guard cover.contains(low), cover.contains(high), high - low <= mostGrowth, flicker.mean <= mostFlicker else { continue }
            if let last = stretches.last, last.stretch.box == first.box, abs(last.stretch.toSec - first.atSec) < 0.001 {
                stretches[stretches.count - 1].stretch.toSec = toSec
                stretches[stretches.count - 1].flicker = last.flicker + flicker
            } else {
                stretches.append((Stretch(fromSec: first.atSec, toSec: toSec, box: first.box, score: 0), flicker))
            }
        }
        return stretches.filter { $0.stretch.toSec - $0.stretch.fromSec >= shortestSec }.map { item in
            var stretch = item.stretch
            stretch.score = 1 - item.flicker.mean / mostFlicker
            for reading in readings where reading.atSec >= stretch.fromSec && reading.atSec < stretch.toSec {
                guard let top = reading.top, reading.atSec >= (stretch.tops.last?.atSec ?? -1) + topEverySec else { continue }
                stretch.tops.append(.init(atSec: reading.atSec, y: top))
            }
            return stretch
        }
    }
}
