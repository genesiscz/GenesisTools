// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/Memory.swift at 2027-01-02T01:49:05+01:00 at commit hash 5c5a2dd076e1c66a6f2e407a9f5d3eb65c1a5121
import Foundation

/// A sentence that the assistant keeps about the person, for later questions.
public struct MemoryNote: Identifiable, Sendable, Equatable {
    public struct ID: Hashable, Sendable {
        public let name: String
        public init(_ name: String) { self.name = name }
    }

    public let id: ID
    public var text: String
    /// Such as a project. Nil: it holds everywhere.
    public var group: String?
    public var staysHere: Bool
    /// What it was made from. When one of these is erased, the note goes, as an answer does.
    public var used: [SourceRef]

    public init(id: ID, text: String, group: String? = nil, staysHere: Bool = false, used: [SourceRef] = []) {
        self.id = id
        self.text = text
        self.group = group
        self.staysHere = staysHere
        self.used = used
    }
}

/// A note before the yes of the person. The card lets them change each field.
public struct MemoryDraft: Sendable, Equatable {
    public var text: String
    public var group: String?
    public var staysHere: Bool
    public var used: [SourceRef]

    public init(text: String, group: String? = nil, staysHere: Bool = false, used: [SourceRef] = []) {
        self.text = text
        self.group = group
        self.staysHere = staysHere
        self.used = used
    }
}

public enum MemoryProblem: Error, Sendable, Equatable { case empty, tooLong(most: Int), sourceGone, notKept }

/// What the assistant remembers. The engine reads it, and only a press or the words of the person write it.
public protocol AssistantMemory: Sendable {
    /// Those that help with this question and that this receiver may get.
    func notes(for question: String, to receiver: Receiver) async throws -> [MemoryNote]
    func keep(_ draft: MemoryDraft) async throws(MemoryProblem) -> MemoryNote
    func forget(_ id: MemoryNote.ID) async throws
}
