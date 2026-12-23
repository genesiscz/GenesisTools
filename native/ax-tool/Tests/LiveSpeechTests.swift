import XCTest
@testable import SnapshotSupport

final class LiveSpeechTests: XCTestCase {
    /// `levels`: loudness and how long it lasts, in steps of 20 ms.
    private func edges(_ levels: [(Double, Double)], pause: Double = 0.16, end: Double = 0.45) -> [(SpeechGate.Edge, Int)] {
        var gate = SpeechGate(pause: pause, end: end)
        var time = 0
        var found: [(SpeechGate.Edge, Int)] = []
        for (level, seconds) in levels {
            for _ in 0..<Int((seconds / 0.02).rounded()) {
                time += 20
                if let edge = gate.hear(level: level, seconds: 0.02) { found.append((edge, time)) }
            }
        }
        return found
    }

    func testASentencePausesAndEndsAfterItsLastSound() {
        let found = edges([(-62, 1), (-25, 0.5), (-62, 1)])
        XCTAssertEqual(found.map(\.0), [.began, .paused, .ended])
        XCTAssertEqual(found.map(\.1), [1060, 1660, 1960])
    }

    func testASentenceGoesOnAfterAPause() {
        let found = edges([(-62, 1), (-25, 0.4), (-62, 0.3), (-25, 0.4), (-62, 1)])
        XCTAssertEqual(found.map(\.0), [.began, .paused, .paused, .ended])
    }

    func testAClickAndTheNoiseOfTheRoomAreNoSpeech() {
        XCTAssertTrue(edges([(-62, 1), (-20, 0.04), (-62, 1)]).isEmpty)
        XCTAssertTrue(edges([(-40, 3), (-34, 2), (-40, 1)]).isEmpty)
        XCTAssertTrue(edges([(-80, 1), (-55, 1), (-80, 1)]).isEmpty)
    }

    func testALongSentenceDoesNotBecomeNoise() {
        XCTAssertEqual(edges([(-60, 1), (-25, 12), (-60, 1)]).map(\.0), [.began, .paused, .ended])
    }

    func testLoudnessOfSilenceAndOfAFullWave() {
        let full = [Int16](repeating: 32767, count: 100), none = [Int16](repeating: 0, count: 100)
        XCTAssertEqual(full.withUnsafeBufferPointer(loudness), 0, accuracy: 0.01)
        XCTAssertLessThan(none.withUnsafeBufferPointer(loudness), -100)
    }

    func testDigitalSilenceIsNotTheNoiseOfTheRoom() {
        XCTAssertTrue(edges([(-120, 1), (-45, 3)]).isEmpty)
        XCTAssertEqual(edges([(-120, 1), (-45, 1), (-20, 0.5), (-45, 1)]).map(\.0), [.began, .paused, .ended])
    }

    /// Sound of a square wave with this loudness, in dB below full scale.
    private func sound(_ level: Double, _ seconds: Double) -> [Int16] {
        let height = Int16(pow(10, level / 20) * 32768)
        return (0..<Int(seconds * 16_000)).map { $0 % 2 == 0 ? height : -height }
    }

    func testPiecesOfAnySizeAreHeardInWholeSteps() {
        var gate = SpeechGate(pause: 0.16, end: 0.45)
        // Three steps and one sample that is almost silent, far softer than the room.
        let room = sound(-40, 961.0 / 16_000).dropLast() + [3]
        var found: [SpeechGate.Heard] = []
        for _ in 0..<50 { Array(room).withUnsafeBufferPointer { found += gate.hear($0, rate: 16_000) } }

        XCTAssertEqual(found, [])
    }

