// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravelTests/Ask/ChatFrameTests.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatListAndPickerTests.swift
//
//  The headings of the list by age, and the words of the model and effort pickers. A part of the app's tests of the frame.
//

import Foundation
import GenesisKitAIBorder
import XCTest
@testable import GenesisKitAIAssistantComponents

@MainActor
final class ChatShortModelNameTests: XCTestCase {
    func testANarrowPlaceDropsTheCompanyAndNeverAVersion() {
        let claude = "Claude (Anthropic)"
        XCTAssertEqual(ChatModelWords.short("Claude Opus 5.6", provider: claude), "Opus 5.6")
        XCTAssertEqual(ChatModelWords.short("Claude 3.5 Sonnet", provider: claude), "Claude 3.5 Sonnet")
        XCTAssertEqual(ChatModelWords.short("Gemini 3 Pro", provider: "Gemini (Google)"), "Gemini 3 Pro")
        XCTAssertEqual(ChatModelWords.short("GPT-5.6", provider: "GPT (OpenAI)"), "GPT-5.6")
        XCTAssertEqual(ChatModelWords.short("Invented Large", provider: claude), "Invented Large")
    }
}

final class ChatListAndPickerTests: XCTestCase {
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Prague")!
        calendar.locale = Locale(identifier: "en_US")
        return calendar
    }

    private func date(_ year: Int, _ month: Int, _ day: Int, _ hour: Int = 12) -> Date {
        calendar.date(from: DateComponents(year: year, month: month, day: day, hour: hour))!
    }


    private func chat(_ title: String, _ updated: Date) -> ChatSummary {
        ChatSummary(id: ChatID(), title: title, created: updated, updated: updated, messages: 2)
    }

    func testTheListIsGroupedByAge() {
        let now = date(2026, 12, 20, 15)
        let chats = [
            chat("now", date(2026, 12, 20, 1)), chat("late yesterday", date(2026, 12, 19, 23)),
            chat("two days", date(2026, 12, 18)), chat("a week", date(2026, 12, 13)),
            chat("eight days", date(2026, 12, 12)), chat("november", date(2026, 11, 3)),
            chat("last year", date(2025, 11, 3)),
        ]
        let groups = ChatListGroup.of(chats, now: now, calendar: calendar)
        XCTAssertEqual(groups.map(\.title),
                       ["Today", "Yesterday", "Previous 7 days", "December", "November", "November 2025"])
        XCTAssertEqual(groups.map { $0.chats.map(\.title) },
                       [["now"], ["late yesterday"], ["two days", "a week"], ["eight days"], ["november"], ["last year"]])
        XCTAssertTrue(ChatListGroup.of([], now: now, calendar: calendar).isEmpty)
    }

    func testTheLevelsHaveWordsAPersonReads() {
        XCTAssertEqual(["off", "low", "medium", "high", "xhigh", "max", "minimal"].map(EffortWords.word),
                       ["Off", "Low", "Medium", "High", "Extra high", "Max", "Minimal"])
    }

    func testMoreThoughtFillsMoreBars() {
        let five = ["low", "medium", "high", "xhigh", "max"]
        XCTAssertEqual(five.map { EffortWords.bars($0, in: five).filled }, [1, 2, 3, 4, 5])
        let two = ["off", "low", "high"]
        XCTAssertEqual(two.map { EffortWords.bars($0, in: two).filled }, [0, 2, 3])
        XCTAssertEqual(EffortWords.bars("high", in: two).total, 3)
        XCTAssertEqual(EffortWords.bars("", in: five).filled, 0)
    }

    func testTheNextLevelComesAroundToTheLightest() {
        let levels = ["low", "medium", "high"]
        XCTAssertEqual(EffortWords.next(after: "low", in: levels), "medium")
        XCTAssertEqual(EffortWords.next(after: "high", in: levels), "low")
        XCTAssertEqual(EffortWords.next(after: nil, in: levels), "low")
        XCTAssertNil(EffortWords.next(after: "low", in: []))
    }

    private func choice(_ provider: String, _ model: String, problem: String? = nil,
                        place: ChatDestination.Place = .internet("Acme")) -> ChatChoice {
        ChatChoice(id: .init(provider: provider, model: model), name: "\(provider): \(model)",
                   destination: ChatDestination(place: place, model: provider, problem: problem),
                   provider: provider.capitalized, model: model)
    }

    func testTheSearchOfThePickerLooksAtProviderAndModel() {
        let choices = [choice("acme", "Swift Nine"), choice("acme", "Slow Two"), choice("birch", "Swift One")]
        XCTAssertEqual(ProviderGroup.of(choices).map(\.name), ["Acme", "Birch"])
        XCTAssertEqual(ProviderGroup.of(choices).first?.choices.count, 2)
        XCTAssertEqual(ProviderGroup.of(choices, matching: "swift").flatMap(\.choices).map(\.id.model),
                       ["Swift Nine", "Swift One"])
        XCTAssertEqual(ProviderGroup.of(choices, matching: "BIRCH one").flatMap(\.choices).count, 1)
        XCTAssertTrue(ProviderGroup.of(choices, matching: "nothing").isEmpty)
    }

    func testAProviderSaysWhatItCanDo() {
        let missing = "Add your Acme API key under the settings of the app."
        let silent = "The server at 127.0.0.1:11434 did not answer."
        XCTAssertEqual(ProviderState.of([choice("a", "x")]).state, .ready)
        XCTAssertNil(ProviderState.of([choice("a", "x", problem: silent), choice("a", "y")]).reason)
        XCTAssertEqual(ProviderState.of([choice("a", "x", problem: missing)]).state, .needsKey)
        XCTAssertEqual(ProviderState.of([choice("a", "x", problem: silent, place: .program("Ollama"))]).state,
                       .notRunning)
        let other = ProviderState.of([choice("a", "x", problem: "Acme stopped answering.")])
        XCTAssertEqual(other.state, .unavailable)
        XCTAssertEqual(other.reason, "Acme stopped answering.")
    }

    func testTheWindowOfAModelIsShort() {
        XCTAssertEqual(ChatModelWords.window(1_000_000), "1M")
        XCTAssertEqual(ChatModelWords.window(200_000), "200K")
        XCTAssertEqual(ChatModelWords.window(4_096), "4K")
        XCTAssertNil(ChatModelWords.window(nil))
    }

    func testTheFooterWordsAboutWhatWasLeftOut() {
        XCTAssertEqual(AssistantWords.standard.leftOut(["Notes", "Mail"]), "Left out for this model: Notes, Mail")
        XCTAssertEqual(AssistantWords.standard.chatGoes("Tide"), "“Tide” goes away.")
        XCTAssertEqual(AssistantWords.standard.moreSources(3), "Show 3 more sources")
    }
}
