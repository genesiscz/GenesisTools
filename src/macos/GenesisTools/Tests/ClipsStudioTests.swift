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
        model.tell = { [weak self] words, _ in self?.told.append(words) }
        await model.read()
        model.open("venuse")
        try await until("the video") { !model.rows.isEmpty }
        return (model, backend)
    }

    private func sign(_ model: StudioModel, _ id: String) -> StudioRow.Sign? { model.rows.first { $0.id == id }?.sign }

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
        XCTAssertEqual(code.components(separatedBy: "ClipsAPI.StudioYes.self").count - 1, 1, "one call, in payBill()")
        XCTAssertEqual(code.components(separatedBy: ".payBill()").count - 1, 1, "one key, the one with the price")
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

    /// Pictures of the page in its states, for CLIPS_VOICE_PICTURES=<folder>. Nothing is on the screen.
    func testPicturesOfTheVoiceLine() async throws {
        guard let folder = ProcessInfo.processInfo.environment["CLIPS_VOICE_PICTURES"] else { throw XCTSkip("pictures, for CLIPS_VOICE_PICTURES=<folder>") }
        let answers = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: Self.file)) as? [String: Any])
        for (name, isMissing, isLoading) in [("missing", true, false), ("loading", true, true), ("there", false, false), ("missing-and-making", true, false)] {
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
            for size in [NSSize(width: 1440, height: 900), NSSize(width: 1100, height: 720)] {
                let backend = try fixture()
                backend.pages = try PagesFixture(file: pages)
                let shell = ShellModel(work: ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults))
                shell.start()
                shell.go(.studio)
                shell.studio.open("venuse")
                try await until("the voices") { !shell.studio.rows.isEmpty && !shell.studio.voiceChoices.isEmpty }
                if isLoading { shell.studio.hear(try job("running", 0.42)) }
                if name == "missing-and-making" { shell.studio.hear(try learnJob("running", message: "Loading 5.2 GB", progress: 0.45)) }
                let window = QuietWindow(AnyView(ShellView(shell: shell)), size: size)
                defer { window.close() }
                window.window.appearance = NSAppearance(named: .darkAqua)
                await window.settle(3)
                let view = try XCTUnwrap(window.window.contentView)
                let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
                view.cacheDisplay(in: view.bounds, to: bitmap)
                try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: folder).appendingPathComponent("\(name)-\(Int(size.width)).png"))
            }
        }
    }

    // MARK: A voice of his own

    private func learnJob(_ state: String, message: Any = NSNull(), progress: Any = NSNull(), details: Any = NSNull(), result: Any = NSNull()) throws -> ClipsJob {
        let fields: [String: Any] = ["id": "job-learn", "kind": "voice.learn", "label": "Making the voice Alice", "progress": progress, "state": state,
                                     "message": message, "details": details, "target": ["url": "Alice"], "result": result]
        return try JSONDecoder().decode(ClipsJob.self, from: JSONSerialization.data(withJSONObject: fields))
    }

    private var madeVoice: [String: Any] {
        ["voice": ["accountId": "this-mac", "provider": "zonos3", "model": "zonos3-mini", "name": "alice-0a1b2c"], "title": "Alice, ZONOS3-Mini",
         "group": "own", "note": NSNull(), "missing": NSNull(), "learned": ["id": "alice-0a1b2c", "heldAt": NSNull()]]
    }

    /// The ways with a service that a person turned on.
    private var waysWithAService: [String: Any] {
        let hint = "1 to 2 minutes in a quiet room, without music. The recording is sent to elevenlabs.io."
        let here: [[String: Any]] = [("fingerprint", "Quick: the sound of the voice"), ("codes", "Exact: the voice as it speaks in the recording")].map {
            ["id": $0.0, "title": $0.1, "note": NSNull(), "hint": "20 to 30 seconds in a quiet room, without music. The recording is not kept.", "sendsTo": NSNull(), "missing": NSNull(), "why": NSNull()]
        }
        return ["ways": here + [["id": "elevenlabs", "title": "ElevenLabs: learned at the service", "note": "Takes one of the voices of your plan there.", "hint": hint, "sendsTo": "elevenlabs.io", "missing": NSNull(), "why": NSNull()]]]
    }

    /// The sheet with its ways, a recording, a name and a yes to whose voice it is.
    private func filled(_ model: StudioModel) async throws {
        model.openOwnVoice()
        try await until("the ways") { model.ownDraft?.ways.isEmpty == false }
        model.takeRecording(URL(fileURLWithPath: "/invented/talk.wav"))
        model.ownDraft?.name = " Alice "
        model.ownDraft?.consent = "own-voice"
    }

    func testAVoiceIsMadeOnlyWithAYesToWhoseItIsAndToTheSize() async throws {
        let (model, backend) = try await openStudio()
        model.openOwnVoice()
        try await until("the ways") { model.ownDraft?.ways.isEmpty == false }
        XCTAssertEqual(model.ownDraft?.ways.map(\.id), ["fingerprint", "codes"])
        XCTAssertFalse(model.canMakeVoice)
        model.takeRecording(URL(fileURLWithPath: "/invented/notes.txt"))
        XCTAssertNil(model.ownDraft?.file)
        XCTAssertEqual(model.ownDraft?.failure?.sentence, "“notes.txt” is not a recording.")
        model.takeRecording(URL(fileURLWithPath: "/invented/talk.wav"))
        XCTAssertNil(model.ownDraft?.failure)
        model.ownDraft?.name = " Alice "
        XCTAssertNil(model.ownDraft?.consent, "no choice is made for him")
        XCTAssertFalse(model.canMakeVoice)
        model.makeVoice()
        model.ownDraft?.consent = "written-consent"
        XCTAssertTrue(model.canMakeVoice)
        XCTAssertEqual(model.makeVoiceTitle, "Load 43.3 MB and make the voice")
        model.ownDraft?.way = "codes"
        XCTAssertEqual(model.makeVoiceTitle, "Load 5.2 GB and make the voice")
        model.ownDraft?.way = "fingerprint"
        XCTAssertTrue(backend.names("studio.learnVoice").isEmpty, "only the key sends it")

        model.makeVoice()
        XCTAssertEqual(model.voiceLine, .making(name: "Alice"), "the line answers the click at once")
        XCTAssertFalse(model.canMakeVoice, "no second voice beside it")
        try await until("the job") { model.ownRunning != nil }
        let asked = try XCTUnwrap(backend.names("studio.learnVoice").first)
        XCTAssertEqual(backend.names("studio.learnVoice").count, 1)
        XCTAssertEqual([asked["recording"] as? String, asked["name"] as? String, asked["way"] as? String, asked["consent"] as? String],
                       ["/invented/talk.wav", "Alice", "fingerprint", "written-consent"])
        XCTAssertNil(asked["sendsTo"], "nothing leaves this Mac")
        XCTAssertEqual(asked["loadsBytes"] as? Int, 45_385_728)
        XCTAssertEqual(asked["confirmed"] as? Bool, true)

        model.ownDraft = nil
        XCTAssertEqual(model.voiceLine, .making(name: "Alice"), "the sheet can be closed")
        model.hear(try learnJob("done", result: ["voice": madeVoice]))
        XCTAssertEqual(model.voiceLine, .made(name: "Alice"))
        XCTAssertTrue(backend.names("studio.set").isEmpty, "the video keeps its voice until a click")
        model.useMadeVoice()
        try await until("the change") { !backend.names("studio.set").isEmpty }
        let change = try XCTUnwrap(backend.names("studio.set").last?["change"] as? [String: Any])
        XCTAssertEqual((change["voice"] as? [String: Any])?["name"] as? String, "alice-0a1b2c")
    }

    func testAVoiceThatIsStoppedOrNotMadeSaysSoWhereHeIs() async throws {
        let (model, backend) = try await openStudio()
        try await filled(model)
        model.makeVoice()
        try await until("the job") { model.ownRunning != nil }
        backend.answer("job.cancel", ["job": ["id": "job-learn", "kind": "voice.learn", "label": "", "progress": NSNull(), "state": "cancelled", "message": NSNull(), "target": ["url": "Alice"], "result": NSNull()] as [String: Any]])
        model.stopOwnVoice()
        try await until("the stop") { !backend.names("job.cancel").isEmpty }
        model.hear(try learnJob("cancelled"))
        XCTAssertNil(model.learningName)
        XCTAssertNotNil(model.ownDraft, "the sheet keeps what he typed")
        XCTAssertNil(model.ownDraft?.failure)

        let failure = ClipsFailure(sentence: "The voice could not be made.", detail: "zonos3 ended with 1")
        model.hear(try learnJob("failed", message: failure.sentence, details: failure.detail))
        XCTAssertEqual(model.ownDraft?.failure, failure)
        model.ownDraft = nil
        model.hear(try learnJob("failed", message: failure.sentence, details: failure.detail))
        XCTAssertEqual(model.voiceLine, .notMade(failure))
        XCTAssertNil(model.loadLine)
    }

    func testTheKeyOfTheLoadStaysWhileANewVoiceIsMade() async throws {
        let (model, backend) = try await openStudio { backend in
            self.ready(backend)
            backend.setNeeds { need in if need["part"] as? String == "voice" { self.waitForModel(&need) } }
        }
        try await until("the voices") { !model.voiceChoices.isEmpty }
        model.speak(with: model.voiceChoices[1].voice)
        try await until("the voice of the script") { model.voiceChoice?.voice.name == "M1" }
        let load = StudioModel.VoiceLine.missing(model: "Supertonic 3", size: "380.5 MB", failure: nil)
        XCTAssertEqual([model.voiceLine, model.loadLine], [load, nil], "one line as long as there is one thing to say")

        try await filled(model)
        model.makeVoice()
        try await until("the job") { model.ownRunning != nil }
        XCTAssertEqual([model.voiceLine, model.loadLine], [.making(name: "Alice"), load])
        model.hear(try learnJob("done", result: ["voice": madeVoice]))
        XCTAssertEqual([model.voiceLine, model.loadLine], [.made(name: "Alice"), load])
        XCTAssertEqual(model.nextAct?.off, "Load the voice first. The key is beside its size.")
        XCTAssertTrue(backend.names("studio.loadVoice").isEmpty)
    }

    func testARecordingGoesToAServiceOnlyWithTheSiteThatHeRead() async throws {
        let (model, backend) = try await openStudio { backend in backend.answer("studio.ownVoice", self.waysWithAService) }
        try await until("the ways are known before the sheet opens") { model.ownWays.count == 3 }
        try await filled(model)
        XCTAssertEqual(model.ownDraft?.way, "fingerprint", "this Mac stands first")
        XCTAssertEqual(model.makeVoiceTitle, "Make the voice")
        model.ownDraft?.way = "elevenlabs"
        XCTAssertEqual(model.makeVoiceTitle, "Send and make the voice")
        XCTAssertEqual(model.ownDraft?.chosen?.hint, "1 to 2 minutes in a quiet room, without music. The recording is sent to elevenlabs.io.")
        XCTAssertTrue(backend.names("studio.learnVoice").isEmpty)
        model.makeVoice()
        try await until("the job") { model.ownRunning != nil }
        let asked = try XCTUnwrap(backend.names("studio.learnVoice").first)
        XCTAssertEqual([asked["way"] as? String, asked["sendsTo"] as? String], ["elevenlabs", "elevenlabs.io"])

        var held = madeVoice
        held["learned"] = ["id": "alice-0a1b2c", "heldAt": "ElevenLabs"]
        held["voice"] = ["accountId": "acc_voice", "provider": "elevenlabs", "model": "eleven_v4", "name": "v_new"]
        model.forgetVoice(try JSONDecoder().decode(ClipsStudio.VoiceChoice.self, from: JSONSerialization.data(withJSONObject: held)))
        try await until("the call") { !backend.names("studio.forgetVoice").isEmpty }
        XCTAssertEqual(backend.names("studio.forgetVoice").first?["id"] as? String, "alice-0a1b2c", "its own id, not the one at the service")
    }

    func testALoadSaysHowFarItIsAndItsFilesCanGo() async throws {
        let (model, backend) = try await openStudio { backend in
            backend.answer("studio.ownVoice", self.waysWithAService.merging(["learningFiles": ["bytes": 5_628_732_096, "size": "5.2 GB"]]) { $1 })
        }
        try await until("the files") { model.ownFiles != nil }
        XCTAssertTrue(model.canRemoveLearningFiles)
        try await filled(model)
        model.makeVoice()
        try await until("the job") { model.ownRunning != nil }
        XCTAssertFalse(model.canRemoveLearningFiles, "not while a voice is made with them")
        model.hear(try learnJob("running", message: "Loading 5.2 GB", progress: 0.456))
        XCTAssertEqual(model.makingWords, "Making the voice Alice. Loading 5.2 GB, 45 %.")
        model.hear(try learnJob("running", message: "Reading the recording"))
        XCTAssertEqual(model.makingWords, "Making the voice Alice. Reading the recording.")
        model.hear(try learnJob("cancelled"))
        XCTAssertNil(model.makingWords)

        backend.answer("studio.ownVoice", waysWithAService)
        backend.answer("studio.removeLearningFiles", [:])
        model.removeLearningFiles()
        try await until("they are gone") { model.ownFiles == nil }
        XCTAssertEqual(backend.names("studio.removeLearningFiles").first?["confirmed"] as? Bool, true)
    }

    func testAWayThatCannotLearnHereSaysWhyAndKeepsTheKeyOff() async throws {
        let (model, backend) = try await openStudio { backend in
            var ways = self.waysWithAService["ways"] as? [[String: Any]] ?? []
            ways[0]["why"] = "The program that learns a voice is not on this Mac yet."
            backend.answer("studio.ownVoice", ["ways": ways])
        }
        try await filled(model)
        XCTAssertFalse(model.canMakeVoice)
        model.ownDraft?.way = "elevenlabs"
        XCTAssertTrue(model.canMakeVoice, "one way that cannot learn does not stop the others")

        backend.answer("studio.ownVoice", ["ways": Array((self.waysWithAService["ways"] as? [[String: Any]] ?? []).prefix(2))])
        await model.readOwnVoice()
        XCTAssertEqual(model.ownDraft?.way, "fingerprint", "a service that was turned off is not chosen any more")
    }

    func testAGoneVoiceIsSaidOnceAndNothingIsMadeWithAnother() async throws {
        let why = "The voice \"Alice\" is not on this Mac. Choose another voice."
        let (model, backend) = try await openStudio { backend in
            self.ready(backend)
            backend.setNeeds { need in if need["part"] as? String == "voice" { self.waitForModel(&need) } }
            var video = backend.video, series = video["series"] as? [String: Any] ?? [:]
            series["voice"] = self.madeVoice["voice"]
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

        model.forgetVoice(try JSONDecoder().decode(ClipsStudio.VoiceChoice.self, from: JSONSerialization.data(withJSONObject: madeVoice)))
        try await until("the call") { !backend.names("studio.forgetVoice").isEmpty }
        let asked = try XCTUnwrap(backend.names("studio.forgetVoice").first)
        XCTAssertEqual(asked["id"] as? String, "alice-0a1b2c")
        XCTAssertEqual(asked["confirmed"] as? Bool, true)
    }

    /// Pictures of the sheet and of the line under the voice, for CLIPS_VOICE_PICTURES=<folder>. Nothing is on the screen.
    func testPicturesOfTheVoiceSheet() async throws {
        guard let folder = ProcessInfo.processInfo.environment["CLIPS_VOICE_PICTURES"] else { throw XCTSkip("pictures, for CLIPS_VOICE_PICTURES=<folder>") }
        for name in ["sheet-empty", "sheet-filled", "sheet-service", "sheet-failed", "sheet-working", "line-making", "line-ready"] {
            for size in [NSSize(width: 1440, height: 900), NSSize(width: 1100, height: 720)] {
                let backend = try fixture()
                var answers = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: Self.file)) as? [String: Any])
                if name == "sheet-service" { answers["studio.ownVoice"] = waysWithAService }
                let pages = URL(fileURLWithPath: folder).appendingPathComponent("\(name).json")
                try JSONSerialization.data(withJSONObject: answers).write(to: pages)
                backend.pages = try PagesFixture(file: pages)
                let shell = ShellModel(work: ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults))
                shell.start()
                shell.go(.studio)
                shell.studio.open("venuse")
                try await until("the video") { !shell.studio.rows.isEmpty && !shell.studio.ownWays.isEmpty }
                let studio = shell.studio
                studio.openOwnVoice()
                try await until("the ways") { studio.ownDraft?.ways.isEmpty == false }
                if name != "sheet-empty" {
                    studio.takeRecording(URL(fileURLWithPath: "/invented/my voice.wav"))
                    studio.ownDraft?.seconds = 24
                    studio.ownDraft?.name = "Alice"
                    studio.ownDraft?.consent = "own-voice"
                }
                if name == "sheet-service" { studio.ownDraft?.way = "elevenlabs" }
                if name == "sheet-failed" { studio.hear(try learnJob("failed", message: "The recording is too short. It has to be at least 5 seconds long.", details: "3.1 s of speech")) }
                if name == "sheet-working" || name == "line-making" { studio.hear(try learnJob("running", message: "Loading 5.2 GB", progress: 0.45)) }
                if name == "line-ready" { studio.hear(try learnJob("done", result: ["voice": madeVoice])) }
                if name.hasPrefix("line") { studio.ownDraft = nil }
                let page = ZStack {
                    ShellView(shell: shell)
                    if name.hasPrefix("sheet") {
                        Color.black.opacity(0.45)
                        OwnVoiceSheet(model: studio).clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                    }
                }
                let window = QuietWindow(AnyView(page), size: size)
                defer { window.close() }
                window.window.appearance = NSAppearance(named: .darkAqua)
                await window.settle(3)
                let view = try XCTUnwrap(window.window.contentView)
                let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
                view.cacheDisplay(in: view.bounds, to: bitmap)
                try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: folder).appendingPathComponent("\(name)-\(Int(size.width)).png"))
            }
        }

        let backend = try fixture()
        backend.pages = try PagesFixture(file: Self.file)
        let settings = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../../src/clips/lib/service/areas/settings/fixture.json").standardizedFileURL
        backend.pages?.add(try PagesFixture(file: settings))
        let shell = ShellModel(work: ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults))
        let window = QuietWindow(AnyView(SettingsView(shell: shell, tab: .who)), size: NSSize(width: 1000, height: 1100))
        defer { window.close() }
        window.window.appearance = NSAppearance(named: .darkAqua)
        await window.settle(3)
        let view = try XCTUnwrap(window.window.contentView)
        let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: bitmap)
        try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: folder).appendingPathComponent("settings-who.png"))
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
