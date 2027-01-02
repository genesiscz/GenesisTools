// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/Helper.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import Foundation

/// A model that can be asked to help, as the card lists it.
public struct HelperModel: Identifiable, Sendable, Equatable {
    public var id: ChatChoice.ID
    /// The model, as its service names it.
    public var name: String
    /// Who serves it.
    public var provider: String
    /// The account of a subscription that it is billed to. Nil when there is one way only.
    public var account: String?
    /// With a key that pays for each question. It is never chosen by the app and never remembered.
    public var isPaid: Bool
    public var destination: ChatDestination

    public init(id: ChatChoice.ID, name: String, provider: String, account: String?, isPaid: Bool,
                destination: ChatDestination) {
        self.id = id
        self.name = name
        self.provider = provider
        self.account = account
        self.isPaid = isPaid
        self.destination = destination
    }
}

/// What a press on the card of a helper would send, made for one task and one model.
public struct HelperPackage: Sendable, Equatable {
    public var order: ChatOrder
    public var models: [HelperModel]
    public var model: ChatChoice.ID?
    /// The exact text after the masking, as it goes.
    public var text: String
    public var bytes: Int
    public var sources: Int
    /// Applications whose text stayed on this Mac, so the text is without it.
    public var leftOut: [String]
    /// The chat is private and the text leaves this Mac.
    public var isPrivate: Bool
    /// Why it cannot be asked now.
    public var problem: String?

    public init(order: ChatOrder, models: [HelperModel], model: ChatChoice.ID?, text: String, bytes: Int, sources: Int,
                leftOut: [String], isPrivate: Bool, problem: String?) {
        self.order = order
        self.models = models
        self.model = model
        self.text = text
        self.bytes = bytes
        self.sources = sources
        self.leftOut = leftOut
        self.isPrivate = isPrivate
        self.problem = problem
    }
}

/// A task that another model is asked to do. The person sees who asks, which model and account, and the text that goes.
public struct HelperAsk: Sendable, Equatable {
    public enum Asker: Sendable, Equatable {
        case person
        /// The model of the chat, with its own sentence about why. It is shown as plain text.
        case model(why: String)
        /// The app itself, when the model of this Mac cannot answer.
        case app
    }

    public var task: String
    /// Nil until one is chosen.
    public var model: ChatChoice.ID?
    public var asker: Asker

    public static let longestTask = 4_000

    public init(task: String, model: ChatChoice.ID? = nil, asker: Asker = .person) {
        self.task = task
        self.model = model
        self.asker = asker
    }
}

extension HelperAsk {
    private static let cut: Character = "\u{1E}"

    /// As it travels in an action of the chat. The task stands last, because it can hold any sign.
    public var encoded: String {
        let from: [String] = switch asker {
        case .person: ["person", ""]
        case .model(let why): ["model", why.replacingOccurrences(of: String(Self.cut), with: " ")]
        case .app: ["app", ""]
        }
        return (from + [model?.provider ?? "", model?.model ?? "", task]).joined(separator: String(Self.cut))
    }

    public init?(encoded: String) {
        let parts = encoded.split(separator: Self.cut, maxSplits: 4, omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 5 else { return nil }
        let asker: Asker = switch parts[0] {
        case "model": .model(why: parts[1])
        case "app": .app
        default: .person
        }
        let model = parts[2].isEmpty ? nil : ChatChoice.ID(provider: parts[2], model: parts[3].isEmpty ? nil : parts[3])
        self.init(task: parts[4], model: model, asker: asker)
    }
}

// A helper is asked by an action of the app's own. Saved chats and rules hold it, so its name and payload stay.
extension HelperAsk {
    private static let tag = "askHelper\u{1F}"

    public var action: CommandAction { .own(Self.tag + encoded) }

    /// Nil for every other action.
    public init?(action: CommandAction) {
        guard case .own(let value) = action, value.hasPrefix(Self.tag) else { return nil }
        self.init(encoded: String(value.dropFirst(Self.tag.count)))
    }
}

extension CommandAction {
    public static func askHelper(_ ask: HelperAsk) -> CommandAction { ask.action }
}
