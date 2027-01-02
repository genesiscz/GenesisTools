// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/Commands.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import Foundation

// The values and protocols of a command. Nothing here knows what an app holds: a command of an app gets its things as
// sources, and what only that app can do goes back to the command as `own`.

/// One parameter of the tool "command" that a command reads.
public struct CommandParameter: Sendable, Equatable {
    public var name: String
    /// What a model is told about it.
    public var words: String
    /// What a model is told when what it gave is not taken.
    public var refusal: String

    public init(name: String, words: String, refusal: String) {
        self.name = name
        self.words = words
        self.refusal = refusal
    }
}

/// One of the few things that a command can be told to take, by its id.
public struct CommandChoice: Identifiable, Sendable, Equatable {
    public var id: String
    public var title: String
    /// What a person calls it, folded. Nil: the names that the reader of the words has for this id. A request in words is
    /// read only when it names a choice that the command offers, so an app that offers fewer choices hears fewer words.
    public var words: [String]?

    public init(id: String, title: String, words: [String]? = nil) {
        self.id = id
        self.title = title
        self.words = words
    }
}

/// What a command is asked to work with. No case holds an address or a path: a command takes these from the item.
public enum CommandSubject: Sendable, Equatable {
    /// A source, with the number that it has in the chat. Nil for a thing that the person gave to the chat.
    case source(SourceItem, number: Int?)
    /// The last answer of the chat.
    case answer(String, question: String)
    /// An application by its name.
    case app(String)
    /// How many minutes. Nil: until the person ends it.
    case time(minutes: Int?)
    case draft(Draft)
    /// The id of one of the choices that the command itself lists.
    case choice(String)
    /// Only from a sentence of the person. The engine never makes it from what a model wrote.
    case words(String, minutes: Int? = nil)
    /// What a model wrote for a command that reads it by a rule of its own and shows all of it, such as a line of a tool.
    case asked(String)
    /// A text that code counted itself, such as a sheet of hours, with the name of its file.
    case counted(String, name: String)
    case nothing
}

/// What the app is told to do. The list is closed, so nothing else can be asked for. `own` goes back to the command that
/// offered it, or to the runner of its app.
public enum CommandAction: Sendable, Equatable {
    /// `browser` as the source names it. Nil: the standard one.
    case openPage(URL, browser: String?)
    case showFolder(URL)
    /// A new window there. No command goes with it.
    case openTerminal(URL)
    /// With the editor that the app knows for the project, or the one named.
    case openInEditor(URL, app: String?)
    /// Something that would start when it is opened is only shown.
    case openFile(URL)
    case openApp(String)
    case copy(String)
    /// The person picks the place in a panel.
    case save(String, name: String)
    /// Another program opens it, and the person sends or adds it there.
    case draft(Draft)
    case own(String)
}

public enum CommandOutcome: Sendable, Equatable {
    /// `undo` is set only when it can truly be taken back.
    case done(undo: CommandAction?)
    /// Why, in a sentence for the person.
    case failed(String)
    /// What a line wrote. `problem` is set when it did not end well.
    case said(String, problem: String?)
}

/// Who the press of a target hands words that ask to, and the parts that go. The card shows these words in the target,
/// and the kit makes the `Handover` of the press from them.
public struct CommandHanding: Sendable, Equatable {
    public var receiver: Receiver
    /// The id of the chosen model. Nil: the receiver is no model.
    public var model: String?
    public var pieces: [ReleasePiece]

    public init(receiver: Receiver, model: String? = nil, pieces: [ReleasePiece]) {
        self.receiver = receiver
        self.model = model
        self.pieces = pieces
    }
}

/// One thing that a command would act on, as the card shows it. What the card shows is what the app does.
public struct CommandTarget: Sendable, Equatable {
    public enum State: Sendable, Equatable {
        /// Waits for the person.
        case offered
        case running
        /// `undo` is set only when it can truly be taken back.
        case done(Date, CommandGrant, undo: CommandAction?)
        case undone
        case refused
        /// Why, in a sentence for the person.
        case failed(String)
    }

