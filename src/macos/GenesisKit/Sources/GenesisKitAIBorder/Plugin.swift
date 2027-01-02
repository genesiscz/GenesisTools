// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/Plugin.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import Foundation

/// One subject that the assistant can work with. It is a value: the app fills the lists that it has and puts it into the
/// list of the assistant. That order is the order of asking.
public struct AssistantPlugin: Sendable {
    public let id: PluginID
    public let name: String
    /// What of it may leave this Mac. There is no default.
    public let leaving: LeavingRule
    /// The rule of this question, for an app whose settings can change it. The engine reads it once for each question,
    /// and again before something leaves, where the stricter of the two counts. Without one it is `leaving`.
    public var leavingNow: @Sendable () async -> LeavingRule

    /// What a model has to know about the things of this plug-in, in one or two sentences.
    public var guide = ""
    /// As `guide`, but read from the turn, such as the day that the question is about. It goes with the instructions, in the
    /// order of the list. Nil: this plug-in has none.
    public var turnGuide: (@Sendable (_ turn: any ChatTurn, _ ask: GuideAsk) async throws -> String)?
    /// True for a place whose text stays on this Mac, such as an application. The owner of the place answers. The id is the
    /// one of `PickedText.Place`.
    public var keepsHere: @Sendable (_ place: String) async -> Bool = { _ in false }
    /// False: what it needs is not on this Mac, so nothing of it is shown. Asked when a chat opens.
    public var isOffered: @Sendable () async -> Bool = { true }
    public var sources: [any SourceGiving] = []
    public var smallReader: (any SmallModelReading)?
    public var answers: [any CodedAnswer] = []
    public var tools: [any AssistantTool] = []
    public var things: (any ThingNaming)?
    public var models: [any AnswerProvider] = []
    public var memory: (any AssistantMemory)?
    /// A turn is over, by its id. What a part held under it for the next read can go.
    public var ended: @Sendable (_ turn: UUID) async -> Void = { _ in }

    public init(id: PluginID, name: String, leaving: LeavingRule) {
        self.id = id
        self.name = name
        self.leaving = leaving
        leavingNow = { leaving }
    }
}

extension PluginID {
    /// The notes that the person saved for the chat. It stands in the log of the door, so it never changes.
    public static let memory = PluginID("memory")
}

/// What a guide has to know about the request that is made.
public struct GuideAsk: Sendable {
    /// The language of the question, as a code. Nil: nobody could tell.
    public let language: String?
    /// The model has tools and looks for itself.
    public let looksItself: Bool
    /// The model is told of the tool for commands.
    public let acts: Bool

    public init(language: String?, looksItself: Bool, acts: Bool) {
        self.language = language
        self.looksItself = looksItself
        self.acts = acts
    }
}

/// The door knows a plug-in by its sources.
extension AssistantPlugin: ReleaseOwner {
    public var kinds: Set<SourceKind> { sources.reduce(into: []) { $0.formUnion($1.kinds) } }

    public func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> {
        try await existing(refs) { try await $0.existing($1) }
    }

    public func existing(_ refs: Set<SourceRef>, for receiver: Receiver) async throws -> Set<SourceRef> {
        try await existing(refs) { try await $0.existing($1, for: receiver) }
    }

    private func existing(_ refs: Set<SourceRef>, by ask: (any SourceGiving, Set<SourceRef>) async throws -> Set<SourceRef>)
        async throws -> Set<SourceRef> {
        var left: Set<SourceRef> = []
        for (kind, some) in Dictionary(grouping: refs, by: \.kind) {
            let givers = sources.filter { $0.kinds.contains(kind) }
            // A set of kinds hides a kind that stands twice in one plug-in, so it is found here.
            guard givers.count < 2 else { throw ReleaseRefusal.ownedTwice(kind.rawValue) }
            if let giver = givers.first { left.formUnion(try await ask(giver, Set(some))) }
        }
        return left
    }
}

/// A value that only the plug-in that made it can read, such as a day or an address of its own.
public struct PluginValue: Hashable, Sendable {
    public let plugin: PluginID
    public let kind: String
    public let value: String

    public init(_ plugin: PluginID, kind: String, value: String) {
        self.plugin = plugin
        self.kind = kind
        self.value = value
    }
}
