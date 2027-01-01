import AVFoundation
import GenesisKitEditing
import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// What a clip shows when it opens, and what Space does at its end.
@MainActor
final class ClipsOpeningTests: ClipsWindowCase {
    func testAClipStartsAtItsStartWhereverTheOneBeforeStood() async throws {
        let backend = try fixture()
        let movie = try folder().appendingPathComponent("clip.mp4")
        try await write(movie, seconds: 2)
        backend.movie = movie.path
        let model = try await openWindow(backend, clip: "wrong-message")
        model.open(clip: "the-bridge")
        // The player of the last clip ticks once more after this one was asked for.
        model.player.seek(13_761)
        try await until("the movie") { model.clip.value != nil && model.player.status == .ready }
        XCTAssertLessThan(model.player.second, 0.2)
    }

    /// The page "The clip" is what a person sees first: an open effect hid the whole clip behind one of its parts.
    func testAClipOpensWithNothingChosen() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        XCTAssertNil(model.chosen)
        model.pick(proposal: "p3")
        XCTAssertEqual(model.tool, .effects)
        model.leave()
        model.open(clip: "the-bridge")
        try await until("the clip") { model.clip.value != nil }
        XCTAssertNil(model.chosen)
        XCTAssertEqual(model.tool, .clip)
    }

    /// The rail shrank to eight signs with every clip and grew to seventeen again when its edit was open.
    func testTheRailStandsStillBetweenTwoClips() async throws {
        defer { EditorParts.openDesk = nil }
        let desk = DeskFake()
        desk.tools = [EditorTool(.cut, owns: ["piece"]) { _ in AnyView(EmptyView()) }, EditorTool(.sound, isShown: { _ in false }) { _ in AnyView(EmptyView()) }]
        EditorParts.openDesk = { _ in desk }
        let model = try await openWindow(try fixture(), clip: "wrong-message")
        try await until("the desk") { model.desk != nil }
        let signs = model.toolTable.shown(model.context).map(\.id)
        XCTAssertTrue(signs.contains(.cut))
        XCTAssertFalse(signs.contains(.sound))
        let gate = Gate()
        EditorParts.openDesk = { _ in
            // lint-rules-ignore: a suspended task and no blocked thread; the test opens this gate itself below
            await gate.wait()
            throw ClipsFailure(sentence: "no edit")
        }
        model.open(clip: "the-bridge")
        XCTAssertNil(model.desk, "nothing of the clip before can be changed any more")
        XCTAssertFalse(model.context.isRead, "a page has only its name until the clip is there")
        XCTAssertEqual(model.toolTable.shown(model.context).map(\.id), signs)
        try await until("the clip") { model.clip.value != nil }
        XCTAssertEqual(model.clip.value?.clip.id, "the-bridge")
        XCTAssertEqual(model.toolTable.shown(model.context).map(\.id), signs, "also while its edit is opened")
        gate.open()
        try await until("the refusal") { !model.isDeskComing }
        XCTAssertFalse(model.toolTable.shown(model.context).map(\.id).contains(.cut), "a tool that never comes has no sign")
    }

    @MainActor private final class Gate {
        private var isOpen = false
        func open() { isOpen = true }
        func wait() async { while !isOpen { try? await Task.sleep(for: .milliseconds(5)) } }
    }

    func testSpaceAtTheEndStartsAgain() async throws {
        let movie = try folder().appendingPathComponent("short.mp4")
        try await write(movie, seconds: 1)
        let player = ClipsPlayer(defaults: defaults, silent: true)
        player.load(movie, page: nil)
        try await until("the movie") { player.status == .ready }
        player.seek(5)
        try await until("the end") { player.av.currentTime().seconds > 0.94 }
        player.toggle()
        try await until("the start") { player.av.currentTime().seconds < 0.6 && player.isPlaying }
    }

    /// "Undo Keep" played the clip on the stage, although a chosen clip stands still by the setting (function check 3).
    func testAStepBackNeverStartsAClip() async throws {
        let movie = try folder().appendingPathComponent("clip.mp4")
        try await write(movie, seconds: 2)
        var card = ClipsShellTests.card("a")
        card["preview"] = movie.path
        let (shell, _) = try await openShell([card, ClipsShellTests.card("b")])
        shell.choose("a", plays: false)
        try await until("the movie") { shell.player.status == .ready }
        shell.decide("a", .kept)
        shell.choose("a", plays: false)
        XCTAssertEqual(shell.player.av.rate, 0)
        shell.undo()
        XCTAssertEqual(shell.chosen, "a")
        XCTAssertEqual(shell.player.av.rate, 0)
        shell.redo()
        XCTAssertEqual(shell.player.av.rate, 0)
        shell.choose("a")
        XCTAssertGreaterThan(shell.player.av.rate, 0, "a click on the clip of the stage still plays it")
    }

    private func folder() throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("clips-opening-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        return folder
    }

    private func write(_ url: URL, seconds: Int) async throws {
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
}
