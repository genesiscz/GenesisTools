import AppKit
import AVFoundation
import GenesisKit
import GenesisKitTestSupport
import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// The Clips window on the invented data of src/clips/lib/service/__fixtures__/window.json: no service and no network.
@MainActor
class ClipsWindowCase: XCTestCase {
    var defaults = UserDefaults.standard
    private var suite: String { "ClipsWindowCase.\(type(of: self))" }

    override func setUp() async throws {
        defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defaults.removePersistentDomain(forName: suite)
        defaults.set(false, forKey: ClipsPreferences.playOnSelect.key)
    }

    override func tearDown() async throws { defaults.removePersistentDomain(forName: suite) }

    func fixture() throws -> FixtureBackend {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../..").standardizedFileURL
        return try FixtureBackend(file: root.appendingPathComponent("src/clips/lib/service/__fixtures__/window.json"))
    }

    func openWindow(_ backend: FixtureBackend, clip: String? = nil) async throws -> ClipsWindowModel {
        let model = ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults)
        model.start()
        try await until("the overview") { model.effects.rows.value != nil && model.overview.value != nil }
        if let clip {
            model.open(clip: clip)
            try await until("the clip") { model.clip.value != nil }
        }
        return model
    }

    /// Pictures of the window, narrow and wide, light and dark, for CLIPS_TASTE_PICTURES=<folder>. Nothing is on the screen.
    final func draw(_ shell: ShellModel, as name: String) async throws {
        guard let folder = ProcessInfo.processInfo.environment["CLIPS_TASTE_PICTURES"] else { return }
        try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        for size in [NSSize(width: 1440, height: 900), NSSize(width: 1100, height: 720)] {
            for appearance in [NSAppearance.Name.darkAqua, .aqua] {
                let window = QuietWindow(AnyView(ShellView(shell: shell)), size: size)
                defer { window.close() }
                window.window.appearance = NSAppearance(named: appearance)
                await window.settle(3)
                let view = try XCTUnwrap(window.window.contentView)
                let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
                view.cacheDisplay(in: view.bounds, to: bitmap)
                let file = "\(name)-\(Int(size.width))\(appearance == .aqua ? "-light" : "").png"
                try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: folder).appendingPathComponent(file))
            }
        }
    }

    final func movieFolder() throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("clips-opening-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        return folder
    }

    final func writeMovie(_ url: URL, seconds: Int) async throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 64, AVVideoHeightKey: 64])
        let frames = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: nil)
        writer.add(input)
        writer.startWriting()
        writer.startSession(atSourceTime: .zero)
        var picture: CVPixelBuffer?
        CVPixelBufferCreate(nil, 64, 64, kCVPixelFormatType_32BGRA, nil, &picture)
        let buffer = try XCTUnwrap(picture)
        for frame in 0..<(seconds * 30) {
            while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
            frames.append(buffer, withPresentationTime: CMTime(value: CMTimeValue(frame), timescale: 30))
        }
        input.markAsFinished()
        await writer.finishWriting()
        XCTAssertEqual(writer.status, .completed)
    }

    final func until(_ what: String, _ ready: @escaping @MainActor () -> Bool) async throws {
        var isReady = ready()
        for _ in 0..<500 {
            if isReady { return }
            try await Task.sleep(for: .milliseconds(10))
            isReady = ready()
        }
        XCTAssertTrue(isReady, "waited 5 s for \(what)")
    }

    /// Until the windows have drawn nothing for half a second. A fixed wait is too short on a loaded Mac, and then the
    /// first drawing of a window counts as an answer to what the test does.
    final func untilAtRest() async throws {
        for _ in 0..<40 {
            _ = RenderProbe.take()
            try await Task.sleep(for: .milliseconds(500))
            if RenderProbe.take().isEmpty { return }
        }
        XCTFail("the windows still draw after 20 s")
    }
}
