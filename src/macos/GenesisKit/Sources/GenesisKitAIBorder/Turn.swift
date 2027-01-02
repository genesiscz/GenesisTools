// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/Turn.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import Foundation

/// How much one turn may look up.
public struct ChatBudget: Sendable, Equatable {
    public var calls: Int
    /// Of one search.
    public var items: Int
    public var excerpt: Int
    /// Of all results of one turn together.
    public var characters: Int
    /// Earlier questions and answers that a request holds at most.
    public var turns: Int

    public init(calls: Int = 8, items: Int = 8, excerpt: Int = 600, characters: Int = 60_000, turns: Int = 40) {
        self.calls = calls
        self.items = items
        self.excerpt = excerpt
        self.characters = characters
        self.turns = turns
    }
}

/// What was said before in this chat, and what the person attached to this question. A plug-in gets it only through the door.
public struct EarlierChat: RecordedContent, Equatable {
    /// Oldest first.
    public var turns: [EarlierTurn]
    public var attachments: [ChatAttachment]

    public init(turns: [EarlierTurn], attachments: [ChatAttachment]) {
        self.turns = turns
        self.attachments = attachments
    }

    public var tool: String { "earlier chat" }
    /// Read from the content itself, so nobody can forget one. The door adds the owner of each source.
    public var origins: Set<PluginID> { Set(attachments.compactMap(\.origin)) }
    public var sources: Set<SourceRef> { Set(turns.flatMap(\.used).map(\.source) + attachments.flatMap(\.sources)) }
    public var staysHere: Bool { turns.contains(where: \.staysHere) || attachments.contains(where: \.staysHere) }
    public var bytes: Int {
        turns.reduce(0) { $0 + $1.question.utf8.count + $1.answer.utf8.count } + attachments.reduce(0) { $0 + $1.bytes }
    }

    public func covered(by cover: (String) -> String) -> EarlierChat {
        EarlierChat(turns: turns.map {
            EarlierTurn(question: cover($0.question), answer: cover($0.answer), used: $0.used, staysHere: $0.staysHere)
        }, attachments: attachments.map { $0.covered(by: cover) })
    }
}

/// The number that a source has in the chat, or the one that it would get next.
public struct NumberAhead: Sendable, Equatable {
    public var number: Int
    /// The chat has given it already.
    public var isGiven: Bool

    public init(number: Int, isGiven: Bool) {
        self.number = number
        self.isGiven = isGiven
    }
}

/// The turn that runs. The question is plain, because the person just wrote it for this. Everything older, and everything
/// attached, comes through `earlier`. The engine makes it.
///
/// Numbers, steps and places are told in plain calls and not in async ones: a part writes the number into a text while it
/// builds it, and nobody may take the next number between two lines of it.
public protocol ChatTurn: Sendable {
    /// A part can hold what it read under it, for this turn only. A question has one turn for the answers by code and another
    /// one for its model, with two ids, because code may read what the model may not.
    var id: UUID { get }
    var chat: ChatID { get }
    /// The words of the person.
    var question: String { get }
    /// The person picked a skill, so most answers by code leave the question to the model.
    var hasSkill: Bool { get }
    /// Who gets what a plug-in gives now. It is `thisMac` while code answers and no model reads.
    var receiver: Receiver { get }
    /// False: the model has tools and looks for itself, so a plug-in reads only what the person attached.
    var searches: Bool { get }
    /// False: no model writes, so what was found is shown to the person and no note is read for it.
    var writes: Bool { get }
    /// The model does one thing at a time and repeats what it gets, so a part gives it less.
    var isSmall: Bool { get }
    /// Nothing of this chat is kept, so nothing of it is remembered.
    var isPrivate: Bool { get }
    var budget: ChatBudget { get }
    var now: Date { get }
    var calendar: Calendar { get }
    /// The earlier chat and the attachments, as far as the model that the person chose may be told of them. This holds while code
    /// answers too, so a part has nothing that it could give to that model later. Only a plug-in that stays here gets all. To read
    /// costs no budget and writes no line: both come when something leaves. An answer that is made from it carries its sources and
    /// its mark.
    func earlier() async throws -> Released<EarlierChat>
    /// The numbers that these have in the chat, in their order. A new one gets the next free number, and each one is a source of
    /// this turn from here on.
    @discardableResult
    func numbers(of items: [SourceItem]) -> [Int]
    /// The numbers that these have or would get, in their order. None is given, so a text can be measured before it is used.
    func numbers(ahead refs: [SourceRef]) -> [NumberAhead]
    /// A source that this chat already has. Nil: no source has this number.
    func source(numbered number: Int) -> SourceRef?
    /// Shows a step, or replaces the one with the same id.
    func show(_ step: ChatStep)
    /// A place was left out because its text stays here. The person reads it under the answer.
    func leftOut(_ place: String)
}
