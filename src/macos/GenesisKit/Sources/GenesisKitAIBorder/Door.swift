import Foundation

// The door for private text. This file needs SourceRef.swift and nothing else, so it stands without a plug-in, a turn or a
// provider.

/// The name of a plug-in. It stands in the log of the door, so it never changes.
public struct PluginID: Hashable, Sendable, Codable {
    public let name: String
    public init(_ name: String) { self.name = name }
}

/// What may leave this Mac. There is no default: who does not answer this does not compile.
public enum LeavingRule: Sendable, Equatable {
    /// Text of this owner goes to the model of this Mac only.
    case staysHere
    /// Text may go to a receiver outside only after the person pressed a card that shows it and names that receiver.
    case afterYes(what: String)
    /// Text may go to a model outside, after the door has asked the rules of the app. `what` tells the person in the
    /// settings what would go, such as "Words of your notes".
    case afterRelease(what: String)
}

/// The three states that a person can give a source: what its row in the settings offers.
public enum LeavingChoice: String, Sendable, Codable, CaseIterable {
    /// Its words go to a model outside this Mac without a question.
    case always
    /// A card comes before each handover.
    case ask
    /// Its words stay on this Mac, and no card comes.
    case never

    public func rule(what: String) -> LeavingRule {
        switch self {
        case .always: .afterRelease(what: what)
        case .ask: .afterYes(what: what)
        case .never: .staysHere
        }
    }
}

extension LeavingRule {
    private var strictness: Int {
        switch self {
        case .staysHere: 2
        case .afterYes: 1
        case .afterRelease: 0
        }
    }

    /// The one that lets less leave.
    package static func stricter(_ one: LeavingRule, _ other: LeavingRule) -> LeavingRule {
        other.strictness > one.strictness ? other : one
    }
}

/// Who owns some kinds of sources, as the door has to know it. A plug-in is one, and a small app can write one by hand.
public protocol ReleaseOwner: Sendable {
    var id: PluginID { get }
    var leaving: LeavingRule { get }
    /// Each kind has one owner in an app.
    var kinds: Set<SourceKind> { get }
    /// Those that still exist, also when they are hidden from others. What is missing was erased, and then every answer
    /// that used it loses its words for good. So this throws when it cannot look, such as without a permission. It never
    /// gives an empty set for "I do not know". The door asks it each time something leaves, so it should be quick.
    func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef>
    /// The same question, asked by the door when something is about to leave, with who would get the words. The default
    /// asks the one above. A receiver never changes what is missing: an owner that keeps a source from this receiver
    /// throws a refusal, such as `ReleaseRefusal.staysHere`, and never leaves it out.
    func existing(_ refs: Set<SourceRef>, for receiver: Receiver) async throws -> Set<SourceRef>
}

extension ReleaseOwner {
    public func existing(_ refs: Set<SourceRef>, for receiver: Receiver) async throws -> Set<SourceRef> {
        try await existing(refs)
    }
}

/// Who gets text. Only `thisMac` is inside: a program at an address of this Mac is outside, because nobody sees what it
/// does with the text. An app can have a type of its own with more cases, and it maps it to this one.
public enum Receiver: Sendable, Hashable, Codable {
    /// The windows of the app and the model of macOS.
    case thisMac
    /// A program on this Mac that listens at an address.
    case program(Address)
    /// A service on the internet.
    case service(Address)
    /// A way out that only the app knows and that has no address, such as a program over a pipe, a shortcut or a folder. No
    /// provider of the kit sends to it.
    case app(key: String, name: String)

    /// Where text goes. It holds no key, because the one who makes it is the provider: `Receiver.key` is computed from it.
    public struct Address: Sendable, Hashable, Codable {
        /// The id of the provider that sends to it. Text that was released for one provider is never sent by another, and the
        /// key of a service is looked up by it.
        public let provider: String
        public let name: String
        /// Where the bytes go. For a service behind a program of this Mac it is the address of that program. Nil when a
        /// provider finds the address by itself.
        public let url: URL?
        /// The program that was seen to listen there, as the app can prove it. Nil for a service that no program of this Mac
        /// passes on.
        public let listener: String?
        /// The service that a program of this Mac says it passes the text on to, such as "anthropic.com". For a service that
        /// is reached without a program it is read from `url`, and this counts only when there is no address.
        public let host: String?
        public init(provider: String, name: String, url: URL?, listener: String? = nil, host: String? = nil) {
            self.provider = provider
            self.name = name
            self.url = url
            self.listener = listener
            self.host = host
        }
        /// At this Mac somebody listens who can pass the text on.
        public var isAtThisMac: Bool { url?.host().map(["127.0.0.1", "localhost", "::1"].contains) ?? false }
    }

