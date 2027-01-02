// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/Additions.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
import CoreGraphics
import Foundation

/// Somebody that a person named with "@".
public struct ChatContact: Sendable, Equatable {
    public var name: String
    public var address: String?

    public init(name: String, address: String?) {
        self.name = name
        self.address = address
    }
}

/// What a person put into a question besides its words.
public enum ChatAttachment: Sendable, Equatable {
    /// Things of a plug-in, one or many.
    case sources([SourceRef])
    /// An answer from somewhere else in the app, with what it was made from and whether its words stay here. The app knows both.
    case answer(question: String, text: String, sources: [SourceRef], staysHere: Bool)
    /// Text that a person picked or framed.
    case text(PickedText)
    /// A file, by its text.
    case file(AttachedFile)
    /// A time, a place or a group that holds every read of the question.
    case narrow(ChatNarrow)
    /// Only the plug-in that made it can read it, such as a whole day.
    case own(PluginValue)
}

extension ChatAttachment {
    public var sources: [SourceRef] {
        switch self {
        case .sources(let refs), .answer(_, _, let refs, _): refs
        case .text(let picked): picked.source.map { [$0] } ?? []
        case .file, .narrow, .own: []
        }
    }

    public var origin: PluginID? { if case .own(let value) = self { value.plugin } else { nil } }

    public var staysHere: Bool {
        switch self {
        case .answer(_, _, _, let stays): stays
        case .text(let picked): picked.staysHere
        case .sources, .file, .narrow, .own: false
        }
    }

    public var texts: [String] {
        switch self {
        case .sources: []
        case .answer(let question, let text, _, _): [question, text]
        case .text(let picked): [picked.text] + picked.places.map(\.name)
        case .file(let file): [file.name, file.text]
        case .narrow(let narrow): [narrow.place, narrow.group].compactMap(\.self)
        case .own(let value): [value.value]
        }
    }

    public var bytes: Int {
        let picture = if case .text(let picked) = self { picked.picture?.count ?? 0 } else { 0 }
        return texts.reduce(picture) { $0 + $1.utf8.count }
    }

    /// A picture goes through as it is. The app covers it before it makes the attachment.
    public func covered(by cover: (String) -> String) -> ChatAttachment {
        switch self {
        case .sources:
            return self
        case .answer(let question, let text, let refs, let stays):
            return .answer(question: cover(question), text: cover(text), sources: refs, staysHere: stays)
        case .text(var picked):
            picked.text = cover(picked.text)
            picked.places = picked.places.map { PickedText.Place(id: $0.id, name: cover($0.name)) }
            return .text(picked)
        case .file(var file):
            (file.name, file.text) = (cover(file.name), cover(file.text))
            return .file(file)
        case .narrow(var narrow):
            (narrow.place, narrow.group) = (narrow.place.map(cover), narrow.group.map(cover))
            return .narrow(narrow)
        case .own(let value):
            return .own(PluginValue(value.plugin, kind: value.kind, value: cover(value.value)))
        }
    }
}

public struct PickedText: Sendable, Equatable {
    /// Where the text comes from. The id is the one that the rules of the app know, such as the bundle of an application.
    public struct Place: Sendable, Equatable {
        public var id: String
        public var name: String

        public init(id: String, name: String) {
            self.id = id
            self.name = name
        }
    }

    public var text: String
    public var places: [Place]
    /// The source that it was picked from. Nil when it comes from no source.
    public var source: SourceRef?
    /// The picture of it. It stays with the question: no provider can carry a picture, so no model gets it.
    public var picture: Data?
    /// The person selected it in another application and gave it to the chat. False: the app read it from a part that the person framed.
    public var isSelection: Bool
    public var staysHere: Bool
    /// The engine sets it: the source was erased or may not be told, so its text and its source are not here any more.
    public var isGone = false

    public init(text: String, places: [Place] = [], source: SourceRef? = nil, picture: Data? = nil, isSelection: Bool = false,
                staysHere: Bool = false) {
        self.text = text
        self.places = places
        self.source = source
        self.picture = picture
        self.isSelection = isSelection
        self.staysHere = staysHere
    }
}

/// A file that a person gave to the chat. Only its name and its text are held, while the app runs.
public struct AttachedFile: Sendable, Equatable {
    public var name: String
    /// Empty: nothing in it can be read as text.
    public var text: String
    /// The file holds more text than this.
    public var isCut: Bool
    /// Where it lies, for a command that opens or shows it. Nil for a picture that was copied.
    public var url: URL?

