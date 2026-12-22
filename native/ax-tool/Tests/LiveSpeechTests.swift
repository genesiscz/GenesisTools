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

    func testTheNoiseBeforeASentenceIsCutOff() {
        XCTAssertEqual(words("... Scroll down.", 1).text, "Scroll down.")
        XCTAssertEqual(words(". a. Click up.", 1).text, "Click up.")
        XCTAssertEqual(words("Yeah.. Duplicate.", 1).text, "Duplicate.")
        XCTAssertEqual(words("Yeah.", 1).text, "Yeah.")
        XCTAssertEqual(words("a new tab", 1).text, "a new tab")
        XCTAssertEqual(words("...", 1).text, "")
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

    func testTheSurerEarWinsAndTheCarefulOneInDoubt() {
        XCTAssertEqual(surer(words("Click safe.", 0.5), words("Click save.", 0.8)).text, "Click save.")
        XCTAssertEqual(surer(words("Next tab.", 0.8), words("Next.", 0.4)).text, "Next tab.")
        XCTAssertEqual(surer(words("sjeď dolů", nil), words("svět dolů", nil)).text, "sjeď dolů")
        XCTAssertEqual(surer(words("", nil), words("přibliž", nil)).text, "přibliž")
    }
}