    /// Access, budget and log are bound to it. It is made from everything that an access is for, so two different addresses
    /// never have the same key, and no provider can give the key of another receiver. An app stores it: the form never changes.
    /// Two paths at one host of a service on the internet are one receiver and have one key.
    public var key: String {
        func clean(_ text: String) -> String { text.replacingOccurrences(of: "|", with: "%7C") }
        switch self {
        case .thisMac: return "thisMac"
        case .program(let one): return "server:\(clean(one.provider))|\(one.url?.absoluteString ?? "")|\(one.listener ?? "")"
        case .service(let one):
            let start = "service:\(clean(one.provider))|"
            guard let url = one.url else { return start + clean(one.host ?? "") }
            if one.isAtThisMac { return start + "\(clean(one.host ?? ""))|\(url.absoluteString)|\(one.listener ?? "")" }
            return start + (url.host() ?? "") + (url.port.map { ":\($0)" } ?? "")
        case .app(let key, _): return key.hasPrefix("server:") || key.hasPrefix("service:") ? "app:" + key : key
        }
    }

    /// Where the bytes of this provider go. Nil: the text was released for another provider, or it goes to no address. A
    /// provider asks it before it sends.
    public func address(for provider: String) -> Address? {
        switch self {
        case .program(let one), .service(let one): one.provider == provider ? one : nil
        case .thisMac, .app: nil
        }
    }
}

/// The way on which text leaves, for the line in the log. It is stored there, so a name never changes.
public struct ReleaseRoute: RawRepresentable, Hashable, Codable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    /// The windows of the app.
    public static let app = ReleaseRoute(rawValue: "app")
}

/// Private text, or text that was made from it. Only this can be released.
public protocol RecordedContent: Sendable {
    /// The name of this kind of text in the log, such as "chat".
    var tool: String { get }
    /// The plug-ins that gave any of it.
    var origins: Set<PluginID> { get }
    var sources: Set<SourceRef> { get }
    /// Something in it goes to no model outside this Mac.
    var staysHere: Bool { get }
    /// What the budget counts: every text and every picture that leaves, also the words of an error. Two things are not in it:
    /// the fixed words of the app, and the question that the person writes now.
    var bytes: Int { get }
    /// The same with every text given through `cover`, which takes out keys and passwords. Only what the person typed stays as
    /// it is. A picture cannot be covered here: the app covers it before it gives it to the chat.
    func covered(by cover: (String) -> String) -> Self
    /// The chat that sends this. A press of a card counts only in its own chat. Nil: this content is of no chat.
    var chat: ChatID? { get }
    /// The id of the chosen model that reads this. A press counts only for the model that its card named.
    var model: String? { get }
    /// Each part that asks, with its words as they stand in this content. Every one of them needs a press, and a source
    /// that asks and stands in no part is refused.
    var pieces: [ReleasePiece] { get }
    /// When `staysHere`: the sources that make it stay, all of them in `pieces`, so that a press can open it. Nil: it
    /// cannot say, such as for words without a source, and then nothing opens it.
    var staysFor: Set<SourceRef>? { get }
}

extension RecordedContent {
    public var chat: ChatID? { nil }
    public var model: String? { nil }
    public var pieces: [ReleasePiece] { [] }
    public var staysFor: Set<SourceRef>? { nil }
}

/// Text that the door gave out for one receiver. Every way out takes this and nothing else.
public struct Released<Value: Sendable>: Sendable {
    public let value: Value
    public let receiver: Receiver

