// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/CommandReading.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import GenesisKitAIBorder
import Foundation

/// What stands behind a command of the chat that only the app can read, such as its own history. Nil in the setup of an app that
/// has no such reader: then a command finds its targets through the owners of sources alone.
public struct CommandReading: Sendable {
    /// The reading of a turn starts. The app keeps what it reads under the turn.
    public var begin: @Sendable (_ turn: any ChatTurn) async throws -> TurnReading
    /// The applications that the app knows, for a word that names one.
    public var applications: @Sendable () async -> [String]
    /// What the words of a request that code read mean, as targets, or what is said in place of them.
    public var meant: @Sendable (_ engine: isolated ChatEngine, CommandWords, any ChatCommand, ChatEngine.Doing, ChatPlan,
                          [ChatHistory.Turn], _ app: String?) async throws -> ChatEngine.Meant
    /// The sources that a model named, as targets, or what it is told instead.
    public var named: @Sendable (_ engine: isolated ChatEngine, CommandRequest, any ChatCommand, _ most: Int, _ app: String?,
                          ChatEngine.Doing) async -> ChatEngine.Named
    /// What the words say beside what is meant, for an action of the app.
    public var asAsked: @Sendable ([CommandTarget], CommandWords) -> [CommandTarget]
    /// A request about a file that the person gave. Nil when the words mean none.
    public var onFiles: @Sendable (_ engine: isolated ChatEngine, CommandWords, ChatEngine.Doing) async -> String?
    /// The name of the argument of a step that holds the detail of a target.
    public var argumentName: @Sendable (CommandAction) -> String
    /// The person changed an action of the app on a card. Nil when it cannot be changed.
    public var revise: @Sendable (_ engine: isolated ChatEngine, _ order: UUID, CommandAction, ChatID) async -> ChatOrder?
    /// The card for a line that the person typed, and the words for it.
    public var typedLine: @Sendable (_ engine: isolated ChatEngine, _ line: String, any ChatTurn) async -> String
    /// A draft with the words that the app can add from its own history.
    public var worded: @Sendable (_ engine: isolated ChatEngine, Draft, ChatEngine.Doing, any ChatProvider, ChatEngine.Model)
        async throws -> Draft
    /// Where an address stands in what the model got. Nil: it was not shown.
    public var seen: @Sendable (_ engine: isolated ChatEngine, _ address: String, ChatEngine.Doing)
        async -> (words: String, source: SourceRef, number: Int)?
    /// A chat lost an answer, so what was looked up for it goes.
    public var forget: @Sendable (ChatID) -> Void
    /// A chat was copied into another one.
    public var branched: @Sendable (_ from: ChatID, _ to: ChatID) -> Void

    public init(begin: @escaping @Sendable (_ turn: any ChatTurn) async throws -> TurnReading,
                applications: @escaping @Sendable () async -> [String],
                meant: @escaping @Sendable (_ engine: isolated ChatEngine, CommandWords, any ChatCommand, ChatEngine.Doing, ChatPlan, [ChatHistory.Turn], _ app: String?) async throws -> ChatEngine.Meant,
                named: @escaping @Sendable (_ engine: isolated ChatEngine, CommandRequest, any ChatCommand, _ most: Int, _ app: String?, ChatEngine.Doing) async -> ChatEngine.Named,
                asAsked: @escaping @Sendable ([CommandTarget], CommandWords) -> [CommandTarget],
                onFiles: @escaping @Sendable (_ engine: isolated ChatEngine, CommandWords, ChatEngine.Doing) async -> String?,
                argumentName: @escaping @Sendable (CommandAction) -> String,
                revise: @escaping @Sendable (_ engine: isolated ChatEngine, _ order: UUID, CommandAction, ChatID) async -> ChatOrder?,
                typedLine: @escaping @Sendable (_ engine: isolated ChatEngine, _ line: String, any ChatTurn) async -> String,
                worded: @escaping @Sendable (_ engine: isolated ChatEngine, Draft, ChatEngine.Doing, any ChatProvider, ChatEngine.Model) async throws -> Draft,
                seen: @escaping @Sendable (_ engine: isolated ChatEngine, _ address: String, ChatEngine.Doing) async -> (words: String, source: SourceRef, number: Int)?,
                forget: @escaping @Sendable (ChatID) -> Void,
                branched: @escaping @Sendable (_ from: ChatID, _ to: ChatID) -> Void) {
        self.begin = begin
        self.applications = applications
        self.meant = meant
        self.named = named
        self.asAsked = asAsked
        self.onFiles = onFiles
        self.argumentName = argumentName
        self.revise = revise
        self.typedLine = typedLine
        self.worded = worded
        self.seen = seen
        self.forget = forget
        self.branched = branched
    }
}

/// What the app read for one turn by now.
public struct TurnReading: Sendable {
    /// The app's own reader of this turn. Only the app looks into it.
    public let of: any Sendable
    /// Sums that were counted, which are no sources.
    public var totals: @Sendable () async -> [SourceItem]
    /// Something that was read may only stay on this Mac.
    public var staysHere: @Sendable () async -> Bool
    /// Code acts for the person, so it may read all that they see.
    public var actForThePerson: @Sendable () async -> Void

    public init(of: any Sendable,
                totals: @escaping @Sendable () async -> [SourceItem],
                staysHere: @escaping @Sendable () async -> Bool,
                actForThePerson: @escaping @Sendable () async -> Void) {
        self.of = of
        self.totals = totals
        self.staysHere = staysHere
        self.actForThePerson = actForThePerson
    }
}

