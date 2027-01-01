import GenesisKitEditing
import SwiftUI
import XCTest
@testable import GenesisToolsRecorder

/// The Cut and Words tools: what the words say can go, and pieces that change their place or become one.
@MainActor
final class RecorderCutPageTests: XCTestCase {
    private func words(_ said: [(String, Double, Double)], fillers: [String: FillerLevel] = [:]) -> TranscriptLineWords {
        .init(start: said[0].1, end: said.last!.2, text: said.map(\.0).joined(separator: " "), words: said.map { word, start, end in
            let fold = word.lowercased().trimmingCharacters(in: .punctuationCharacters)
            return .init(word: word, fold: fold, start: start, end: end, estimated: false, filler: fillers[fold])
        })
    }

    private let whole = [EditProject.Clip(id: "a", fromUs: 0, toUs: 20_000_000)]

    private func cuts(_ lines: [TranscriptLineWords], _ clips: [EditProject.Clip], over: Double = 0.6, airMs: Double = 100, level: FillerLevel = .sounds) -> WordCuts {
        WordCuts(lines, clips: clips, over: over, airMs: airMs, level: level)
    }

    // MARK: What can go

    func testAPauseIsTheSilenceBetweenTwoWordsWithAirAtBothEnds() {
        let lines = [words([("One", 1, 1.4), ("two", 1.5, 2)]), words([("three", 4, 4.5), ("four", 5, 5.4)])]
        XCTAssertEqual(cuts(lines, whole).spans[.pauses], [2_100_000..<3_900_000])
        XCTAssertEqual(cuts(lines, whole, over: 0.4).spans[.pauses]?.count, 2)
        XCTAssertEqual(cuts(lines, whole).seconds(.pauses), 1.8, accuracy: 0.0001)
        // Alice still talks while the other one is silent.
        let both = [lines[0], lines[1], words([("meanwhile", 1.8, 3.8)])]
        XCTAssertEqual(cuts(both, whole).count(.pauses), 0)
    }

    /// The cut already took the middle of a pause, and the air at both ends covers what is left of it.
    func testAPauseWhoseMiddleIsCutAlreadyHasNothingToCut() {
        let lines = [words([("One", 0.5, 1)]), words([("two", 2, 2.5)])]
        let kept = [EditProject.Clip(id: "a", fromUs: 0, toUs: 1_300_000), EditProject.Clip(id: "b", fromUs: 1_700_000, toUs: 20_000_000)]
        XCTAssertEqual(cuts(lines, kept, airMs: 300).count(.pauses), 0)
    }

    func testAPauseThatIsCutAlreadyIsNotCountedAgain() {
        let lines = [words([("One", 1, 2)]), words([("two", 4, 5)])]
        let kept = [EditProject.Clip(id: "a", fromUs: 0, toUs: 2_100_000), EditProject.Clip(id: "b", fromUs: 3_900_000, toUs: 20_000_000)]
        XCTAssertEqual(cuts(lines, kept).count(.pauses), 0)
        let half = cuts(lines, [EditProject.Clip(id: "b", fromUs: 3_000_000, toUs: 20_000_000)])
        XCTAssertEqual(half.count(.pauses), 1, "a second of it still plays")
        XCTAssertEqual(half.seconds(.pauses), 0.9, accuracy: 0.0001, "and only that is counted")
    }

    func testFillersThatStandTogetherAreOneCutAndEachWordCounts() {
        let lines = [words([("Ehm", 0, 0.3), ("hm", 0.3, 0.5), ("so", 0.5, 1), ("like", 1, 1.3), ("this", 1.3, 2)], fillers: ["ehm": .sounds, "hm": .sounds, "like": .all])]
        XCTAssertEqual(cuts(lines, whole).spans[.fillers], [0..<500_000])
        XCTAssertEqual(cuts(lines, whole).count(.fillers), 2)
        XCTAssertEqual(cuts(lines, whole, level: .all).count(.fillers), 3)
        XCTAssertEqual(cuts(lines, whole, level: .all).spans[.fillers]?.count, 2)
        XCTAssertEqual(cuts(lines, [EditProject.Clip(id: "a", fromUs: 900_000, toUs: 20_000_000)], level: .all).count(.fillers), 1, "the first ones are cut out")
    }

    func testAWordSaidTwiceIsASlipOnlyWithoutAComma() {
        let lines = [words([("that", 0, 0.2), ("that", 0.3, 0.5), ("no,", 1, 1.2), ("no", 1.3, 1.5), ("a", 2, 2.1), ("a", 2.2, 2.3)])]
        XCTAssertEqual(cuts(lines, whole).spans[.twice], [0..<300_000], "the first one goes with the breath after it; one letter is no word")
    }