    /// The source in the chat, when there is one.
    public var number: Int?
    /// It is looked at again right before the action.
    public var source: SourceRef?
    /// For a row of a handover: the characters of what goes, with its head lines. Nil: those of `detail`.
    public var characters: Int?
    public var seen: Date?
    /// Where the source comes from, such as an application.
    public var place: String?
    /// As the source has it. It is shown as plain text: a title can hold anything.
    public var title: String
    /// What a sentence calls it when it has neither a title nor a place. Nil: the word of the app.
    public var unnamed: String?
    /// The whole address, path, line or text. It is never cut in its middle.
    public var detail: String
    public var action: CommandAction
    /// How long doing it took. Nil before it ran.
    public var took: TimeInterval?
    /// Why this one is always asked about, such as an address that signs in. Nil for most.
    public var warning: String?
    public var state: State
    /// What it wrote or answered, as the card shows it. Nil for most.
    public var said: CommandSaid?
    /// Set: something in this target asks, and only a press of its card hands it on.
    public var handing: CommandHanding?

    public init(number: Int? = nil, source: SourceRef? = nil, seen: Date? = nil, place: String? = nil, title: String,
                detail: String, action: CommandAction, warning: String? = nil, state: State = .offered) {
        self.number = number
        self.source = source
        self.seen = seen
        self.place = place
        self.title = title
        self.detail = detail
        self.action = action
        self.warning = warning
        self.state = state
    }
}

extension ChatOrder {
    /// The answer waits for this card: no model goes on before the person presses. So it is drawn while the answer is made.
    public var holdsTheAnswer: Bool {
        command == HandoverCard.command && targets.contains { $0.state == .offered } && targets.first?.action != HandoverCard.turn
    }
}

/// The card that hands words of a source that asks to a receiver: one command of the kit. It is no command of the app, so
/// no model can call it, and it has no "Always".
public enum HandoverCard {
    public static let command = "kit.handover"
    public static let takeBack = CommandAction.own("handover.takeBack")

    /// How much goes, in words a person reads. A page is 2,500 characters here.
    public static func size(_ characters: Int) -> String {
        let count = characters.formatted(.number.locale(Locale(identifier: "en_US")))
        let pages = Int((Double(characters) / 2_500).rounded())
        return switch pages {
        case 0: String(localized: "less than a page, \(count) characters")
        case 1: String(localized: "about 1 page, \(count) characters")
        default: String(localized: "about \(pages) pages, \(count) characters")
        }
    }
    /// A row of a card that hands a part of the chat to somebody.
    public static let turn = CommandAction.own("handover.turn")
}

/// Somebody that a part of the chat can go to: another model, or an agent that the app starts. The app gives them.
public struct RelayReceiver: Sendable, Equatable, Identifiable {
    public var id: String
    /// What the card calls it.
    public var name: String
    public var receiver: Receiver
    /// The id of the model, for a receiver that is one. Two accounts of one plan have the same `Receiver.key`.
    public var model: String?
    /// What the card says about it, such as the account, the folder and the permission mode of an agent.
    public var detail: String
    /// The account that it is billed to or runs as. The card shows it as a line of its own. Nil: the card reads it from
    /// the model id of a plan, and else says that the one of the settings is used.
    public var account: String?

    public init(id: String, name: String, receiver: Receiver, model: String? = nil, detail: String = "",
                account: String? = nil) {
        self.account = account
        self.id = id
        self.name = name
        self.receiver = receiver
        self.model = model
        self.detail = detail
    }
}

/// A card that was made from a command of the person, under the answer that it stands under.
public struct RelayCard: Sendable, Equatable {
    public var message: UUID
    public var order: ChatOrder

    public init(message: UUID, order: ChatOrder) {
        self.message = message
        self.order = order
    }
}

/// What an answer offers to do or did. It is kept while the app runs, as the steps are.
public struct ChatOrder: Identifiable, Sendable, Equatable {
    public var id: UUID
    /// The id of the command.
    public var command: String
    /// The application that the person named, as a source names it.
    public var app: String?
    public var targets: [CommandTarget]
    /// Several fit where one was asked for: the person picks.
    public var isChoice: Bool
    /// The earlier answer whose words the targets hold, such as the one that a card saves as a file. A card goes with the
    /// words that it was made of.
    public var answer: UUID?
    /// The head of the card, in words of the command that made the order. Nil: the card says what its action does.
    public var title: String?
    /// The symbol of its command and whether its detail is code, as `CommandAbout` says, also for a screen that has no
    /// catalog. Nil: the card reads them from the catalog, else from what its rows do.
    public var symbol: String?
    public var detailIsCode: Bool?
    /// The card holds several kinds of things, so each row shows the symbol of its own.
    public var mixesKinds = false
    /// The rows are files to save, and each one shows its name and its first lines.
    public var showsFiles = false
    /// Lines under the head of the card, such as who asks. Each one stands on a line of its own.
    public var notes: [String] = []
    /// As `CodedCard.note`. A screen shows it only while a row of the order waits.
    public var note: String?
    /// What the model wrote when it asked, such as the words that it searches for. Text of a source can have told it what to
    /// write, so the card draws it alone on one line, and no note holds it.
    public var said: String?
    /// The kind of source whose setting makes this card, when one setting makes all of it. An app can open that setting.
    public var setting: SourceKind?
    /// The rows that are ticked when the card is new. Nil: as a card of this kind starts.
    public var ticked: Set<Int>?
    /// The card hands a part of its chat to another model: the chat that the press makes. An app that keeps private chats
    /// tells its store of it before the press, as of a branch.
    public var continues: ChatID?

