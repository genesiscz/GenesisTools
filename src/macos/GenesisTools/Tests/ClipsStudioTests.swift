import AppKit
import GenesisKitTestSupport
import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// The page Studio: what each sign says, no old sign on new words, and no money without a person.
@MainActor
final class ClipsStudioTests: ClipsWindowCase {
    func testTheRightNumberGoesIntoItsClaimAndNotIntoTheFirstSameOne() throws {
        let json = #"{"id":"s1","say":"Je tu 5 psů a 5 koček.","shots":[],"claims":[{"part":"5 koček","kind":"fact","facts":["f"],"sum":null}]}"#
        let scene = try JSONDecoder().decode(StudioScene.self, from: Data(json.utf8))
        XCTAssertEqual(StudioRow.fixed(scene, .init(part: "5 koček", wrong: 5, right: 7), "cs").say, "Je tu 5 psů a 7 koček.")
    }

    private static let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../..").standardizedFileURL
    private static let file = root.appendingPathComponent("src/clips/lib/service/__fixtures__/studio.json")
    private var told: [String] = []

    private func openStudio(_ backend: StudioFake? = nil, prepare: (StudioFake) -> Void = { _ in }) async throws -> (StudioModel, StudioFake) {
        let backend = try backend ?? StudioFake(file: Self.file)
        prepare(backend)
        let model = StudioModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults, voices: StudioVoices(silent: true))
        model.tell = { [weak self] in self?.told.append($0.text) }
        await model.read()
        model.open("venuse")
        try await until("the video") { !model.rows.isEmpty }
        return (model, backend)
    }

    private func sign(_ model: StudioModel, _ id: String) -> StudioRow.Sign? { model.rows.first { $0.id == id }?.sign }

    /// The window can open at the Studio, and the page is then drawn before the service has said what it can do.
    func testAPageThatWasDrawnBeforeTheServiceAnsweredLearnsWhatItCan() {
        let service = ClipsService(folder: FileManager.default.temporaryDirectory)
        let model = StudioModel(backend: service, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults, voices: StudioVoices(silent: true))
        XCTAssertFalse(model.isMissing, "nobody has answered yet")
        let drawn = expectation(description: "the page is drawn again")
        // lint-rules-ignore: one shot on purpose, the test waits for the first change only
        withObservationTracking { _ = model.can(ClipsAPI.StudioList.name) } onChange: { drawn.fulfill() }
        service.methods = [ClipsAPI.Overview.name]
        wait(for: [drawn], timeout: 1)
        XCTAssertTrue(model.isMissing, "an older service has no Studio")
        service.methods.insert(ClipsAPI.StudioList.name)
        XCTAssertFalse(model.isMissing)
    }

    // MARK: Signs

    func testEachSentenceSaysWhoSaysItAndWhatItCosts() async throws {
        let (model, _) = try await openStudio()
        XCTAssertEqual(model.rows.map(\.sign), [.read, .read, .proved, .read, .read, .wrong, .costs])
        XCTAssertEqual(model.rows[0].line, "You check this one. Read it once beside its page.")
        XCTAssertEqual(model.rows[1].line, "The page has the numbers. Read the words once beside it.")
        XCTAssertEqual(model.rows[2].line, "NASA, Venus: Facts")
        XCTAssertEqual(model.rows[4].line, "No source says it like this. Read it once.")
        XCTAssertEqual(model.rows[5].line, "The source says 93, not 9.")
        XCTAssertEqual(model.rows.map(\.picture), ["NASA photo", "NASA photo", "NASA photo", "NASA photo", "Drawn here", "Drawn here", "Moving, 5 s"])
        XCTAssertEqual(model.rows.map(\.price.words), ["free", "free", "free", "free", "free", "free", "$0.16"])
        XCTAssertEqual(Set(model.rows.map(\.sign.words)).count, 4, "each sign has its own words for VoiceOver")
        XCTAssertEqual(model.next, .fix("s6"))
    }

    func testTheGreenSignSaysOnlyWhatCodeHasCompared() async throws {
        XCTAssertEqual(StudioRow.Sign.proved.words, "The page has these words and numbers")
        for (seen, sign) in [("words", StudioRow.Sign.proved), ("numbers", .read), ("nothing", .read), (nil, .read)] {
            let (model, _) = try await openStudio { backend in
                var check = backend.studio["check"] as? [String: Any] ?? [:]
                check["scenes"] = (check["scenes"] as? [[String: Any]] ?? []).map { row in
                    var row = row
                    if row["scene"] as? String == "s3" { row["seen"] = seen }
                    return row
                }
                backend.studio["check"] = check
            }
            XCTAssertEqual(self.sign(model, "s3"), sign, "\(seen ?? "an older service")")
        }
    }

    func testADoubtOfTheReadingJudgeIsAnEyeWithHisReason() async throws {
        let why = "The page says it for clouds, not for fog"
        for (says, sign) in [("same", StudioRow.Sign.proved), ("less", .read), ("other", .read)] {
            let (model, _) = try await openStudio { backend in
                var check = backend.studio["check"] as? [String: Any] ?? [:]
                check["scenes"] = (check["scenes"] as? [[String: Any]] ?? []).map { row in
                    var row = row
                    if row["scene"] as? String == "s3" { row["read"] = ["says": says, "why": why] }
                    return row
                }
                backend.studio["check"] = check
            }
            XCTAssertEqual(self.sign(model, "s3"), sign, says)
            XCTAssertEqual(model.rows[2].line, says == "same" ? "NASA, Venus: Facts" : why, says)
        }
    }

    /// Changes the row of one sentence in the check of the fake.
    private func check(_ backend: StudioFake, _ scene: String, _ values: [String: Any]) {
        var check = backend.studio["check"] as? [String: Any] ?? [:]
        check["scenes"] = (check["scenes"] as? [[String: Any]] ?? []).map { $0["scene"] as? String == scene ? $0.merging(values) { _, new in new } : $0 }
        backend.studio["check"] = check
    }

    func testAVoiceThatSaysOtherWordsStandsBesideTheWrittenOnes() async throws {
        let heard = "Venuše nemá ani padesát."
        let why = #"The voice says other words: "má" is written, and it says "nemá""#
        let (model, _) = try await openStudio { self.check($0, "s3", ["heard": heard, "seen": "nothing", "faults": [["claim": NSNull(), "why": why]], "open": ["Code cannot see whether \"460\" and \"50\" are the same"]]) }
        XCTAssertEqual(sign(model, "s3"), .read)
        XCTAssertEqual(model.rows[2].heard, heard)
        XCTAssertEqual(model.rows[2].line, "The voice says other words than the ones here. Read both.")
        XCTAssertEqual(model.rows[2].problems, ["The voice says other words than the ones here.", "Code cannot see whether \"460\" and \"50\" are the same"])
    }

    func testAYesLandsOnlyOnTheWordsThatHeRead() async throws {
        let (model, backend) = try await openStudio()
        // An agent writes other words while his finger is on the key.
        backend.beforeAnswer["studio.verdict"] = { [weak self] in self?.check(backend, "s2", ["key": "of other words"]) }
        model.answer("s2", true)
        try await until("the refusal") { !self.told.isEmpty }
        XCTAssertEqual(backend.names("studio.verdict").first?["key"] as? String, "key-s2")
        XCTAssertNotEqual(sign(model, "s2"), .said)
    }

    func testWhatIsInTheMovieBesideItsSentencesNeedsAYesOfItsOwn() async throws {
        let (model, backend) = try await openStudio { $0.studio["extras"] = ["key": "song-1", "parts": ["the music \"Song\""], "yes": false] }
        let extras = try XCTUnwrap(model.studio?.extras)
        XCTAssertFalse(extras.yes)
        model.accept(extras)
        try await until("the yes") { model.studio?.extras?.yes == true }
        XCTAssertEqual(backend.names("studio.accept").map { $0["key"] as? String }, ["song-1"])
        backend.studio["extras"] = ["key": "song-2", "parts": ["the music \"Song\""], "yes": false]
        model.accept(extras)
        try await until("the refusal") { !self.told.isEmpty }
    }

    func testNewWordsNeverKeepTheGreenSign() async throws {
        let (model, backend) = try await openStudio()
        model.edit("s3")
        model.type("Venuše nemá přes 460. Ve dne i v noci.")
        model.save()
        XCTAssertEqual(sign(model, "s3"), .read, "at once, before the service answers")
        await model.settled()
        XCTAssertEqual(backend.scenes[2]["say"] as? String, "Venuše nemá přes 460. Ve dne i v noci.")
        XCTAssertEqual(sign(model, "s3"), .read, "the service finds no fault, because the number is the same")

        let (again, _) = try await openStudio(backend)
        XCTAssertEqual(sign(again, "s3"), .read, "also after the window was closed")
        again.answer("s3", true)
        try await until("the yes") { self.sign(again, "s3") == .said }
        XCTAssertEqual(backend.names("studio.verdict").count, 1)
    }

    func testUndoBringsTheWordsAndTheirSignBack() async throws {
        let (model, backend) = try await openStudio()
        model.edit("s3")
        model.type("Venuše je horká.")
        model.save()
        await model.settled()
        XCTAssertEqual(model.undoTitle, "Undo Change a Sentence")
        model.undo()
        await model.settled()
        XCTAssertEqual(backend.scenes[2]["say"] as? String, "Venuše má přes 460. Ve dne i v noci.")
        XCTAssertEqual(sign(model, "s3"), .proved)
        model.redo()
        await model.settled()
        XCTAssertEqual(sign(model, "s3"), .read)
    }

    func testTheRightNumberGoesInWithOneClickAndWaitsForAYes() async throws {
        let (model, backend) = try await openStudio()
        let fix = try XCTUnwrap(model.rows[5].fixes.first)
        XCTAssertEqual([fix.wrong, fix.right], [9, 93])
        model.fix("s6", fix)
        await model.settled()
        let scene = backend.scenes[5], claim = (scene["claims"] as? [[String: Any]])?.first
        XCTAssertEqual(scene["say"] as? String, "Tlak je tam 93krát větší než u nás.")
        XCTAssertEqual(scene["sayAs"] as? String, "Tlak je tam devadesát třikrát větší než u nás.")
        XCTAssertEqual(claim?["part"] as? String, "93krát větší")
        XCTAssertEqual(sign(model, "s6"), .read)
        XCTAssertTrue(backend.names("studio.verdict").isEmpty, "the yes is a click of its own")
    }

    func testAPageThatSaysItGivesTheGreenSignBack() async throws {
        let (model, backend) = try await openStudio { $0.seen["s5"] = "words" }
        model.prove("s5", url: "https://example.org/heat", quote: "The gas lets the light in and keeps the warmth from leaving")
        try await until("the page") { !model.isReadingSource }
        await model.settled()
        XCTAssertNil(model.sourceFailure)
        XCTAssertEqual(((backend.scenes[4]["claims"] as? [[String: Any]])?.first)?["facts"] as? [String], ["fn"])
        XCTAssertEqual(sign(model, "s5"), .proved)
        XCTAssertEqual(model.rows[4].line, "example.org, A New Page")

        backend.failures["studio.fact"] = ClipsFailure(sentence: "The page does not have these words. The nearest are: …")
        model.prove("s3", url: "https://example.org/other", quote: "Words that nobody wrote on that page")
        try await until("the refusal") { !model.isReadingSource }
        XCTAssertEqual(model.sourceFailure, "The page does not have these words. The nearest are: …")
    }

    func testEverySentenceOfTheCheckHasPlainWords() throws {
        let files = ["evidence.ts", "same-words.ts"].map { Self.root.appendingPathComponent("src/clips/lib/studio/\($0)") }
        let code = try files.map { try String(contentsOf: $0, encoding: .utf8) }.joined(separator: "\n")
        let pattern = try NSRegularExpression(pattern: #"(?:add\(|whole\(|fault: |faults\.push\()\s*(?:"([^"]+)"|`([^`]+)`)"#)
        let sentences = pattern.matches(in: code, range: NSRange(code.startIndex..., in: code)).compactMap { match in
            [1, 2].lazy.compactMap { Range(match.range(at: $0), in: code) }.first.map { String(code[$0]) }
        }
        XCTAssertGreaterThan(sentences.count, 16)
        for sentence in sentences { XCTAssertTrue(StudioRow.plainWords.contains { sentence.hasPrefix($0.starts) }, "no plain words for: \(sentence)") }
        XCTAssertEqual(StudioRow.plain("It needs 2 independent source(s) and has 1"), "It needs 2 pages that say it, and it has 1.")
        XCTAssertEqual(StudioRow.plain("The number 460 stands in no claim"), "No source for 460.")
        XCTAssertEqual(StudioRow.plain("The picture shows 5,000 kg, and no sentence and no page of this video says that"), "The picture shows 5,000 kg, and nothing here says that.")
        XCTAssertEqual(StudioRow.plain("The unit of 500 is another one on the page: 500 kilograms"), "The page has another unit for 500.")
        XCTAssertEqual(StudioRow.plain(#"The sentence says "not", and the page does not"#), "It says not, and the page does not.")
        XCTAssertEqual(StudioRow.plain(#"The page says "myth" around it: it is a myth that …"#), #"The page says "myth" there. Read all of it."#)
        XCTAssertEqual(StudioRow.plain("The voice does not say the number 500 t"), "The voice does not say 500 t.")
        XCTAssertEqual(StudioRow.plain(#"The voice says more than is written: "buy my book""#), #"The voice also says "buy my book"."#)
        XCTAssertEqual(StudioRow.plain(#"The page takes itself back: "RETRACTED" (usgs.gov)"#), #"The page itself says "RETRACTED". Take another one."#)
    }

    func testNumbersAreReadAndWrittenInTheirLanguage() {
        XCTAssertEqual(StudioNumbers.found(in: "Asi 500 000 kg, tedy 1,3 cm.", "cs").map(\.value), [500_000, 1.3])
        XCTAssertEqual(StudioNumbers.found(in: "about 500,000 kilograms or 1.1 million", "en").map(\.value), [500_000, 1.1])
        XCTAssertEqual(StudioNumbers.written(500_000, "en"), "500,000")
        XCTAssertEqual(StudioNumbers.written(1.3, "cs"), "1,3")
        XCTAssertEqual(StudioNumbers.spoken("Tenhle mrak má 500 t vody.", "cs"), "Tenhle mrak má pět set tun vody.")
        XCTAssertEqual(StudioNumbers.spoken("It has 460 °C.", "en"), "It has four hundred sixty degrees Celsius.")
        XCTAssertNil(StudioNumbers.spoken("Tak proč nespadne?", "cs"))
    }

    func testANumberThatAHandChangesIsStillHeldAgainstThePage() async throws {
        let (model, backend) = try await openStudio()
        model.edit("s2")
        model.type("Ve dne má až 420 stupňů, v noci minus 180.")
        model.save()
        await model.settled()
        XCTAssertEqual((backend.scenes[1]["claims"] as? [[String: Any]])?.first?["part"] as? String, "420 stupňů, v noci minus 180")
        XCTAssertEqual(StudioNumbers.follow("100 slonů", from: "To je 100 slonů.", to: "To je 90 slonů.", "cs"), "90 slonů")
        XCTAssertEqual(StudioNumbers.follow("100 slonů", from: "To je 100 slonů.", to: "To je hodně slonů.", "cs"), "100 slonů")
        XCTAssertEqual(StudioNumbers.follow("přes 460", from: "Venuše má přes 460.", to: "Venuše má asi 460.", "cs"), "přes 460")
    }

    func testAnEnglishPageGivesItsNumbersOnce() {
        let json = #"{"id":"s1","say":"To je 90 slonů.","shots":[],"claims":[{"part":"90 slonů","kind":"fact","facts":["f"],"sum":null}]}"#
        guard let scene = try? JSONDecoder().decode(StudioScene.self, from: Data(json.utf8)) else { return XCTFail("no scene") }
        let fact = ClipsStudio.Fact(id: "f", says: "", source: "s", quote: "That’s about 100 elephants at 11,000 pounds average each.")
        let fixes = StudioRow.fixes(scene, faults: [.init(claim: "90 slonů", why: "No quote and no sum gives the number 90")], facts: [fact], "cs")
        XCTAssertEqual(fixes.map(\.right), [100, 11_000])
    }

    // MARK: The script

    func testAChangeSendsEverySentenceBackAsItCameAndNeverAYes() async throws {
        let (model, backend) = try await openStudio()
        let before = backend.scenes
        model.takeOut("s6")
        XCTAssertEqual(model.takenOut, "Tlak je tam 9krát větší než u nás.")
        XCTAssertEqual(model.chosen, "s7")
        await model.settled()
        let change = backend.names("studio.set").first?["change"] as? [String: Any], sent = change?["scenes"] as? [[String: Any]] ?? []
        XCTAssertEqual(sent.map { $0["id"] as? String }, ["s1", "s2", "s3", "s4", "s5", "s7"])
        XCTAssertTrue(sent.allSatisfy { $0["verdict"] == nil })
        for scene in sent {
            let old = try XCTUnwrap(before.first { $0["id"] as? String == scene["id"] as? String }).filter { $0.key != "verdict" }
            XCTAssertEqual(scene as NSDictionary, old as NSDictionary)
        }
        model.undo()
        await model.settled()
        XCTAssertEqual(backend.scenes.map { $0["id"] as? String }, before.map { $0["id"] as? String })
        XCTAssertEqual(model.chosen, "s6")
        XCTAssertEqual(sign(model, "s6"), .wrong)
    }

    func testTheWayBackKeepsWhatWasTyped() async throws {
        let (model, backend) = try await openStudio()
        model.edit("s1")
        model.type("Merkur je Slunci nejblíž.")
        model.leave()
        try await until("the list") { !model.isOpen }
        XCTAssertEqual(backend.scenes[0]["say"] as? String, "Merkur je Slunci nejblíž.")
    }

    func testAChangeIsMadeAgainOnANewerScript() async throws {
        let (model, backend) = try await openStudio()
        backend.scenes[0]["say"] = "Merkur je Slunci nejblíž."
        backend.revision += 1
        model.edit("s2")
        model.type("Ve dne je tam horko.")
        model.save()
        await model.settled()
        XCTAssertEqual(backend.scenes.prefix(2).map { $0["say"] as? String }, ["Merkur je Slunci nejblíž.", "Ve dne je tam horko."])
        XCTAssertEqual(backend.names("studio.set").count, 2)
        XCTAssertTrue(told.isEmpty)

        // The older script of this window has no word of the other change, so it does not go back in its place.
        model.undo()
        await model.settled()
        XCTAssertEqual(backend.scenes.prefix(2).map { $0["say"] as? String }, ["Merkur je Slunci nejblíž.", "Ve dne je tam horko."])
        XCTAssertEqual(told, ["Somebody else changed the script since then, so it stays as it is."])
        XCTAssertNil(model.undoTitle)
        XCTAssertNil(model.redoTitle)

        model.edit("s2")
        model.type("Ve dne je tam velké horko.")
        model.save()
        await model.settled()
        model.undo()
        await model.settled()
        XCTAssertEqual(backend.scenes.prefix(2).map { $0["say"] as? String }, ["Merkur je Slunci nejblíž.", "Ve dne je tam horko."], "the next change can be taken back again")
    }

    func testAnUndoOfTwoChangesKeepsWhatSomebodyElseChangedBetweenThem() async throws {
        let (model, backend) = try await openStudio()
        let third = backend.scenes[2]["say"] as? String
        model.edit("s2")
        model.type("Ve dne je tam horko.")
        model.save()
        await model.settled()
        backend.scenes[0]["say"] = "Merkur je Slunci nejblíž."
        backend.revision += 1
        await model.readVideo()
        model.edit("s3")
        model.type("Venuše je horká.")
        model.save()
        await model.settled()
        model.undo()
        await model.settled()
        model.undo()
        await model.settled()
        XCTAssertEqual(backend.scenes.prefix(3).map { $0["say"] as? String }, ["Merkur je Slunci nejblíž.", "Ve dne je tam horko.", third])
        XCTAssertNil(model.undoTitle, "the change before that of somebody else cannot be taken back")
        model.redo()
        await model.settled()
        XCTAssertEqual(backend.scenes[2]["say"] as? String, "Venuše je horká.")
    }

    func testAnUndoStopsWhenSomebodyElseChangedTheScriptBeforeIt() async throws {
        let (model, backend) = try await openStudio()
        model.edit("s2")
        model.type("Ve dne je tam horko.")
        model.save()
        await model.settled()
        backend.scenes[0]["say"] = "Merkur je Slunci nejblíž."
        backend.revision += 1
        model.undo()
        await model.settled()
        XCTAssertEqual(backend.scenes.prefix(2).map { $0["say"] as? String }, ["Merkur je Slunci nejblíž.", "Ve dne je tam horko."])
        XCTAssertEqual(told, ["Somebody else changed the script since then, so it stays as it is."])
        XCTAssertNil(model.redoTitle)
    }

    func testANewSentenceIsTakenBackAlthoughTheServiceFilledItIn() async throws {
        let (model, backend) = try await openStudio()
        model.edit(nil)
        model.type("Voda váží 1 000 kg.")
        model.save()
        await model.settled()
        XCTAssertEqual(model.chosen, "s8")
        XCTAssertEqual(backend.scenes.last?["sayAs"] as? String, "Voda váží tisíc kilogramů.")
        backend.scenes[7].merge(["spoken": NSNull(), "picked": [String: Any]()]) { own, _ in own }
        await model.readVideo()
        model.undo()
        await model.settled()
        XCTAssertEqual(backend.scenes.count, 7)
        XCTAssertTrue(told.isEmpty, "\(told)")
    }

    func testARefusedChangeGoesBackAndSaysWhy() async throws {
        let (model, backend) = try await openStudio()
        backend.failures["studio.set"] = ClipsFailure(sentence: "The disk is full.")
        model.takeOut("s1")
        XCTAssertEqual(model.rows.count, 6)
        await model.settled()
        XCTAssertEqual(model.rows.count, 7)
        XCTAssertEqual(told, ["The disk is full."])
        XCTAssertNil(model.undoTitle)
    }

    func testTheVoiceNeverSaysOldWordsUnderANewSentence() async throws {
        let (model, _) = try await openStudio()
        model.edit("s2")
        XCTAssertEqual(model.draft?.spoken, "Ve dne má až čtyři sta třicet stupňů, v noci minus sto osmdesát.")
        model.type("Ve dne má až 420 stupňů.")
        XCTAssertEqual(model.draft?.spoken, "Ve dne má až čtyři sta dvacet stupňů.")
        model.type(spoken: "Ve dne má čtyři sta dvacet.")
        model.type("Ve dne má až 420 stupňů!")
        XCTAssertEqual(model.draft?.spoken, "Ve dne má čtyři sta dvacet.", "his own words stay while he types on")
        model.type("Ve dne je tam horko.")
        XCTAssertNil(model.draft?.spoken)
    }

    func testCuesAreTypedWithTheirSentenceAndStayWhenItsNumberChanges() async throws {
        let (model, backend) = try await openStudio { backend in
            backend.scenes[0]["sayAs"] = "[whisper] " + (backend.scenes[0]["say"] as? String ?? "")
            backend.scenes[1]["sayAs"] = "[sad] Ve dne má až čtyři sta třicet stupňů. [pause 0.5s] V noci minus sto osmdesát."
        }
        let first = try XCTUnwrap(backend.scenes[0]["say"] as? String)
        model.edit("s1")
        XCTAssertEqual(model.draft, StudioModel.Draft(scene: "s1", say: "[whisper] " + first), "one field, because the captions have the same words")
        model.save()
        await model.settled()
        XCTAssertTrue(backend.names("studio.set").isEmpty, "nothing was changed")

        model.edit("s1")
        model.type("[whisper] \(first) [pause 0.5s] Fakt.")
        XCTAssertNil(model.draft?.spoken, "the 0.5 of a pause is no number of the sentence")
        model.type("[whisper] Je to 5 km. [pause 0.5s] Fakt.")
        XCTAssertEqual(model.draft?.spoken, "[whisper] Je to pět kilometrů. [pause 0.5s] Fakt.")
        model.type("[sad] Je to daleko.")
        XCTAssertNil(model.draft?.spoken, "the whisper stood in the caption, and it went with it")
        model.save()
        await model.settled()
        XCTAssertEqual([backend.scenes[0]["say"] as? String, backend.scenes[0]["sayAs"] as? String], ["Je to daleko.", "[sad] Je to daleko."])
        model.undo()
        await model.settled()
        XCTAssertEqual(backend.scenes[0]["say"] as? String, first)
        XCTAssertTrue(told.isEmpty, "\(told)")

        model.edit("s2")
        model.type("Ve dne má až 420 stupňů.")
        XCTAssertEqual(model.draft?.spoken, "[sad] Ve dne má až čtyři sta dvacet stupňů.", "the mood of the sentence stays")
        model.type("Ve dne je tam horko.")
        XCTAssertEqual(model.draft?.spoken, "[sad] Ve dne je tam horko.")
        model.type("[whisper] Ve dne má až 420 stupňů.")
        XCTAssertEqual(model.draft?.spoken, "[sad] [whisper] Ve dne má až čtyři sta dvacet stupňů.", "the cue of the field below stays too")
        model.type("[loud] Ve dne má až 420 stupňů.")
        XCTAssertEqual(model.draft?.spoken, "[sad] [loud] Ve dne má až čtyři sta dvacet stupňů.")
    }

    func testCuesThatDidNotLoadSayWhyAndCanBeReadAgain() async throws {
        let (model, _) = try await openStudio()
        let pause = try JSONDecoder().decode(SpeechCue.self, from: Data(#"{"id":"pause","group":"Pauses","title":"Pause","about":"","before":"[pause 0.5s] ","after":""}"#.utf8))
        model.voices.cues = { _ in throw ClipsFailure(sentence: "The service did not answer.") }
        model.edit("s1")
        try await until("the reason") { model.cuesFailure != nil }
        XCTAssertEqual(model.cuesFailure?.sentence, "The service did not answer.")
        XCTAssertTrue(model.voiceCues.isEmpty)
        model.voices.cues = { _ in [pause] }
        model.readCues()
        try await until("the cues") { !model.voiceCues.isEmpty }
        XCTAssertNil(model.cuesFailure)
    }

    func testANumberOfThePageKeepsTheCuesOfTheVoice() throws {
        var say = "Má 500 t vody."
        let scene = { (sayAs: String) throws -> StudioScene in
            let json: [String: Any] = ["id": "s1", "say": say, "sayAs": sayAs, "shots": [Any](), "claims": [Any]()]
            return try JSONDecoder().decode(StudioScene.self, from: JSONSerialization.data(withJSONObject: json))
        }
        let fix = StudioRow.Fix(part: "500 t", wrong: 500, right: 700)
        XCTAssertEqual(StudioRow.fixed(try scene("Má [loud] pět set tun [/loud] vody."), fix, "cs").sayAs, "Má [loud] sedm set tun [/loud] vody.")
        XCTAssertEqual(StudioRow.fixed(try scene("[sad] Má půl tisíce tun vody."), fix, "cs").sayAs, "[sad] Má sedm set tun vody.")
        XCTAssertEqual(StudioRow.fixed(try scene("Má pět set tun vody."), fix, "cs").sayAs, "Má sedm set tun vody.")

        // The number inside the claim, not the first one of its kind, and never a part of another word or number.
        say = "Má 5 měsíců a 5 prstenců, ne 15."
        let second = StudioRow.Fix(part: "5 prstenců", wrong: 5, right: 7)
        XCTAssertEqual(StudioRow.fixed(try scene("[sad] Má pět měsíců a [loud] pět prstenců, ne patnáct."), second, "cs").sayAs, "[sad] Má pět měsíců a [loud] sedm prstenců, ne patnáct.")
        XCTAssertEqual(StudioRow.fixed(try scene("[sad] Má napětí a pět prstenců, ne patnáct."), second, "cs").sayAs, "[sad] Má pět měsíců a sedm prstenců, ne patnáct.", "the voice says another sentence, so it is made again")

        // A number in words beside the digits: a part of it is not the number that changes.
        let one = StudioRow.Fix(part: "1", wrong: 1, right: 2)
        say = "The twenty-one items cost 1 dollar."
        XCTAssertEqual(StudioRow.fixed(try scene("[sad] The twenty-one items cost [loud] one dollar."), one, "en").sayAs, "[sad] The twenty-one items cost [loud] two dollar.")
        say = "Dvacet jedna korun, ne 1."
        XCTAssertEqual(StudioRow.fixed(try scene("[sad] Dvacet jedna korun, [loud] ne jedna."), one, "cs").sayAs, "[sad] Dvacet jedna korun, [loud] ne dva.")
        say = "The one hundred one items cost 100 dollars."
        let hundred = StudioRow.Fix(part: "100 dollars", wrong: 100, right: 200)
        XCTAssertEqual(StudioRow.fixed(try scene("[sad] The one hundred one items cost [loud] one hundred dollars."), hundred, "en").sayAs, "[sad] The one hundred one items cost [loud] two hundred dollars.")
        XCTAssertEqual(StudioRow.fixed(try scene("[sad] The one hundred one items cost a hundred dollars."), hundred, "en").sayAs, "[sad] The one hundred one items cost two hundred dollars.")
        say = "Za jedna je 1."
        XCTAssertEqual(StudioRow.fixed(try scene("[sad] Za jedna je jedna."), one, "cs").sayAs, "[sad] Za jedna je dva.", "it is said twice, so it is made again")
        say = "Má 25 měsíců a 5 prstenců."
        XCTAssertEqual(StudioRow.fixed(try scene("Má dvacet pět měsíců a [loud] pět prstenců."), StudioRow.Fix(part: "5 prstenců", wrong: 5, right: 7), "cs").sayAs, "Má dvacet pět měsíců a [loud] sedm prstenců.")
    }

    // MARK: Money

    func testNothingIsAskedForOverTheLimit() async throws {
        let (model, backend) = try await openStudio()
        model.takeOut("s6")
        await model.settled()
        guard case .pay("s7", 0.16, let blocked) = model.next else { return XCTFail("\(String(describing: model.next))") }
        XCTAssertEqual(blocked, "Your limit is $0.")
        XCTAssertEqual(model.moneyWords.rest, " The moving picture costs $0.16, and your limit is $0. A drawing does it too.")
        model.readBill()
        model.payBill()
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(backend.names("studio.make").isEmpty)
        XCTAssertTrue(backend.names("studio.yes").isEmpty)
    }

    func testAfterTheLimitWasRaisedInATerminalTheSamePartCanBeOrdered() async throws {
        let (model, backend) = try await openStudio()
        model.takeOut("s6")
        await model.settled()
        guard case .pay("s7", _, .some) = model.next else { return XCTFail("\(String(describing: model.next))") }
        // The window hears nothing of the terminal; the page is read when the app comes to the front.
        backend.setLimit(5)
        backend.made = ["jobs": [String](), "bill": ["parts": [(backend.studio["needs"] as? [[String: Any]] ?? []).last ?? [:]], "maxUsd": 0.16, "quotaAccounts": [String](), "fingerprint": "seen"]]
        await model.readVideo()
        guard case .pay("s7", 0.16, nil) = model.next else { return XCTFail("\(String(describing: model.next))") }
        model.readBill()
        try await until("the bill") { model.bill != nil }
    }

    func testAMovieThatSaysOtherWordsThanTheScriptIsMadeAgain() async throws {
        for (movie, isMade) in [("now", true), ("old", false), ("cut-off", false)] {
            let (model, _) = try await openStudio { backend in
                self.ready(backend)
                backend.setNeeds { $0["state"] = "have" }
                backend.studio["movie"] = movie
                var built = backend.video["built"] as? [String: Any] ?? [:]
                built["scenes"] = backend.scenes.map { ["id": $0["id"] ?? "", "say": $0["say"] ?? "", "fromUs": 0, "toUs": 1] }
                backend.video["built"] = built
            }
            XCTAssertEqual(model.isBuilt, isMade, movie)
            XCTAssertEqual(model.next, isMade ? .open("studio-venuse") : .make, movie)
        }
    }

    func testOnlyTheKeyWithThePriceSaysYesAndOnlyOnce() async throws {
        let (model, backend) = try await openStudio { backend in
            backend.setLimit(5)
            backend.made = ["jobs": [String](), "bill": ["parts": [(backend.studio["needs"] as? [[String: Any]] ?? []).last ?? [:]], "maxUsd": 0.16, "quotaAccounts": [String](), "fingerprint": "seen"]]
        }
        model.takeOut("s6")
        await model.settled()
        model.readBill()
        try await until("the bill") { model.bill != nil }
        XCTAssertTrue(backend.names("studio.yes").isEmpty, "reading a bill orders nothing")
        model.payBill()
        model.payBill()
        try await until("the order") { !backend.names("studio.yes").isEmpty && !model.isAsking }
        XCTAssertEqual(backend.names("studio.yes").map { $0["fingerprint"] as? String }, ["seen"])
    }

    func testNoCodeSaysYesToMoneyByItself() throws {
        let folder = Self.root.appendingPathComponent("src/macos/GenesisTools/Sources/Parts/Clips").resolvingSymlinksInPath()
        try XCTSkipUnless(FileManager.default.fileExists(atPath: folder.path), "the sources are not beside the tests")
        let files = try XCTUnwrap(FileManager.default.enumerator(at: folder, includingPropertiesForKeys: nil)).compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
        let code = try files.map { try String(contentsOf: $0, encoding: .utf8) }.joined(separator: "\n")
        XCTAssertEqual(code.components(separatedBy: "ClipsAPI.StudioYes.self").count - 1, 2, "two calls, in payBill() and in pay(_ order:)")
        XCTAssertEqual(code.components(separatedBy: ".payBill()").count - 1, 1, "one key, the one with the price")
        XCTAssertEqual(code.components(separatedBy: ".pay(order)").count - 1, 1, "one key, the one with the price on the sheet of one picture")
    }

    // MARK: Claude

    /// What the service saved while Claude wrote: one sentence in other words.
    private func claudeWrote(_ backend: StudioFake) {
        var scenes = backend.scenes
        scenes[0]["say"] = "Venuše je nejteplejší planeta."
        backend.scenes = scenes
        backend.revision += 1
    }

    func testClaudeIsAskedBeforeSentencesAreWrittenAnewAndOneUndoBringsThemBack() async throws {
        let (model, backend) = try await openStudio()
        let old = model.rows.map(\.say)
        model.askWrite()
        XCTAssertTrue(model.asksRewrite)
        XCTAssertTrue(backend.names("studio.write").isEmpty, "nothing starts before the yes")
        model.writeAnew()
        try await until("the job") { model.writing?.jobId == "job-write" }
        XCTAssertEqual(backend.names("studio.write").first?["again"] as? Bool, true)
        guard case .working = model.next else { return XCTFail("it works") }
        model.change("Take a Sentence Out") { Array($0.dropFirst()) }
        XCTAssertEqual(model.rows.count, old.count, "Claude writes, so the hand waits")
        model.hear(try job("job-write", "studio.write", "running", "Reading example.org"))
        XCTAssertEqual(model.writing?.words, "Reading example.org")
        claudeWrote(backend)
        model.hear(try job("job-write", "studio.write", "done"))
        try await until("the new sentences") { model.rows.first?.say == "Venuše je nejteplejší planeta." && model.undoTitle != nil }
        XCTAssertEqual(model.undoTitle, "Undo What Claude Wrote")
        model.undo()
        await model.settled()
        XCTAssertEqual(model.rows.map(\.say), old)
    }

    func testStopCancelsTheJobOfClaudeAndAFailureSaysWhy() async throws {
        let (model, backend) = try await openStudio()
        model.judge()
        try await until("the job") { model.writing?.jobId == "job-judge" }
        XCTAssertTrue(backend.names("studio.write").isEmpty)
        model.stopWriting()
        try await until("the stop") { !backend.names("job.cancel").isEmpty }
        XCTAssertEqual(backend.names("job.cancel").first?["jobId"] as? String, "job-judge")
        model.hear(try job("job-judge", "studio.judge", "failed", "No Claude subscription account can be used."))
        XCTAssertNil(model.writing)
        XCTAssertTrue(model.writerFailure?.sentence.contains("Claude") ?? false, "\(String(describing: model.writerFailure))")
        XCTAssertNil(model.undoTitle)
    }

    func testAStopAfterTheSentencesWereSavedStillHasItsUndo() async throws {
        let (model, backend) = try await openStudio()
        let old = model.rows.map(\.say)
        model.askWrite()
        model.writeAnew()
        try await until("the job") { model.writing?.jobId == "job-write" }
        claudeWrote(backend)
        model.hear(try job("job-write", "studio.write", "cancelled"))
        try await until("its step") { model.undoTitle == "Undo What Claude Wrote" }
        model.undo()
        await model.settled()
        XCTAssertEqual(model.rows.map(\.say), old)
    }

    // MARK: Pictures

    private func shots(_ backend: StudioFake, _ scene: Int) -> [[String: Any]] { backend.scenes[scene]["shots"] as? [[String: Any]] ?? [] }
    private func see(_ backend: StudioFake, _ scene: Int) -> [String: Any] { shots(backend, scene).first?["see"] as? [String: Any] ?? [:] }

    func testAPictureOfAnArchiveIsTakenWithItsLicenceAndOneUndoTakesItOutOfTheShot() async throws {
        let (model, backend) = try await openStudio()
        let before = see(backend, 0)["picture"] as? String
        model.findPicture("s1")
        guard case .find(let finder) = model.sheet else { return XCTFail("the sheet is up") }
        finder.words = "venus"
        finder.search()
        try await until("the pictures") { if case .found = finder.state { true } else { false } }
        guard case .found(let answer) = finder.state, let first = answer.pictures.first else { return XCTFail("pictures") }
        model.take(.init(from: first.from, title: first.title, author: first.author, archive: first.archive, page: first.page, licence: first.licence, licenceText: first.licenceText), from: finder)
        try await until("the picture in the shot") { model.sheet == nil && self.see(backend, 0)["picture"] as? String != before }
        await model.settled()
        let taken = try XCTUnwrap(backend.names("studio.find").first)
        XCTAssertEqual(taken["licence"] as? String, "public-domain")
        XCTAssertEqual(taken["page"] as? String, first.page)
        XCTAssertEqual(see(backend, 0)["picture"] as? String, taken["id"] as? String)
        XCTAssertEqual(model.undoTitle, "Undo Put a Picture In")
        model.undo()
        await model.settled()
        XCTAssertEqual(see(backend, 0)["picture"] as? String, before)
    }

    func testAnOwnPictureAsksForWhatItsLicenceNeeds() {
        let finder = PictureFinder(backend: StudioBackendNone(), video: "v", scene: StudioScene(id: "s1", say: "A cloud.", sayAs: nil, shot: .fields([:])))
        finder.from = "https://example.com/a.jpg"
        finder.title = "A cloud"
        finder.licence = "cc-by"
        XCTAssertNil(finder.own, "CC BY asks for the author and the page")
        finder.author = "Alice"
        XCTAssertNil(finder.own)
        finder.page = "https://example.com/a"
        XCTAssertEqual(finder.own?.archive, "example.com")
        finder.licence = "own"
        finder.page = ""
        XCTAssertEqual(finder.own?.page, "Your own picture")
    }

    /// The catalogue of the service, as who.get answers it.
    private func services(_ backend: StudioFake, limit usd: Double = 5) {
        func row(_ job: String, _ costs: String) -> [String: Any] {
            let choice: [String: Any] = ["id": "work/example/\(job)", "title": "Example \(job)", "account": "work", "costs": costs, "price": "$0.04 for a picture", "note": NSNull()]
            return ["job": job, "now": NSNull(), "why": NSNull(), "choices": [choice], "mayBeNobody": true]
        }
        backend.methods.insert("who.get")
        backend.answer("who.get", ["rows": [row("pictures", "money"), row("motion", "money")], "spend": ["limitUsd": usd, "usedUsd": 0, "since": NSNull()]])
        backend.setLimit(usd)
    }

    private func bill(_ usd: Double) -> [String: Any] {
        let part: [String: Any] = ["scene": "s1", "part": "a/picture", "state": "to-make", "why": NSNull(), "costs": "money", "maxUsd": usd, "orderId": NSNull(), "path": NSNull(), "seconds": NSNull()]
        return ["jobs": [String](), "bill": ["parts": [part], "maxUsd": usd, "quotaAccounts": [String](), "fingerprint": "f-1"]]
    }

    func testAServiceIsPaidOnlyByTheKeyWithThePriceAndNotNowTakesTheShotBack() async throws {
        let (model, backend) = try await openStudio { self.services($0) }
        let before = see(backend, 0)
        backend.made = bill(0.04)
        model.orderPicture("s1")
        guard case .make(let order) = model.sheet else { return XCTFail("the sheet is up") }
        try await until("the services") { order.picture != nil }
        order.words = "a cloud over a town"
        model.askPrice(of: order)
        try await until("the price") { if case .priced = order.state { true } else { false } }
        XCTAssertTrue(backend.names("studio.yes").isEmpty, "a price sends nothing")
        XCTAssertEqual(backend.names("studio.make").first?["only"] as? [String], ["s1"])
        XCTAssertEqual(see(backend, 0)["from"] as? String, "made")

        order.words = "a darker cloud over a town"
        model.askPrice(of: order)
        try await until("the second price") { if case .priced = order.state { true } else { false } }
        XCTAssertEqual(see(backend, 0)["words"] as? String, "a darker cloud over a town")
        model.closeSheet()
        await model.settled()
        XCTAssertEqual(see(backend, 0)["from"] as? String, before["from"] as? String, "Not now leaves no trace in the shot")
        let makers = { backend.names("studio.set").compactMap { ($0["change"] as? [String: Any])?["makers"] as? [String: Any] } }
        try await until("the service of before") { makers().last?["picture"] is NSNull }
        try await until("its answer") { model.studio?.video.series.makers?.picture == nil }
        XCTAssertEqual(makers().first?["picture"] as? String, "work/example/pictures")

        model.orderPicture("s1")
        guard case .make(let again) = model.sheet else { return XCTFail("the sheet is up") }
        try await until("the services") { again.picture != nil }
        again.words = "a cloud over a town"
        model.askPrice(of: again)
        try await until("the price") { if case .priced = again.state { true } else { false } }
        model.pay(again)
        try await until("the yes") { !backend.names("studio.yes").isEmpty }
        XCTAssertEqual(backend.names("studio.yes").first?["fingerprint"] as? String, "f-1")
        XCTAssertEqual(backend.names("studio.yes").first?["only"] as? [String], ["s1"])
        XCTAssertNil(model.sheet)
    }

    /// A video that is closed under the sheet gets its service and its shot back, and the one that opens is not touched.
    func testAVideoThatClosesUnderThePriceSheetGetsItsServiceOfBeforeBack() async throws {
        let (model, backend) = try await openStudio { self.services($0) }
        let before = see(backend, 0)
        backend.made = bill(0.04)
        model.orderPicture("s1")
        guard case .make(let order) = model.sheet else { return XCTFail("the sheet is up") }
        try await until("the services") { order.picture != nil }
        order.words = "a cloud over a town"
        model.askPrice(of: order)
        try await until("the price") { if case .priced = order.state { true } else { false } }
        await model.settled()
        XCTAssertTrue(model.owesTakeBack)
        model.open("another")
        let makers = { backend.names("studio.set").compactMap { ($0["change"] as? [String: Any])?["makers"] as? [String: Any] } }
        try await until("the service of before") { makers().last?["picture"] is NSNull }
        XCTAssertEqual(see(backend, 0)["from"] as? String, before["from"] as? String)
        XCTAssertEqual(Set(backend.names("studio.set").compactMap { $0["videoId"] as? String }), ["venuse"])
        XCTAssertNil(model.sheet)
    }

    func testFindOneOpensOnTheShotThatHasNoPhoto() async throws {
        let (model, _) = try await openStudio { backend in
            var scenes = backend.scenes
            scenes[0]["shots"] = [
                ["id": "a", "fromWord": 0, "see": ["from": "drawing"]],
                ["id": "b", "fromWord": 2, "see": ["from": "found", "picture": "nothing-here", "move": "in"]],
            ] as [[String: Any]]
            backend.scenes = scenes
        }
        let row = try XCTUnwrap(model.rows.first)
        XCTAssertTrue(row.lacksPhoto)
        model.findPicture(row.id)
        guard case .find(let finder) = model.sheet else { return XCTFail("the search is up") }
        XCTAssertEqual(finder.shot, "b")
    }

    func testAPriceThatComesForOldWordsIsNotOffered() async throws {
        let (model, backend) = try await openStudio { self.services($0) }
        backend.made = bill(0.04)
        model.orderPicture("s1")
        guard case .make(let order) = model.sheet else { return XCTFail("the sheet is up") }
        try await until("the services") { order.picture != nil }
        order.words = "a cloud over a town"
        backend.beforeAnswer["studio.make"] = { order.words = "a darker cloud over a town" }
        model.askPrice(of: order)
        try await until("the answer") { !backend.names("studio.make").isEmpty }
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(order.state, .typing, "the sheet shows other words than the price was asked for")
        XCTAssertTrue(backend.names("studio.yes").isEmpty)
    }

    func testAnotherServiceForOnePictureSaysWhatItMeansForTheOthers() async throws {
        let (model, backend) = try await openStudio { self.services($0) }
        let scene = try XCTUnwrap(model.studio?.video.scenes.first)
        let own = ClipsStudio.Series.Makers(picture: .init(accountId: "home", provider: "example", model: "pictures"), motion: nil)
        let order = PictureOrder(backend: backend, scene: scene, seconds: 3, mayMake: true, makers: own, others: 2)
        order.pictureChoice = "home/example/pictures"
        XCTAssertNil(order.warning)
        XCTAssertFalse(order.changesMaker)
        order.pictureChoice = "work/example/pictures"
        XCTAssertEqual(order.warning, "One service makes all pictures of a video. With another one, 2 other sentences need a new picture too.")
        XCTAssertTrue(order.changesMaker)
        XCTAssertEqual(order.ownMakers, ["picture": "home/example/pictures", "motion": nil])
    }

    func testALimitOfZeroStopsAServiceThatCostsMoney() async throws {
        let (model, backend) = try await openStudio { self.services($0, limit: 0) }
        model.orderPicture("s1")
        guard case .make(let order) = model.sheet else { return XCTFail("the sheet is up") }
        try await until("the services") { order.picture != nil }
        XCTAssertEqual(order.stop(limit: model.studio?.limit), "Off, because your spending limit is $0.")
        XCTAssertTrue(backend.names("studio.make").isEmpty)
    }

    func testAnotherTakeIsChosenAsOneStep() async throws {
        let (model, backend) = try await openStudio { fake in
            let takes: [[String: Any]] = [["orderId": "o-1", "take": 1, "path": "/dev/null/a.mp3"], ["orderId": "o-2", "take": 2, "path": "/dev/null/b.mp3"]]
            fake.setTakes(takes, scene: "s1", part: "voice")
        }
        XCTAssertEqual(model.takes(of: "s1").first?.takes?.count, 2)
        model.choose(take: "o-2", part: "voice", scene: "s1")
        await model.settled()
        XCTAssertEqual((backend.scenes[0]["picked"] as? [String: Any])?["voice"] as? String, "o-2")
        XCTAssertEqual(model.undoTitle, "Undo Choose a Take")
        model.undo()
        await model.settled()
        XCTAssertNil((backend.scenes[0]["picked"] as? [String: Any])?["voice"])
    }

    func testAKindOfVideoSendsOnlyWhatWasChanged() {
        let base = ClipsStudioList.Series(id: "science", title: "Science", language: "en", voice: .init(accountId: "this-mac", provider: "macos", model: "system", name: "Daniel"))
        let new = KindDraft(base: base, isNew: true)
        XCTAssertEqual(new.problem, "Give it a name.")
        new.title = "Deep sea"
        new.madePictures = false
        XCTAssertNil(new.problem)
        XCTAssertEqual([new.params.from, new.params.title, new.params.madePictures], ["science", "Deep sea", "never"])
        XCTAssertNil(new.params.id)
        XCTAssertNil(new.params.language)
        XCTAssertNil(new.params.voice)
        let change = KindDraft(base: base, isNew: false)
        XCTAssertEqual(change.params.id, "science")
        XCTAssertNil(change.params.from)
        change.licences = []
        XCTAssertEqual(change.problem, "Take at least one licence.")
    }

    // MARK: Making

    private func job(_ id: String, _ kind: String, _ state: String, _ message: String? = nil) throws -> ClipsJob {
        let fields: [String: Any] = ["id": id, "kind": kind, "label": "", "state": state, "message": message as Any? ?? NSNull(), "progress": NSNull(), "target": ["clipId": "studio-venuse"], "result": NSNull()]
        return try JSONDecoder().decode(ClipsJob.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    private func ready(_ backend: StudioFake) {
        backend.scenes = Array(backend.scenes.prefix(5))
        backend.studio["needs"] = (backend.studio["needs"] as? [[String: Any]] ?? []).filter { ($0["scene"] as? String ?? "") < "s6" }
        backend.setNeeds { $0["state"] = "to-make" }
    }

    func testMakeSpeaksFirstAndThenJoinsWithoutASecondClick() async throws {
        let (model, backend) = try await openStudio(prepare: ready)
        XCTAssertEqual(model.next, .make)
        backend.made = ["jobs": ["a", "b"], "bill": NSNull()]
        let first = try job("a", "studio.part", "done"), second = try job("b", "studio.part", "done")
        // The first voice is ready before the call that asked for it is answered.
        backend.beforeAnswer["studio.make"] = { [weak model] in model?.hear(first) }
        model.make()
        try await until("the second voice") { model.waiting == ["b"] }
        XCTAssertTrue(backend.names("studio.build").isEmpty)
        backend.setNeeds { $0["state"] = "have" }
        model.hear(second)
        try await until("the movie") { !backend.names("studio.build").isEmpty }
        guard case .working = model.next else { return XCTFail("it works") }
        model.hear(try job("build-1", "studio.build", "done"))
        try await until("the end") { !model.isWorking }
        XCTAssertNil(model.failure)
    }

    func testAVoiceThatFailsStopsTheMovieAndNamesItsReason() async throws {
        let (model, backend) = try await openStudio(prepare: ready)
        backend.made = ["jobs": ["a"], "bill": NSNull()]
        model.make()
        try await until("the voice") { model.waiting == ["a"] }
        backend.setNeeds { need in
            guard need["scene"] as? String == "s2" else { return need["state"] = "have" }
            need["state"] = "asks"
            need["why"] = "The voice Zuzana is not on this Mac."
        }
        model.hear(try job("a", "studio.part", "failed", "no"))
        try await until("the reason") { model.failure != nil }
        XCTAssertTrue(backend.names("studio.build").isEmpty)
        XCTAssertEqual(model.rows[1].trouble?.words, "The voice did not work. The voice Zuzana is not on this Mac.")
        XCTAssertEqual(model.next, .again("s2"))
    }

    func testWorkByHandInTheClipIsAskedAboutFirst() async throws {
        let (model, backend) = try await openStudio { backend in
            self.ready(backend)
            backend.setNeeds { $0["state"] = "have" }
            backend.build = ["status": "confirm", "clipId": "studio-venuse", "movedSec": 1.2, "lost": ["a caption"], "touched": ["s2"], "question": "One caption would go."]
        }
        model.make()
        try await until("the question") { model.question != nil }
        XCTAssertFalse(model.isWorking)
        backend.build = ["status": "started", "jobId": "build-1", "clipId": "studio-venuse"]
        model.buildAnyway()
        try await until("the build") { backend.names("studio.build").count == 2 }
        XCTAssertEqual(backend.names("studio.build").last?["confirmed"] as? Bool, true)
    }

    // MARK: The page

    func testAnOlderServiceIsNamedAndNothingIsAsked() async throws {
        let backend = try StudioFake(file: Self.file)
        backend.methods = ["studio.list", "studio.get"]
        let (model, _) = try await openStudio(backend)
        model.takeOut("s1")
        model.make()
        model.answer("s1", true)
        XCTAssertEqual(model.rows.count, 7)
        XCTAssertEqual(told.count, 3)
        XCTAssertEqual(Set(backend.calls.map(\.name)).subtracting(["studio.list", "studio.get", "clip.get"]), [])
    }

    /// The large key had no letter, so without a pointer nobody could go on.
    func testTheLetterCDoesWhatTheLargeKeySays() async throws {
        let (model, _) = try await openStudio()
        XCTAssertEqual(model.nextAct?.title, "Fix sentence 6")
        XCTAssertTrue(StudioKey.step.run(on: model))
        XCTAssertEqual(model.chosen, "s6")
        XCTAssertTrue(model.showsSource)
        XCTAssertEqual(model.nextAct?.title, "Put 93 in")
    }

    func testTheKeysWalkChangeAndGoBack() async throws {
        let (model, _) = try await openStudio()
        XCTAssertTrue(StudioKey.down.run(on: model))
        XCTAssertEqual(model.chosen, "s2")
        XCTAssertTrue(StudioKey.source.run(on: model))
        XCTAssertTrue(model.showsSource)
        XCTAssertTrue(StudioKey.edit.run(on: model))
        XCTAssertEqual(model.draft?.scene, "s2")
        XCTAssertTrue(StudioKey.close.run(on: model))
        XCTAssertNil(model.draft)
        XCTAssertTrue(StudioKey.close.run(on: model))
        XCTAssertFalse(model.showsSource)
        XCTAssertTrue(model.isOpen)
        XCTAssertTrue(StudioKey.close.run(on: model))
        XCTAssertFalse(model.isOpen)
        XCTAssertFalse(StudioKey.close.run(on: model), "in the list Esc belongs to the window")
        XCTAssertTrue(StudioKey.edit.run(on: model))
        XCTAssertEqual(model.openId, "venuse")
    }

    /// The list is a wall of posters, so all four arrows walk it, and a question that was asked is not offered again.
    func testTheArrowsWalkThePostersAndAnAskedQuestionGoes() async throws {
        func row(_ id: String, _ question: String) -> [String: Any] { ["id": id, "question": question, "revision": 1, "series": "one", "language": "cs", "sentences": 0, "clipId": NSNull()] }
        let raw: [String: Any] = ["videos": [row("a", "Kolik váží mrak?"), row("b", "B?"), row("c", "C?"), row("d", "D?")], "series": [Any]()]
        let backend = try StudioFake(file: Self.file)
        backend.answer("studio.list", raw)
        let model = StudioModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults, voices: StudioVoices(silent: true))
        await model.read()
        model.columns = 3
        XCTAssertEqual(model.chosenVideo, "a")
        for (key, next) in [(StudioKey.source, "b"), (.down, "d"), (.up, "a"), (.source, "b"), (.closeSource, "a"), (.closeSource, "a")] {
            XCTAssertTrue(key.run(on: model))
            XCTAssertEqual(model.chosenVideo, next)
        }
        XCTAssertFalse(model.isOpen, "an arrow opens nothing")
        XCTAssertFalse(StudioKey.step.run(on: model), "the list has no next step")
        let asked = try XCTUnwrap(model.list.value).videos.map(\.question)
        XCTAssertEqual((0..<3).map { StudioModel.isAsked($0, in: asked) }, [false, true, false], "the question about the cloud was asked in Czech")
    }

    // MARK: Voices

    private func job(_ state: String, _ progress: Any = NSNull(), message: String? = nil, details: String? = nil) throws -> ClipsJob {
        let fields: [String: Any] = ["id": "job-voice", "kind": "voice.load", "label": "Loading", "progress": progress, "state": state,
                                     "message": message as Any? ?? NSNull(), "details": details as Any? ?? NSNull(),
                                     "target": ["url": "supertonic/supertonic-3"], "result": NSNull()]
        return try JSONDecoder().decode(ClipsJob.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    private func waitForModel(_ need: inout [String: Any]) {
        need.merge(["state": "asks", "orderId": NSNull(), "waitsForModel": true, "why": "The voice model Supertonic 3 is not on this Mac yet. It is 380.5 MB."]) { _, new in new }
    }

    func testARecordingThatSpeaksOtherWordsIsSaidOnItsSentence() async throws {
        let why = "The own recording speaks other words than the sentence has now"
        let (model, _) = try await openStudio { backend in
            self.ready(backend)
            backend.setNeeds { need in if need["part"] as? String == "voice", need["scene"] as? String == "s2" { need.merge(["state": "asks", "orderId": NSNull(), "why": why]) { _, new in new } } }
        }
        XCTAssertEqual(model.rows.compactMap(\.trouble), [.init(part: "voice", words: why, canRepeat: false)])
        XCTAssertEqual(model.next, .again("s2"))
    }

    func testAPickedVoiceWithoutItsModelIsLoadedByTheKeyBesideItsSize() async throws {
        let (model, backend) = try await openStudio { backend in
            self.ready(backend)
            backend.setNeeds { need in if need["part"] as? String == "voice" { self.waitForModel(&need) } }
        }
        try await until("the voices") { !model.voiceChoices.isEmpty }
        XCTAssertEqual(model.voiceChoices.map(\.title), ["Woman, Supertonic 3", "Man, Supertonic 3"])
        XCTAssertTrue(backend.names("studio.loadVoice").isEmpty, "a download never starts by itself")

        model.speak(with: model.voiceChoices[1].voice)
        try await until("the voice of the script") { model.voiceChoice?.voice.name == "M1" }
        let change = try XCTUnwrap(backend.names("studio.set").last?["change"] as? [String: Any])
        XCTAssertEqual((change["voice"] as? [String: Any])?["provider"] as? String, "supertonic")
        XCTAssertEqual(model.voiceLine, .missing(model: "Supertonic 3", size: "380.5 MB", failure: nil))
        XCTAssertNotNil(model.nextAct?.off, "nothing is made before the model is here")
        XCTAssertEqual(model.rows.compactMap(\.trouble), [], "one line under the voice says it, and each sentence keeps its own")

        model.loadVoice()
        XCTAssertEqual(model.voiceLine, .loading(model: "Supertonic 3", share: nil), "the line answers the click at once")
        try await until("the call") { model.voiceJob != nil }
        let asked = try XCTUnwrap(backend.names("studio.loadVoice").first)
        XCTAssertEqual([asked["provider"] as? String, asked["model"] as? String], ["supertonic", "supertonic-3"])
        XCTAssertEqual(asked["confirmed"] as? Bool, true)
        model.hear(try job("running", 0.42))
        XCTAssertEqual(model.voiceLine, .loading(model: "Supertonic 3", share: 0.42))
        backend.answer("job.cancel", ["job": ["id": "job-voice", "kind": "voice.load", "label": "Loading", "progress": NSNull(), "state": "cancelled", "message": NSNull(), "target": ["url": "supertonic/supertonic-3"], "result": NSNull()] as [String: Any]])
        model.stopVoice()
        try await until("the stop") { !backend.names("job.cancel").isEmpty }
        model.hear(try job("cancelled"))
        XCTAssertEqual(model.voiceLine, .missing(model: "Supertonic 3", size: "380.5 MB", failure: nil))

        backend.answer("studio.voices", ["voices": [["voice": ["accountId": "this-mac", "provider": "supertonic", "model": "supertonic-3", "name": "M1"], "title": "Man, Supertonic 3",
                                                     "group": "post", "note": "A post says that the voice is made by AI.", "missing": NSNull()] as [String: Any]]])
        model.hear(try job("done", 1))
        try await until("the model is here") { model.voiceLine == .note("A post says that the voice is made by AI.") }
        XCTAssertNil(model.voiceJob)
    }

    func testAFailedVoiceSaysWhatTheProgramSaidAndCanBeTriedAgain() async throws {
        let lost = ClipsFailure(sentence: "Clips did not answer.", detail: "studio.voices: the socket closed")
        let (model, backend) = try await openStudio { backend in
            self.ready(backend)
            backend.failures["studio.voices"] = lost
            var video = backend.studio["video"] as? [String: Any] ?? [:], series = video["series"] as? [String: Any] ?? [:]
            series["voice"] = ["accountId": "this-mac", "provider": "supertonic", "model": "supertonic-3", "name": "M1"]
            video["series"] = series
            backend.studio["video"] = video
        }
        try await until("the failure of the list") { model.voiceLine == .unread(lost) }

        backend.failures["studio.voices"] = nil
        model.readVoicesAgain()
        try await until("the voices") { model.voiceLine == .missing(model: "Supertonic 3", size: "380.5 MB", failure: nil) }

        let refused = ClipsFailure(sentence: "All work is stopped.", detail: "studio.loadVoice answered -32002")
        backend.failures["studio.loadVoice"] = refused
        model.loadVoice()
        try await until("the refusal") { model.voiceLine == .missing(model: "Supertonic 3", size: "380.5 MB", failure: refused) }

        model.hear(try job("failed", message: "The model did not load.", details: "sha256 of model.onnx is wrong"))
        XCTAssertEqual(model.voiceLine, .missing(model: "Supertonic 3", size: "380.5 MB", failure: .init(sentence: "The model did not load.", detail: "sha256 of model.onnx is wrong")))
    }

    func testAGoneVoiceIsSaidOnceAndNothingIsMadeWithAnother() async throws {
        let why = "The voice \"Alice\" is not on this Mac. Choose another voice."
        let (model, backend) = try await openStudio { backend in
            self.ready(backend)
            backend.setNeeds { need in if need["part"] as? String == "voice" { self.waitForModel(&need) } }
            var video = backend.video, series = video["series"] as? [String: Any] ?? [:]
            series["voice"] = ["accountId": "this-mac", "provider": "zonos3", "model": "zonos3-mini", "name": "alice-0a1b2c"]
            video["series"] = series
            backend.video = video
            backend.studio["voiceName"] = "Alice"
            backend.studio["voiceProblem"] = why
        }
        XCTAssertEqual(model.voiceLine, .unusable(why))
        XCTAssertEqual(model.nextAct?.off, why)
        XCTAssertEqual(model.rows.compactMap(\.trouble), [], "once under the voice, never on each sentence")

        // Every sentence is spoken: the voice is still gone, and the video can be made.
        backend.setNeeds { need in need["waitsForModel"] = nil; need["state"] = "have" }
        await model.readVideo()
        XCTAssertEqual(model.voiceLine, .unusable(why))
        XCTAssertNil(model.voiceStops)
    }

    func testTheVoicesWindowOpensFromTheMenuAndItsChangesShowWhenHeComesBack() async throws {
        let (model, backend) = try await openStudio { self.ready($0) }
        let reads = { backend.names("studio.voices").count }
        let before = reads()
        model.cameBack()
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(reads(), before, "nothing changed, so nothing is read")

        var opened = 0
        model.openVoicesWindow = { _ in opened += 1 }
        model.openVoices()
        model.cameBack()
        try await until("the voices are read again") { reads() > before }
        XCTAssertEqual(opened, 1)

        var said: ClipsWindowModel.Notice?
        model.tell = { said = $0 }
        model.openVoicesWindow = { $0(CocoaError(.executableNotLoadable)) }
        model.openVoices()
        XCTAssertEqual(said?.text, "The Voices window did not open.")
        XCTAssertTrue(said?.detail?.isEmpty == false, "why it did not open is behind the notice")
    }

    /// Pictures of the page in its states, for CLIPS_VOICE_PICTURES=<folder>. Nothing is on the screen.
    func testPicturesOfTheVoiceLine() async throws {
        guard let folder = ProcessInfo.processInfo.environment["CLIPS_VOICE_PICTURES"] else { throw XCTSkip("pictures, for CLIPS_VOICE_PICTURES=<folder>") }
        let answers = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: Self.file)) as? [String: Any])
        let cues = try JSONDecoder().decode(SpeechCue.Answer.self, from: Data(contentsOf: Self.root.appendingPathComponent("src/utils/ai/voices/__fixtures__/cues.json"))).cues
        let more = Data(#"[{"id":"emphasis","group":"Words","title":"Stress","about":"","before":"*","after":"*"},{"id":"laugh","group":"Sounds","title":"Laugh","about":"","before":"[laugh] ","after":""}]"#.utf8)
        let everyCue = try cues + JSONDecoder().decode([SpeechCue].self, from: more)
        for (name, isMissing, isLoading) in [("missing", true, false), ("loading", true, true), ("there", false, false), ("cues", false, false), ("cues-all", false, false), ("cues-failed", false, false)] {
            var all = answers
            var studio = try XCTUnwrap(all["studio.get"] as? [String: Any]), video = try XCTUnwrap(studio["video"] as? [String: Any]), series = try XCTUnwrap(video["series"] as? [String: Any])
            series["voice"] = ["accountId": "this-mac", "provider": "supertonic", "model": "supertonic-3", "name": "F1"]
            video["series"] = series
            studio["video"] = video
            studio["needs"] = (studio["needs"] as? [[String: Any]] ?? []).map { need -> [String: Any] in
                var need = need
                if need["part"] as? String == "voice" {
                    need["state"] = "to-make"
                    need["orderId"] = NSNull()
                    need["why"] = NSNull()
                    if isMissing { self.waitForModel(&need) }
                }
                return need
            }
            all["studio.get"] = studio
            if !isMissing {
                var voices = try XCTUnwrap((all["studio.voices"] as? [String: Any])?["voices"] as? [[String: Any]])
                voices = voices.map { $0.merging(["missing": NSNull()]) { _, new in new } }
                all["studio.voices"] = ["voices": voices]
            }
            let pages = URL(fileURLWithPath: folder).appendingPathComponent("\(name).json")
            try JSONSerialization.data(withJSONObject: all).write(to: pages)
            let sizes = [(NSSize(width: 1440, height: 900), NSAppearance.Name.darkAqua), (NSSize(width: 1100, height: 720), .darkAqua),
                         (NSSize(width: 1440, height: 900), .aqua), (NSSize(width: 1100, height: 720), .aqua)]
            for (size, appearance) in sizes {
                let backend = try fixture()
                backend.pages = try PagesFixture(file: pages)
                let shell = ShellModel(work: ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults))
                shell.start()
                shell.go(.studio)
                shell.studio.open("venuse")
                try await until("the voices") { !shell.studio.rows.isEmpty && !shell.studio.voiceChoices.isEmpty }
                if isLoading { shell.studio.hear(try job("running", 0.42)) }
                if name.hasPrefix("cues") {
                    shell.studio.voices.cues = { _ in
                        if name == "cues-failed" { throw ClipsFailure(sentence: "Clips did not answer. Try it again.") }
                        return name == "cues" ? cues : everyCue
                    }
                    shell.studio.edit("s1")
                    shell.studio.type("[whisper] " + (shell.studio.draft?.say ?? ""))
                }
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

    func testTheOpenVideoKeepsItsLayoutAtEachSize() async throws {
        let backend = try fixture()
        backend.pages = try PagesFixture(file: Self.file)
        let shell = ShellModel(work: ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults))
        shell.start()
        shell.go(.studio)
        shell.studio.open("venuse")
        try await until("the video") { !shell.studio.rows.isEmpty }
        let window = ClipsWindow.makeWindow(shell: shell, size: NSSize(width: 1440, height: 900))
        window.alphaValue = 0
        window.setFrameOrigin(NSPoint(x: -4000, y: -4000))
        window.orderBack(nil)
        defer { window.orderOut(nil) }
        for round in 0..<40 {
            window.setContentSize([NSSize(width: 1100, height: 720), NSSize(width: 1240, height: 800), NSSize(width: 2200, height: 1300)][round % 3])
            switch round % 6 {
            case 0: shell.studio.step(1)
            case 1: shell.studio.showsSource.toggle()
            case 2: shell.studio.edit(shell.studio.chosen)
            case 3: shell.studio.draft = nil
            case 4: shell.studio.edit(nil)
            default: shell.studio.draft = nil
            }
            window.layoutIfNeeded()
            if round % 3 == 0 { await Task.yield() }
        }
        XCTAssertEqual(shell.studio.rows.count, 7)
        shell.go(.studio)
        XCTAssertFalse(shell.studio.isOpen, "a click on the place goes back to all videos")
    }

    func testAThingStandsOnItsCardAndNeverFarOverIt() {
        for image in [CGSize(width: 300, height: 300), CGSize(width: 100, height: 900), CGSize(width: 900, height: 200), CGSize(width: 255, height: 314)] {
            let place = StudioCard.place(image, on: CGSize(width: 86, height: 66), over: 12)
            XCTAssertGreaterThanOrEqual(place.minY, -12)
            XCTAssertGreaterThanOrEqual(place.maxY, 60, "no ground shows under it")
            XCTAssertLessThanOrEqual(place.width, 86)
        }
    }

    func testTheDollarIsReadable() throws {
        let window = try XCTUnwrap(ClipsSkin.cutouts.values[.window]), ground = try XCTUnwrap(ClipsSkin.cutouts.values[.second]), field = try XCTUnwrap(ClipsSkin.cutouts.values[.field])
        XCTAssertGreaterThanOrEqual(window.dark.contrast(on: ground.dark.over(field.dark)), 4.5)
        XCTAssertGreaterThanOrEqual(window.light.contrast(on: ground.light.over(field.light)), 4.5)
    }
}