extension ChatEngine {
    /// What was meant, or what is said instead.
    public enum Meant: Sendable {
        case say(String)
        case found(Sought)
    }

    /// What was meant by a command on sources.
    public struct Sought: Sendable {
        /// The command of one page or of several, as what was found asks.
        var about: CommandAbout
        var targets: [CommandTarget]
        /// Several fit where one was asked for.
        var isChoice: Bool
        /// Said first when what was found is not from the time that was asked for. Then nothing runs by itself.
        var offTime: String?
        /// What was meant and has nothing for the command, as the answer names it.
        var leftOut: String?

        public init(about: CommandAbout, targets: [CommandTarget], isChoice: Bool, offTime: String? = nil,
                    leftOut: String? = nil) {
            self.about = about
            self.targets = targets
            self.isChoice = isChoice
            self.offTime = offTime
            self.leftOut = leftOut
        }
    }

    /// A source that a model named, for the check of the words of the person.
    public struct Pointed: Sendable {
        /// Whether the person's own words point at it.
        var points: @Sendable (_ engine: isolated ChatEngine, CommandWords, Doing) async -> Bool

        public init(points: @escaping @Sendable (_ engine: isolated ChatEngine, CommandWords, Doing) async -> Bool) {
            self.points = points
        }
    }

    /// The sources that a model named, as targets, or what it is told instead.
    public enum Named: Sendable {
        case wrong(String)
        case found([CommandTarget], [Pointed])
    }

    /// What the words of a person or of a model call an application.
    struct Applications: Sendable {
        /// Nil: the app keeps no list, so every name counts.
        let recorded: [String]?

        func meant(_ words: String) -> String { CommandFacts.application(words, recorded: recorded ?? []) }
        func isRecorded(_ name: String) -> Bool { recorded?.contains(name) ?? true }
        /// A browser can open a page also when it is not on that list.
        func isBrowser(_ name: String) -> Bool { CommandFacts.browsers.contains(WordRules.fold(name)) }
    }

    func applications() async -> Applications { Applications(recorded: await reading?.applications()) }

    // MARK: - Without a reader

    /// Only the owners of sources know then what a request means.
    func owned(_ intent: CommandWords, _ command: any ChatCommand, _ doing: Doing, app: String?) async throws -> Meant {
        let lists = try await candidateLists(intent.query, narrow: ChatNarrow.of(doing.asking.attachments), in: doing.turn)
        let most = intent.isAll ? Self.mostTargets : intent.count ?? 1
        var items = Self.ranked(lists)
        var isChoice = false
        // With several owners the scores of two lists say nothing about each other. So what has no target for this
        // command falls out, and for one thing the person chooses between the best of each owner.
        if hasSeveralOwners {
            if most == 1 {
                items = await best(lists, for: intent, command, doing, app: app)
                isChoice = items.count > 1
            } else {
                items = await usable(items, command, doing, app: app)
            }
        }
        items = Array(items.prefix(isChoice ? Self.mostTargets : most))
        var targets: [CommandTarget] = []
        for (number, item) in zip(doing.turn.numbers(of: items), items) {
            let some = await command.targets(for: .source(item, number: number), app: app)
            targets += isChoice ? Array(some.prefix(1)) : some
        }
        guard !targets.isEmpty else { return .say(sentences.notFound) }
        return .found(Sought(about: command.about, targets: Array(targets.prefix(Self.mostTargets)), isChoice: isChoice))
    }

    /// Those that the command has a target for. Asked with the number that each would get, so what falls out gets none.
    private func usable(_ items: [SourceItem], _ command: any ChatCommand, _ doing: Doing, app: String?) async -> [SourceItem] {
        var some: [SourceItem] = []
        for item in items {
            let number = doing.turn.numbers(ahead: [item.ref])[0].number
            if await !command.targets(for: .source(item, number: number), app: app).isEmpty { some.append(item) }
        }
        return some
    }

    /// The one whose title is exactly the words. Else the first of each owner.
    private func best(_ lists: [[SourceItem]], for intent: CommandWords, _ command: any ChatCommand, _ doing: Doing, app: String?)
        async -> [SourceItem] {
        let exact = await usable(Self.ranked(lists).filter { intent.isExactly($0.title ?? "") }, command, doing, app: app)
        if !exact.isEmpty { return exact }
        var firsts: [SourceItem] = []
        for list in lists {
            for item in list {
                guard await !usable([item], command, doing, app: app).isEmpty else { continue }
                if !firsts.contains(where: { $0.ref == item.ref }) { firsts.append(item) }
                break
            }
        }
        return firsts
    }

    /// A source that a model named goes through the release rule of its owner. It runs by itself only when the person
    /// said its number.
    func owned(_ request: CommandRequest, _ command: any ChatCommand, most: Int, app: String?, _ doing: Doing) async -> Named {
        let numbers = request.sources
        guard !numbers.isEmpty else { return .wrong("Give the numbers of sources, such as 3 or 3, 5. An address cannot be given.") }
        guard numbers.count <= most else { return .wrong("At most \(most) sources at once.") }
        var targets: [CommandTarget] = []
        var pointed: [Pointed] = []
        for number in numbers {
            guard let ref = doing.turn.source(numbered: number),
                  let item = try? await items([ref], for: doing.turn.receiver)[ref] else { return .wrong("No source has the number \(number).") }
            guard let target = await command.targets(for: .source(item, number: number), app: app).first else {
                return .wrong("Source [\(number)] has nothing for this command.")
            }
            targets.append(target)
            pointed.append(Pointed { _, intent, _ in intent.source == number })
        }
        return .found(targets, pointed)
    }
}
