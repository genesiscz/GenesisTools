import AVFoundation
import AppKit
@testable import GenesisKitEditing
import SwiftUI
import XCTest

/// PlayerSurface keeps the old movie on the screen until the new one has a picture.
final class EditingPlayerTests: XCTestCase {
    private var folder: URL!

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("player-surface-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: folder) }

    @MainActor private final class Shown: ObservableObject {
        @Published var player: AVPlayer
        var up: [AVPlayer] = []
        init(_ player: AVPlayer) { self.player = player }
    }

    private struct Stage: View {
        @ObservedObject var shown: Shown
        var body: some View { PlayerSurface(shown.player, isUp: { shown.up.append($0) }) }
    }

    private func movie(_ name: String) async throws -> URL {
        let url = folder.appendingPathComponent(name)
        try await tenGreyFrames(at: url)
        return url
    }

    @MainActor private func layers(_ window: NSWindow) -> [AVPlayerLayer] {
        func surface(_ view: NSView?) -> NSView? {
            guard let view else { return nil }
            return view is PlayerSurface.Surface ? view : view.subviews.lazy.compactMap { surface($0) }.first
        }
        return (surface(window.contentView)?.layer?.sublayers ?? []).compactMap { $0 as? AVPlayerLayer }
    }

    @MainActor private func settle(until done: () -> Bool = { false }, seconds: Double = 0.2) async throws {
        let end = Date().addingTimeInterval(seconds)
        while !done(), Date() < end { try await Task.sleep(for: .milliseconds(10)) }
    }

    @MainActor
    func testAChangedGroundReachesTheLayersThatAreThere() {
        let surface = PlayerSurface.Surface()
        surface.wantsLayer = true
        surface.ground = NSColor.black.cgColor
        surface.show(AVPlayer())
        surface.show(AVPlayer())
        surface.ground = NSColor.white.cgColor
        XCTAssertEqual(surface.layer?.sublayers?.compactMap(\.backgroundColor), [NSColor.white.cgColor, NSColor.white.cgColor])
    }

    @MainActor
    func testTheOldMovieStaysUntilTheNewOneHasAPicture() async throws {
        let first = AVPlayer(url: try await movie("first.mp4")), empty = AVPlayer()
        let second = AVPlayer(url: try await movie("second.mp4"))
        let shown = Shown(first)
        // Nobody sees this window; a player gives a layer its first picture only in a window that is ordered in.
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 320, height: 180), styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.contentView = NSHostingView(rootView: Stage(shown: shown))
        window.orderBack(nil)
        defer { window.close() }
        try await settle(until: { layers(window).first?.isReadyForDisplay == true }, seconds: 5)
        XCTAssertEqual(layers(window).map(\.player), [first])
        XCTAssertEqual(layers(window).first?.isReadyForDisplay, true)
        XCTAssertEqual(layers(window).first?.frame.size, CGSize(width: 320, height: 180))

        window.setContentSize(CGSize(width: 200, height: 300))
        try await settle()
        XCTAssertEqual(layers(window).first?.frame.size, CGSize(width: 200, height: 300), "the picture follows its window")

        shown.player = empty
        try await settle()
        XCTAssertEqual(layers(window).last?.player, first, "a movie without a picture takes nothing away: the old one stays on top")

        shown.player = second
        try await settle(until: { !shown.up.isEmpty }, seconds: 5)
        XCTAssertEqual(layers(window).map(\.player), [second], "the new picture is there and the old layer is gone")
        XCTAssertEqual(shown.up, [second], "it is told once, and never for the movie that had no picture")
        XCTAssertEqual(layers(window).first?.frame.size, CGSize(width: 200, height: 300))
    }
}

/// Ten grey frames, 64 × 36, one second.
func tenGreyFrames(at url: URL) async throws {
    let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264,
                                                                      AVVideoWidthKey: 64, AVVideoHeightKey: 36])
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: nil)
    writer.add(input)
    writer.startWriting()
    writer.startSession(atSourceTime: .zero)
    for frame in 0..<10 {
        while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
        var buffer: CVPixelBuffer?
        CVPixelBufferCreate(nil, 64, 36, kCVPixelFormatType_32BGRA, nil, &buffer)
        let made = try XCTUnwrap(buffer)
        CVPixelBufferLockBaseAddress(made, [])
        memset(CVPixelBufferGetBaseAddress(made), 128, CVPixelBufferGetDataSize(made))
        CVPixelBufferUnlockBaseAddress(made, [])
        adaptor.append(made, withPresentationTime: CMTime(value: Int64(frame), timescale: 10))
    }
    input.markAsFinished()
    await writer.finishWriting()
}
