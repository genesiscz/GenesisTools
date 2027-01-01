import CoreGraphics
import SwiftUI

/// What a text look is used for. Each use is a tool of its own with the same page.
public enum LookUse: String, Sendable, CaseIterable {
    case caption, text, note

    public var tool: EditorToolID {
        switch self {
        case .caption: .captions
        case .text: .text
        case .note: .notes
        }
    }
}

/// A style of the library, as `styles.list` answers it.
public struct LookStyle: Identifiable, Equatable, Sendable {
    public let id: String
    public var title: String
    public var about: String?
    /// His own one, which he can change, save over and forget. The others are the app's.
    public var isOwn: Bool
    public var revision: Int
    /// The style that it was copied from.
    public var basedOn: String?
    public var look: LookValue
    /// Revisions that can come back, the newest first.
    public var earlier: [Int]

    public init(id: String, title: String, about: String? = nil, isOwn: Bool = false, revision: Int = 1, basedOn: String? = nil, look: LookValue, earlier: [Int] = []) {
        (self.id, self.title, self.about, self.isOwn, self.revision) = (id, title, about, isOwn, revision)
        (self.basedOn, self.look, self.earlier) = (basedOn, look, earlier)
    }
}

/// A change that a person makes on the page.
public struct LookChange: Equatable, Sendable {
    /// The value that he changed, "box.bar.width".
    public let path: String
    /// Its new value; nil: the part is taken out.
    public let value: LookValue?
    /// The whole look with the change in it. An editor that keeps whole looks writes only this.
    public let look: LookValue
    /// The name of the step in Undo: "Thickness of the bar".
    public let name: String
    /// His hand still moves. Show it at once and ask only for a still. The last value comes again with false, and only that one
    /// is a step in Undo.
    public let isHeld: Bool

    public init(path: String, value: LookValue?, look: LookValue, name: String, isHeld: Bool) {
        (self.path, self.value, self.look, self.name, self.isHeld) = (path, value, look, name, isHeld)
    }
}

/// Which words a change is for: "All 41 lines", "This line", "This word".
public struct LookScope: Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String
    /// Why it cannot be chosen now: "Choose a line first".
    public let why: String?

    public init(_ id: String, _ title: String, why: String? = nil) { (self.id, self.title, self.why) = (id, title, why) }
}

/// Where the page puts rows that belong to the element and not to its look.
public enum LookPlace: Sendable, CaseIterable {
    /// Over everything: the words themselves.
    case words
    /// The size of the element, in the place of the look's own one.
    case size
    /// Beside the numbers of the letters: how wide it is, how its lines stand.
    case letters
    /// Beside the colour of a word: which word.
    case word
    /// First under "Time and moves": from when, how long.
    case time
    case place
    /// The last keys of the page: copy its look to all, delete it.
    case end
}

/// What the Look page reads and writes. Each editor fills it with its own service and its own edit, as a class that is
/// `@Observable`: the page reads the values in its body and draws again when they change.
@MainActor
public protocol StyleShelf: AnyObject {
    var use: LookUse { get }
    /// The library for this use, as the service lists it; nil: it is not here yet.
    var styles: [LookStyle]? { get }
    /// The picture of a style; nil until the app has drawn it. Asking for it is what loads it.
    func picture(of style: LookStyle) -> CGImage?
    /// These styles are on the screen and stand still. A shelf that knows a strong word of what he works on
    /// (`StrongWord`) asks for their pictures with it, and until then the fixed word stays (`LookLibrary.seen`).
    func seen(_ styles: [LookStyle])
    /// The look of what is chosen, with every default filled in. nil: nothing is chosen, and a click on a style makes one.
    /// While a hand moves this is already the look of the last `change`.
    var look: LookValue? { get }

    func change(_ change: LookChange)
    /// Takes a style for what is chosen, or makes a new element with it.
    func choose(_ style: LookStyle)
    /// Saves the look now as his own style; `over` is the own one that it replaces.
    func save(as title: String, over: LookStyle?)
    func copy(_ style: LookStyle, as title: String)
    /// Another name for an own style.
    func rename(_ style: LookStyle, as title: String)
    /// Brings an earlier revision of an own style back.
    func restore(_ style: LookStyle, revision: Int)
    func forget(_ style: LookStyle)

    /// Why a value cannot be changed here, in a sentence a person understands, or nil. It is asked for "said" and for
    /// "said.fill.color": an answer for a part counts for all that is in it.
    func why(_ path: String) -> String?
    /// The colours of this clip, "#FFD60A", the most used one first.
    var colors: [String] { get }
    /// Rows of the element itself, drawn with the others.
    func rows(_ place: LookPlace) -> [InspectorRow]
    /// The keys over time of the element; nil for one that has none, as all captions together.
    var keys: KeyHand? { get }
    var scopes: [LookScope] { get }
    var scope: String? { get set }
    /// The way to his own fonts; nil: this editor cannot add one.
    var fontDoor: LookFontDoor? { get }
}

public extension StyleShelf {
    func picture(of style: LookStyle) -> CGImage? { nil }
    func seen(_ styles: [LookStyle]) {}
    func why(_ path: String) -> String? { nil }
    var colors: [String] { [] }
    func rows(_ place: LookPlace) -> [InspectorRow] { [] }
    var keys: KeyHand? { nil }
    var scopes: [LookScope] { [] }
    var scope: String? { get { nil } set {} }
    var fontDoor: LookFontDoor? { nil }

    /// The style that the look now is a copy of.
    var chosenStyle: LookStyle? {
        guard let id = look?["from.style"]?.text else { return nil }
        return styles?.first { $0.id == id }
    }
}
