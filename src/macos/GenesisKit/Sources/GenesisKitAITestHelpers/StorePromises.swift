//
//  StorePromises.swift
//  GenesisKitAITestHelpers
//
//  The check of what `ChatStoring` promises, for the tests of every store.
//

import Foundation
import GenesisKitAIBorder

public enum StorePromises {
    /// The promises that the store broke, as sentences that start with their number. An empty list is a good store.
    /// It checks the promises 2 to 6. Promise 1 needs a failure inside the store, so a store tests that one itself.
    /// `known` are two sources that the store keeps, and `foreign` is one of a kind that it does not know. The store
    /// is an empty one of the test: the check creates a chat, erases `known[0]` and deletes the chat.
    public static func broken(of store: any ChatStoring, known: [SourceRef], foreign: SourceRef) async throws -> [String] {
        precondition(known.count >= 2, "the check needs two sources")
        var broken: [String] = []
        let now = Date()
        let chat = ChatID()
        try await store.create(chat, title: "Invented", at: now)
        func add(_ text: String, _ number: Int, _ source: SourceRef, cited: Bool) async throws -> UUID {
            let message = ChatMessage(role: .model, text: text, created: now,
                                      used: [UsedSource(number: number, source: source, time: now, isCited: cited)])
            try await store.append(message, to: chat)
            return message.id
        }
        func read(_ id: UUID) async throws -> ChatMessage? { try await store.messages(of: chat).first { $0.id == id } }
        let cited = try await add("one", 1, known[0], cited: true)
        let uncited = try await add("two", 2, known[0], cited: false)
        let other = try await add("three", 3, known[1], cited: true)
        do {
            let strange = try await read(add("four", 4, foreign, cited: true))
            if strange?.text != "four" { broken.append("5: an answer with a source of another kind lost its words") }
            if strange?.used.map(\.source) != [foreign] { broken.append("5: a source of another kind was dropped in silence") }
        } catch ChatStoreError.cannotKeep {
            if try await store.messages(of: chat).count != 3 { broken.append("5: a refused message was stored in part") }
        }
        try await store.sourcesErased([known[0]])
        for id in [cited, uncited] {
            let after = try await read(id)
            if after?.text != "" || after?.state != .removed { broken.append("2: an answer kept its words after the erase") }
            if after?.used.isEmpty != true || after?.marked != nil { broken.append("2: an answer kept its sources or marks") }
        }
        if try await read(other)?.text != "three" { broken.append("2: an answer without the source lost its words") }
        let late = try await add("late", 5, known[0], cited: true)
        if try await read(late)?.text != "" { broken.append("3: an answer that came after the erase has words") }
        if try await store.highestNumber(of: chat) != 5 { broken.append("4: the highest number went down") }
        try await store.delete(chat)
        do {
            _ = try await add("gone", 6, known[1], cited: true)
            broken.append("6: a deleted chat took an answer")
        } catch ChatStoreError.gone {}
        return broken
    }
}
