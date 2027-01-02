import CryptoKit
import Foundation

/// Names a part that asks.
public enum PieceID: Hashable, Sendable {
    case ref(SourceRef)
    /// An earlier question with its answer.
    case turn(UUID)
    /// The order of a card that sends.
    case order(String)
}

/// A part of a content that asks: words that a card shows as one row, exactly as they go. It is one thing of a source, an
/// earlier question with its answer, or what a card sends.
public struct ReleasePiece: Sendable, Equatable {
    /// Names the part, such as the source or the answer. A press counts for this name and these words.
    public let id: PieceID
    /// The sources that it was made from.
    public let refs: [SourceRef]
    /// The words as they stand in the content.
    public let text: String

    public init(id: PieceID, refs: [SourceRef], text: String) {
        self.id = id
        self.refs = refs
        self.text = text
    }
}

/// One press on the card of a handover: the parts that the card showed, each with a hash of its words, for one receiver
/// and one model, in one chat or for one send. It lives while the app runs and it is not `Codable`, so it is never on disk.
///
/// Only the kit can make one, when its card is pressed, so no plug-in, no app and no model can write one.
public struct Handover: Sendable {
    /// The hash of the words of each part that the card showed, by its id.
    public let texts: [PieceID: String]
    /// The sources of these parts.
    public let refs: Set<SourceRef>
    /// `Receiver.key` of the one receiver that the card named.
    public let receiver: String
    /// The id of the chosen model. It names the account too: two accounts of one plan have the same `Receiver.key`.
    public let model: String?
    /// The chat in which the same words may go again to the same receiver, which has them already. Nil: the card sends,
    /// such as to an agent, and one send uses the press up.
    public let chat: ChatID?
    /// The other words of a part that stands twice, such as two lines of a meeting that have one ref.
    private let more: [PieceID: Set<String>]
    private let sent = Once()

    package init(pieces: [ReleasePiece], receiver: Receiver, model: String?, chat: ChatID?) {
        texts = Dictionary(pieces.map { ($0.id, Self.hash($0.text)) }) { first, _ in first }
        more = Dictionary(grouping: pieces, by: \.id).mapValues { Set($0.map { Self.hash($0.text) }) }
        refs = Set(pieces.flatMap(\.refs))
        self.receiver = receiver.key
        self.model = model
        self.chat = chat
    }

    /// The words of a source as the card shows them and as they leave: its title, where and when it is from, its facts
    /// (such as who said it) and the whole text. A new line, another title or one changed letter is another text.
    package static func words(of item: SourceItem) -> String {
        var head = [item.title ?? ""]
        let from = [item.place, item.time == .distantPast ? nil : item.time.formatted(.iso8601)].compactMap { $0 }
        head.append(from.joined(separator: ", "))
        head += item.facts.map { "\($0.name): \($0.value)" }
        return (head.filter { !$0.isEmpty } + [item.text]).joined(separator: "\n")
    }

    /// The part that one thing of a source is.
    package static func piece(of item: SourceItem) -> ReleasePiece {
        ReleasePiece(id: .ref(item.ref), refs: [item.ref], text: words(of: item))
    }

    package static func hash(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// This press was made for this receiver, model and chat, and it is not used up.
    package func holds(for other: Receiver, model otherModel: String?, in otherChat: ChatID?) -> Bool {
        receiver == other.key && model == otherModel && (chat == nil ? !sent.isDone : chat == otherChat)
    }

    package func covers(_ piece: ReleasePiece) -> Bool { more[piece.id]?.contains(Self.hash(piece.text)) ?? false }

    /// False: a press for one send was used already. A press of a chat holds again.
    func claim() -> Bool { chat != nil || sent.claim() }

    /// Shared by the copies of one press.
    private final class Once: @unchecked Sendable {
        private let lock = NSLock()
        private var done = false
        var isDone: Bool { lock.withLock { done } }
        func claim() -> Bool {
            lock.withLock {
                defer { done = true }
                return !done
            }
        }
    }
}

extension SourceItem {
    /// Every word of it that a card shows and a model reads, without keys and passwords.
    package func covered(by cover: (String) -> String) -> SourceItem {
        var item = self
        item.title = title.map(cover)
        item.place = place.map(cover)
        item.text = cover(text)
        item.facts = facts.map { NamedValue($0.name, cover($0.value)) }
        return item
    }
}