    func testAnEdgeHasTheTimeOfItsStepAndNotOfItsPiece() {
        var gate = SpeechGate(pause: 0.16, end: 0.45)
        let piece = sound(-62, 1) + sound(-25, 0.5) + sound(-62, 1) + sound(-25, 0.5)
        let found = piece.withUnsafeBufferPointer { gate.hear($0, rate: 16_000) }

        XCTAssertEqual(found.map(\.edge), [.began, .paused, .ended, .began])
        XCTAssertEqual(found[1].end, 1.66, accuracy: 0.001)
        XCTAssertEqual(found[2].end, 1.96, accuracy: 0.001)
    }

    func testALateResultStaysWithItsSentence() {
        let first = HeardSentence(from: 1, languages: ["en"])
        first.end = 3
        let second = HeardSentence(from: 2.8, languages: ["en"])
        let both = [first, second]

        XCTAssertTrue(sentenceHeard(from: 1.2, to: 3, among: both) === first)
        XCTAssertTrue(sentenceHeard(from: 2.9, to: 4, among: both) === second)
        XCTAssertNil(sentenceHeard(from: 0, to: 0.5, among: both))
    }

    func testAReplyWaitsForEveryRecognizer() {
        var progress = ResultProgress()
        progress.note("en", finalizedThrough: 2)

        XCTAssertFalse(progress.covers(2, languages: ["en", "cs"]))
        progress.note("cs", finalizedThrough: 1.99)
        XCTAssertTrue(progress.covers(2, languages: ["en", "cs"]))
        XCTAssertFalse(progress.covers(.infinity, languages: ["en", "cs"]))
    }

    private func words(_ text: String, _ confidence: Double?) -> HeardWords {
        var words = HeardWords(from: 0)
        words.hear(text, from: 0, to: 1, confidence: confidence, final: true)
        return words
    }

    func testAnUncertainPieceIsReplacedAndAFinalOneStays() {
        var heard = HeardWords(from: 1)
        heard.hear("Yeah.", from: 0.2, to: 0.9, confidence: 0.3, final: true)
        heard.hear("Scroll", from: 1, to: 1.5, confidence: nil, final: false)
        heard.hear("Scroll down.", from: 1, to: 2, confidence: 0.9, final: true)
        heard.hear("No", from: 2, to: 2.4, confidence: nil, final: false)
        heard.hear("No, scroll up.", from: 2, to: 3, confidence: 0.8, final: true)
        heard.hear(".", from: 3, to: 3.2, confidence: nil, final: false)
        XCTAssertEqual(heard.text, "Scroll down. No, scroll up.")
        XCTAssertEqual(heard.confidence ?? 0, 0.846, accuracy: 0.001)
    }

    func testAResultOfStopsAloneDoesNotTakeTheWordsAway() {
        var heard = HeardWords(from: 1)
        heard.hear("Close this window.", from: 1, to: 2.5, confidence: nil, final: false)
        heard.hear("....", from: 1.2, to: 2.8, confidence: nil, final: true)
        XCTAssertEqual(heard.text, "Close this window.")
    }

    func testTheNoiseBeforeASentenceIsCutOff() {
        XCTAssertEqual(words("... Scroll down.", 1).text, "Scroll down.")
        XCTAssertEqual(words(". a. Click up.", 1).text, "Click up.")
        XCTAssertEqual(words("Yeah.. Duplicate.", 1).text, "Duplicate.")
        XCTAssertEqual(words("Yeah.", 1).text, "Yeah.")
        XCTAssertEqual(words("a new tab", 1).text, "a new tab")
        XCTAssertEqual(words("...", 1).text, "")
        XCTAssertEqual(words("$20 more", 1).text, "$20 more")
        XCTAssertEqual(words("-5 degrees", 1).text, "-5 degrees")
        XCTAssertEqual(words(". .5 seconds", 1).text, ".5 seconds")
    }

