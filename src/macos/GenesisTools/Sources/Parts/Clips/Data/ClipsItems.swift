import Foundation

// Every element of a clip's edit, one at a time: the Swift mirror of src/clips/lib/service/item-protocol.ts.

/// One element of the edit: a text, a zoom, a blurred part, a sound. It says who made it, because an element of an effect
/// follows its effect until a person takes that apart.
struct ClipsItem: Decodable, Equatable, Identifiable {
    struct Maker: Decodable, Equatable {
        enum Who: String, Decodable { case you, effect, plan }
        let who: Who
        /// The effect that made it and still owns it.
        var proposal: String?
        /// The effect that a person took apart.
        var from: String?
    }

    let id: String
    let kind: String
    let title: String
    let fromSec: Double
    let toSec: Double
    /// 0...1: of the canvas for texts and layers, of the streamer's picture for zooms, marks and hidden parts.
    let box: ClipsBox?
    let by: Maker
    let depth: Double
    /// The look that a text is drawn in.
    var look: String?
    /// Where the box of a zoom counts: in the finished picture, or on the stream when nothing says it.
    enum Space: String, Decodable { case canvas }
    var space: Space?
    /// A key of an element that moves. `size` is the size of a text, the width of a picture or the strength of a zoom.
    struct Key: Decodable, Equatable {
        let at: Double
        let x: Double
        let y: Double
        let size: Double
        let opacity: Double
        let turn: Double
        let ease: MotionEase
    }
    /// How it moves; its box is then the one at the first key.
    var keys: [Key]?
    /// Degrees, clockwise, without keys.
    var turn: Double?

    var ref: ItemRef { ItemRef(kind: kind, id: id) }
    /// Its box lies on the streamer's picture and not on the clip.
    var isOnStream: Bool { space != .canvas && ["zoom", "shape", "redaction"].contains(kind) }
    func holds(_ second: Double) -> Bool { fromSec <= second && second < toSec }

    var motion: MotionTrack? {
        keys.flatMap { MotionTrack($0.map { MotionKey(atUs: Int64(sec: $0.at), place: .init(x: $0.x, y: $0.y, size: $0.size, opacity: $0.opacity, turn: $0.turn), ease: $0.ease) }) }
    }

    /// Where it stands at a second: its box goes and grows with its keys, about the place that they name.
    func box(at second: Double) -> ClipsBox? {
        guard let box, let motion else { return box }
        let first = motion.keys[0].place, now = motion.place(at: Int64(sec: second)), grown = now.size / max(0.0001, first.size)
        if kind == "zoom" {
            let side = box.width / grown, held = { (middle: Double) in min(1 - side, max(0, middle - side / 2)) }
            return ClipsBox(x: held(now.x), y: held(now.y), width: side, height: side)
        }
        return ClipsBox(x: now.x + (box.x - first.x) * grown, y: now.y + (box.y - first.y) * grown, width: box.width * grown, height: box.height * grown)
    }

    /// The words that a key of it can hold.
    private static let keyWords: Set<String> = ["x", "y", "size", "opacity", "turn"]

    /// Where the playhead is for its keys: inside its own time.
    func keySecond(_ second: Double) -> Double { min(toSec, max(fromSec, second)) }

    /// What a hand changed while the playhead stands at a second. One that has keys gets a key there; a movement that was
    /// measured ends with a new place.
    func placed(_ values: [String: ClipsJSON], at second: Double) -> [String: ClipsJSON] {
        let own = values.filter { Self.keyWords.contains($0.key) }
        guard motion?.isByHand == true, !own.isEmpty else { return values }
        return values.filter { !Self.keyWords.contains($0.key) }.merging(["key": .fields(own.merging(["at": .number(keySecond(second))]) { $1 })]) { $1 }
    }

    func turn(at second: Double) -> Double { motion?.place(at: Int64(sec: second)).turn ?? turn ?? 0 }
}

/// What the window can put into a clip by hand.
enum ClipsAdded: String, Encodable { case text, zoom, redaction, shape, layer, voiceover }

extension ClipsAPI {
    enum Items: ClipsMethod {
        static let name = "item.list"
        typealias Params = ClipRef
        struct Result: Decodable { let items: [ClipsItem] }
    }

    enum GetItem: ClipsMethod {
        static let name = "item.get"
        struct Params: Encodable { let clipId: String; let id: String }
        struct Result: Decodable, Equatable { let item: ClipsItem; var values: [String: ClipsJSON]; let look: LookValue? }
    }

    /// The keys of `values` are the ones of the editor's own operation for that kind.
    enum SetItem: ClipsMethod {
        static let name = "item.set"
        struct Params: Encodable { let clipId: String; let id: String; let values: [String: ClipsJSON] }
        typealias Result = EditAnswer
    }

    enum AddItem: ClipsMethod {
        static let name = "item.add"
        struct Params: Encodable { let clipId: String; let kind: ClipsAdded; let atSec: Double; var toSec: Double?; var values: [String: ClipsJSON] = [:] }
        typealias Result = EditAnswer
    }

    enum RemoveItem: ClipsMethod {
        static let name = "item.remove"
        typealias Params = GetItem.Params
        typealias Result = EditAnswer
    }

    enum DuplicateItem: ClipsMethod {
        static let name = "item.duplicate"
        typealias Params = GetItem.Params
        typealias Result = EditAnswer
    }

    /// The named elements get how this one looks and moves.
    enum CopyLook: ClipsMethod {
        static let name = "item.copyLook"
        /// Elements of this clip, or the same kind in other clips.
        enum Target: Encodable {
            case items([String]), clips([String])

            private enum Keys: String, CodingKey { case clips }

            func encode(to encoder: Encoder) throws {
                switch self {
                case .items(let ids):
                    var one = encoder.singleValueContainer()
                    try one.encode(ids)
                case .clips(let ids):
                    var fields = encoder.container(keyedBy: Keys.self)
                    try fields.encode(ids, forKey: .clips)
                }
            }
        }
        struct Params: Encodable { let clipId: String; let from: String; let to: Target }
        /// What each of the other clips took, or why it took nothing.
        struct Copied: Decodable, Equatable { let clipId: String; let count: Int; let why: String? }
        struct Result: Decodable {
            let edit: EditAnswer
            let copied: [Copied]?

            private enum Keys: String, CodingKey { case copied }

            init(from decoder: Decoder) throws {
                edit = try EditAnswer(from: decoder)
                copied = try decoder.container(keyedBy: Keys.self).decodeIfPresent([Copied].self, forKey: .copied)
            }
        }
    }

    /// How many elements of the kind of this one every other clip has.
    enum LookTakers: ClipsMethod {
        static let name = "item.takers"
        struct Params: Encodable { let clipId: String; let from: String }
        struct One: Decodable, Equatable { let clipId: String; let count: Int }
        struct Result: Decodable { let clips: [One] }
    }

    /// The elements of an effect stay, and from now on they are the person's.
    enum TakeApart: ClipsMethod {
        static let name = "proposal.apart"
        typealias Params = GetItem.Params
        typealias Result = EditAnswer
    }
}
