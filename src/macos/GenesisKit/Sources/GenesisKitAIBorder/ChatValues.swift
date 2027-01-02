// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/ChatValues.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import Foundation

// What a chat and its screens hand to each other.

/// One thing that was done for an answer. The window shows all of them, in their order.
public struct ChatStep: Identifiable, Sendable, Equatable {
    public enum Kind: Sendable, Equatable {
        /// What the question asks for, as the model read it.
        case plan
        /// A read of the sources, by the name of the tool, such as search.
        case lookup(String)
        /// What the model thought. `result` is its text, as much as the service shows.
        case thinking
        /// The app changed something that the model wrote, or asked it once more.
        case check
        /// Something that the chat did or offers to do, by the id of the command.
        case command(String)
        /// Notes of the person that the model got.
        case notes
    }

    public enum State: Sendable, Equatable { case working, done, failed }

    public struct Argument: Sendable, Equatable {
        public var name: String
        public var value: String

        public init(_ name: String, _ value: String) {
            self.name = name
            self.value = value
        }
    }

    /// Unique in the turn. A part that shows steps makes its own.
    public var id: String
    public var kind: Kind
    /// Such as "Searched for invoice in Mail".
    public var title: String
    /// What was asked for, as the model or the app wrote it.
    public var arguments: [Argument]
    /// The numbers of the sources that it gave.
    public var found: [Int]
    /// The text that came back, as the model got it, or what it thought.
    public var result: String
    public var state: State
    public var began: Date
    /// Nil while it runs.
    public var seconds: TimeInterval?
    /// What the head of the answer says while the step runs. Nil: its title.
    public var activity: String?
    /// Set for the step of a command, so that the step says what became of it when the person presses.
    public var command: Command?
    /// Only its title shows until the person opens it, also where every step stands open. A failed step opens anyway.
    public var startsClosed = false
    /// False: a lookup step that only says something, such as which place was not read. It does not say "none found".
    public var looked = true

    /// The thing on a card that a step stands for.
    public struct Command: Sendable, Equatable {
        public var order: UUID
        /// The place of its target. Nil: the card asks which of them, and the step stands for all.
        public var place: Int?
        /// The title while it waits, and once it was done.
        public var offered: String
        public var done: String
        /// What became of it, in a word. The app fills it from the order.
        public var result: String

        /// The symbol that the order carries, for a screen without the catalog of the app.
        public var symbol: String?

        public init(order: UUID, place: Int?, offered: String, done: String, result: String = "") {
            self.order = order
            self.place = place
            self.offered = offered
            self.done = done
            self.result = result
        }
    }

    public init(id: String, kind: Kind, title: String, arguments: [Argument] = [], found: [Int] = [],
                result: String = "", state: State = .working, began: Date, seconds: TimeInterval? = nil,
                activity: String? = nil, command: Command? = nil) {
        self.activity = activity
        self.id = id
        self.kind = kind
        self.title = title
        self.arguments = arguments
        self.found = found
        self.result = result
        self.state = state
        self.began = began
        self.seconds = seconds
        self.command = command
    }
}

/// How an answer came about. It is kept while the app runs.
public struct ChatWork: Sendable, Equatable {
    public var steps: [ChatStep]
    /// The model that wrote, as its service names it.
    public var model: String?
    /// The name of the plug-in whose code wrote the answer. Then `model` is nil: none wrote.
    public var byPlugin: String?
    public var effort: String?
    public var began: Date
    /// Nil while it runs.
    public var seconds: TimeInterval?
    /// What left the app. Nil when nothing did.
    public var sent: ChatSent?

    public init(steps: [ChatStep] = [], model: String? = nil, effort: String? = nil, began: Date,
                seconds: TimeInterval? = nil, sent: ChatSent? = nil) {
        self.steps = steps
        self.model = model
        self.effort = effort
        self.began = began
        self.seconds = seconds
        self.sent = sent
    }
}

