import AppKit
import XCTest
@testable import GenesisToolsClips

/// Who may watch a clip: the lane of its rude words, the dial, how a word is hidden, and what the tool learns.
@MainActor
final class ClipsAudienceTests: ClipsWindowCase {
    private static let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../..").standardizedFileURL

    private func settled(_ model: ClipsWindowModel) async throws { try await until("the change") { !model.edit.isBusy } }

    // MARK: The lane and the dial

    func testAScreamStandsInTheLaneOnlyWhereALevelOrAHandTouchesIt() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        XCTAssertEqual(model.rudeWords.map(\.text), ["heck", "d•••", "damned", "crap", "", "heck"])
        XCTAssertFalse(model.rudeWords.contains(where: \.isScream))

        model.audienceTried = "with-children"
        let scream = try XCTUnwrap(model.rudeWords.first(where: \.isScream))
        XCTAssertTrue(scream.isHidden && scream.turns, "it shows how it would be")
        XCTAssertEqual(scream.text, ClipsRudeWord.scream(isSoft: true))
        XCTAssertTrue(TimelinePainter.says(scream).contains("softer"))
        model.audienceTried = nil
        XCTAssertFalse(model.rudeWords.contains(where: \.isScream), "nothing changed in the clip")
    }

    func testTheDialTurnsWhatItSaidAndAHandStays() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let byHand = try XCTUnwrap(model.audience?.words.first { $0.by == .hand })
        model.setAudience("with-children")
        XCTAssertEqual(model.audience?.level, "with-children")
        try await settled(model)
        let words = try XCTUnwrap(model.audience?.words)
        XCTAssertEqual(words.first { $0.id == byHand.id }?.hidden, byHand.hidden, "his own word stays as he said")
        XCTAssertTrue(words.filter { $0.id != byHand.id }.allSatisfy(\.hidden))
    }

    func testOneClickTurnsAWordOverBothWays() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let word = try XCTUnwrap(model.audience?.words.first { $0.text == "damn" })
        model.turn(rude: word.id)
        XCTAssertEqual(model.rudeWord(word.id)?.hidden, false, "the bar answers before the service")
        XCTAssertNil(model.rudeWord(word.id)?.mix)
        try await settled(model)
        XCTAssertEqual(model.rudeWord(word.id)?.by, .hand)
        model.turn(rude: word.id)
        try await settled(model)
        XCTAssertEqual(model.rudeWord(word.id)?.hidden, true)
        XCTAssertEqual(model.rudeWord(word.id)?.by, .level)
    }

    func testAClickWithTheMouseOnABarTurnsItsWordOver() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        let view = TimelinePlotView(frame: NSRect(x: 0, y: 0, width: 1124, height: 300)), window = NSWindow(contentRect: view.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        view.actions.turnRude = model.turn
        let damn = try XCTUnwrap(model.audience?.words.first { $0.text == "damn" })
        for hidden in [false, true] {
            view.update(content: try XCTUnwrap(model.content), scale: model.timeline.scale, selected: nil, taken: nil, range: nil, playhead: 0, word: nil)
            let bar = try XCTUnwrap(view.bar(ofRude: damn.id))
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: NSPoint(x: bar.midX, y: view.bounds.height - bar.midY), modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
                type == .leftMouseDown ? view.mouseDown(with: event) : view.mouseUp(with: event)
            }
            try await settled(model)
            XCTAssertEqual(model.rudeWord(damn.id)?.hidden, hidden)
        }
    }

    /// A word lasts a third of a second, so its bar is as wide as its letters and moves a little for the one before it.
    func testBarsCloseTogetherCanEachBeHit() {
        let words = [(2.0, 2.3), (2.4, 2.7), (2.8, 3.0)].enumerated().map { TimelineContent.Rude(id: "\($0)", text: "crikey", from: $1.0, to: $1.1, isHidden: false) }
        let bars = RudeBars.bars(words, scale: ClipWindow(duration: 60, width: 900), row: CGRect(x: 0, y: 0, width: 900, height: 26))
        XCTAssertEqual(bars.count, 3)
        for (left, right) in zip(bars, bars.dropFirst()) { XCTAssertLessThan(left.frame.maxX, right.frame.minX) }
        XCTAssertTrue(bars.allSatisfy { $0.frame.width >= RudeBars.least })
    }

    /// Two words in the last second and a half of a long clip.
    func testTheLastBarsStayInsideTheClip() throws {
        let words = [(99.2, 99.9), (100.7, 101.3)].enumerated().map { TimelineContent.Rude(id: "\($0)", text: "crikey", from: $1.0, to: $1.1, isHidden: true) }
        let bars = RudeBars.bars(words, scale: ClipWindow(duration: 102.7, width: 1170), row: CGRect(x: 0, y: 0, width: 1170, height: 26))
        XCTAssertEqual(bars.map(\.text), ["crikey", "crikey"])
        XCTAssertLessThanOrEqual(try XCTUnwrap(bars.last).frame.maxX, 1170)
        XCTAssertLessThan(bars[0].frame.maxX, bars[1].frame.minX)
    }

    // MARK: How words are hidden

    func testAMixIsForAllWordsOrForTheChosenOne() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        model.mixes.open("the-bridge")
        try await until("the mixes") { model.mixes.sets.count == 6 }
        XCTAssertEqual(model.mixChosen, "television")

        let duck = try XCTUnwrap(model.mixes.set("duck"))
        model.hide(with: duck, named: duck.title)
        XCTAssertEqual(model.mixChosen, "duck", "the ring goes with the click")
        try await settled(model)
        XCTAssertEqual(Set(model.audience?.words.filter { $0.hidden && !$0.isScream }.compactMap { $0.mix?["sound"]?.text } ?? []), ["duck"])

        let word = try XCTUnwrap(model.audience?.words.first { $0.text == "heck" })
        model.choose(ItemRef(kind: ClipsKind.rude, id: word.id))
        model.mixes.isForOne = true
        model.hide(values: ["sound": .text("silence")], named: "Silence")
        try await settled(model)
        XCTAssertEqual(model.rudeWord(word.id)?.hidden, true, "who chooses a sound for a word wants it hidden")
        XCTAssertEqual(model.rudeWord(word.id)?.mix?["sound"]?.text, "silence")
        XCTAssertEqual(model.audience?.mix?["sound"]?.text, "duck", "the others keep theirs")
    }

    func testOnlyTheControlsOfTheChosenWaysShow() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        model.mixes.open("the-bridge")
        try await until("the ways") { model.mixes.answer != nil }
        let ways = try XCTUnwrap(model.mixes.answer?.ways)
        func shown(_ sound: String, _ letters: String, _ picture: String) -> [String] { ways.params(for: ClipsMix(["sound": .text(sound), "letters": .text(letters), "picture": .text(picture)])).map(\.id) }
        XCTAssertEqual(shown("silence", "dots", "none"), ["sound", "letters", "picture"])
        XCTAssertEqual(shown("own", "word", "sticker"), ["sound", "loud", "file", "letters", "instead", "picture", "bar", "sticker"])
    }

    func testEachMixGetsItsPictureOnceAndNobodyReadsAboutTheJob() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "the-bridge")
        model.mixes.open("the-bridge")
        try await until("the questions") { model.mixes.making.count == 6 }
        XCTAssertEqual(backend.calls.filter { $0 == "audience.preview" }.count, 6)
        backend.result = "/tmp/mix.mp4"
        let id = try XCTUnwrap(backend.calls.lastIndex(of: "audience.preview")) + 1
        let done = try JSONDecoder().decode(ClipsJob.self, from: Data(#"{"id":"mix-\#(id)","kind":"audience.preview","label":"A hidden word","state":"done","target":{"clipId":"the-bridge","url":"my-goose"}}"#.utf8))
        model.heard(done)
        try await until("the movie") { model.mixes.movies["my-goose"] != nil }
        XCTAssertNil(model.notice)
        XCTAssertFalse(model.jobs.contains { $0.kind == "audience.preview" })
        model.mixes.close()
        XCTAssertTrue(model.mixes.making.isEmpty)
        model.mixes.open("the-bridge")
        try await until("only the ones without a movie") { model.mixes.movies.count == 6 }
    }

    func testAMixOfHisStandsWithTheReadyOnesAndCanGo() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        model.mixes.open("the-bridge")
        try await until("the mixes") { model.mixes.sets.count == 6 }
        model.saveMix(as: "Mine")
        try await until("his mix") { model.mixes.sets.last?.title == "Mine" }
        let mine = try XCTUnwrap(model.mixes.sets.last)
        XCTAssertTrue(mine.own)
        model.forget(mix: mine)
        try await until("it is gone") { model.mixes.sets.count == 6 }
    }

    // MARK: What is learned

    func testTheOfferGoesWithEitherAnswer() async throws {
        for answer in [false, nil] as [Bool?] {
            let model = try await openWindow(try fixture(), clip: "the-bridge")
            let offer = try XCTUnwrap(model.audience?.offer)
            model.learn(offer.text, rude: answer, for: .streamer)
            try await settled(model)
            XCTAssertNil(model.audience?.offer)
        }
    }

    /// Null is an answer of its own in three calls, and a missing key would be refused.
    func testNobodySaidIsWrittenAsNull() throws {
        func sent(_ value: some Encodable) throws -> [String: Any] { try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any]) }
        XCTAssertTrue(try sent(ClipsAPI.TurnWords.Params(clipId: "a", hidden: nil))["hidden"] is NSNull)
        XCTAssertTrue(try sent(ClipsAPI.LearnWord.Params(clipId: "a", text: "heck", rude: nil, scope: .all))["rude"] is NSNull)
        XCTAssertTrue(try sent(ClipsAPI.WatchedBy.Params(channelId: "a", platform: "youtube", level: nil))["level"] is NSNull)
        let how = try sent(ClipsAPI.HideHow.Params(clipId: "a", ids: ["w"], values: ["sound": nil, "loud": .number(0.3)]))
        XCTAssertTrue((how["values"] as? [String: Any])?["sound"] is NSNull)
        XCTAssertNil(how["set"])
        XCTAssertTrue(CompilationChange.audience(nil).fields["audience"] == .null)
        XCTAssertTrue(CompilationChange.audience("every-app").needsMovie)
    }

    func testEveryAnswerOfTheServiceIsRead() throws {
        let file = Self.root.appendingPathComponent("src/clips/lib/service/areas/audience/fixture.json")
        let methods = try XCTUnwrap((JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])?["methods"] as? [String: [String: Any]])
        func read<M: ClipsMethod>(_ method: M.Type) throws { _ = try JSONDecoder().decode(M.Result.self, from: JSONSerialization.data(withJSONObject: XCTUnwrap(methods[M.name]?["result"], M.name))) }
        try read(ClipsAPI.TurnWords.self)
        try read(ClipsAPI.HideHow.self)
        try read(ClipsAPI.HideMixes.self)
        try read(ClipsAPI.PreviewMix.self)
        try read(ClipsAPI.SaveMix.self)
        try read(ClipsAPI.ForgetMix.self)
        try read(ClipsAPI.LearnWord.self)
        try read(ClipsAPI.WatchedBy.self)
        try read(ClipsAPI.VideoAudience.self)
    }

    // MARK: Two accounts

    func testAStricterAccountGetsItsVersionWithoutAQuestionAndOnlyOnce() async throws {
        let backend = try fixture()
        var previews = try XCTUnwrap(backend.data["postPreviews"] as? [String: [String: Any]])
        previews["instagram"]?["version"] = ["level": "every-app", "title": "Every app", "say": "Hides 1 word.", "isMade": false] as [String: Any]
        backend.data["postPreviews"] = previews
        let model = try await openWindow(backend, clip: "the-bridge"), overview = try XCTUnwrap(model.overview.value)
        let publish = PublishModel(backend: backend, clip: "the-bridge", title: "", poster: nil, streamer: overview.clips.first { $0.id == "the-bridge" }?.streamer, channels: overview.channels)
        publish.load()
        try await until("the export of the clip itself") { backend.calls.contains("clip.export") }
        try await until("the refusal of the invented export") { if case .failed = publish.movie { true } else { false } }
        publish.hear(try JSONDecoder().decode(ClipsJob.self, from: Data(#"{"id":"job-e","kind":"clip.export","label":"Exporting","state":"done","target":{"clipId":"the-bridge"}}"#.utf8)), isExport: true)
        // The invented service refuses every export, which is one try.
        try await until("the version") { backend.calls.filter { $0 == "clip.export" }.count == 2 }
        try await until("the looks") { publish.active.allSatisfy { !$0.isStale } }
        publish.type(caption: "Other words")
        try await until("the next looks") { publish.active.allSatisfy { $0.preview.value?.caption == "Other words" } }
        XCTAssertEqual(backend.calls.filter { $0 == "clip.export" }.count, 2, "a version that cannot be made is not tried at every letter")
    }
}