    func testTheWordsOfTheServiceSayWhichOnesAreFillers() throws {
        let line = try JSONDecoder().decode(TranscriptLineWords.self, from: Data(#"{"start":0,"end":1,"text":"ehm so","plays":0,"words":[{"word":"ehm","fold":"ehm","start":0,"end":0.4,"estimated":true,"filler":"sounds"},{"word":"so","fold":"so","start":0.5,"end":1,"estimated":true}]}"#.utf8))
        XCTAssertEqual(line.words.map(\.filler), [.sounds, nil])
    }

    func testAKindWithNothingToCutHasNoTile() {
        let calm = cuts([words([("One", 1, 1.4), ("two", 1.5, 2)])], whole)
        XCTAssertEqual(WordCutTiles.found(calm), [])
        XCTAssertEqual(WordCutTiles.found(cuts([words([("that", 1, 1.4), ("that", 3, 4)])], whole)), [.pauses, .twice])
    }
    // MARK: The text

    func testAParagraphEndsWhereHeStopsToTalk() {
        let lines = [words([("One", 0, 1)]), words([("two", 1.2, 2)]), words([("three", 4, 5)])]
        XCTAssertEqual(TranscriptPaper.paragraphs(lines), [0..<2, 2..<3])
        let long = (0..<30).map { (at: Int) -> TranscriptLineWords in
            let start = Double(at), last = at % 10 == 9 ? "end." : "next"
            return words([("word", start, start + 0.5), (last, start + 0.5, start + 0.9)])
        }
        XCTAssertEqual(TranscriptPaper.paragraphs(long), [0..<20, 20..<30], "a long one ends with a sentence")
        XCTAssertEqual(TranscriptPaper.paragraphs([]), [])
    }

    func testTheTextShowsWhatACorrectedLineSaysNow() throws {
        let line = try JSONDecoder().decode(TranscriptLineWords.self, from: Data(#"{"start":0,"end":4,"text":"so na vic ehm teta","plays":0,"words":[{"word":"so","fold":"so","start":0,"end":0.4,"estimated":true},{"word":"na","fold":"na","start":0.5,"end":1,"estimated":true,"now":"navic"},{"word":"vic","fold":"vic","start":1,"end":2,"estimated":true,"now":""},{"word":"ehm","fold":"ehm","start":2,"end":3,"estimated":true,"hidden":true},{"word":"teta","fold":"teta","start":3,"end":4,"estimated":true}]}"#.utf8))
        XCTAssertEqual(line.words.map(\.reads), ["so", "navic", "", "ehm", "teta"])
        XCTAssertEqual(line.words.map(\.isHidden), [false, false, false, true, false])
        XCTAssertEqual(line.written(as: [0: ["so", "na", "vic", "ehm", "Greta"]]).words.map(\.reads), ["so", "navic", "", "ehm", "Greta"], "the name from the list, and the correction before it")
        XCTAssertEqual(line.written(as: [0: ["so", "Greta"]]), line, "another number of words says nothing about each one")

        let model = model()
        model.lineWords = [line]
        model.pick(WordPlace(line: 0, word: 1), extending: false)
        XCTAssertEqual(model.pickedSpan, 500_000..<2_000_000, "a word that stands for two takes the time of both")
        model.heard = [0: ["so", "na", "vic", "ehm", "Greta"]]
        XCTAssertEqual(model.lineWords?[0].words.last?.reads, "Greta")
    }

    func testAShiftClickChoosesEveryWordUpToIt() {
        let model = model()
        model.lineWords = [words([("One", 0, 1), ("two", 1, 2)]), words([("three", 6, 7), ("four", 7, 8)])]
        model.pick(WordPlace(line: 0, word: 1), extending: false)
        model.pick(WordPlace(line: 1, word: 0), extending: true)
        XCTAssertEqual(model.picked.map(\.word), ["two", "three"])
        XCTAssertEqual(model.pickedSpan, 1_000_000..<7_000_000)
        model.pick(WordPlace(line: 0, word: 1), extending: false)
        XCTAssertEqual(model.picked.map(\.word), ["two"], "a plain click starts again")
        model.pick(WordPlace(line: 0, word: 1), extending: false)
        XCTAssertNil(model.pickedWords)
        model.pickLines(0..<2)
        XCTAssertEqual(model.picked.count, 4)
        model.stepBack()
        XCTAssertNil(model.pickedWords, "Esc lets the words go before the tool")
    }

    func testCorrectedWordsTakeThePlaceOfTheChosenOnes() {
        XCTAssertEqual(EditorModel.corrected(["to", "the", "sea", "side"], 2...3, " seaside "), "to the seaside")
        XCTAssertEqual(EditorModel.corrected(["um", "yes"], 0...0, ""), "yes")
    }

    // MARK: Playing a part

    func testPartsApartPlayOneAfterAnotherAndNothingBetweenThem() {
        // Pieces in another order put a choice of words at two places of the movie.
        let parts = EditorModel.playParts([1_000_000..<2_000_000, 4_000_000..<5_000_000], durationUs: 6_000_000)
        XCTAssertEqual(parts, [1_000_000..<2_000_000, 4_000_000..<5_000_000])
        XCTAssertEqual(EditorModel.playStep(1_500_000, parts, at: 0), .wait)
        XCTAssertEqual(EditorModel.playStep(2_000_000, parts, at: 0), .next)
        XCTAssertEqual(EditorModel.playStep(5_000_000, parts, at: 1), .stop)
        XCTAssertEqual(EditorModel.playStep(100_000, parts, at: 1), .gone, "a hand seeked away")
        XCTAssertEqual(EditorModel.playParts([0..<2_000_000, 2_000_000..<3_000_000, 5_000_000..<9_000_000], durationUs: 6_000_000),
                       [0..<3_000_000, 5_000_000..<6_000_000], "parts that touch are one, and the movie ends them")
    }

    func testANewPlayEndsTheWatchOfTheOneBefore() throws {
        let model = model()
        model.player.isMuted = true
        model.play(fromUs: 0, untilUs: 2_000_000)
        let first = try XCTUnwrap(model.playWatch)
        model.play(fromUs: 10_000_000, untilUs: 12_000_000)
        XCTAssertTrue(first.isCancelled, "the end of the old part must not stop the new one")
        model.playWatch?.cancel()
        model.player.pause()
    }

    // MARK: The picture behind a crop

    func testTheReadOfAnEarlierPullDoesNotLandInALaterOne() async throws {
        let picture = { (width: Int) -> CGImage in
            CGContext(data: nil, width: width, height: 1, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!.makeImage()!
        }
        let preview = CropPreview()
        let slow = preview.read {
            try? await Task.sleep(for: .milliseconds(120))
            return picture(1)
        }
        let fast = preview.read { picture(2) }
        XCTAssertNil(preview.picture, "a new pull shows nothing of the old one")
        await fast.value
        await slow.value
        XCTAssertEqual(preview.picture?.width, 2)
        preview.forget()
        XCTAssertNil(preview.picture)
    }

    // MARK: Pieces

    private func model(_ clips: [EditProject.Clip]? = nil) -> EditorModel { link(clips).0 }

    private func link(_ clips: [EditProject.Clip]? = nil) -> (EditorModel, FakeServiceLink) {
        var project = EditProject.whole(video: "/none.mp4", durationUs: 20_000_000, width: 1920, height: 1080, cursor: nil, recording: nil)
        project.clips = clips ?? [.init(id: "a", fromUs: 0, toUs: 4_000_000), .init(id: "b", fromUs: 5_000_000, toUs: 9_000_000), .init(id: "c", fromUs: 9_000_000, toUs: 20_000_000)]
        let link = FakeServiceLink(project: project)
        return (EditorModel.on(link, store: ProjectStore(url: FileManager.default.temporaryDirectory.appendingPathComponent("cut-\(UUID().uuidString).json"))), link)
    }

    func testAPieceMovesInTheOrderAndStaysInsideIt() {
        let (model, link) = link()
        model.selection = .clip("b")
        model.moveSelectionInTime(byUs: -100_000)
        XCTAssertEqual(link.sentTags, ["moveClip"])
        XCTAssertEqual(link.sentOps[0]["to"] as? Int, 0)
        model.movePiece("a", by: -1)
        XCTAssertEqual(link.sentOps.count, 1, "the first one is not sent")
        XCTAssertEqual(model.notice, "This is the first piece.")
    }

    func testTwoPiecesBecomeOneOnlyInTheOrderOfTheMovie() throws {
        let ordered = model(), pair = try XCTUnwrap(ordered.pieceToJoin("a", next: true))
        XCTAssertEqual(EditorModel.joinOps(pair.first, pair.second), [.deleteClip(.init(clip: "b")), .trim(.init(clip: "a", to: 9))])
        XCTAssertNil(ordered.pieceToJoin("c", next: true))
        XCTAssertNotNil(ordered.pieceToJoin("c", next: false))
        let turned = model([.init(id: "b", fromUs: 5_000_000, toUs: 9_000_000), .init(id: "a", fromUs: 0, toUs: 4_000_000)])
        XCTAssertNil(turned.pieceToJoin("b", next: true), "one piece plays forwards")
        // "b" was moved behind "c": one piece of "a" and "c" would play it a second time.
        let moved = model([.init(id: "a", fromUs: 0, toUs: 4_000_000), .init(id: "c", fromUs: 9_000_000, toUs: 20_000_000), .init(id: "b", fromUs: 5_000_000, toUs: 9_000_000)])
        XCTAssertNil(moved.pieceToJoin("a", next: true))
        XCTAssertNil(moved.pieceToJoin("c", next: false))
        XCTAssertNil(moved.pieceToJoin("b", next: false))
        XCTAssertNil(EditorModel.joinSays(.init(id: "b", fromUs: 5_000_000, toUs: 9_000_000), .init(id: "c", fromUs: 9_000_000, toUs: 20_000_000)))
        XCTAssertEqual(EditorModel.joinSays(.init(id: "a", fromUs: 0, toUs: 4_000_000, speed: 2), .init(id: "b", fromUs: 5_000_000, toUs: 9_000_000)),
                       "One piece now: 1.0 s between them play again, and all of it plays at 2×.")
    }

    func testAPressOnAPieceAndThenSplitLeavesNoPieceOfNothing() {
        let (model, link) = link()
        model.clock.outUs = 4_050_000
        model.splitAtPlayhead()
        XCTAssertEqual(link.sentTags, [])
        XCTAssertEqual(model.notice, "The playhead is at the edge of a piece. Put it where the piece shall be split.")
        model.clock.outUs = 6_000_000
        model.splitAtPlayhead()
        XCTAssertEqual(link.sentTags, ["split"])
    }

    func testAWordThatTakesAPauseWithItSaysSo() {
        XCTAssertTrue(EditorModel.takesMore(31_020_000..<35_560_000, than: "netráp."), "4.5 s for one word")
        XCTAssertFalse(EditorModel.takesMore(0..<1_400_000, than: "ne"), "somebody may draw a word out")
        XCTAssertFalse(EditorModel.takesMore(0..<4_000_000, than: "a sentence of several words"))
    }

    func testAPartComesBackWithAsLittleElseAsPossible() {
        let clips = model().project.clips
        XCTAssertNil(EditorModel.bringBackOps(fromUs: 1_000_000, toUs: 2_000_000, clips: clips), "it plays")
        XCTAssertEqual(EditorModel.bringBackOps(fromUs: 4_100_000, toUs: 4_300_000, clips: clips), [.trim(.init(clip: "a", to: 4.3))])
        XCTAssertEqual(EditorModel.bringBackOps(fromUs: 4_700_000, toUs: 4_900_000, clips: clips), [.trim(.init(clip: "b", from: 4.7))])
        // A cut takes some air beside the word. The word alone brought back left a hole of 40 ms and two pieces.
        XCTAssertEqual(EditorModel.bringBackOps(fromUs: 4_000_000, toUs: 4_960_000, clips: clips), EditorModel.joinOps(clips[0], clips[1]), "the air comes back with the word")
        XCTAssertEqual(EditorModel.bringBackOps(fromUs: 4_050_000, toUs: 5_000_000, clips: clips), EditorModel.joinOps(clips[0], clips[1]))
        XCTAssertEqual(EditorModel.bringBackOps(fromUs: 4_000_000, toUs: 5_000_000, clips: clips), EditorModel.joinOps(clips[0], clips[1]), "nothing is left between them")
        XCTAssertEqual(EditorModel.bringBackOps(fromUs: 1_000_000, toUs: 2_000_000, clips: [.init(id: "b", fromUs: 5_000_000, toUs: 9_000_000)]), [.trim(.init(clip: "b", from: 1))])
        // Pieces of two speeds stay two: one of them grows over the hole and the air, and each keeps its speed.
        let paced: [EditProject.Clip] = [.init(id: "a", fromUs: 0, toUs: 4_000_000), .init(id: "b", fromUs: 5_000_000, toUs: 9_000_000, speed: 2)]
        XCTAssertEqual(EditorModel.bringBackOps(fromUs: 4_000_000, toUs: 4_960_000, clips: paced), [.trim(.init(clip: "a", to: 5))])
        XCTAssertEqual(EditorModel.bringBackOps(fromUs: 4_050_000, toUs: 5_000_000, clips: paced), [.trim(.init(clip: "b", from: 4))])
    }
}
