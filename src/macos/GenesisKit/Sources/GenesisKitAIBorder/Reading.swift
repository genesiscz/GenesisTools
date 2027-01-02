// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/Reading.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import Foundation

// The parts of a plug-in that read: for a model, for a command, and for an answer by code.

/// What was found for a question before a model writes. It only adds: the model still writes the answer.
public struct Findings: Sendable, Equatable {
    /// For the model, with the numbers that the turn gave.
    public var text: String
    /// Everything that `text` was made from. It is required: what is missing here stays in the answer after an erase.
    public var items: [SourceItem]
    /// How the model shall write from this, added to the instructions of the engine.
    public var guide = ""
    /// Notes of the person. They go with the instructions and not with what was found.
    public var isNote = false
    /// As in `ToolOutput`.
    public var totals: [SourceItem] = []
    /// As in `ToolOutput`. For a service it is left out and named.
    public var staysHere = false

    public init(text: String, items: [SourceItem]) {
        self.text = text
        self.items = items
    }
}

/// The things of a plug-in that an answer can be made from. `find`, `candidates`, `items` and `existing` run code of the
/// plug-in, and the types do not stop it from sending. See `AssistantTool` for the whole list.
///
/// No call has a default: an actor that answers one without the word `async` would lose its own answer to the default, and
/// the compiler says nothing.
///
/// For a host:
/// - `existing` answers "was it erased?" and never "can it be opened now?". A thing that was tidied away, such as an old
///   transcript, still exists. Else the answers made from it lose their words for good.
/// - It is asked each time something leaves, so it reads an index on this Mac and never the network.
/// - A ref that names a part, such as one line of a meeting, is a source of its own: it gets its own number, and it is
///   asked for and erased by itself. The id is stored, so choose it once.
/// - What another program erased is seen when the chat is opened or when something leaves. An app that wants it sooner
///   watches for it and calls `sourcesErased`.
public protocol SourceGiving: Sendable {
    /// Each kind has exactly one owner in an app. The door asks the owner whether a source still exists, so with two owners
    /// of one kind each would say of the sources of the other one that they are gone, and answers would lose their words.
    var kinds: Set<SourceKind> { get }
    /// Material for a model. When `turn.searches` is false, the model looks for itself with the tools, and only what the
    /// person attached is read. Nil: this question is not about these things.
    func find(_ question: String, in turn: any ChatTurn) async throws -> Findings?
    /// What the words of the person mean, for a command. The best one first.
    func candidates(_ words: String, narrow: ChatNarrow, in turn: any ChatTurn) async throws -> [SourceItem]
    /// Those that still exist and that this receiver may be told of. `whole` asks for the whole text. What is missing in
    /// the result was erased or is hidden. It throws while an erase runs. `leftOut` is told the name of each place that is
    /// missing only because its text stays here.
    func items(_ refs: Set<SourceRef>, whole: Bool, for receiver: Receiver, leftOut: @escaping @Sendable (String) -> Void)
        async throws -> [SourceRef: SourceItem]
    /// As in `ReleaseOwner`: it throws when it cannot look, and it never gives an empty set for "I do not know".
    func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef>
    /// As in `ReleaseOwner`: the same question before something leaves, with who would get the words.
    func existing(_ refs: Set<SourceRef>, for receiver: Receiver) async throws -> Set<SourceRef>
}

extension SourceGiving {
    public func existing(_ refs: Set<SourceRef>, for receiver: Receiver) async throws -> Set<SourceRef> {
        try await existing(refs)
    }
}

/// When an answer by code is asked for. There are two moments, because one of them must not wait for a model.
public enum CodedMoment: Sendable, Equatable {
    /// Before the model of the turn is looked at. It reads what the person typed and needs no access, such as "remember that".
    case typedWords
    /// After the model is known and has access, such as a count or an appointment.
    case afterAccess
}

/// An answer that code writes. No model is asked and nothing leaves.
public struct CodedReply: Sendable, Equatable {
    public var text: String
    /// Everything that the text was made from. It is required for the same reason as in `Findings`.
    public var items: [SourceItem]
    /// The words may go to no model outside later, such as what stood in a calendar. The engine sets it by itself for a
    /// plug-in that stays here.
    public var staysHere: Bool
    /// The note that it kept, so that the person can undo it.
    public var remembered: MemoryNote.ID?
    /// A card of the command that a `CommandAnswer` named, under the text. Nil: the answer is words alone.
    public var card: CodedCard?
    /// The list of sources under the answer starts closed, such as when the text lists the same things already.
    public var sourcesStartClosed = false

    public init(text: String, items: [SourceItem], staysHere: Bool = false, remembered: MemoryNote.ID? = nil) {
        self.text = text
        self.items = items
        self.staysHere = staysHere
        self.remembered = remembered
    }
}

public protocol CodedAnswer: Sendable {
    var moment: CodedMoment { get }
    /// Nil: this question is not for me. The first one that answers ends the turn.
    func answer(in turn: any ChatTurn) async throws -> CodedReply?
}

/// What an answer by code puts on a card.
public struct CodedCard: Sendable, Equatable {
    public var targets: [CommandTarget]
    /// One of them is meant and the person picks it.
    public var isChoice: Bool
    /// One sentence that is true only while the card waits, such as that nothing is sent yet. The card shows it under its
    /// head, and no longer once no row waits. It is no part of the answer, so nothing keeps it.
    public var note: String?

    public init(targets: [CommandTarget], isChoice: Bool = false, note: String? = nil) {
        self.note = note
        self.targets = targets
        self.isChoice = isChoice
    }
}

/// An answer by code that belongs to a command of the catalog, so the rules of the person hold for it: a command that is
/// switched off answers that it is off and reads nothing. Without the command in the catalog it is not asked at all.
public protocol CommandAnswer: CodedAnswer {
    /// The id of the command that these words are for. Nil: none.
    func command(for words: String) -> String?
}