/// Who gets the text of a turn.
public struct ChatDestination: Sendable, Equatable {
    public enum Place: Sendable, Equatable {
        case thisMac
        /// A program on this Mac that listens at an address, by its name.
        case program(String)
        /// A service on the internet, by its name.
        case internet(String)
    }

    public var place: Place
    /// The name of the provider.
    public var model: String
    /// Why this model cannot answer now.
    public var problem: String?

    public init(place: Place, model: String, problem: String? = nil) {
        self.place = place
        self.model = model
        self.problem = problem
    }
}

/// What left the app in one turn. Nil when nothing did.
public struct ChatSent: Sendable, Equatable {
    public var sources: Int
    public var bytes: Int
    /// Who got it, when that is not the one that wrote the answer: the person chose the model of this Mac after a
    /// first request. Nil: the destination of the answer.
    public var to: String?

    public init(sources: Int, bytes: Int, to: String? = nil) {
        self.sources = sources
        self.bytes = bytes
        self.to = to
    }
}

/// What the sources of a stored answer do not carry, found after the answer was shown.
public struct ChatCheck: Sendable, Equatable {
    public let id: UUID
    public var unverified: [Range<Int>]

    public init(id: UUID, unverified: [Range<Int>]) {
        self.id = id
        self.unverified = unverified
    }
}

/// A model that can be chosen for a chat.
public struct ChatChoice: Identifiable, Sendable, Equatable {
    public struct ID: Hashable, Sendable {
        public var provider: String
        /// Nil for a provider with no list of models.
        public var model: String?

        public init(provider: String, model: String? = nil) {
            self.provider = provider
            self.model = model
        }
    }

    public var id: ID
    /// The provider and the model in one line.
    public var name: String
    public var destination: ChatDestination
    public var provider: String
    /// The name of the model alone. Nil when the provider has only one or has not said which ones it has.
    public var model: String?
    /// How hard the model may think, the lightest first. Empty: it has no levels.
    public var efforts: [String]
    public var standardEffort: String?
    public var contextTokens: Int?

    public init(id: ID, name: String, destination: ChatDestination, provider: String? = nil, model: String? = nil,
                efforts: [String] = [], standardEffort: String? = nil, contextTokens: Int? = nil) {
        self.id = id
        self.name = name
        self.destination = destination
        self.provider = provider ?? name
        self.model = model
        self.efforts = efforts
        self.standardEffort = standardEffort
        self.contextTokens = contextTokens
    }
}

/// What answers the next question of a chat.
public struct ChatPick: Sendable, Equatable {
    public var choice: ChatChoice
    /// The level that the person chose. Nil: the standard one of the model.
    public var effort: String?
    /// Who gets the text of the next question, with what stands in its way now. It can differ from the one of the choice:
    /// a program on this Mac gets the text, and the model that it runs works on a server.
    public var destination: ChatDestination

    /// Without a destination it is the one of the choice.
    public init(choice: ChatChoice, effort: String? = nil, destination: ChatDestination? = nil) {
        self.choice = choice
        self.effort = effort
        self.destination = destination ?? choice.destination
    }
}

/// A skill that the person can pick for one question.
public struct ChatSkill: Identifiable, Sendable, Equatable {
    /// The name of its folder.
    public var id: String
    public var name: String
    /// The description, at most 200 characters.
    public var words: String
    /// Such as "~/.agents/skills".
    public var place: String
    /// Of the whole SKILL.md.
    public var characters: Int

    public init(id: String, name: String, words: String, place: String, characters: Int) {
        self.id = id
        self.name = name
        self.words = words
        self.place = place
        self.characters = characters
    }
}

/// A skill as the list of a chat shows it.
public struct ChatSkillRow: Identifiable, Sendable, Equatable {
    public var skill: ChatSkill
    /// Why it cannot be used with the model of the chat.
    public var problem: String?

    public var id: ChatSkill.ID { skill.id }

    public init(skill: ChatSkill, problem: String? = nil) {
        self.skill = skill
        self.problem = problem
    }
}

