// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravelTests/Ask/ChatDictationTests.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
import AppKit
import XCTest
@testable import GenesisKitAIAssistantComponents

/// A microphone that hears what a test writes. No test opens the real one or asks for it.
@MainActor final class WrittenListener: DictationListening {
    var isAllowed = true
    var failure: (any Error)?
    private(set) var asked = 0
    private(set) var opened = 0
    private(set) var cancelled = 0
    private var out: AsyncStream<[DictationReading]>.Continuation?

    func allowed() async -> Bool {
        asked += 1
        return isAllowed
    }

    func start() async throws -> AsyncStream<[DictationReading]> {
        if let failure { throw failure }
        opened += 1
        let (stream, out) = AsyncStream<[DictationReading]>.makeStream()
        self.out = out
        return stream
    }

    func say(_ english: String, czech: String? = nil) {
        out?.yield([DictationReading(language: "en", text: english)]
            + (czech.map { [DictationReading(language: "cs", text: $0)] } ?? []))
    }

    func stop() async { out?.finish() }

    func cancel() {
        cancelled += 1
        out?.finish()
    }
}

/// What a test moves by hand.
@MainActor final class HandClock {
    var time: TimeInterval = 100
    var isBusy = false
}

/// An error as a listener of an app says it.
private struct NoModel: LocalizedError {
    var errorDescription: String? { "There is no speech model for this language." }
}

@MainActor
func dictation(_ listener: WrittenListener, _ hand: HandClock) -> ChatDictation {
    // The Czech reading wins when it holds "kde".
    ChatDictation(listener: listener,
                  pick: { readings, _ in
                      readings.first { $0.language == "cs" && $0.text.contains("kde") }?.language
                          ?? ChatDictation.longest(of: readings)
                  },
                  isMicrophoneBusy: { hand.isBusy }, appName: "Harbour", clock: { hand.time })
}

@MainActor
func waitFor(_ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
    for _ in 0..<400 {
        if condition() { return }
        try await Task.sleep(for: .milliseconds(5))
    }
    XCTFail("It did not happen", file: file, line: line)
}

@MainActor
final class ChatDictationTests: XCTestCase {
    private let listener = WrittenListener()
    private let hand = HandClock()
    private var words: [String] = []

    private func make() -> ChatDictation {
        let made = dictation(listener, hand)
        made.append = { [unowned self] in words.append($0) }
        return made
    }

    private func listen(_ dictation: ChatDictation) async throws {
        dictation.press()
        try await waitFor { dictation.phase == .listening }
    }

    private func hear(_ text: String, _ dictation: ChatDictation) async throws {
        listener.say(text)
        try await waitFor { dictation.preview == text }
    }

    func testASecondPressPutsTheWordsIn() async throws {
        let dictation = make()
        try await listen(dictation)
        try await hear("Where is the boat ticket?", dictation)
        dictation.press()
        await dictation.settled()
        XCTAssertEqual(words, ["Where is the boat ticket?"])
        XCTAssertEqual(dictation.phase, .idle)
    }

    func testTwoSecondsWithoutNewWordsEndIt() async throws {
        let dictation = make()
        try await listen(dictation)
        try await hear("Lamps of Lanterna", dictation)
        hand.time += 1.9
        dictation.check()
        XCTAssertEqual(dictation.phase, .listening)
        hand.time += 0.2
        dictation.check()
        await dictation.settled()
        XCTAssertEqual(words, ["Lamps of Lanterna"])
    }

    func testAMicrophoneThatHearsNothingCloses() async throws {
        let dictation = make()
        try await listen(dictation)
        hand.time += 9
        dictation.check()
        XCTAssertEqual(dictation.phase, .listening)
        hand.time += 2
        dictation.check()
        await dictation.settled()
        XCTAssertEqual(words, [])
        XCTAssertEqual(dictation.problem?.text, "I heard no words.")
    }