    public init(name: String, text: String, isCut: Bool = false, url: URL? = nil) {
        self.name = name
        self.text = text
        self.isCut = isCut
        self.url = url
    }
}

/// What the person fixed for one question: a time, a place or a group that they picked from a list. Code holds every read
/// of the turn to it, whatever the words of the question or a model say.
public struct ChatNarrow: Sendable, Equatable {
    public var time: DateInterval?
    /// Such as an application. The same word as in `SourceItem`.
    public var place: String?
    /// Such as a project.
    public var group: String?
    /// Only the sources of one kind, for an app whose plug-ins have several. Nil: every kind.
    public var kind: SourceKind?

    public init(time: DateInterval? = nil, place: String? = nil, group: String? = nil, kind: SourceKind? = nil) {
        self.time = time
        self.place = place
        self.group = group
        self.kind = kind
    }

    public var isEmpty: Bool { self == ChatNarrow() }

    public func keeps(_ item: SourceItem) -> Bool {
        if let time, !time.contains(item.time), !lasts(item, into: time) { return false }
        if let place, item.place?.caseInsensitiveCompare(place) != .orderedSame { return false }
        if let group, item.group?.caseInsensitiveCompare(group) != .orderedSame { return false }
        return true
    }

    /// One that only touches the time at its edge is not in it.
    private func lasts(_ item: SourceItem, into time: DateInterval) -> Bool {
        guard let end = item.end else { return false }
        return item.time < time.end && end > time.start
    }
}

/// An attachment with its words above the field.
public struct ChatChip: Identifiable, Sendable, Equatable {
    public let id: UUID
    public var attachment: ChatAttachment
    public var label: String
    public var symbol: String

    public init(id: UUID = UUID(), _ attachment: ChatAttachment, label: String, symbol: String) {
        self.id = id
        self.attachment = attachment
        self.label = label
        self.symbol = symbol
    }
}

/// A named thing of a plug-in: a project, a file, a contact, a call. One list serves "@" and the list of everything.
public struct NamedThing: Identifiable, Sendable, Equatable {
    public var id: String
    public var symbol: String
    public var title: String
    public var detail: String
    /// Under "@": what goes along with the question. Nil: not offered there.
    public var chip: ChatChip?
    /// In the list of everything: what the screens of the plug-in open. Nil: not offered there.
    public var opens: PluginValue?
    /// A search found it for the typed words, so the list under "@" does not filter it again.
    public var isFound = false

    public init(id: String, symbol: String, title: String, detail: String = "", chip: ChatChip? = nil, opens: PluginValue? = nil) {
        self.id = id
        self.symbol = symbol
        self.title = title
        self.detail = detail
        self.chip = chip
        self.opens = opens
    }
}

public protocol ThingNaming: Sendable {
    /// The best ones first. Called for each letter, and a newer call cancels the older one.
    func things(matching typed: String, limit: Int) async -> [NamedThing]
}

/// A question that stands ready, such as one of an empty chat or one that follows an answer. Its text goes to the chat as
/// words of the person. So an app that puts a title or a name from outside into it leaves out one that reads as a request.
public struct ReadyQuestion: Identifiable, Sendable, Equatable {
    public var symbol: String?
    public var text: String
    public var id: String { text }

    public init(symbol: String? = nil, text: String) {
        self.symbol = symbol
        self.text = text
    }
}

/// The skills that a person can pick. Only the text of a skill is ever read, by its id.
public protocol SkillTexts: Sendable {
    func skills() -> [ChatSkill]
    /// Without what is not meant for a model. It throws when the skill is gone.
    func text(of id: ChatSkill.ID) throws -> String
}

/// A window on the screen, as the window server lists it: the front one first.
public struct PartWindow: Equatable, Sendable {
    public var id: UInt32
    public var pid: pid_t
    public var bundleID: String?
    public var name: String?
    /// From the upper left of the main display.
    public var frame: CGRect

    public init(id: UInt32, pid: pid_t, bundleID: String? = nil, name: String? = nil, frame: CGRect) {
        self.id = id
        self.pid = pid
        self.bundleID = bundleID
        self.name = name
        self.frame = frame
    }
}
