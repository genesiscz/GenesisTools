// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravelTests/Ask/ChatVoiceTests.swift at 2027-01-02T02:14:02+01:00 at commit hash dd0335a77497a3320ee3d2f8b2b1de2672182a5a
import SwiftUI
import XCTest
@testable import GenesisKitAIAssistantComponents

/// Stands in for the voice of macOS. No test speaks.
@MainActor final class WrittenSpeaker: ChatSpeaking {
    var voices: Set<String> = ["en", "cs"]
    private(set) var spoken: [(text: String, language: String)] = []
    private(set) var stops = 0
    private var done: (@MainActor @Sendable () -> Void)?

    func speak(_ text: String, language: String, done: @escaping @MainActor @Sendable () -> Void) -> Bool {
        guard voices.contains(language) else { return false }
        spoken.append((text, language))
        self.done = done
        return true
    }

    func finish() { done?() }
    func stop() { stops += 1 }
}

@MainActor
final class ChatVoiceTests: XCTestCase {
    private let speaker = WrittenSpeaker()

    func testTheNumbersAndTheMarksAreNotSpoken() {
        let answer = """
            ## Lanterna
            - You wrote to **alice** about the lamps [1][2].
            - See [the offer](https://example.com/offer), and `make build` [3, 4].

            | Day | Time |
            | --- | ---: |
            | Monday | 2 h |
            """
        XCTAssertEqual(SpokenText.of(answer), """
            Lanterna
            You wrote to alice about the lamps.
            See the offer, and make build.

            Day, Time
            Monday, 2 h
            """)
    }

    func testTheVoiceIsThatOfTheLanguageOfTheAnswer() {
        let voice = ChatVoice(speaker: speaker)
        voice.toggle(UUID(), text: "Yesterday you wrote to alice about the lamps of the Lanterna project.")
        voice.toggle(UUID(), text: "Včera jste psali Alici o lampách pro projekt Lanterna a domluvili termín.")
        XCTAssertEqual(speaker.spoken.map(\.language), ["en", "cs"])
    }

    func testOneAnswerAtATime() {
        let voice = ChatVoice(speaker: speaker)
        let first = UUID(), second = UUID()
        voice.toggle(first, text: "The first answer about the lamps.")
        voice.toggle(second, text: "The second answer about the lamps.")
        XCTAssertEqual(voice.speaking, second)
        XCTAssertEqual(speaker.stops, 1)
        voice.toggle(second, text: "The second answer about the lamps.")
        XCTAssertNil(voice.speaking)
        XCTAssertEqual(speaker.spoken.count, 2)
    }

    func testAVoiceThatIsDoneReadsNothingMore() {
        let voice = ChatVoice(speaker: speaker)
        voice.toggle(UUID(), text: "The lamps of the Lanterna project.")
        speaker.finish()
        XCTAssertNil(voice.speaking)
        XCTAssertFalse(voice.stop())
    }

    func testALanguageWithoutAVoiceSaysSo() {
        speaker.voices = []
        let voice = ChatVoice(speaker: speaker)
        let answer = UUID()
        voice.toggle(answer, text: "The lamps of the Lanterna project.")
        XCTAssertNil(voice.speaking)
        XCTAssertEqual(voice.missing?.answer, answer)
    }

    /// A row that was built before the voice started would go on offering "Read Aloud".
    func testARowIsBuiltAgainWhenTheVoiceStarts() async throws {
        let voice = ChatVoice(speaker: speaker)
        let answer = UUID()
        var built: [Bool] = []
        let host = NSHostingView(rootView: ChatVoiceWatch(voice: voice) {
            let isSpeaking = voice.speaking == answer
            let _ = built.append(isSpeaking)
            Text(isSpeaking ? "Stop Reading" : "Read Aloud")
        })
        host.frame = NSRect(x: 0, y: 0, width: 200, height: 40)
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(built.last, false)
        voice.toggle(answer, text: "The lamps of the Lanterna project.")
        for _ in 0..<50 where built.last != true {
            try await Task.sleep(for: .milliseconds(20))
            host.layoutSubtreeIfNeeded()
        }
        XCTAssertEqual(built.last, true)
    }
}