    public init(id: UUID = UUID(), command: String, app: String? = nil, targets: [CommandTarget], isChoice: Bool = false,
                answer: UUID? = nil, title: String? = nil, mixesKinds: Bool = false, showsFiles: Bool = false) {
        self.id = id
        self.command = command
        self.app = app
        self.targets = targets
        self.isChoice = isChoice
        self.answer = answer
        self.title = title
        self.mixesKinds = mixesKinds
        self.showsFiles = showsFiles
    }
}

/// One thing that a chat can do beside reading. It runs nothing by itself: it says what it would do, as a value that a
/// card can show word for word before the app does exactly that.
///
/// The target comes from a source, from what the person typed or from a rule, never from a model: a model names a source by
/// its number. So a text planted on a page has nothing to send what the app holds out with.
public protocol ChatCommand: Sendable {
    var about: CommandAbout { get }
    /// Empty: this subject has nothing for the command, such as a source without a page. `app` is an application that the
    /// person named.
    func targets(for subject: CommandSubject, app: String?) async -> [CommandTarget]
    /// Does an action `own` that this command offered. Nil: the runner of the app does it.
    ///
    /// It may have a default, because no command is an actor: an actor that answers without the word `async` would lose
    /// its own answer to the default.
    func run(_ value: String) async -> CommandOutcome?
    /// As `run(_:)`, with the press of the card for a target that has `handing`. It goes to the door with what the
    /// command sends. Nil: nothing on the card asks, or no person pressed.
    ///
    /// It may have a default for a command that sends nothing that asks.
    func run(_ value: String, handed: Handover?) async -> CommandOutcome?
    /// Whether doing a done action `own` a second time means something, such as opening a page again. False, as for
    /// "stop the recording": the engine runs it once. The words of the card say the same to the person.
    func repeats(_ value: String) -> Bool
    /// The sentence of the answer for one target, such as "I can pause it for 20 minutes." Nil: the title of the command.
    func sentence(for target: CommandTarget, isDone: Bool) -> String?
    /// The line of the step. Nil: the title of the command.
    func stepTitle(app: String?, isDone: Bool) -> String?
    /// What is said when the command is off. Nil: that it is switched off, with its title.
    func switchedOffWords() -> String?
}

extension ChatCommand {
    public func run(_ value: String) async -> CommandOutcome? { nil }
    public func run(_ value: String, handed: Handover?) async -> CommandOutcome? { await run(value) }
    public func repeats(_ value: String) -> Bool { true }
    public func sentence(for target: CommandTarget, isDone: Bool) -> String? { nil }
    public func stepTitle(app: String?, isDone: Bool) -> String? { nil }
    public func switchedOffWords() -> String? { nil }
}

/// All that a model can say about a command. There is no field for an address or a path. What else a call holds is dropped.
public struct CommandRequest: Sendable, Equatable {
    public var command: String
    /// Numbers of sources of the chat. Empty when none or no number was given.
    public var sources: [Int]
    public var app: String?
    public var minutes: Int?
    /// One of the choices of the command, by its id, as the model wrote it.
    public var choice: String?
    /// What the model wrote for a command that reads it by a rule of its own, such as the line of a tool. It never becomes
    /// an address or a path by itself.
    public var named: String?

    public init(command: String, sources: [Int] = [], app: String? = nil, minutes: Int? = nil, choice: String? = nil,
                named: String? = nil) {
        self.command = command
        self.sources = sources
        self.app = app
        self.minutes = minutes
        self.choice = choice
        self.named = named
    }

    /// Reads a call of the tool "command" for a command that takes this.
    public init(_ call: ToolCall, takes: CommandAbout.Takes) {
        let given = call.arguments
        self.init(command: given["name"]?.stringValue ?? "",
                  app: given["app"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 },
                  minutes: given["minutes"].flatMap { $0.intValue ?? $0.stringValue.flatMap(Int.init) })
        sources = Self.numbers(given["sources"]) ?? []
        switch takes {
        case .choice(let parameter, _): choice = given[parameter.name]?.stringValue
        case .named(let parameter): named = given[parameter.name]?.stringValue
        default: break
        }
    }

