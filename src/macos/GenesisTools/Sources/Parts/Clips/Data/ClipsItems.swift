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

    var ref: ItemRef { ItemRef(kind: kind, id: id) }
    /// Its box lies on the streamer's picture and not on the clip.
    var isOnStream: Bool { ["zoom", "shape", "redaction"].contains(kind) }
    func holds(_ second: Double) -> Bool { fromSec <= second && second < toSec }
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
        struct Params: Encodable { let clipId: String; let from: String; let to: [String] }
        typealias Result = EditAnswer
    }

    /// The elements of an effect stay, and from now on they are the person's.
    enum TakeApart: ClipsMethod {
        static let name = "proposal.apart"
        typealias Params = GetItem.Params
        typealias Result = EditAnswer
    }
}
