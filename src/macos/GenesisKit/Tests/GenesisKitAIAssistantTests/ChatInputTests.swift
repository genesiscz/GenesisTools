//
//  ChatInputTests.swift
//
//  The rules of the field and of what stands around it: mentions, waiting questions, a deleted chat and the composer.
//

import AppKit
import GenesisKitAIBorder
import SwiftUI
import XCTest
@testable import GenesisKitAIAssistantComponents

@MainActor
final class ChatInputTests: XCTestCase {
    // MARK: - "@"

    func testAnAtSignOpensTheListOnlyAtTheStartOfAWord() {
        XCTAssertEqual(ChatMentions.typed(in: "@"), "")
        XCTAssertEqual(ChatMentions.typed(in: "what did @la"), "la")
        XCTAssertNil(ChatMentions.typed(in: "write to alice@exa"))
        XCTAssertNil(ChatMentions.typed(in: "/standup @la"), "a leading slash has the list")
        XCTAssertNil(ChatMentions.typed(in: "@ later"))
        XCTAssertEqual(ChatMentions.removing(from: "what did @la"), "what did ")
    }

    // MARK: - Waiting questions

    private func asked(_ queue: ChatQueue, _ chat: ChatID) -> [String] { queue[chat].map(\.question) }

    func testWaitingQuestionsGoInTheirOrderAndAFourthDoesNotFit() {
        var queue = ChatQueue()
        let chat = ChatID()
        for question in ["one", "two", "three"] { XCTAssertTrue(queue.add(ChatWaiting(question: question), to: chat)) }
        XCTAssertFalse(queue.add(ChatWaiting(question: "four"), to: chat))
        XCTAssertEqual(asked(queue, chat), ["one", "two", "three"])
        XCTAssertEqual(queue.next(for: chat, after: .complete)?.question, "one")
        XCTAssertEqual(asked(queue, chat), ["two", "three"])
        var smaller = ChatQueue(most: 1)
        XCTAssertTrue(smaller.add(ChatWaiting(question: "one"), to: chat))
        XCTAssertFalse(smaller.add(ChatWaiting(question: "two"), to: chat))
    }

    func testAfterAFailedAnswerTheQueueWaitsUnlessAQuestionJumped() {
        var queue = ChatQueue()
        let chat = ChatID()
        XCTAssertTrue(queue.add(ChatWaiting(question: "waits"), to: chat))
        XCTAssertNil(queue.next(for: chat, after: .failed))
        XCTAssertNil(queue.next(for: chat, after: .stopped))
        queue.jump(ChatWaiting(question: "now"), in: chat)
        XCTAssertEqual(queue.next(for: chat, after: .failed)?.question, "now")
        XCTAssertNil(queue.next(for: chat, after: .failed), "only the one that jumped")
    }

    func testADroppedChatLosesItsQueue() {
        var queue = ChatQueue()
        let chat = ChatID(), other = ChatID()
        XCTAssertTrue(queue.add(ChatWaiting(question: "one"), to: chat))
        XCTAssertTrue(queue.add(ChatWaiting(question: "two"), to: other))
        queue.drop(chat)
        XCTAssertEqual(queue.chats, [other])
    }

    // MARK: - A deleted chat

    func testADeletedChatIsWrittenDownAndErasedAtTheEnd() async throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "undo-\(UUID().uuidString)"))
        let keys = AssistantKeys(prefix: "test.")
        let store = ChatMemory()
        let chat = ChatID(), kept = ChatID()
        await store.create(chat, title: "Lanterna", at: Date())
        await store.create(kept, title: "Meadow", at: Date())
        ChatDeletion.note(chat, in: defaults, keys: keys)
        ChatDeletion.note(kept, in: defaults, keys: keys)
        ChatDeletion.forget(kept, in: defaults, keys: keys)
        XCTAssertEqual(ChatDeletion.waiting(in: defaults, keys: keys), [chat])
        let erased = await ChatDeletion.finish(in: store, defaults: defaults, keys: keys)
        XCTAssertEqual(erased, 1)
        XCTAssertEqual(ChatDeletion.waiting(in: defaults, keys: keys), [])
        let left = await store.chats(matching: "", updatedBefore: nil, limit: 10)
        XCTAssertEqual(left.map(\.title), ["Meadow"])
    }

    // MARK: - The composer

    func testARemovedChipDoesNotGoAlong() throws {
        var chips = ["tides.txt", "lamps.txt"].map {
            ChatChip(.file(AttachedFile(name: $0, text: "High tide at noon")), label: $0, symbol: "doc")
        }
        var values = ChatComposer.Values()
        values.chips = chips
        var actions = ChatComposer.Actions()
        actions.remove = { removed in chips.removeAll { $0.id == removed.id } }
        let composer = ChatComposer(draft: .constant(""), values: values, actions: actions)
        let lamps = try XCTUnwrap(composer.chipItems.first { $0.text == "lamps.txt" })
        lamps.remove()
        XCTAssertEqual(chips.map(\.label), ["tides.txt"])
    }

    @MainActor private final class Field {
        var draft: String
        var sent = 0
        init(_ draft: String) { self.draft = draft }
        var binding: Binding<String> { Binding(get: { self.draft }, set: { self.draft = $0 }) }
    }

    private func composer(_ field: Field, _ values: ChatComposer.Values = ChatComposer.Values()) -> ChatComposer {
        var actions = ChatComposer.Actions()
        actions.send = { field.sent += 1 }
        return ChatComposer(draft: field.binding, values: values, actions: actions)
    }

    func testTheDraftStaysWhenTheChatCannotSend() {
        var values = ChatComposer.Values()
        values.blocker = "No model is set up."
        let field = Field("Where is the boat ticket?")
        let composer = composer(field, values)
        XCTAssertFalse(composer.canSend)
        composer.perform(.send)
        XCTAssertEqual(field.draft, "Where is the boat ticket?")
        XCTAssertEqual(field.sent, 1, "the app gets Return and decides, as it can keep some things without a model")
    }

    func testAloneItIsAFieldWithASendButton() {
        let alone = composer(Field("a question"))
        XCTAssertFalse(alone.hasModels)
        XCTAssertNil(alone.rules)
        XCTAssertNil(alone.dictation)
        XCTAssertTrue(alone.canSend)
        XCTAssertFalse(composer(Field("  ")).canSend)
        var values = ChatComposer.Values()
        values.destination = ChatDestination(place: .thisMac, model: "lamp-1")
        XCTAssertTrue(composer(Field(""), values).hasModels)
    }
}
