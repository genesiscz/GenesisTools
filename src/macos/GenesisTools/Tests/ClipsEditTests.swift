import AppKit
import XCTest
@testable import GenesisToolsClips

/// What a person changes in a clip: the four choices, the controls, the picture, the timeline, and the way back.
@MainActor
final class ClipsEditTests: ClipsWindowCase {
    /// An agent put a picture into the clip on screen, and Undo was grey. A stage without the live picture kept the old one.
    func testAChangeOfAnAgentIsDrawnAgainAndUndoTakesItBackFirst() async throws {
        let backend = try fixture(), model = try await openWindow(backend, clip: "the-bridge")
        // On opening the stage shows the movie and asks for no still, so the change is the first thing that is drawn.
        try await until("the clip") { model.clip.value != nil && !model.edit.isBusy }
        var clip = try XCTUnwrap(backend.entry("clips", "the-bridge") as? [String: Any])
        (clip["revision"], clip["undo"]) = (8, "Picture")
        backend.put(whole: clip, clip: "the-bridge")
        let stills = backend.stills, news = ClipsSignal.changed(ClipsChanged(what: "clip", id: "the-bridge"))
        backend.onSignal?(news)
        try await until("a still of the new edit") { backend.stills > stills && !model.edit.isBehind }
        XCTAssertEqual(model.undoTitle, "Undo Picture")
        let drawn = backend.stills
        backend.onSignal?(news)
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(backend.stills, drawn, "the echo of a change that is here already draws nothing")
    }

    func testUndoOfOneClipDoesNotTakeTheStepOfAnother() throws {
        let backend = try fixture()
        func title(_ id: String) -> String? { ((backend.data["clips"] as? [String: Any])?[id] as? [String: Any])?["mark"] as? String }
        _ = backend.change("the-bridge") { $0["mark"] = "one" }
        _ = backend.change("wrong-message") { $0["mark"] = "two" }
        XCTAssertNotNil(backend.takeBack("the-bridge"))
        XCTAssertEqual([title("the-bridge"), title("wrong-message")], [nil, "two"])
    }

    private func openClip(_ backend: FixtureBackend? = nil) async throws -> ClipsWindowModel {
        let model = try await openWindow(try backend ?? fixture(), clip: "the-bridge")
        try await until("the caption styles") { model.canChooseStyles }
        return model
    }

    private func proposal(_ model: ClipsWindowModel, _ id: String) throws -> ClipsProposal { try XCTUnwrap(model.clip.value?.proposals.first { $0.id == id }) }
    private func param(_ model: ClipsWindowModel, _ id: String, _ name: String) throws -> ClipsParam { try XCTUnwrap(proposal(model, id).params?.first { $0.id == name }) }

