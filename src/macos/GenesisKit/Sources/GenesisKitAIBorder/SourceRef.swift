import Foundation

/// What kind of thing a source is, such as "note" or "page". It is stored, so it never changes.
public struct SourceKind: RawRepresentable, Hashable, Sendable, Codable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ name: String) { rawValue = name }
}

/// One thing that an answer can be made from. Kind and id together name it, in this run and in the next one.
public struct SourceRef: Hashable, Sendable, Codable {
    public let kind: SourceKind
    public let id: String
    public init(_ kind: SourceKind, _ id: String) { self.kind = kind; self.id = id }
    public init(_ kind: SourceKind, _ id: UUID) { self.init(kind, id.uuidString) }
    public var uuid: UUID? { UUID(uuidString: id) }
}

/// A source that a model got for one answer, cited or not. When it is erased, the words of the answer go with it.
public struct UsedSource: Hashable, Sendable {
    /// The number of the source in its chat. It is never given to another source of the same chat.
    public var number: Int
    public var source: SourceRef
    public var time: Date
    public var isCited: Bool

    public init(number: Int, source: SourceRef, time: Date, isCited: Bool) {
        self.number = number
        self.source = source
        self.time = time
        self.isCited = isCited
    }
}
