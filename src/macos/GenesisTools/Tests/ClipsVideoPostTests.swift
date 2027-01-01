import GenesisKitTestSupport
import SwiftUI
import XCTest
@testable import GenesisToolsClips

@MainActor
@Observable
private final class Held {
    var isStopped = true
    var reads = 0
}

private struct HeldPage: View {
    let held: Held
    let failure: ClipsFailure

    var body: some View {
        PageFailed(failure: failure) { held.reads += 1 }.environment(\.clipsGoOn, goOn)
    }

    private var goOn: (@MainActor () -> Void)? {
        guard held.isStopped else { return nil }
        return { held.isStopped = false }
    }
}

/// "Title, text and thumbnail" of a video: what he takes and what he writes is saved, and the board comes back.
@MainActor
final class ClipsVideoPostTests: ClipsWindowCase {
    private static let areas = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../../src/clips/lib/service/areas").standardizedFileURL

    private func openPost() async throws -> (CompilationModel, VideoPostModel, VideosFake) {
        let backend = try VideosFake(file: Self.areas.appendingPathComponent("compilation/fixture.json"))
        let read = try JSONSerialization.jsonObject(with: Data(contentsOf: Self.areas.appendingPathComponent("video-post/fixture.json"))) as? [String: Any]
        let methods = try XCTUnwrap(read?["methods"] as? [String: [String: Any]])
        backend.answers.merge(methods.compactMapValues { $0["result"] }) { _, new in new }
        backend.methods = Set(backend.answers.keys)
        let model = CompilationModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true))
        await model.read()
        model.open("best-of-the-week")
        try await until("the video") { model.open?.entries.isEmpty == false }
        model.openPost()
        let page = try XCTUnwrap(model.post)
        try await until("the post") { page.post.value != nil }
        return (model, page, backend)
    }

    func testAProposalThatHeTakesIsSavedAndItsWordsCanBeChanged() async throws {
        let (model, page, backend) = try await openPost()
        let three = try XCTUnwrap(page.post.value).thumbnail.proposals
        XCTAssertEqual(three.count, 3)
        XCTAssertNil(page.choice)

        page.take(three[1])
        page.change { $0.text = "Other words" }
        await page.settled()
        await model.settled()

        let saved = backend.changes.compactMap { $0["thumbnail"] as? [String: Any] }
        XCTAssertEqual(saved.map { $0["look"] as? String }, ["banner", "banner"])
        XCTAssertEqual(saved.last?["text"] as? String, "Other words")
        XCTAssertEqual(backend.named("compilation.thumbnail").count, 1)
        XCTAssertFalse(page.isDrawing)
    }

    func testWrittenWordsAreSavedOnceAndAsMadeTakesThemAway() async throws {
        let (model, page, backend) = try await openPost()
        page.keepWords()
        XCTAssertEqual(backend.changes.count, 0, "nothing was changed")

        page.title = "Mine"
        page.keepWords()
        page.keepWords()
        page.asMade()
        await model.settled()

        XCTAssertEqual(backend.changes.map { $0["op"] as? String }, ["post", "post"])
        XCTAssertEqual((backend.changes.first?["post"] as? [String: Any])?["title"] as? String, "Mine")
        XCTAssertTrue(backend.changes.last?["post"] is NSNull)
        XCTAssertEqual(page.title, page.post.value?.made.title)
    }

    func testAPageThatStoppedWorkRefusedOffersGoOnAndReadsAgainByItself() async throws {
        let refused = ClipsFailure(sentence: "The person stopped all work. Only he can press Go on.", code: -32002)
        XCTAssertEqual(PageFailed.title(of: refused, isHeld: true), "You stopped all work. Press Go on, and this works again.")
        XCTAssertEqual(PageFailed.title(of: refused, isHeld: false), refused.sentence)
        let other = ClipsFailure(sentence: "This clip is gone.", code: -32001)
        XCTAssertEqual(PageFailed.title(of: other, isHeld: true), "This clip is gone.")

        let held = Held()
        let window = QuietWindow(AnyView(HeldPage(held: held, failure: refused)), size: NSSize(width: 800, height: 600))
        await window.settle(0.2)
        XCTAssertEqual(held.reads, 0)
        held.isStopped = false
        await window.settle(0.2)
        XCTAssertEqual(held.reads, 1, "the page reads again when the work goes on")
    }

    func testAVideoNamesWhatIsThereAndAChangeMakesAFinishedFileOld() async throws {
        typealias Made = ClipsCompilation.Made
        XCTAssertEqual(Made(kind: .draft, changed: 0).words, "Draft")
        XCTAssertEqual(Made(kind: .finished, changed: 0).words, "Finished")
        XCTAssertEqual(Made(kind: .changed, changed: 1).words, "1 clip changed since")
        XCTAssertEqual(Made(kind: .changed, changed: 0).words, "Changed since it was finished")

        let (model, _, _) = try await openPost()
        var video = try XCTUnwrap(model.open)
        video.made = .init(kind: .finished, changed: 0)
        XCTAssertEqual(video.after(.title("Other")).made?.kind, .finished, "the name is not in the movie")
        XCTAssertEqual(video.after(.loudness(-16)).made?.kind, .changed)
    }

    func testEscLeadsBackToTheBoard() async throws {
        let (model, _, _) = try await openPost()
        XCTAssertFalse(model.hasRoom)
        XCTAssertTrue(model.goBack())
        XCTAssertNil(model.post)
        XCTAssertNotNil(model.openId)
    }
}
