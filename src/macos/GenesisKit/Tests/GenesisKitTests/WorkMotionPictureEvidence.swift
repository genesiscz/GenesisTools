import AppKit
import QuartzCore
import SwiftUI
import XCTest
@testable import GenesisKitBase
@testable import GenesisKit

/// A persistent hidden host. Call record with the ACTUAL production view and its state mutation.
/// The recorder supplies no animation, transition, delayed removal, or copied row implementation.
/// The positive control below must pass on the runner before the recorder can support a fade claim.
@MainActor
enum WorkMotionPictureEvidence {
    struct Frame {
        let elapsedMS: Double
        let image: CGImage
    }

    typealias FadeSample = (time: Double, oldInk: Double, residual: Double)

    /// Count a partial fade only when its distance from both endpoints exceeds the pixel fit error.
    static func isIntermediate(_ sample: FadeSample) -> Bool {
        let margin = max(0.01, 5 * sample.residual)
        return sample.residual < 0.05 && sample.oldInk > margin && sample.oldInk < 1 - margin
    }

    struct Recording {
        /// The whole view before the change and once its picture settled, for checks that read text.
        let before: CGImage
        let after: CGImage
        /// Pictures of the measured region only, the first one taken before the change.
        let frames: [Frame]
    }

    /// Async counterpart for real model stream ticks. Suspension lets the actual model's load task and
    /// production animation transaction run; the test never inserts its own animation context.
    ///
    /// `region` picks the pixel rectangle to measure from the whole picture before the change. Only that rectangle
    /// is drawn while the change runs: a whole 760 x 420 view under a live opacity animation took 56 ms to draw,
    /// so a 100 ms fade got two pictures at best and one on a busy Mac. The rectangle takes about 2 ms.
    /// The recording ends by events, never after a fixed time: when the region changed and then held one picture
    /// for `settle` seconds, or at `deadline` when it never changed.
    static func recordLive(_ view: some View, size: CGSize, region: (CGImage) throws -> CGRect,
                           settle: Double = 0.3, deadline: Double = 5,
                           mutate: () -> Void) async throws -> Recording {
        let host = NSHostingView(rootView: AnyView(view
            .frame(width: size.width, height: size.height, alignment: .topLeading)
            .background(Color.black).environment(\.colorScheme, .dark)))
        let window = NSWindow(contentRect: CGRect(origin: .zero, size: size),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderInForSnapshot()
        defer { window.close() }
        try await Task.sleep(for: .milliseconds(300))
        // The first layout may still run: wait until two whole pictures 50 ms apart are the same.
        var before = try bitmap(host, in: host.bounds)
        for _ in 0..<40 {
            try await Task.sleep(for: .milliseconds(50))
            let again = try bitmap(host, in: host.bounds)
            if try rgba(again) == rgba(before) { break }
            before = again
        }
        let scale = CGFloat(before.width) / host.bounds.width
        let picked = try region(before)
        let points = CGRect(x: picked.minX / scale, y: picked.minY / scale,
                            width: picked.width / scale, height: picked.height / scale).integral
        let rect = host.isFlipped ? points
            : CGRect(x: points.minX, y: host.bounds.height - points.maxY, width: points.width, height: points.height)
        let crop = CGRect(x: points.minX * scale, y: points.minY * scale,
                          width: points.width * scale, height: points.height * scale)
        let first = try bitmap(host, in: rect)
        let firstPixels = try rgba(first)
        // The region picture must be the same pixels as that rectangle of the whole picture.
        let wholePixels = try rgba(try XCTUnwrap(before.cropping(to: crop)))
        XCTAssertEqual(firstPixels.count, wholePixels.count, "the region picture has the size of its crop")
        let drift = zip(firstPixels, wholePixels).reduce(0.0) { $0 + abs(Double($1.0) - Double($1.1)) }
        XCTAssertLessThan(drift / Double(max(1, firstPixels.count)), 1, "the region picture shows the cropped pixels")

        let start = CACurrentMediaTime()
        mutate()
        var frames = [Frame(elapsedMS: -1, image: first)]
        var last = firstPixels
        var shownSince = 0.0
        while true {
            // Yield after every capture. Catching up on missed deadlines without yielding captures
            // the same display transaction repeatedly and starves the animation being measured.
            try await Task.sleep(for: .milliseconds(8))
            let image = try bitmap(host, in: rect)
            let now = CACurrentMediaTime() - start
            frames.append(Frame(elapsedMS: now * 1000, image: image))
            let pixels = try rgba(image)
            if pixels != last {
                last = pixels
                shownSince = now
            } else if last != firstPixels, now - shownSince >= settle {
                break
            }
            if now >= deadline { break }
        }
        return Recording(before: before, after: try bitmap(host, in: host.bounds), frames: frames)
    }

    private static func bitmap(_ host: NSView, in rect: CGRect) throws -> CGImage {
        host.layoutSubtreeIfNeeded()
        let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: rect))
        host.cacheDisplay(in: rect, to: rep)
        return try XCTUnwrap(rep.cgImage)
    }

    /// Projection onto before→after over a known disappearing area. The frames must show the removed row's
    /// ink and background, with no sibling moving into it. Use the last row in a fixture section.
    /// Values near 1 are old pixels, near 0 are final pixels; an intermediate value with a low residual
    /// supports an opacity fade. Distinct frames alone could instead be a slide or a changing clock.
    static func fadeSamples(_ frames: [Frame]) throws -> [FadeSample] {
        let before = try rgba(try XCTUnwrap(frames.first?.image))
        let after = try rgba(try XCTUnwrap(frames.last?.image))
        XCTAssertEqual(before.count, after.count)
        let delta = zip(before, after).map { Double($0) - Double($1) }
        let energy = delta.reduce(0) { $0 + $1 * $1 }
        XCTAssertGreaterThan(energy, 10_000, "crop needs real disappearing pixels")
        return try frames.map { frame in
            let pixels = try rgba(frame.image)
            XCTAssertEqual(pixels.count, delta.count)
            let offset = zip(pixels, after).map { Double($0) - Double($1) }
            let projection = zip(offset, delta).reduce(0.0) { $0 + $1.0 * $1.1 } / max(1, energy)
            let residual = sqrt(zip(offset, delta).reduce(0.0) {
                let error = $1.0 - projection * $1.1
                return $0 + error * error
            } / max(1, energy))
            return (frame.elapsedMS, projection, residual)
        }
    }

    static func rgba(_ image: CGImage) throws -> [UInt8] {
        var result = [UInt8](repeating: 0, count: image.width * image.height * 4)
        try result.withUnsafeMutableBytes { bytes in
            let context = try XCTUnwrap(CGContext(data: bytes.baseAddress, width: image.width, height: image.height,
                                                bitsPerComponent: 8, bytesPerRow: image.width * 4,
                                                space: CGColorSpaceCreateDeviceRGB(),
                                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            context.draw(image, in: CGRect(x: 0, y: 0, width: CGFloat(image.width), height: CGFloat(image.height)))
        }
        return result
    }

    static func write(_ frames: [Frame], folder: String, stem: String) throws {
        let directory = URL(fileURLWithPath: folder, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var times: [[String: Any]] = []
        for (index, frame) in frames.enumerated() {
            let filename = String(format: "%@-%02d.png", stem, index)
            let rep = NSBitmapImageRep(cgImage: frame.image)
            try XCTUnwrap(rep.representation(using: .png, properties: [:]))
                .write(to: directory.appendingPathComponent(filename))
            times.append(["file": filename, "elapsedMS": frame.elapsedMS,
                          "width": frame.image.width, "height": frame.image.height])
        }
        try JSONSerialization.data(withJSONObject: times, options: [.prettyPrinted, .sortedKeys])
            .write(to: directory.appendingPathComponent(stem + "-times.json"))
    }
}

@MainActor
private final class WorkMotionControlState: ObservableObject {
    @Published var opacity = 1.0
}

private struct WorkMotionControl: View {
    @ObservedObject var state: WorkMotionControlState
    var body: some View {
        ZStack(alignment: .topLeading) {
            Color.black
            Rectangle().fill(Color.white).frame(width: 160, height: 60).padding(20).opacity(state.opacity)
        }
    }
}

@MainActor
final class WorkScreenTestsMotionCapture: XCTestCase {
    func testTheHiddenRecorderSeesAFadeAndRejectsAnInstantRemoval() async throws {
        for animated in [true, false] {
            let state = WorkMotionControlState()
            // The calibration patch has uniform brightness. A small patch of its interior suffices.
            let recording = try await WorkMotionPictureEvidence.recordLive(WorkMotionControl(state: state),
                size: CGSize(width: 220, height: 120), region: { image in
                    CGRect(x: CGFloat(image.width) * 0.4, y: CGFloat(image.height) * 0.4, width: 16, height: 16).integral
                }) {
                    Task {
                        // Calibrate against known brightness levels. The production removal test
                        // supplies only a store tick and must produce its own intermediate frames.
                        if animated {
                            for value in [0.75, 0.5, 0.25] {
                                state.opacity = value
                                try? await Task.sleep(for: .milliseconds(75))
                            }
                        }
                        state.opacity = 0
                    }
                }
            let frames = recording.frames
            let samples = try WorkMotionPictureEvidence.fadeSamples(frames)
            let middle = samples.filter { WorkMotionPictureEvidence.isIntermediate($0) }
            if animated {
                XCTAssertGreaterThanOrEqual(Set(middle.map { Int(($0.oldInk * 100).rounded()) }).count, 2,
                    "The capture must distinguish known intermediate opacity levels.")
            } else {
                XCTAssertEqual(middle.count, 0, "Instant control must not look like a fade")
            }
            if let folder = ProcessInfo.processInfo.environment["WIDGET_SHOTS"] {
                try WorkMotionPictureEvidence.write(frames, folder: folder,
                                                    stem: animated ? "capture-control-fade" : "capture-control-instant")
            }
        }
    }
}
