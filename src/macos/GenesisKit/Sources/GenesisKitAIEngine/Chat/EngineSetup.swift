// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/EngineSetup.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import GenesisKitAIBorder
import Foundation

// What the app gives to the engine. It stands beside the engine and not in the border, because it names the store of the
// chats and the desk of the commands, and the border knows neither.

/// The cards that the engine can put on an answer for words that the person typed. A plug-in of the app decides which words
/// ask for one. Nil: this chat only reads.
public struct EngineCards: Sendable {
    /// Puts a typed line of tools on a card and gives the words for it.
    public var line: (@Sendable (_ line: String, _ turn: any ChatTurn) async -> String)?
    /// A card for another model. Nil for words that name no model.
    public var helper: (@Sendable (_ asked: AskedHelper, _ turn: any ChatTurn) async -> String?)?
}

/// Everything that the engine takes from its app. It reads no setting and no key itself, and it names nothing of what the app
/// knows. A member that decides what may leave, what is stored or what is offered has no default: an app writes it down,
/// also when it writes nil or false.
public struct EngineSetup: Sendable {
    /// The list of the app. Its order is the order of asking.
    public var plugins: @Sendable (_ cards: EngineCards) -> [AssistantPlugin]
    /// The one way out, with one owner for each kind of source of these plug-ins.
    public var door: @Sendable (_ owners: [any ReleaseOwner]) -> ReleaseDoor
    public var store: any ChatStoring
    /// Read for every question, so that a change counts at once.
    public var settings: @Sendable () async -> AnswerSettings
    public var providers: [any AnswerProvider]
    /// Asked before anything is read for a model. Unlike `hasAccess` it may ask the person. It throws while there is no access.
    public var access: @Sendable (Receiver) async throws(ReleaseRefusal) -> Void
    /// Never asks the person.
    public var hasAccess: @Sendable (Receiver) async -> Bool
    /// The receiver as the app knows it, with the name that the access, the log and the budget use. It throws for one that
    /// the app cannot send to.
    public var known: @Sendable (Receiver) throws(ProviderProblem) -> Receiver
    /// The program of this Mac that the text goes to, by name. Nil: there is none.
    public var programName: @Sendable (Receiver) -> String?
    /// Takes the keys, passwords and card numbers out of a text.
    public var covered: @Sendable (String) -> String
    /// A text that was read from somewhere, marked so that a model takes it for data. The engine gives the mark, which is
    /// `words.sourceMark`: the guard of the answer looks for that one, so a frame with another mark would pass unseen.
    public var asData: @Sendable (_ text: String, _ mark: String) -> String
    public var now: @Sendable () -> Date
    public var calendar: Calendar
    public var words: EngineWords
    /// Nil: this chat only reads.
    public var commands: CommandDesk?
    /// What reads for a command beside the owners of sources. Nil: they are all that there is.
    public var reading: CommandReading?
    /// What the app keeps here for its own extensions of the engine. The engine never opens it.
    public var own: (any Sendable)?
    /// The languages of the Mac.
    public var preferred: @Sendable () -> [String]
    /// Keeps what was picked, for the next new chat.
    public var remember: @Sendable (AnswerSettings.ChatModel) -> Void
    /// The skills that the person can pick. Nil: none are offered.
    public var skills: @Sendable () -> (any SkillTexts)?
    /// Whether a note of words that the person typed may be offered to be remembered. Nil: this chat offers none.
    public var offersNote: (@Sendable (_ note: String, _ typed: [String]) async -> Bool)?
    /// A private chat remembers nothing.
    public var remembersNothing: @Sendable (ChatID) async -> Bool
    /// A chat that is not saved offers no note: what waits for a yes is stored with the words of the person.
    public var offersNothing: @Sendable (ChatID) async -> Bool
    /// A Focus of macOS can ask that no chat leaves this Mac while it is on.
    public var onlyThisMac: @Sendable () async -> Bool
    public var uptime: @Sendable () -> TimeInterval
    /// The person that an attachment names with "@". Only the app knows the plug-in that made the attachment.
    public var contact: @Sendable (ChatAttachment) -> ChatContact?
    /// The plug-in that the engine's words about a command stand under. Nil: they are words of the engine itself, and no
    /// rule of a plug-in holds them back.
    public var commandOrigin: PluginID?
    /// The longest note that a model may offer to keep.
    public var longestNote: Int
    /// Sends a part of a chat that the person released on a card to another model or an agent. Nil: this app relays
    /// nothing. It gets only what the door gave out.
    public var relay: (@Sendable (Released<RelayedChat>, RelayReceiver) async -> CommandOutcome)?

    public init(plugins: @escaping @Sendable (_ cards: EngineCards) -> [AssistantPlugin],
                door: @escaping @Sendable (_ owners: [any ReleaseOwner]) -> ReleaseDoor, store: any ChatStoring,
                settings: @escaping @Sendable () async -> AnswerSettings, providers: [any AnswerProvider],
                access: @escaping @Sendable (Receiver) async throws(ReleaseRefusal) -> Void,
                hasAccess: @escaping @Sendable (Receiver) async -> Bool,
                known: @escaping @Sendable (Receiver) throws(ProviderProblem) -> Receiver,
                programName: @escaping @Sendable (Receiver) -> String?, covered: @escaping @Sendable (String) -> String,
                asData: @escaping @Sendable (_ text: String, _ mark: String) -> String,
                now: @escaping @Sendable () -> Date, calendar: Calendar, commands: CommandDesk?,
                skills: @escaping @Sendable () -> (any SkillTexts)?,
                offersNote: (@Sendable (_ note: String, _ typed: [String]) async -> Bool)?,
                remember: @escaping @Sendable (AnswerSettings.ChatModel) -> Void,
                remembersNothing: @escaping @Sendable (ChatID) async -> Bool,
                offersNothing: @escaping @Sendable (ChatID) async -> Bool,
                onlyThisMac: @escaping @Sendable () async -> Bool,
                contact: @escaping @Sendable (ChatAttachment) -> ChatContact?, commandOrigin: PluginID?,
                words: EngineWords = EngineWords(), reading: CommandReading? = nil, own: (any Sendable)? = nil,
                preferred: @escaping @Sendable () -> [String] = { Locale.preferredLanguages },
                uptime: @escaping @Sendable () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
                longestNote: Int = 200) {
        self.plugins = plugins
        self.door = door
        self.store = store
        self.settings = settings
        self.providers = providers
        self.access = access
        self.hasAccess = hasAccess
        self.known = known
        self.programName = programName
        self.covered = covered
        self.asData = asData
        self.now = now
        self.calendar = calendar
        self.commands = commands
        self.skills = skills
        self.offersNote = offersNote
        self.remember = remember
        self.remembersNothing = remembersNothing
        self.offersNothing = offersNothing
        self.onlyThisMac = onlyThisMac
        self.contact = contact
        self.commandOrigin = commandOrigin
        self.words = words
        self.reading = reading
        self.own = own
        self.preferred = preferred
        self.uptime = uptime
        self.longestNote = longestNote
    }
}
