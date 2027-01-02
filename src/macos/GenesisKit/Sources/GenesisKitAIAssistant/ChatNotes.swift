// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatNotes.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatNotes.swift
//
//  What the chat asks the app to keep for the person: saved answers and notes. The app gives one value.
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import Foundation

/// A note that waits for a yes, under an answer or on the open card.
public struct ChatOffer: Equatable, Sendable {
    public let id: MemoryNote.ID
    /// The answer that it stands under. Nil: it came from a card that the person corrected.
    public let answer: UUID?
    public let text: String
    /// The words of the note whose place a yes gives it, and its group and whether it stays on this Mac.
    public var old: String?
    public var group: String?
    public var staysHere: Bool

    /// `staysHere` has no default: a note that stays on this Mac would else be kept as one that may leave.
    public init(id: MemoryNote.ID, answer: UUID?, text: String, old: String? = nil, group: String? = nil, staysHere: Bool) {
        self.id = id
        self.answer = answer
        self.text = text
        self.old = old
        self.group = group
        self.staysHere = staysHere
    }
}

/// The note on the open card, with what the chat needs beside it to keep it.
public struct ChatFactDraft: Equatable {
    public let answer: UUID
    public var note: MemoryDraft
    /// What the answer used. The note goes when one of these is deleted.
    public let used: [UsedSource]
    /// Set for "Change…" on a proposed note.
    public var offer: ChatOffer?
    public var problem: String?

    public init(answer: UUID, text: String, project: String, isLocal: Bool = false, used: [UsedSource],
         offer: ChatOffer? = nil, problem: String? = nil) {
        self.answer = answer
        note = MemoryDraft(text: text, group: project.isEmpty ? nil : project, staysHere: isLocal,
                           used: used.map(\.source))
        self.used = used
        self.offer = offer
        self.problem = problem
    }
}

/// Each call that keeps something answers with whether a key, a password or a card number was left out. A call that
/// cannot keep a note throws `MemoryProblem` when the reason is one of those.
@MainActor
public struct ChatNotes {
    /// The characters of one note.
    public var limit: Int
    /// The words of an answer without its marks, as they go into a note.
    public var plain: (_ answer: String) -> String
    /// A question and its answer, kept as they are.
    public var save: (_ question: String, _ answer: ChatMessage) async throws -> Void
    /// The answers that are kept. Nil: the store does not answer.
    public var savedAnswers: () async -> Set<UUID>?
    public var savedTitles: () async -> [String]
    /// The note of the open card.
    public var keep: (ChatFactDraft) async throws -> Bool
    public var forget: (MemoryNote.ID) async throws -> Void
    /// Reads a question, or takes what the model offered, and stores what waits for a yes. True: something waits now.
    public var offer: (_ question: String, _ offered: String?, _ answer: UUID, _ chat: ChatID) async -> Bool
    /// Nil: the store does not answer.
    public var offers: () async -> [ChatOffer]?
    public var accept: (_ offer: ChatOffer, _ text: String, _ group: String?, _ staysHere: Bool) async throws -> Bool
    public var refuse: (ChatOffer) async throws -> Void

    public init(limit: Int, plain: @escaping (_ answer: String) -> String,
                save: @escaping (_ question: String, _ answer: ChatMessage) async throws -> Void,
                savedAnswers: @escaping () async -> Set<UUID>?, savedTitles: @escaping () async -> [String],
                keep: @escaping (ChatFactDraft) async throws -> Bool, forget: @escaping (MemoryNote.ID) async throws -> Void,
                offer: @escaping (_ question: String, _ offered: String?, _ answer: UUID, _ chat: ChatID) async -> Bool,
                offers: @escaping () async -> [ChatOffer]?,
                accept: @escaping (_ offer: ChatOffer, _ text: String, _ group: String?, _ staysHere: Bool) async throws -> Bool,
                refuse: @escaping (ChatOffer) async throws -> Void) {
        self.limit = limit
        self.plain = plain
        self.save = save
        self.savedAnswers = savedAnswers
        self.savedTitles = savedTitles
        self.keep = keep
        self.forget = forget
        self.offer = offer
        self.offers = offers
        self.accept = accept
        self.refuse = refuse
    }
}
