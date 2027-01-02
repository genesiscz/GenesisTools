import AppKit
import AVFoundation
import XCTest
@testable import GenesisToolsClips
@testable import GenesisToolsHost

/// The switches of the effects, the webcam question, the words of the post and the way to the editor.
@MainActor
final class ClipsPagesTests: ClipsWindowCase {
    // MARK: Effects

    func testAFailureSwitchesAnEffectBack() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend), effects = model.effects
        effects.set("punch-in", on: false)
        XCTAssertEqual(effects.effect("punch-in")?.on, false)
        try await until("the switch to reach the service") { backend.calls.contains("effects.set") }
        backend.failures["effects.set"] = ClipsFailure(sentence: "The disk is full.")
        effects.set("chat-storm", on: false)
        try await until("the notice") { model.notice?.isError == true }
        XCTAssertEqual(effects.effect("chat-storm")?.on, true)
    }

    func testForgetStartsAnewAndNamesTheStreamer() async throws {
        let model = try await openWindow(try fixture())
        XCTAssertEqual(model.effects.streamer, "alice-live")
        XCTAssertEqual(model.effects.effect("chat-storm")?.silent, true)
        model.effects.forget("chat-storm", of: "alice-live", name: "Alice Live")
        try await until("the reset") { model.effects.effect("chat-storm")?.silent == false }
        XCTAssertEqual(model.effects.effect("chat-storm")?.hasLearned, false)
        try await until("the notice") { model.notice?.text.contains("Alice Live") == true }
        await model.effects.load(streamer: nil)
        XCTAssertNil(model.effects.effect("punch-in")?.learned)
    }

    func testAClipIsProposedForAgainAfterASwitchAndOnlyOnce() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend)
        model.effects.set("punch-in", on: false)
        for _ in 0..<2 {
            model.open(clip: "the-bridge")
            try await until("the clip") { model.clip.value != nil }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertEqual(backend.calls.filter { $0 == "clip.propose" }.count, 1)
    }

    // MARK: With and without

    func testAnIdeaLoadsBothMoviesAndBSwitchesThem() async throws {
        let backend = try fixture()
        // A movie that cannot be read would take both away again.
        let movie = try movieFolder().appendingPathComponent("result.mp4")
        try await writeMovie(movie, seconds: 2)
        let other = movie.deletingLastPathComponent().appendingPathComponent("without.mp4")
        try await writeMovie(other, seconds: 2)
        backend.result = movie.path
        backend.resultWithout = other.path
        let model = try await openWindow(backend, clip: "the-bridge")
        model.pick(proposal: "p3")
        try await until("both movies") { model.preview.canSwitch }
        func onScreen() -> String? { (model.player.av.currentItem?.asset as? AVURLAsset)?.url.lastPathComponent }
        XCTAssertEqual(model.preview.side, .with)
        XCTAssertEqual(onScreen(), "result.mp4")
        XCTAssertTrue(ClipsKey.compare.run(on: model))
        XCTAssertEqual(model.preview.side, .without)
        XCTAssertEqual(onScreen(), "without.mp4")
        model.preview.flip()
        XCTAssertEqual(model.preview.side, .with)
        XCTAssertEqual(onScreen(), "result.mp4")
        XCTAssertEqual(ClipsKey.of(keyCode: 11, characters: "b", modifiers: []), .compare)
    }

    @MainActor
    func testTheWaveBarsReadTheSameSecondsOfBothMovies() {
        let peaks: [Float] = (0..<200).map { $0 < 100 ? 0.2 : 0.8 }
        let plain = SoundWave.bars(peaks, spans: [], from: 0, to: 4, count: 2)
        XCTAssertEqual(plain, [0.2, 0.8])
        XCTAssertEqual(SoundWave.bars(peaks, spans: [ClipsSpan(atSec: 0, fromSec: 2, toSec: 4, speed: 1)], from: 2, to: 4, count: 2), [0.2, 0.2])
    }

    // MARK: Suggestions

    func testAMissingSuggestionFieldIsAnIdeaAndOnlyASuggestionIsUnderItsOwnHeading() async throws {
        let backend = try fixture()
        var detail = try XCTUnwrap(backend.entry("clips", "the-bridge") as? [String: Any])
        var proposals = try XCTUnwrap(detail["proposals"] as? [[String: Any]])
        proposals = proposals.map { row in
            guard row["id"] as? String == "p3" else { return row }
            return row.merging(["suggestion": true]) { _, new in new }
        }
        detail["proposals"] = proposals
        backend.put(whole: detail, clip: "the-bridge")
        let model = try await openWindow(backend, clip: "the-bridge")
        XCTAssertEqual(model.blocks.filter { $0.suggestion == true }.map(\.id), ["p3"])
        XCTAssertNil(model.blocks.first { $0.id == "p2" }?.suggestion)
        XCTAssertEqual(model.blocks.first { $0.id == "p3" }.map { model.isIn($0) }, false, "a suggestion is never on by itself")
    }

    // MARK: The webcam

    func testANewWebcamWindowShowsOnTheSourceAndYesSavesIt() async throws {
        let backend = try fixture()
        backend.result = "/dev/null/result.mp4"
        let model = try await openWindow(backend, clip: "wrong-message")
        XCTAssertFalse(model.showsWebcam, "the layouts, the captions and the effects stay where they are")
        XCTAssertTrue(model.offersWebcam, "a key beside the layouts leads to the question")
        model.showWebcam()
        XCTAssertTrue(model.showsWebcam)
        XCTAssertEqual(model.preview.picture, .source)
        XCTAssertEqual(model.webcam?.atSec, 16.5)
        XCTAssertTrue(WebcamKey.yes.run(on: model, shift: false))
        XCTAssertFalse(model.showsWebcam)
        try await until("the result") { model.preview.picture == .result && backend.calls.contains("clip.preview") }
        XCTAssertFalse(backend.calls.contains("clip.scan"))
    }

    func testTheWebcamQuestionStepsAsideForAPageThatWasAskedFor() async throws {
        let model = try await openWindow(try fixture(), clip: "wrong-message")
        model.showWebcam()
        XCTAssertTrue(model.showsSource)
        model.tool = .effects
        XCTAssertFalse(model.showsSource, "the page shows, and not the question over it")
        XCTAssertEqual(model.preview.picture, .result)
        await model.refreshClip("wrong-message")
        XCTAssertFalse(model.showsSource, "and it does not come back with the next change")
    }

    func testAFrameThatWasMovedFarStartsANewScanAndLaterAsksAgain() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "wrong-message")
        _ = WebcamKey.later.run(on: model, shift: false)
        XCTAssertFalse(model.showsWebcam)
        await model.refreshClip("wrong-message")
        XCTAssertNil(model.webcam, "a put off question waits until the clip is opened again")
        model.open(clip: "wrong-message")
        try await until("the question again") { model.offersWebcam }
        model.showWebcam()
        for _ in 0..<40 { _ = WebcamKey.left.run(on: model, shift: false) }
        XCTAssertEqual(model.webcam?.isMoved, true)
        _ = WebcamKey.yes.run(on: model, shift: false)
        try await until("the scan") { backend.calls.contains("clip.scan") }
    }

    func testTheFrameStaysInsideThePicture() {
        let box = ClipsBox(x: 0.7, y: 0, width: 0.3, height: 0.3)
        XCTAssertEqual(box.moved(0.5, -0.5), box)
        let small = box.pulled(.bottomRight, -9, -9)
        XCTAssertEqual(small.width, ClipsBox.smallest, accuracy: 1e-9)
        XCTAssertEqual(small.x, 0.7)
        let left = box.pulled(.topLeft, -0.2, -1)
        XCTAssertEqual(left.x + left.width, 1, accuracy: 1e-9)
        XCTAssertEqual(left.y, 0)
        XCTAssertEqual(box.words, "top right, 30 % wide, 30 % high")
        let picture = WebcamFrame.picture(CGSize(width: 1920, height: 1080), in: CGSize(width: 800, height: 600))
        XCTAssertEqual(picture, CGRect(x: 0, y: 75, width: 800, height: 450))
    }

    // MARK: The post

    func testATypedTitleIsSavedOnceAndComesBack() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "the-bridge")
        for text in ["N", "No", "Nobody saw it"] { model.type(title: text, for: "the-bridge") }
        try await until("the save") { model.unsavedTitles.isEmpty }
        XCTAssertEqual(backend.calls.filter { $0 == "clip.post.set" }.count, 1)
        model.titleDrafts = [:]
        model.open(clip: "the-bridge")
        try await until("the clip again") { model.clip.value?.post?.title != nil }
        let detail = try XCTUnwrap(model.clip.value)
        XCTAssertEqual(model.postTitle(of: detail), "Nobody saw it")
        model.resetTitle(of: "the-bridge")
        try await until("the reset") { model.clip.value?.post?.title == nil }
        XCTAssertEqual(model.clip.value.map(model.postTitle), detail.titles?.title?.text)
    }

    func testATitleIsSavedWhenTheReaderLeavesAtOnce() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "the-bridge")
        model.type(title: "Typed and gone", for: "the-bridge")
        model.leave()
        try await until("the save") { backend.calls.contains("clip.post.set") }
    }

    func testThePickedHookIsStillPickedWhenTheClipOpensAgain() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let hook = try XCTUnwrap(model.hook)
        model.pick(variant: "hook-3", of: hook)
        try await until("the save") { model.clip.value?.post?.hook != nil }
        model.open(clip: "wrong-message")
        try await until("another clip") { model.clip.value?.clip.id == "wrong-message" }
        XCTAssertTrue(model.chosenVariants.isEmpty)
        model.open(clip: "the-bridge")
        try await until("the first clip") { model.hook != nil }
        XCTAssertEqual(model.hook.flatMap(model.variant), "hook-3")
    }

    func testACheckedClaimKeepsItsSource() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let claims = try XCTUnwrap(model.clip.value?.notes?.claims)
        XCTAssertEqual(claims.count, 2)
        model.check(claims[0], isTrue: false, source: "https://example.com/bridge")
        try await until("the stamp") { model.clip.value?.notes?.checks.count == 2 }
        XCTAssertEqual(model.clip.value?.notes?.checks.last, .init(claim: claims[0].claim, verdict: "false", source: "https://example.com/bridge"))
    }

    // MARK: The editor

    func testTheEditorOpensThroughTheHostAndTheClipIsReadAgainAfterIt() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "the-bridge")
        var opened: [String] = []
        model.openEditor = { movie, _ in opened.append(movie) }
        model.openInEditor()
        XCTAssertEqual(opened, ["/dev/null/the-bridge.mp4"])
        XCTAssertEqual(RecorderLaunch.arguments(edit: opened[0]), ["--recorder", "--edit", "/dev/null/the-bridge.mp4"])
        let before = backend.calls.filter { $0 == "clip.get" }.count
        model.returned()
        try await until("the clip to be read") { backend.calls.filter { $0 == "clip.get" }.count == before + 1 }
        model.returned()
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(backend.calls.filter { $0 == "clip.get" }.count, before + 1)
        model.openEditor = { _, failed in failed(CocoaError(.executableNotLoadable)) }
        model.openInEditor()
        XCTAssertEqual(model.notice?.text, "The editor did not open.")
    }
}