    /// Called by `ReleaseDoor.release` only. It stands in the same file for this reason.
    fileprivate init(value: Value, receiver: Receiver) {
        self.value = value
        self.receiver = receiver
    }

    // The closure can return any text, so only the providers may call this. They are in this package, and an app is not.
    package func map<Other: Sendable>(_ form: (Value) throws -> Other) rethrows -> Released<Other> {
        Released<Other>(value: try form(value), receiver: receiver)
    }
}

/// The bytes of a request. Only a provider can make one, so text that was released as plain bytes is sent by nobody.
public struct RequestBody: Sendable, Equatable {
    public let data: Data
    package init(_ data: Data) { self.data = data }
}

/// Why nothing was given out.
public enum ReleaseRefusal: Error, Sendable, Equatable {
    /// The plug-in, or one of its things, allows no model outside this Mac.
    case staysHere(PluginID?)
    /// The person has to say yes first, on a card that shows these words and names this receiver. The sources are those
    /// that no press covers. Empty: words without a source, which no card can show.
    case asks(Set<SourceRef>)
    /// The content names a plug-in or a kind of source that the app did not give to the door.
    case unknown(String)
    /// A mistake of the app: two owners have this name or this kind. The door stays shut, also for this Mac.
    case ownedTwice(String)
    /// A source was erased while this was read.
    case changed
    case erasing, unreadable, noAccess, limit
    /// The person is asked for the access now.
    case waiting
    /// Another program listens at the address than the one that was allowed, which is named.
    case otherProgram(String)
    /// The reason of the app, in a sentence for the person.
    case other(String)
}

/// An error of an app that means one of these refusals, so that the engine reads one kind of refusal.
public protocol ReleaseRefusing: Error {
    var releaseRefusal: ReleaseRefusal { get }
}

extension ReleaseRefusal: ReleaseRefusing {
    public var releaseRefusal: ReleaseRefusal { self }
}

/// What is about to leave, for the access, the budget and the log of the app. It holds no text. `tool` is the name that the
/// type of the content gives, so who adds such a type gives a fixed name.
public struct Leaving: Sendable, Equatable {
    public let receiver: Receiver
    public let route: ReleaseRoute
    public let tool: String
    public let origins: Set<PluginID>
    public let sources: Int
    public let bytes: Int
    /// A press of the person allowed it. The log says so.
    public var confirmed = false
}

/// What only the app can decide. Each step is a member of its own and none has a default, so an app that leaves one out does
/// not compile. The order of the steps is in the door.
public protocol ReleaseRules: Sendable {
    /// The text without keys, passwords and card numbers. The door calls it for every text, also for this Mac.
    func covered(_ text: String) -> String
    /// Throws while something is being erased. The door asks it also for this Mac, and also for a text without a source.
    func ready() async throws(ReleaseRefusal)
    /// Room in the budget. It is held until `free`, so that two answers at once do not take the same room.
    func reserve(_ leaving: Leaving) async throws(ReleaseRefusal)
    func hasAccess(_ receiver: Receiver) async -> Bool
    /// The line in the log. When it throws, nothing leaves.
    func record(_ leaving: Leaving) async throws(ReleaseRefusal)
    /// Called once after each `reserve` that did not throw, whether the text left or not.
    func free(_ leaving: Leaving) async
}

