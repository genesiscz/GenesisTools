import Foundation

/// A name with its value, such as an argument of a step or a fact of a source.
public struct NamedValue: Sendable, Equatable {
    public var name: String
    public var value: String
    public init(_ name: String, _ value: String) { self.name = name; self.value = value }
}

/// What a plug-in tells about one of its things. The same value goes to the model, to the check of the sentences and to
/// the card under the answer.
public struct SourceItem: Sendable, Equatable {
    public var ref: SourceRef
    public var time: Date
    /// When it ended, for one that lasts, such as a meeting. Nil: it is asked for by `time` alone.
    public var end: Date?
    public var title: String?
    /// The part that was found, or the whole text when it was asked for.
    public var text: String
    /// Where it comes from, such as an application or "Mail".
    public var place: String?
    /// What it belongs to, such as a project.
    public var group: String?
    public var address: URL?
    /// What a command opens. They have their own fields, so that no command reads a path out of a free text.
    public var file: URL?
    public var folder: URL?
    public var facts: [NamedValue]
    /// Its text goes to no model outside this Mac, also when the plug-in allows it for others.
    public var staysHere: Bool

    public init(ref: SourceRef, time: Date, end: Date? = nil, title: String? = nil, text: String = "", place: String? = nil,
                group: String? = nil, address: URL? = nil, file: URL? = nil, folder: URL? = nil, facts: [NamedValue] = [],
                staysHere: Bool = false) {
        self.ref = ref
        self.time = time
        self.end = end
        self.title = title
        self.text = text
        self.place = place
        self.group = group
        self.address = address
        self.file = file
        self.folder = folder
        self.facts = facts
        self.staysHere = staysHere
    }

    public func fact(_ name: String) -> String? { facts.first { $0.name == name }?.value }
}

/// A source under an answer. The number is the one in the text, such as "[3]".
public struct ChatSource: Identifiable, Sendable, Equatable {
    public var number: Int
    public var item: SourceItem
    public var isCited: Bool
    public var id: Int { number }
    public init(number: Int, item: SourceItem, isCited: Bool) {
        self.number = number
        self.item = item
        self.isCited = isCited
    }
}
