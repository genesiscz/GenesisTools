import Foundation

/// The shape of a stored message. It is known before the words may be shown.
public struct ChatOutline: Identifiable, Sendable, Equatable {
    public let id: UUID
    public var question: String?
    public var characters: Int
    public var sources: Int
    public var cited: Int
    public init(id: UUID = UUID(), question: String? = nil, characters: Int = 0, sources: Int = 0, cited: Int = 0) {
        self.id = id
        self.question = question
        self.characters = characters
        self.sources = sources
        self.cited = cited
    }
}