/// The one way out. An actor of the kit, with the rules of the app.
public actor ReleaseDoor {
    private let owners: [SourceKind: any ReleaseOwner]
    private let names: [PluginID: any ReleaseOwner]
    private let twice: String?
    private let rules: any ReleaseRules

    /// Two owners with one name, or with one kind, are a mistake of the app. Nobody could say whose rule counts. So the door
    /// takes neither side: it refuses everything with `ownedTwice`, also for this Mac, and the first answer of the first
    /// start shows it.
    public init(owners: [any ReleaseOwner], rules: any ReleaseRules) {
        var byKind: [SourceKind: any ReleaseOwner] = [:], byName: [PluginID: any ReleaseOwner] = [:], twice: String?
        for owner in owners {
            if byName.updateValue(owner, forKey: owner.id) != nil { twice = twice ?? owner.id.name }
            for kind in owner.kinds.sorted(by: { $0.rawValue < $1.rawValue }) where byKind.updateValue(owner, forKey: kind) != nil {
                twice = twice ?? kind.rawValue
            }
        }
        self.owners = byKind
        names = byName
        self.twice = twice
        self.rules = rules
    }

    /// `handed`: the presses of the person that still hold. Only words of a source that asks need one.
    public func release<Content: RecordedContent>(_ content: Content, to receiver: Receiver, by route: ReleaseRoute,
                                                  handed: [Handover] = [])
        async throws(ReleaseRefusal) -> Released<Content> {
        if let twice { throw .ownedTwice(twice) }
        let isOutside = receiver != .thisMac
        // 1. Keys, passwords and card numbers go out of every text.
        let content = content.covered(by: rules.covered)
        // 2. Content that stays here, and cannot say which source makes it so.
        let staying = content.staysHere ? content.staysFor ?? [] : []
        if isOutside, content.staysHere, staying.isEmpty || !staying.isSubset(of: content.sources) { throw .staysHere(nil) }
        // 3. The owner of each source. It joins the origins, so a text cannot hide its plug-in by leaving it out.
        let asked = Dictionary(grouping: content.sources, by: \.kind)
        var origins = content.origins
        for kind in asked.keys {
            guard let owner = owners[kind] else { throw .unknown(kind.rawValue) }
            origins.insert(owner.id)
        }
        // 4. Each origin is known, and none stays here. A press does not open an owner that stays here.
        var need = isOutside ? staying : []
        for origin in origins {
            guard let owner = names[origin] else { throw .unknown(origin.name) }
            guard isOutside else { continue }
            switch owner.leaving {
            case .staysHere: throw .staysHere(origin)
            case .afterYes:
                let own = content.sources.filter { owners[$0.kind]?.id == origin }
                // Words of an owner that asks, and no source of it: no card could show them.
                if own.isEmpty { throw .asks([]) }
                need.formUnion(own)
            case .afterRelease: break
            }
        }
        // 4b. A press covers exactly the parts that its card showed, for one receiver and model, in one chat.
        let pieces = isOutside ? content.pieces : []
        if !need.isEmpty || !pieces.isEmpty {
            let holding = handed.filter { $0.holds(for: receiver, model: content.model, in: content.chat) }
            var open = need.subtracting(pieces.flatMap(\.refs)), used: Set<Int> = [], isShown = open.isEmpty
            for piece in pieces {
                if let index = holding.firstIndex(where: { $0.covers(piece) }) {
                    used.insert(index)
                } else {
                    open.formUnion(piece.refs)
                    isShown = false
                }
            }
            if !isShown { throw .asks(open) }
            // A press for one send is used up here, also when a later step refuses.
            for index in used where !holding[index].claim() { throw .asks(need) }
        }
        guard isOutside else {
            try await stillThere(asked, for: receiver)
            return Released(value: content, receiver: receiver)
        }
        // 5. Room in the budget. From here on `free` runs at every end.
        let leaving = Leaving(receiver: receiver, route: route, tool: content.tool, origins: origins, sources: content.sources.count, bytes: content.bytes,
                              confirmed: !pieces.isEmpty)
        try await rules.reserve(leaving)
        do throws(ReleaseRefusal) {
            // 6. No erase runs, and nothing was erased.
            try await stillThere(asked, for: receiver)
            // 7. The person can take the access back while this waited. Without the line in the log nothing leaves.
            guard await rules.hasAccess(receiver) else { throw .noAccess }
            try await rules.record(leaving)
        } catch {
            await rules.free(leaving)
            throw error
        }
        await rules.free(leaving)
        // 8. The value.
        return Released(value: content, receiver: receiver)
    }

    private func stillThere(_ asked: [SourceKind: [SourceRef]], for receiver: Receiver) async throws(ReleaseRefusal) {
        try await rules.ready()
        for (kind, refs) in asked {
            guard let owner = owners[kind] else { throw .unknown(kind.rawValue) }
            let left: Set<SourceRef>
            do { left = try await owner.existing(Set(refs), for: receiver) } catch { throw error as? ReleaseRefusal ?? .unreadable }
            if left != Set(refs) { throw .changed }
        }
    }
}
