import SwiftUI

/// One word of the text on a desk, with its seconds of the source.
public struct DeskWord: Equatable, Sendable {
    public let text: String
    public let seconds: ClosedRange<Double>

    public init(text: String, seconds: ClosedRange<Double>) {
        self.text = text
        self.seconds = seconds
    }
}

/// An element of a desk whose file was moved or deleted, so nothing of it is seen in the movie.
public struct DeskLoss: Equatable, Sendable, Identifiable {
    public let ref: ItemRef
    public let name: String
    public var id: String { ref.id }

    public init(ref: ItemRef, name: String) {
        self.ref = ref
        self.name = name
    }
}

/// An open edit file with the shared tools on it. The recorder part makes one for the window of another part, which puts its
/// own tools beside them (`ToolTable([desk.tools, own])`) and shows them in a `ToolShell`. So a page exists once, and the
/// parts do not know each other.
@MainActor
public protocol EditorDesk: AnyObject {
    var tools: [EditorTool] { get }
    var clock: any TimelineClock { get }
    var durationUs: Int64 { get }

    /// Its first picture is there. A movie of a few minutes takes about a second, and until then the stage would be black.
    var isDrawn: Bool { get }
    var isPlaying: Bool { get }
    /// How fast it plays: 1 is the speed of the edit.
    var rate: Float { get set }
    var isMuted: Bool { get set }
    func play()
    func pause()
    func seek(outUs: Int64)

    /// Between the time that plays and the time of the movie, for a window whose timeline counts in the movie. Nil: that
    /// moment is cut out.
    func sourceUs(atOut: Int64) -> Int64
    func outUs(ofSource: Int64) -> Int64?

    /// The chosen element, of a kind that a shared tool owns. A kind of another part clears it.
    var chosen: ItemRef? { get set }
    /// The width of the picture over its height, in the shape that the edit has now.
    var shape: CGFloat { get }
    /// The names of the two steps, "Move Text"; nil when there is none.
    var undoName: String? { get }
    var redoName: String? { get }
    func undo()
    func redo()
    /// Everything that a hand did is in the file when this returns, so that another writer can go on from it.
    func saved() async
    /// Another writer changed the file: reads it now, and returns when the picture shows it. The desk also finds such a change
    /// by itself, a moment later.
    func readAgain() async throws
    /// Who writes a correction of the words, in a window where it has to go further than this edit: into the captions, a title,
    /// every effect that shows the word. Nil: the desk writes it into the edit.
    var onWords: ((_ fix: WordsFix) -> Void)? { get set }
    /// How a window writes the words of each line, by the millisecond of the source at which the line starts: a clip writes the
    /// names of a streamer as his list has them.
    var heard: [Int: [String]] { get set }
    /// The words of the text in their order, empty until they are read. Another list of the same speech can have other times.
    var words: [DeskWord] { get }
    /// The words that are chosen in the text, in the seconds of `words`. A window that shows the words too keeps both the same.
    var chosenWords: ClosedRange<Double>? { get set }
    /// The pictures whose file is gone. Empty until the files were looked for.
    var lost: [DeskLoss] { get }
    /// Looks for the files again: a person can move one back while the window is open.
    func lookForFiles()
    /// After each change of a shared tool that is in the file, with its name as Undo says it: "Move Text".
    var onChange: ((_ name: String) -> Void)? { get set }

    /// Every element that lies under a point of the picture (0...1 from its top left) at the playhead, the top one first.
    func things(at point: CGPoint) -> [ItemRef]
    /// A click on the picture, and the size of the picture in points. The window says whether it took something: it has things
    /// on the picture that the desk does not know. Without it the desk takes what it finds.
    var onClick: ((_ point: CGPoint, _ size: CGSize) -> Bool)? { get set }

    /// Asks who gets the look of an element, for a window that knows the same kind in other edits. Without it, or where it gives
    /// nothing, the desk asks for the others of its own edit.
    var copyPanel: ((_ ref: ItemRef, _ close: @escaping () -> Void) -> CopyLookPanel?)? { get set }

    /// The picture with the handles of the open tool on it, and no keys of its own. A click on nothing chooses nothing.
    func stage(open: EditorToolID?) -> AnyView
    /// The timeline with every lane of the edit.
    func timeline(width: CGFloat) -> AnyView
    func timelineHeight(window: CGFloat) -> CGFloat
    /// Keeps what a hand still holds, and lets the file go.
    func close()
}

/// A correction of what is said.
public enum WordsFix: Equatable, Sendable {
    /// The line that starts at this second of the source says this. No words: nobody reads it.
    case line(atSec: Double, text: String)
    /// Whole words, in every line.
    case everywhere(find: String, replace: String)
}

/// What a part of the app gives to the editors of the others. The app fills it when it starts
/// (Sources/GenesisTools/Parts.swift).
@MainActor
public enum EditorParts {
    /// Opens the edit of a movie, or an edit file; nil in a build without the recorder part.
    public static var openDesk: ((_ path: String) async throws -> any EditorDesk)?
}