/// Which model writes answers, and what each one needs. One value under a UserDefaults key that the app gives. What
/// belongs to a provider stands under its id, and an id that is not known stays as it is.
public struct AnswerSettings: Sendable, Equatable, Codable {

    public var version = 1
    public var provider = "apple"
    /// Off: a question shows the sources that match, and no model is started.
    public var writesAnswers = true
    /// Headings for a day. A Beta, off.
    public var headings = false
    /// Whether the notes that the person saved go into a chat prompt.
    public var usesNotes = true
    /// Whether the chat offers to keep what the person said about their work.
    public var proposesNotes = true
    /// Provider id, field id, value.
    public var providers: [String: [String: String]] = [:]
    /// What was last picked in a chat: the next new chat starts with it. Nil: `provider` with its values.
    public var chat: ChatModel?

    public struct ChatModel: Sendable, Equatable, Codable {
        public var provider: String
        /// Nil: the one that the values of the provider name.
        public var model: String?
        /// Nil: the standard level of the model.
        public var effort: String?

        public init(provider: String, model: String? = nil, effort: String? = nil) {
            self.provider = provider
            self.model = model
            self.effort = effort
        }
    }

    public init(provider: String = "apple", writesAnswers: Bool = true, headings: Bool = false,
                providers: [String: [String: String]] = [:], chat: ChatModel? = nil) {
        self.chat = chat
        self.provider = provider
        self.writesAnswers = writesAnswers
        self.headings = headings
        self.providers = providers
    }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        version = try values.decodeIfPresent(Int.self, forKey: .version) ?? 1
        provider = try values.decodeIfPresent(String.self, forKey: .provider) ?? "apple"
        writesAnswers = try values.decodeIfPresent(Bool.self, forKey: .writesAnswers) ?? true
        headings = try values.decodeIfPresent(Bool.self, forKey: .headings) ?? false
        usesNotes = try values.decodeIfPresent(Bool.self, forKey: .usesNotes) ?? true
        proposesNotes = try values.decodeIfPresent(Bool.self, forKey: .proposesNotes) ?? true
        providers = try values.decodeIfPresent([String: [String: String]].self, forKey: .providers) ?? [:]
        chat = try values.decodeIfPresent(ChatModel.self, forKey: .chat)
    }

    /// The standard value when nothing was saved or what was saved cannot be read.
    public static func read(_ data: Data?) -> AnswerSettings {
        data.flatMap { try? JSONDecoder().decode(AnswerSettings.self, from: $0) } ?? AnswerSettings()
    }
}

/// How a small model read a question.
public struct ChatPlan: Sendable, Equatable {
    public enum Kind: String, Sendable, CaseIterable {
        /// A greeting, thanks, small talk.
        case talk
        /// About the app or the model itself.
        case app
        /// Knowledge that no source has to give.
        case general
        /// The last answer in another form: shorter, as a list, in another language.
        case rework
        case history
    }

    public var kind: Kind
    /// The question in English, so that it can be understood without the chat.
    public var question: String
    /// What to search for in the sources. Empty when only a time matters.
    public var words: [String]
    /// The person wants to see the sources more than read about them.
    public var shows: Bool

    public init(kind: Kind, question: String, words: [String] = [], shows: Bool = false) {
        self.kind = kind
        self.question = question
        self.words = words
        self.shows = shows
    }
}

public enum ChatEvent: Sendable, Equatable {
    /// More of the answer, to be added to what came before.
    case text(String)
    /// More of what the model thinks, to be added to what came before.
    case thinking(String)
    /// What the service counted for this turn so far. The last one counts.
    case usage(ChatUsage)
    /// The model that writes, when the service names it.
    case model(String)
}

/// Thrown by a provider when the request and the lookups do not fit into the model's window. The engine then runs
/// the turn once more with half the material.
public struct ChatContextExceeded: Error, Sendable, Equatable {
    public init() {}
}