    func testAHeldShortcutRecordsUntilItIsReleased() async throws {
        let dictation = make()
        dictation.shortcutDown()
        try await waitFor { dictation.phase == .listening }
        try await hear("Orchard", dictation)
        hand.time += 30
        dictation.check()
        XCTAssertEqual(dictation.phase, .listening)
        dictation.shortcutReleased()
        await dictation.settled()
        XCTAssertEqual(words, ["Orchard"])
    }

    func testAShortPressOfTheShortcutGoesOnAndTheNextOneEnds() async throws {
        let dictation = make()
        dictation.shortcutDown()
        hand.time += 0.1
        dictation.shortcutReleased()
        try await waitFor { dictation.phase == .listening }
        try await hear("Meadow", dictation)
        dictation.shortcutDown()
        await dictation.settled()
        XCTAssertEqual(words, ["Meadow"])
    }

    func testTheLanguageThatKnowsTheWordsWins() async throws {
        let dictation = make()
        try await listen(dictation)
        listener.say("Gde is the invoice", czech: "kde je faktura")
        try await waitFor { !dictation.preview.isEmpty }
        dictation.press()
        await dictation.settled()
        XCTAssertEqual(words, ["kde je faktura"])
    }

    func testWithoutThePermissionNothingIsOpened() async throws {
        listener.isAllowed = false
        let dictation = make()
        dictation.press()
        await dictation.settled()
        XCTAssertEqual(listener.opened, 0)
        XCTAssertEqual(dictation.phase, .idle)
        XCTAssertEqual(dictation.problem?.opensSettings, true)
        XCTAssertTrue(try XCTUnwrap(dictation.problem?.text).hasPrefix("Harbour may not use"))
    }

    func testAnErrorOfTheListenerSaysItsOwnWords() async throws {
        listener.failure = NoModel()
        let dictation = make()
        dictation.press()
        await dictation.settled()
        XCTAssertEqual(dictation.problem?.text, "There is no speech model for this language.")
        XCTAssertEqual(dictation.phase, .idle)
    }

    func testDroppingItPutsNothingIn() async throws {
        let dictation = make()
        try await listen(dictation)
        try await hear("not this", dictation)
        XCTAssertTrue(dictation.cancel())
        XCTAssertFalse(dictation.cancel())
        await dictation.settled()
        XCTAssertEqual(words, [])
        XCTAssertEqual(listener.cancelled, 1)
    }

    func testABusyMicrophoneIsNotOpened() async throws {
        hand.isBusy = true
        let dictation = make()
        dictation.press()
        await dictation.settled()
        XCTAssertEqual(listener.asked, 0)
        XCTAssertEqual(dictation.problem?.text, dictation.busyWords)

        hand.isBusy = false
        try await listen(dictation)
        hand.isBusy = true
        dictation.check()
        XCTAssertEqual(dictation.phase, .idle)
        XCTAssertEqual(listener.cancelled, 1)
    }

    func testTheWordsStandAtTheCursorAndOneUndoTakesThemBack() async throws {
        let scroll = ChatTextView.scrollableTextView()
        scroll.frame = NSRect(x: 0, y: 0, width: 400, height: 100)
        // Never ordered in: nothing appears on a screen.
        let window = NSWindow(contentRect: scroll.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = scroll
        defer { window.close() }
        let field = try XCTUnwrap(scroll.documentView as? ChatTextView)
        field.allowsUndo = true
        field.string = "Ask about today"
        field.setSelectedRange(NSRange(location: 9, length: 0))
        let dictation = make()
        dictation.field = field

        try await listen(dictation)
        try await hear("the lamps", dictation)
        dictation.press()
        await dictation.settled()
        XCTAssertEqual(field.string, "Ask about the lamps today")
        XCTAssertEqual(words, [])

        try XCTUnwrap(field.undoManager).undo()
        XCTAssertEqual(field.string, "Ask about today")
    }
}
