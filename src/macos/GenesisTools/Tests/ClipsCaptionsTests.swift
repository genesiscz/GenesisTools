import GenesisKitEditing
import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// The caption gallery on invented data: real styles, and a service that makes each preview with a job.
@MainActor
final class ClipsCaptionsTests: ClipsWindowCase {
    func testBrokenWordsAreSaidAndHearingThemAgainStartsOnlyByThePress() async throws {
        let backend = try fixture()
        backend.put(field: "words", ["broken": 2, "of": 40, "say": "2 of 40 words came through broken.", "hearAgain": ["sec": 40]], clip: "the-bridge")
        let model = try await openWindow(backend, clip: "the-bridge")
        XCTAssertEqual(model.clip.value?.brokenWords?.broken, 2)
        XCTAssertFalse(backend.calls.contains(ClipsAPI.Transcribe.name), "nothing starts by itself")
        XCTAssertNil(model.wordsQuestion)
        model.hearAgain()
        try await until("the question with its time") { model.wordsQuestion != nil }
        XCTAssertNil(backend.asked[ClipsAPI.Transcribe.name]?["confirmed"], "the press asks; only the yes starts it")
        XCTAssertEqual(ClipsBrokenWords.time(40), "40 seconds")
    }

    func testAStyleForALineThatIsStillReadNeverGoesToAllLines() async throws {
        let backend = try fixture()
        let model = try await openGallery(backend)
        model.turnCaptions(on: true)
        await model.changing?.value
        try await until("the lines") { model.captionItems.count > 1 }
        model.element = model.captionItems[1].ref
        model.captionShelf.scope = CaptionsShelf.line
        let all = backend.calls.filter { $0 == "captions.set" }.count
        // Nothing has read the line yet.
        XCTAssertNil(model.captionShelf.line)
        model.captionShelf.choose(LookStyle(id: "mine", title: "Mine", about: nil, isOwn: true, revision: 1, basedOn: nil, look: [:], earlier: []))
        await model.changing?.value
        try await until("the one line") { backend.calls.contains("item.set") }
        XCTAssertEqual(backend.calls.filter { $0 == "captions.set" }.count, all)
    }

    func testAStyleThatIsSavedAsAnotherClipOpensStaysOffThatClip() async throws {
        let backend = try fixture()
        let model = try await openGallery(backend)
        model.choose(style: try style("candy", model))
        await model.changing?.value
        let all = backend.calls.filter { $0 == "captions.set" }.count
        model.saveStyle(as: "Alice green")
        model.open(clip: "wrong-message")
        try await until("the other clip") { model.clip.value?.clip.id == "wrong-message" }
        try await Task.sleep(for: .milliseconds(300))
        await model.changing?.value
        XCTAssertEqual(backend.calls.filter { $0 == "captions.set" }.count, all)
    }

    private func openGallery(_ backend: FixtureBackend? = nil) async throws -> ClipsWindowModel {
        let model = try await openWindow(try backend ?? fixture(), clip: "the-bridge")
        try await until("the styles") { model.canChooseStyles }
        model.openStyles()
        return model
    }

    private func style(_ id: String, _ model: ClipsWindowModel) throws -> ClipsCaptions.Style { try XCTUnwrap(model.gallery.style(id)) }

    func testAStyleIsOneChangeAndTheShortRowShowsIt() async throws {
        let model = try await openGallery()
        XCTAssertEqual(model.look?.captions.value, "off")
        XCTAssertEqual(model.look?.captions.options.count, 7, "off, and the six styles that fill the column")
        let row = model.look?.captions.options.map(\.id)
        model.choose(style: try style("candy", model))
        await model.changing?.value
        XCTAssertEqual(model.look?.captions.value, "candy")
        XCTAssertEqual(model.look?.captions.options.map(\.id), row, "a look of the row keeps its place, so the one before it is one click away")
        let away = try XCTUnwrap(model.gallery.answer?.styles.first { style in row?.contains(style.id) == false })
        model.choose(style: away)
        await model.changing?.value
        XCTAssertEqual(model.look?.captions.options.map(\.id).prefix(2), ["off", away.id], "one from the page of all looks comes to the front")
        model.undo()
        try await until("the look before it") { model.look?.captions.value == "candy" && model.gallery.chosen?.id == "candy" }
        XCTAssertEqual(model.undoTitle, "Undo Captions: Candy")
        XCTAssertEqual(model.captionShelf.rows(.end).count, 2, "his next clips, and every next clip")
        model.undo()
        try await until("no captions") { model.look?.captions.value == "off" }
        XCTAssertEqual(model.captionShelf.rows(.end).count, 0, "nothing stands in the clip, so there is no “like this”")
    }

    /// The page of the whole clip chooses with the gallery closed. The next clips get that style, and not the one before it.
    func testAStyleThatIsChosenWithTheGalleryClosedIsTheOneThatCounts() async throws {
        let backend = try fixture()
        let model = try await openGallery(backend)
        model.choose(style: try style("candy", model))
        await model.changing?.value
        model.gallery.close()
        let next = try XCTUnwrap(model.look?.captions.options.first { !["off", "candy"].contains($0.id) && model.gallery.style($0.id) != nil })
        model.set(.captions, to: next.id)
        XCTAssertEqual(model.captionStyleTitle, model.gallery.style(next.id)?.title, "the name changes with the click")
        model.keepLook(for: .all)
        try await until("the look for the next clips") { model.notice?.text.contains("starts like this one") == true }
        XCTAssertEqual(model.gallery.chosen?.id, next.id)
        XCTAssertEqual(backend.asked["captions.set"]?["remember"] as? String, "all")
        XCTAssertEqual(backend.asked["captions.set"]?["styleId"] as? String, next.id)
    }

