// The rules of the session, with invented words. The cases come from Rewinder's tests of the habits.
import XCTest
import GenesisKitAIBorder
import GenesisKitAITestHelpers
@testable import GenesisKitAIAssistant
@testable import GenesisKitAIAssistantComponents

@MainActor
final class ChatHabitsSessionTests: XCTestCase {
    private let suite = "genesiskit.assistant.habits.\(UUID().uuidString)"
    private var defaults: UserDefaults { UserDefaults(suiteName: suite)! }
    private let keys = AssistantKeys(prefix: "invented.")
    private var routines: [String] = []
    private var started: [(String, Int)] = []
    private static let question = "What is left on Orchard?"

    override func tearDown() { UserDefaults().removePersistentDomain(forName: suite) }

    /// A chat that already holds the question on the days before today.
    private func make(daysBefore: [Int], words: String = question) async throws -> (AssistantDesk, ChatShelf) {
        let kept = ChatMemory()
        for days in daysBefore {
            let chat = ChatID()
            let time = Date().addingTimeInterval(-Double(days) * 86_400)
            await kept.create(chat, title: words, at: time)
            try await kept.append(ChatMessage(role: .person, text: words, created: time), to: chat)
        }
        let shelf = ChatShelf(kept: kept, doNotSave: { false }, mask: { $0 }, keys: keys)
        var setup = AssistantSetup.inventedApp(talker: ScriptedChat(store: shelf, step: .zero) { [] }, store: shelf)
        setup.runEvery = { _ in }
        setup.habits = ChatHabits(store: shelf, defaults: defaults, keys: keys,
                                  isRoutine: { [unowned self] in routines.contains($0) },
                                  start: { [unowned self] in started.append(($0, $1)) })
        return (AssistantDesk(setup), shelf)
    }

    private func ask(_ session: AssistantDesk, _ words: String = question) async {
        session.open.draft = words
        session.open.send()
        await session.settled()
    }

    func testTheSameWordsOnAThirdDayOfferARoutine() async throws {
        let (session, _) = try await make(daysBefore: [1, 2], words: "what is left  on orchard")
        await ask(session, "WHAT is left on Orchard?")
        let habit = try XCTUnwrap(session.open.habit)
        XCTAssertEqual(habit.days, 3)
        XCTAssertEqual(habit.answer, session.open.entries.last?.id)
        session.open.runHabit()
        XCTAssertNil(session.open.habit)
        XCTAssertEqual(started.map(\.0), ["WHAT is left on Orchard?"])
        XCTAssertEqual(started.map(\.1), [habit.minutes])
    }

    func testTwoDaysAreNotEnoughAndADayCountsOnce() async throws {
        let (session, _) = try await make(daysBefore: [1, 1, 1])
        await ask(session)
        XCTAssertNil(session.open.habit)
    }

    func testAQuestionThatHasItsRoutineIsNotOffered() async throws {
        routines = ["what is left on orchard"]
        let (session, _) = try await make(daysBefore: [1, 2])
        await ask(session)
        XCTAssertNil(session.open.habit)
    }

    func testNotNowIsForGoodAndKeepsNoWords() async throws {
        let (session, _) = try await make(daysBefore: [1, 2])
        await ask(session)
        session.open.dismissHabit()
        let kept = try XCTUnwrap(defaults.stringArray(forKey: keys.notNow))
        XCTAssertEqual(kept, [ChatHabits.digest("what is left on orchard")])
        defaults.removeObject(forKey: keys.offered)
        await ask(session)
        XCTAssertNil(session.open.habit)
    }

    func testAPrivateChatIsNeitherCountedNorOffered() async throws {
        let (session, shelf) = try await make(daysBefore: [1, 2])
        session.newChat(isPrivate: true)
        await ask(session)
        XCTAssertNil(session.open.habit)
        XCTAssertNil(defaults.object(forKey: keys.offered))
        let counted = try await shelf.questions(since: .distantPast)
        XCTAssertEqual(counted.count, 2)
    }
}
