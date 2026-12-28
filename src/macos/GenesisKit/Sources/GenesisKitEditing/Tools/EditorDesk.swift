import SwiftUI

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
    /// After each change of a shared tool that is in the file, with its name as Undo says it: "Move Text".
    var onChange: ((_ name: String) -> Void)? { get set }

    /// The picture with the handles of the open tool on it, and no keys of its own. A click on nothing chooses nothing.
    func stage(open: EditorToolID?) -> AnyView
    /// The timeline with every lane of the edit.
    func timeline(width: CGFloat) -> AnyView
    func timelineHeight(window: CGFloat) -> CGFloat
    /// Keeps what a hand still holds, and lets the file go.
    func close()
}

/// What a part of the app gives to the editors of the others. The app fills it when it starts
/// (Sources/GenesisTools/Parts.swift).
@MainActor
public enum EditorParts {
    /// Opens the edit of a movie, or an edit file; nil in a build without the recorder part.
    public static var openDesk: ((_ path: String) async throws -> any EditorDesk)?
}