    func testTheRecognizerOfTheSpokenLanguageWins() {
        func winner(_ english: HeardWords, _ czech: HeardWords, order: [String] = ["en", "cs"]) -> String? {
            understood(["en": english, "cs": czech], prefer: order)
        }
        XCTAssertEqual(winner(words("Next tab.", 0.8), words("ne", nil)), "en")
        XCTAssertEqual(winner(words("Next tab.", 0.48), words("next", nil)), "en")
        XCTAssertEqual(winner(words("Scopiruito.", 0.62), words("zkopíruj to", nil)), "cs")
        XCTAssertEqual(winner(words("See, you don't.", 0.33), words("sjeď dolů", nil)), "cs")
        XCTAssertEqual(winner(words("", nil), words("další karta", nil)), "cs")
        XCTAssertNil(winner(words("", nil), words(".", nil)))
        let close = ["en": words("Click save.", 0.6), "cs": words("kolik safe", nil)]
        XCTAssertEqual(understood(close, prefer: ["en", "cs"]), "cs")
        XCTAssertEqual(understood(close, prefer: ["en", "cs"], last: "en"), "en")
    }

    func testASentenceThatStartsEarlyWaitsForTheEndOfTheOneBefore() {
        var replies = RepliesInOrder<String>()
        // The words before the first sentence, which never end.
        XCTAssertEqual(replies.add("noise", of: 0), ["noise"])
        XCTAssertEqual(replies.add(nil, of: 0, last: true), [])
        XCTAssertEqual(replies.add("start 1", of: 1), ["start 1"])
        XCTAssertEqual(replies.add("start 2", of: 2), [])
        XCTAssertEqual(replies.add("words 2", of: 2), [])
        XCTAssertEqual(replies.add("words 1", of: 1), ["words 1"])
        XCTAssertEqual(replies.add("end 1", of: 1, last: true), ["end 1", "start 2", "words 2"])
        XCTAssertEqual(replies.add("late 1", of: 1), [])
        XCTAssertEqual(replies.add("start 3", of: 3), [])
        XCTAssertEqual(replies.add("end 3", of: 3, last: true), [])
        // No word of this one was understood, and it still ends.
        XCTAssertEqual(replies.add(nil, of: 2, last: true), ["start 3", "end 3"])
        XCTAssertEqual(replies.add("start 4", of: 4), ["start 4"])
    }

    func testTheSurerEarWinsAndTheCarefulOneInDoubt() {
        XCTAssertEqual(surer(words("Click safe.", 0.5), words("Click save.", 0.8)).text, "Click save.")
        XCTAssertEqual(surer(words("Next tab.", 0.8), words("Next.", 0.4)).text, "Next tab.")
        XCTAssertEqual(surer(words("to..", 0.9), words("Open the next tab.", 0.8)).text, "Open the next tab.")
        XCTAssertEqual(surer(words("please, please.", 0.9), words("Close this window please.", 0.8)).text, "Close this window please.")
        XCTAssertEqual(surer(words("Click save.", 0.9), words("Click the save.", 0.8)).text, "Click save.")
        XCTAssertEqual(surer(words("sjeď dolů", nil), words("svět dolů", nil)).text, "sjeď dolů")
        XCTAssertEqual(surer(words("", nil), words("přibliž", nil)).text, "přibliž")
        // The other way round: the careful ear is right and the quick one heard noise, however sure it is.
        XCTAssertEqual(surer(words("Open the next tab.", 0.8), words("to..", 0.9)).text, "Open the next tab.")
        XCTAssertEqual(surer(words("přibliž", nil), words("", nil)).text, "přibliž")
    }

    func testAnEndedSentenceStaysUntilItIsReported() {
        let ended = (0..<4).map { number in
            let sentence = HeardSentence(number, from: Double(number), languages: ["en"])
            sentence.end = Double(number) + 0.5
            return sentence
        }
        let noise = HeardSentence(4, from: 4, languages: ["en"])
        XCTAssertEqual(sentencesKept(ended + [noise]).map(\.number), [0, 1, 2, 3])
        ended.forEach { $0.reported = true }
        ended[0].reported = false
        XCTAssertEqual(sentencesKept(ended).map(\.number), [0, 2, 3])
    }
}