    /// A model writes 3, [3, 5] or "[3], [5]". Nil for anything else.
    private static func numbers(_ value: JSONValue?) -> [Int]? {
        switch value {
        case .int(let number)?: return [number]
        case .array(let list)?:
            let found = list.compactMap(\.intValue)
            return found.count == list.count ? found : nil
        case .string(let text)?:
            let parts = text.split { ",; ".contains($0) }.map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "[]")) }
            let found = parts.compactMap { Int($0) }
            return found.count == parts.count ? found : nil
        default: return nil
        }
    }
}

/// Every command of an app, made from the list that the app gives. It takes the place of a static table.
public struct CommandCatalog: Sendable {
    public let commands: [any ChatCommand]
    public let presets: [CommandPreset]
    /// The plug-in that answers for the sources of each command, by the id of the command.
    private let plugins: [String: PluginID]

    public init(_ commands: [(plugin: PluginID, command: any ChatCommand)], presets: [CommandPreset] = []) {
        self.commands = commands.map(\.command)
        self.presets = presets
        plugins = Dictionary(commands.map { ($0.command.about.id, $0.plugin) }) { first, _ in first }
    }

    public var abouts: [CommandAbout] { commands.map(\.about) }
    public func command(_ id: String) -> (any ChatCommand)? { commands.first { $0.about.id == id } }
    public func plugin(of id: String) -> PluginID? { plugins[id] }
    public func abouts(of preset: CommandPreset) -> [CommandAbout] { abouts.filter { $0.preset == preset.id } }
}

/// Does what a card showed. The app has one, and the tests have one that only writes down.
public protocol CommandRunner: Sendable {
    func run(_ action: CommandAction) async -> CommandOutcome
}

/// What a person presses on a card. Each call gives the order as it is then, or nil when it is gone.
///
/// No call has a default. An engine is an actor, and its own method without `async` loses against an `async` default
/// of a protocol, without a word of the compiler.
public protocol OrderActing: Sendable {
    func perform(_ order: UUID, targets: [Int], in chat: ChatID, as grant: CommandGrant) async -> ChatOrder?
    func refuse(_ order: UUID, in chat: ChatID) async -> ChatOrder?
    /// "Answer on this Mac" on the card of a handover: this one answer goes to the model of this Mac.
    func answerHere(_ order: UUID, in chat: ChatID) async -> ChatOrder?
    /// A window closed or the app quits: each card of a handover ends, and nothing leaves.
    func endHandovers(in chat: ChatID?) async
    /// The app erased these. Their presses end, a card that waits with one of them ends as "leave out", and no card of a
    /// handover shows their words any more. An app calls it with each erase.
    func erased(_ refs: Set<SourceRef>) async
    /// A card that hands a part of the chat to this receiver: each question with its answer is a row, and the last one
    /// is ticked. Only a press of the card sends. Nil: there is nothing that may go, or this app relays nothing.
    func offerRelay(to receiver: RelayReceiver, in chat: ChatID) async -> RelayCard?
    /// A card that hands a part of the chat to another model of the list, with the rows of `offerRelay`. Its press sends
    /// nothing: it makes a new chat that begins with the ticked turns, which go with the first question there. The card
    /// holds the id of that chat in `ChatOrder.continues`. Nil: there is nothing that may go, or the model cannot be asked.
    func offerHandOver(to model: ChatChoice.ID, in chat: ChatID) async -> RelayCard?
    /// The person changed what the card shows, such as the text of a mail. An action of another case is refused.
    func revise(_ order: UUID, target: Int, to action: CommandAction, in chat: ChatID) async -> ChatOrder?
    func undo(_ order: UUID, target: Int, in chat: ChatID) async -> ChatOrder?
    /// The ids of the commands that a card allowed for this chat.
    func allowances(in chat: ChatID) async -> Set<String>
}

extension OrderActing {
    /// An app whose engine makes no card of a handover has nothing to answer.
    public func answerHere(_ order: UUID, in chat: ChatID) async -> ChatOrder? { nil }
    public func endHandovers(in chat: ChatID?) async {}
    public func erased(_ refs: Set<SourceRef>) async {}
    public func offerRelay(to receiver: RelayReceiver, in chat: ChatID) async -> RelayCard? { nil }
    public func offerHandOver(to model: ChatChoice.ID, in chat: ChatID) async -> RelayCard? { nil }
}