    func testAControlShowsUnderTheHandAndIsAChangeOfTheStyle() async throws {
        let model = try await openGallery()
        model.choose(style: try style("candy", model))
        await model.changing?.value
        let color = try XCTUnwrap(model.gallery.answer?.params.first { $0.id == "color" })
        XCTAssertEqual(model.handle(style: color).value, .text("#FF5FA8"), "what the style has")
        model.handle(style: color).move(.text("#30D158"))
        XCTAssertEqual(model.handle(style: color).value, .text("#30D158"))
        XCTAssertNil(model.gallery.answer?.chosen?.changes["color"] ?? nil)
        model.handle(style: color).settle(.text("#30D158"))
        await model.changing?.value
        XCTAssertEqual(model.gallery.answer?.chosen?.changes["color"], .text("#30D158"))
        model.saveStyle(as: "Alice green")
        try await until("the own style") { model.gallery.chosen?.own == true }
        XCTAssertEqual(model.gallery.chosen?.title, "Alice green")
    }

    func testOnlyAPointerThatRestsMakesAMovieAndTheOneThatIsLeftIsCancelled() async throws {
        let backend = try fixture()
        backend.result = nil
        let model = try await openGallery(backend)
        let asked = { backend.calls.filter { $0 == "captions.preview" }.count }
        for id in ["plate", "plain", "candy"] { model.gallery.point(at: id) }
        try await until("the job") { model.gallery.making == "candy" }
        XCTAssertEqual(asked(), 1, "a pointer that passes over asks nothing")
        model.gallery.point(at: "film")
        try await until("the cancel") { backend.calls.contains("job.cancel") }
        XCTAssertNil(model.gallery.making)
        try await until("the next job") { model.gallery.making == "film" }
        backend.result = "/dev/null/film.mp4"
        let end: [String: Any] = ["id": "any", "kind": "captions.preview", "label": "", "state": "done", "target": ["url": "film"]]
        model.heard(try JSONDecoder().decode(ClipsJob.self, from: JSONSerialization.data(withJSONObject: end)))
        try await until("the movie") { model.gallery.movies["film"] != nil }
        XCTAssertFalse(model.jobs.contains { $0.kind == "captions.preview" }, "nobody has to read about it")
    }

    func testAPlaceThatThisClipCannotHaveSaysWhyAndChangesNothing() async throws {
        let model = try await openGallery()
        let speaker = try XCTUnwrap(model.gallery.answer?.follows.first { $0.id == "speaker" })
        XCTAssertNotNil(speaker.blocked)
        model.choose(follow: speaker)
        XCTAssertNil(model.changing)
    }

    func testAControlThatNeedsAnotherOneWaitsForIt() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let proposal = try XCTUnwrap(model.proposals.first { $0.effect == "punch-in" })
        let first = try XCTUnwrap(proposal.params?.first { $0.kind == .number })
        let row: [String: Any] = ["id": "later", "label": "Later", "kind": "number", "after": first.id]
        let later = try JSONDecoder().decode(ClipsParam.self, from: JSONSerialization.data(withJSONObject: row))
        XCTAssertTrue(model.waits(later, in: proposal))
        model.move(first, to: .number(first.range.upperBound), of: proposal)
        XCTAssertFalse(model.waits(later, in: proposal), "it comes while the hand still moves the first one")
    }

    func testAValueOfOneVersionWaitsForThatVersion() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let proposal = try XCTUnwrap(model.hook), versions = try XCTUnwrap(proposal.variants).map(\.id)
        let row: [String: Any] = ["id": "length", "label": "Length of the arrow", "kind": "number", "versions": [versions[1]]]
        let length = try JSONDecoder().decode(ClipsParam.self, from: JSONSerialization.data(withJSONObject: row))
        model.chosenVariants[proposal.id] = versions[0]
        XCTAssertTrue(model.waits(length, in: proposal))
        model.chosenVariants[proposal.id] = versions[1]
        XCTAssertFalse(model.waits(length, in: proposal))
    }

    func testAnEffectIsShownAtItsBestSecond() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let proposal = try XCTUnwrap(model.proposals.first { $0.effect == "punch-in" }), best = try XCTUnwrap(proposal.seenAtSec)
        model.pick(proposal: proposal.id)
        XCTAssertEqual(model.player.second, best, accuracy: 0.01)
    }

    // Regression test: "Save this look as your style" opened from the light head of the page with dark letters on a dark ground.
    func testAPopoverOfALightFieldHasTheFaceOfTheWindow() {
        let seen = SeenSchemes()
        let view = VStack {
            SchemeProbe(name: "field", seen: seen)
            SchemeProbe(name: "popover", seen: seen).popoverFace()
            SchemeProbe(name: "a field in a field", seen: seen).popoverFace().lightField()
        }
        .lightField().environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: view.frame(width: 60, height: 60))
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(seen.schemes, ["field": .light, "popover": .dark, "a field in a field": .dark])
    }
}

private final class SeenSchemes { var schemes: [String: ColorScheme] = [:] }

private struct SchemeProbe: View {
    let name: String
    let seen: SeenSchemes
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let _ = seen.schemes[name] = scheme
        Color.clear
    }
}