    /// A newer service can give a control a value of a shape this window does not know. The clip opens, and the value
    /// goes back as it came.
    func testAValueOfANewerShapeIsKept() throws {
        let sent = Data(#"{"values":{"a":{"curve":[1,2]},"b":true,"c":null}}"#.utf8)
        struct Holder: Codable { var values: [String: ClipsValue?] }
        let values = try JSONDecoder().decode(Holder.self, from: sent).values
        XCTAssertEqual(values["b"], .flag(true))
        let back = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(Holder(values: values))) as? [String: [String: Any]])
        XCTAssertEqual((back["values"]?["a"] as? [String: [Int]])?["curve"], [1, 2])
        let param = try JSONDecoder().decode(ClipsParam.self, from: Data(#"{"id":"a","label":"A","kind":"curve","default":{"curve":[1]}}"#.utf8))
        XCTAssertNil(param.kind)
    }

    func testAZoomOfTheCanvasDoesNotLieOnTheStream() {
        func zoom(_ space: ClipsItem.Space?) -> ClipsItem {
            ClipsItem(id: "z", kind: "zoom", title: "Zoom", fromSec: 0, toSec: 1, box: nil, by: .init(who: .you), depth: 1, space: space)
        }
        XCTAssertTrue(zoom(nil).isOnStream)
        XCTAssertFalse(zoom(.canvas).isOnStream)
    }

    // MARK: The choices

    func testOneClickChangesTheClipAndUndoTakesItBack() async throws {
        let model = try await openClip()
        XCTAssertEqual(model.look?.zooms.value, "few")
        model.set(.zooms, to: "none")
        XCTAssertEqual(model.look?.zooms.value, "none", "the choice shows in the same frame")
        await model.changing?.value
        XCTAssertEqual(model.undoTitle, "Undo Zooms: None")
        XCTAssertEqual(ClipsWindowModel.title("Undo", "wrote “Hello”"), "Undo: wrote “Hello”", "what an agent did is a sentence")
        model.undo()
        XCTAssertEqual(model.redoTitle, "Redo Zooms: None")
        await model.changing?.value
        XCTAssertEqual(model.look?.zooms.value, "few")
        model.redo()
        await model.changing?.value
        XCTAssertEqual(model.look?.zooms.value, "none")
        XCTAssertNil(model.redoTitle)
    }

    /// Without a pointer nobody could change the layout, the look of the captions or a word.
    func testTheThreeChoicesHaveKeys() async throws {
        let backend = try fixture()
        let model = try await openClip(backend)
        let layouts = try XCTUnwrap(model.look?.layout.options).filter { $0.id != "moving" && $0.blocked == nil }.map(\.id)
        let first = try XCTUnwrap(model.look?.layout.value)
        XCTAssertTrue(ClipsKey.layout.run(on: model))
        XCTAssertEqual(model.tool, .layout, "the first press opens the page")
        XCTAssertNil(model.changing)
        XCTAssertTrue(ClipsKey.layout.run(on: model))
        await model.changing?.value
        XCTAssertEqual(model.look?.layout.value, layouts[((layouts.firstIndex(of: first) ?? 0) + 1) % layouts.count])
        XCTAssertTrue(ClipsKey.layout.run(on: model, shift: true))
        await model.changing?.value
        XCTAssertEqual(model.look?.layout.value, first)

        let row = model.captionLooks.map(\.id)
        XCTAssertTrue(ClipsKey.captions.run(on: model))
        XCTAssertEqual(model.tool, .captions)
        XCTAssertTrue(ClipsKey.captions.run(on: model))
        await model.changing?.value
        XCTAssertEqual(model.look?.captions.value, row[0], "off is no look, so the first one comes")
        XCTAssertTrue(ClipsKey.captions.run(on: model))
        await model.changing?.value
        XCTAssertEqual(model.look?.captions.value, row[1])
        XCTAssertEqual(model.captionLooks.map(\.id), row, "the row stands still, so one step back is where he was")

        model.player.seek(0)
        XCTAssertTrue(ClipsKey.words.run(on: model))
        XCTAssertTrue(ClipsKey.words.run(on: model))
        XCTAssertNotNil(model.chosenWord, "the word at the playhead waits for the right one")
        XCTAssertTrue(model.typesWord)
    }

    func testAStyleOfTheCaptionsIsOneStepAndOffTakesThemOut() async throws {
        let model = try await openClip()
        XCTAssertEqual(model.look?.captions.value, "off")
        model.set(.captions, to: "plate")
        await model.changing?.value
        XCTAssertEqual(model.look?.captions.value, "plate")
        XCTAssertEqual(try proposal(model, "p2").state, .accepted)
        model.undo()
        await model.changing?.value
        XCTAssertEqual(model.look?.captions.value, "off")
        XCTAssertNil(model.undoTitle)
    }

    private func setScanned(_ isDone: Bool, in backend: FixtureBackend) throws {
        var clip = try XCTUnwrap(backend.entry("clips", "the-bridge") as? [String: Any])
        clip["facts"] = (clip["facts"] as? [String: Any] ?? [:]).merging(["scanned": isDone]) { _, new in new }
        backend.put(whole: clip, clip: "the-bridge")
    }

    func testAChangeOnAClipThatNobodyScannedStartsTheScanAndGoesInAfterIt() async throws {
        let backend = try fixture()
        try setScanned(false, in: backend)
        let model = try await openClip(backend)
        model.set(.zooms, to: "none")
        await model.changing?.value
        XCTAssertEqual(model.notice?.text, "Looks for his face first, about a minute. Then this goes in: Zooms: None")
        XCTAssertNil(model.undoTitle, "nothing has changed yet")
        XCTAssertEqual(model.look?.zooms.value, "few")
        let scan = try XCTUnwrap(model.jobs.first { $0.kind == "clip.scan" })
        XCTAssertTrue(scan.isOpen)
        try setScanned(true, in: backend)
        backend.onSignal?(.job(ClipsJob(id: scan.id, kind: scan.kind, label: scan.label, progress: 1, state: .done, message: nil, target: scan.target, result: nil)))
        XCTAssertEqual(model.undoTitle, "Undo Zooms: None", "the service has put it in, so it can be taken back")
        XCTAssertNil(model.notice)
        try await until("the effects are looked for") { backend.calls.contains("clip.propose") }
    }

    /// The layout that a clip starts with was the one key of three that did nothing before a scan.
    func testALayoutThatTheClipHasAlreadyIsLookedForBeforeAScan() async throws {
        let backend = try fixture()
        try setScanned(false, in: backend)
        let model = try await openClip(backend), now = try XCTUnwrap(model.look?.layout.value)
        model.set(.layout, to: now)
        await model.changing?.value
        let scan = try XCTUnwrap(model.jobs.first { $0.kind == "clip.scan" && $0.isOpen })
        // The layout cannot stand there, and the face is known now: the clip goes on to its effects.
        try setScanned(true, in: backend)
        backend.onSignal?(.job(ClipsJob(id: scan.id, kind: scan.kind, label: scan.label, progress: 1, state: .failed, message: "The camera fills the picture here, so there is no game to show.", target: scan.target, result: nil)))
        XCTAssertNil(model.undoTitle, "nothing went in")
        try await until("the effects are looked for") { backend.calls.contains("clip.propose") }
    }

    func testAnEffectIsSeenOnTheClipBeforeItIsInIt() async throws {
        let backend = try fixture()
        let model = try await openClip(backend), stills = EffectStills(backend: backend)
        backend.failures["proposal.still"] = ClipsFailure(sentence: "“Beat cut” cannot stand there: this clip has no music")
        stills.open("the-bridge", at: 12)
        stills.ask(.init(key: "beat-cut", effect: "beat-cut"))
        try await until("the reason") { stills.reasons["beat-cut"] != nil }
        XCTAssertEqual(stills.reasons["beat-cut"], "This clip has no music")
        XCTAssertNil(EffectStills.reason("The file is not there any more."), "a picture that failed is no reason against the effect")
        let asked = backend.calls.count { $0 == "proposal.still" }
        stills.ask(.init(key: "beat-cut", effect: "beat-cut"))
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(backend.calls.count { $0 == "proposal.still" }, asked, "each one is drawn once")
        XCTAssertNil(model.undoTitle, "nothing changes for a picture")
    }

    /// The three layouts showed another moment than the stage, and a camera without a head was drawn as if it had one.
    func testTheSmallLayoutsShowTheMomentOfTheStageAndSayWhatIsMissing() async throws {
        let backend = try fixture()
        let model = try await openClip(backend), look = try XCTUnwrap(model.look)
        model.edit.askForTiles(look, at: 8)
        try await until("all of them") { model.edit.tilesSecond == 8 }
        XCTAssertEqual(Set(model.edit.tiles.keys), Set(look.layout.options.filter { $0.blocked == nil }.map(\.id)))
        XCTAssertTrue(model.edit.tileNotes.isEmpty)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("no-still.png").path
        backend.pages = try pages(["proposal.still": ["path": file, "note": "No head is seen here.", "marks": [Any]()]])
        model.edit.askForTiles(look, at: 9)
        XCTAssertNil(model.edit.tilesSecond, "the ones of the moment before are not of this one")
        try await until("the new moment") { model.edit.tilesSecond == 9 }
        XCTAssertEqual(model.edit.tileNotes["face"], "No head is seen here.")
    }

    func testTheWebcamQuestionStaysWhenItIsAskedFromAPageThatShowsTheSource() async throws {
        let model = try await openClip()
        model.tool = .effects
        model.preview.picture = .source
        model.pointAtWebcam()
        XCTAssertEqual(model.tool, .clip)
        XCTAssertNotNil(model.webcam)
        XCTAssertTrue(model.showsWebcam)
    }

    func testAFailedChangeShowsWhatTheClipReallyHas() async throws {
        let backend = try fixture()
        let model = try await openClip(backend)
        backend.failures["clip.look"] = ClipsFailure(sentence: "This clip has no webcam.")
        model.set(.layout, to: "face")
        await model.changing?.value
        XCTAssertEqual(model.look?.layout.value, "steady")
        XCTAssertEqual(model.notice?.text, "This clip has no webcam.")
        XCTAssertNil(model.undoTitle)
    }

    // MARK: Controls

    func testASliderIsOneChangeWithItsName() async throws {
        let backend = try fixture()
        let model = try await openClip(backend)
        let strength = try param(model, "p3", "strength")
        let handle = model.handle(strength, of: try proposal(model, "p3"))
        for value in [1.5, 1.6, 1.7] { handle.move(.number(value)) }
        XCTAssertEqual(model.edit.value(strength, of: try proposal(model, "p3")), .number(1.7))
        XCTAssertFalse(backend.calls.contains("proposal.tune"), "nothing is saved while the hand moves")
        handle.settle(.number(1.7))
        await model.changing?.value
        XCTAssertEqual(backend.calls.filter { $0 == "proposal.tune" }.count, 1)
        XCTAssertEqual(model.undoTitle, "Undo How close 1.7×")
        XCTAssertEqual(try proposal(model, "p3").state, .accepted, "an effect that is changed is wanted")
        XCTAssertNil(model.edit.draft)
        model.undo()
        await model.changing?.value
        XCTAssertEqual(model.edit.value(strength, of: try proposal(model, "p3")), .number(1.4))
    }

    func testUndoWaitsForTheChangeThatIsOnItsWay() async throws {
        let model = try await openClip()
        let first = try param(model, "p2", "size")
        model.handle(first, of: try proposal(model, "p2")).settle(.number(1.3))
        model.set(.chat, to: "none")
        await model.changing?.value
        XCTAssertEqual(model.steps.count, 2)
        model.undo()
        model.undo()
        await model.changing?.value
        XCTAssertEqual(model.look?.chat.value, "few")
        XCTAssertEqual(model.edit.value(first, of: try proposal(model, "p2")), .number(1))
        XCTAssertEqual(model.undone.count, 2)
    }

    func testTheSwitchAndDeleteTakeAnEffectOut() async throws {
        let model = try await openClip()
        model.set(try proposal(model, "p4"), on: true)
        await model.changing?.value
        XCTAssertEqual(try proposal(model, "p4").state, .accepted)
        model.pick(proposal: "p4")
        XCTAssertTrue(ClipsKey.remove.run(on: model))
        await model.changing?.value
        XCTAssertEqual(try proposal(model, "p4").state, .proposed)
        XCTAssertEqual(model.undoTitle, "Undo Remove Chat has the punchline")
    }

    // MARK: The picture

    func testTheTextUnderTheHandHoldsOnToTheSafeZone() {
        let picture = CGSize(width: 360, height: 640), safe = ClipsBox.safeZone
        let near = ClipsBox(x: safe.x + 0.01, y: 0.3, width: 0.3, height: 0.05)
        let (held, guides) = MarkSnap.snapped(near, in: picture, isFree: false)
        XCTAssertEqual(held.x, safe.x, accuracy: 1e-9)
        XCTAssertEqual(guides.x ?? 0, safe.x * 360, accuracy: 1e-6)
        XCTAssertNil(guides.y)
        XCTAssertEqual(MarkSnap.snapped(near, in: picture, isFree: true).0, near)
    }

    func testAFrameStaysUnderTheHandBeforeTheFirstStillIsThere() async throws {
        let backend = try fixture()
        backend.failures["proposal.still"] = ClipsFailure(sentence: "Not yet.")
        let model = try await openClip(backend)
        model.set(try proposal(model, "p4"), on: true)
        await model.changing?.value
        try await until("the player to give up") { if case .unavailable = model.player.status { true } else { false } }
        model.player.seek(22)
        let message = try proposal(model, "p4"), place = try XCTUnwrap(message.placeParam)
        XCTAssertEqual(model.edit.marksSecond, -1, "no still is there yet")
        model.move(place, to: .place(.init(x: 0.5, y: 0.3)), of: message)
        XCTAssertEqual(try XCTUnwrap(model.marks.first { $0.proposal == "p4" }).box.middle.y, 0.3, accuracy: 0.001)
    }

    func testTheArrowsMoveWhatWasTakenAsOneChange() async throws {
        let backend = try fixture()
        let model = try await openClip(backend)
        model.grab("p4")
        for _ in 0..<3 { XCTAssertTrue(model.nudge(0, 0.01)) }
        try await until("the change") { backend.calls.contains("proposal.tune") }
        await model.changing?.value
        XCTAssertEqual(backend.calls.filter { $0 == "proposal.tune" }.count, 1)
        XCTAssertEqual(model.undoTitle, "Undo Chat has the punchline Lower")
        XCTAssertEqual(model.edit.value(try param(model, "p4", "place"), of: try proposal(model, "p4"))?.place?.y ?? 0, 0.58, accuracy: 1e-9)
    }

    func testTheLineBetweenFaceAndGameKeepsBothInShape() throws {
        let source = 16.0 / 9, webcam = ClipsBox(x: 0.742, y: 0, width: 0.258, height: 0.315)
        let parts = SourceParts(above: SourceParts.fitted(shape: SourceParts.shape(share: 0.34, source: source), in: webcam, zoom: 1, around: webcam.middle),
                                below: SourceParts.fitted(shape: SourceParts.shape(share: 0.66, source: source), in: SourceParts.whole, zoom: 1.2, around: .init(x: 0.4, y: 0.5)), seam: 0.34)
        let moved = parts.seam(at: 0.5, webcam: webcam, source: source)
        for side in [SourceParts.Side.above, .below] {
            let box = moved[side]
            // Pixels of the source over pixels of the picture: the same across and down, or a face gets wide.
            XCTAssertEqual(box.width * source / box.height, SourceParts.canvas / moved.share(side), accuracy: 1e-6)
        }
        XCTAssertTrue(webcam.holds(moved.above), "the game does not come into the face")
        let pulled = parts.dragged(.above, 0, 0.1)
        XCTAssertEqual(pulled.above.y, 0, "nothing lies above the first line of the source")
        XCTAssertLessThan(parts.scaled(.below, by: 1.5).below.width, parts.below.width)
    }

    func testAPartOfTheLayoutIsOneChange() async throws {
        let model = try await openClip()
        let layout = try proposal(model, "p1")
        var parts = try XCTUnwrap(model.parts(of: layout))
        XCTAssertEqual(parts.seam, 0.34)
        parts = parts.seam(at: 0.45, webcam: model.clip.value?.facts.webcam, source: 16.0 / 9)
        model.settle(parts, of: layout, name: "Face Larger")
        await model.changing?.value
        XCTAssertEqual(model.undoTitle, "Undo Face Larger")
        XCTAssertEqual(try XCTUnwrap(model.parts(of: try proposal(model, "p1"))).seam, 0.45, accuracy: 1e-9)
    }

    func testOnlyTheFaceHasNoLineAcrossIt() async throws {
        let model = try await openClip()
        let layout = try proposal(model, "p1")
        XCTAssertEqual(model.scene?.layout, "camera-full", "the clip begins with only his face")
        let inHand = try XCTUnwrap(model.partsInHand(of: layout)), saved = try XCTUnwrap(model.parts(of: layout))
        XCTAssertTrue(inHand.isOne)
        XCTAssertEqual(inHand.above, saved.above, "his face stays as it was drawn")
        XCTAssertEqual(saved.seam, 0.34, "the height of the other layout waits for it")
    }

    // MARK: The timeline

    func testABlockIsMovedStretchedAndCopied() async throws {
        let backend = try fixture()
        let model = try await openClip(backend)
        model.place("p4", from: 10, to: 13.4, copy: false)
        await model.changing?.value
        XCTAssertEqual(try proposal(model, "p4").atSec, 10)
        XCTAssertEqual(model.undoTitle, "Undo Move Chat has the punchline")
        model.place("p4", from: 10, to: 16, copy: false)
        await model.changing?.value
        XCTAssertEqual(model.undoTitle, "Undo Longer Chat has the punchline")
        let count = model.clip.value?.proposals.count ?? 0
        model.place("p4", from: 25, to: 31, copy: true)
        await model.changing?.value
        XCTAssertEqual(model.clip.value?.proposals.count, count + 1)
        XCTAssertFalse(try proposal(model, "p1").may?.move ?? true, "a layout stands still")
    }

    func testTheStartGoesTwoSecondsEarlier() async throws {
        let model = try await openClip()
        model.trim(start: -2)
        await model.changing?.value
        XCTAssertEqual(model.clip.value?.trim?.fromSec, -2)
        XCTAssertEqual(model.undoTitle, "Undo Start 2.0 s Earlier")
        model.trim(start: -500)
        await model.changing?.value
        XCTAssertEqual(model.clip.value?.trim?.fromSec, -60, "the recording has no more")
    }

    func testAWordIsCorrected() async throws {
        let backend = try fixture()
        let model = try await openClip(backend)
        try await until("the words") { model.saidLines != nil }
        let at = try XCTUnwrap(model.clip.value?.words?.firstIndex { $0.text == "the" }), block = model.block(of: at).map(\.text)
        model.pick(word: at)
        XCTAssertEqual(model.edit.word, at)
        XCTAssertFalse(model.player.isPlaying)
        let line = try XCTUnwrap(model.saidLines?.first), van = block.map { $0 == "the" ? "van" : $0 }.joined(separator: " ")
        model.write(van, for: at)
        XCTAssertEqual(model.clip.value?.words?[at].text, "van", "on screen before the service answers")
        await model.changing?.value
        XCTAssertEqual(model.saidLines?.first?.text, line.text.replacingOccurrences(of: "the", with: "van"), "the line keeps its other words")
        XCTAssertNotNil(model.edit.correction, "the same mistake stands in more places")
        XCTAssertEqual(model.undoTitle, "Undo “the” to “van”")
        model.write(van, for: at)
        XCTAssertEqual(backend.calls.filter { $0 == "clip.words.set" }.count, 1, "the same words are no change")
        XCTAssertFalse(backend.calls.contains("proposal.tune"), "a correction belongs to what is said, not to the captions alone")
    }

    func testTheSameMistakeIsCorrectedInEveryPlace() async throws {
        let backend = try fixture()
        let model = try await openClip(backend)
        try await until("the words") { model.saidLines != nil }
        let lines = try XCTUnwrap(model.saidLines), at = try XCTUnwrap(model.clip.value?.words?.firstIndex { $0.text == "the" })
        let more = ClipsWindowModel.count("the", in: lines) - model.block(of: at).count { $0.text == "the" }
        XCTAssertGreaterThan(more, 0)
        model.write(model.block(of: at).map { $0.text == "the" ? "van" : $0.text }.joined(separator: " "), for: at)
        await model.changing?.value
        XCTAssertEqual(model.edit.correction, .init(find: "the", replace: "van", more: more))
        model.edit.keepsWords = true
        model.correctEverywhere()
        XCTAssertNil(model.edit.correction)
        await model.changing?.value
        XCTAssertEqual(ClipsWindowModel.count("the", in: try XCTUnwrap(model.saidLines)), 0)
        XCTAssertNil(model.edit.correction, "nothing is left to correct")
    }

    func testACorrectionOverTheEndOfALineIsOneStepAndEachLineKeepsItsWords() async throws {
        let backend = try fixture()
        let model = try await openClip(backend)
        try await until("the words") { model.saidLines != nil }
        let words = try XCTUnwrap(model.clip.value?.words), lines = try XCTUnwrap(model.saidLines)
        let end = try XCTUnwrap(words.indices.dropLast().first { words[$0].line != words[$0 + 1].line && model.block(of: $0).contains(words[$0 + 1]) })
        let typed = model.block(of: end).map { $0.index == end ? "one" : $0.index == end + 1 ? "two" : $0.text }
        model.write(typed.joined(separator: " "), for: end)
        await model.changing?.value
        let now = try XCTUnwrap(model.saidLines), first = try XCTUnwrap(now.first { $0.n == words[end].line }), next = try XCTUnwrap(now.first { $0.n == words[end + 1].line })
        XCTAssertEqual(first.words.last?.text, "one")
        XCTAssertEqual(next.words.first?.text, "two")
        XCTAssertEqual(now.map(\.words.count), lines.map(\.words.count))
        XCTAssertEqual(backend.calls.filter { $0 == "clip.words.set" }.count, 1)
    }

    func testOnlyWhatIsDifferentIsTheCorrection() {
        let one = ClipsWindowModel.difference(["So", "we", "take", "the"], ["So", "we", "took", "the"])
        XCTAssertEqual(one.find, "take")
        XCTAssertEqual(one.replace, "took")
        XCTAssertEqual(ClipsWindowModel.difference(["the", "car", "over", "the"], ["van", "car", "over", "van"]).find, "the", "the same mistake twice is one")
        let phrase = ClipsWindowModel.difference(["to", "new", "yolk,", "now"], ["to", "New", "York,", "now"])
        XCTAssertEqual(phrase.find, "new yolk")
        XCTAssertEqual(phrase.replace, "New York")
        XCTAssertEqual(ClipsWindowModel.difference(["a", "a"], ["a"]).find, "a", "a word that went away is found once")
    }

    func testALineIsCorrectedHiddenAndBroughtBackAlone() async throws {
        let model = try await openClip()
        let captions = try XCTUnwrap(model.clip.value?.captions), line = try XCTUnwrap(captions.lines.first), others = captions.lines.dropFirst()
        model.write("So we took the", to: line, of: captions.id)
        XCTAssertEqual(model.clip.value?.captions?.lines.first?.text, "So we took the", "on screen before the service answers")
        await model.changing?.value
        XCTAssertEqual(model.clip.value?.captions?.ownLines.map(\.text), ["So we took the"], "the other lines keep the words and the times that were heard")
        XCTAssertEqual(model.edit.heard[line.fromSec], line.text)
        XCTAssertEqual(model.undoTitle, "Undo Words at 0:01.2")

        model.write("", to: line, of: captions.id)
        await model.changing?.value
        XCTAssertEqual(model.clip.value?.captions?.allLines.first?.text, "", "a hidden line keeps its row")
        XCTAssertEqual(model.edit.heard[line.fromSec], line.text, "the first words are the heard ones")

        model.write(nil, to: line, of: captions.id)
        await model.changing?.value
        XCTAssertEqual(model.clip.value?.captions?.ownLines.count, 0)
        XCTAssertEqual(model.clip.value?.captions?.lines.first?.text, line.text)
        XCTAssertEqual(model.clip.value?.captions?.lines.dropFirst(), others)
    }

    func testEachPhraseIsOneBlockAndNoneStandsOnAnother() async throws {
        let model = try await openClip()
        let words = try XCTUnwrap(model.clip.value?.words), phrases = TimelineWords.phrases(words)
        XCTAssertEqual(phrases.map(\.words).flatMap(Array.init), Array(words.indices))
        let wide = TimelineWords.chips(words, phrases, scale: ClipWindow(duration: 41, width: 12000), row: CGRect(x: 0, y: 0, width: 12000, height: 26))
        XCTAssertEqual(wide.flatMap(\.boxes).map(\.word), Array(words.indices), "close enough every word shows")
        for width in [420, 700, 1300, 3000] {
            let lane = TimelineWords.chips(words, phrases, scale: ClipWindow(duration: 41, width: CGFloat(width)), row: CGRect(x: 0, y: 0, width: CGFloat(width), height: 26))
            XCTAssertEqual(lane.flatMap { Array($0.phrase.words) }, Array(words.indices), "no word is left out, and none stands in two blocks")
            XCTAssertTrue(lane.allSatisfy { !$0.boxes.isEmpty }, "a block without a word only asks to be read, at \(width)")
            for (chip, next) in zip(lane, lane.dropFirst()) { XCTAssertLessThanOrEqual(chip.frame.maxX, next.frame.minX + 1, "\(chip.frame) at \(width)") }
            for chip in lane {
                XCTAssertEqual(chip.boxes.map(\.word), Array(chip.phrase.words.prefix(chip.boxes.count)), "whole words from the first one on")
                XCTAssertTrue(chip.phrase.words.contains(chip.word(at: chip.frame.midX)), "every block can be corrected, also one without room for a word")
                for box in chip.boxes { XCTAssertTrue(chip.frame.insetBy(dx: -0.5, dy: 0).contains(box.frame), "\(box.frame) in \(chip.frame) at \(width)") }
            }
        }
    }

    // MARK: When

    func testTheMomentsAreCountedWhileTheNumberMoves() async throws {
        let backend = try fixture()
        let model = try await openClip(backend)
        let chance = try XCTUnwrap(model.chance(of: "punch-in")), over = try XCTUnwrap(chance.when?.params.first)
        XCTAssertEqual(chance.moments.count, 3)
        model.pick(proposal: "p3")
        XCTAssertEqual(model.marked, [], "nobody asked when it comes, so the timeline has no marks of it")
        model.edit.opened.insert("punch-in.when")
        XCTAssertEqual(model.marked.count, 3)
        let handle = model.handle(over, of: chance)
        handle.move(.number(0.65))
        try await until("the count") { model.marked.count == 2 }
        XCTAssertNil(model.undoTitle, "counting changes nothing")
        handle.settle(.number(0.7))
        await model.changing?.value
        XCTAssertEqual(model.chance(of: "punch-in")?.moments.count, 1)
        XCTAssertNil(model.edit.trial)
        XCTAssertEqual(model.undoTitle, "Undo How strong 70 % for Zoom on the reaction")
    }

    func testALayoutIsNoEffectToAdd() async throws {
        let model = try await openClip()
        var detail = try XCTUnwrap(model.clip.value)
        detail.proposals.removeAll { ClipsWindowModel.layoutEffects.contains($0.effect) }
        let one = try JSONDecoder().decode(ClipsChance.self, from: JSONSerialization.data(withJSONObject: ["effect": "whole-picture", "came": false, "why": "", "moments": [Any]()]))
        detail.effects?.append(one)
        model.took(detail)
        XCTAssertNotNil(model.chance(of: "whole-picture"))
        XCTAssertFalse(model.absent.contains { $0.effect == "whole-picture" }, "the question about the layout asks for it")
        let fight = "\"Zoom\" at 3.0 s and \"Freeze frame\" at 3.2 s change the same thing at the same time. Take one of them."
        XCTAssertEqual(EffectStills.reason(fight), fight, "the tile says it before a person presses Add It")
    }

    func testALookThatFindsNothingSaysSo() async throws {
        let model = try await openClip()
        model.lookedAgain = ("the-bridge", Set(model.clip.value?.proposals.map(\.id) ?? []))
        await model.tellLookedAgain("the-bridge")
        XCTAssertEqual(model.notice?.text, "Looked again. Nothing new fits this clip.")
        let idea = try XCTUnwrap(model.blocks.first { !model.isIn($0) })
        model.lookedAgain = ("the-bridge", Set(model.clip.value?.proposals.map(\.id) ?? []).subtracting([idea.id]))
        await model.tellLookedAgain("the-bridge")
        XCTAssertEqual(model.notice?.text, "Looked again. New: “\(model.title(ofEffect: idea.effect))”.")
        XCTAssertNil(model.lookedAgain)
    }

    func testAnEffectThatDidNotComeIsAddedAtThePlayhead() async throws {
        let model = try await openClip()
        XCTAssertEqual(model.absent.map(\.effect), ["freeze-frame", "vote-bar", "rewind"])
        model.selectedProposal = nil
        model.selectedAbsent = "freeze-frame"
        model.add("freeze-frame")
        await model.changing?.value
        XCTAssertEqual(model.proposal?.effect, "freeze-frame")
        XCTAssertNil(model.selectedAbsent)
        XCTAssertFalse(model.absent.contains { $0.effect == "freeze-frame" })
    }
}
