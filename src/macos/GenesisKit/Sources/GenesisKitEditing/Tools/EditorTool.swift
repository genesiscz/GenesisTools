import SwiftUI

/// The id of a tool, as a command line and a saved setting write it.
public struct EditorToolID: RawRepresentable, Hashable, Sendable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ rawValue: String) { self.rawValue = rawValue }
}

/// One element of an edit, whoever made it: what it is and which one.
public struct ItemRef: Hashable, Sendable {
    public let kind: String
    public let id: String

    public init(kind: String, id: String) {
        self.kind = kind
        self.id = id
    }
}

/// What a tool knows of the editor it stands in, and the two things it can do there.
@MainActor
public struct ToolContext {
    public let editPath: String
    public var chosen: ItemRef?
    public let clock: any TimelineClock
    public let choose: (ItemRef?) -> Void
    /// Opens a tool; nil goes back to the list of all tools.
    public let open: (EditorToolID?) -> Void

    /// False while the edit is still read. A page has its name alone until then: every other word on it would be a guess.
    public var isRead: Bool { !editPath.isEmpty }

    /// A view that reads it draws again with each picture of a playing movie, so a page reads it in its actions and in a
    /// small view of its own, and never in its body.
    public var playheadUs: Int64 { clock.outUs }

    public init(editPath: String, chosen: ItemRef? = nil, clock: any TimelineClock, choose: @escaping (ItemRef?) -> Void,
                open: @escaping (EditorToolID?) -> Void) {
        self.editPath = editPath
        self.chosen = chosen
        self.clock = clock
        self.choose = choose
        self.open = open
    }

    /// The id of the chosen element when it is one of these kinds.
    public func chosen(_ kinds: String...) -> String? { chosen.flatMap { kinds.contains($0.kind) ? $0.id : nil } }
}

/// One tool of an editor. Its name, its sign, its colour and its place stand in `ToolNames`; the part that gives it adds
/// what only that part knows. Its page has the ready choices and the values of what is chosen (`ToolPage`); the list of what
/// the edit has of it is a view of its own, because it stands beside an upright picture and at the end of the page beside a
/// wide one.
@MainActor
public struct EditorTool {
    public let id: EditorToolID
    /// The kinds of element that open this tool.
    public let owns: Set<String>
    /// Its key as a person reads it, "⌘1" or "C". The window handles the key.
    public let key: String?
    public let isShown: (ToolContext) -> Bool
    /// A count that waits for a person, on the sign.
    public let badge: (ToolContext) -> String?
    /// What the edit has of this tool, in a few words: "2 zooms, one follows the cursor".
    public let says: (ToolContext) -> String?
    /// The same as a small picture for the list of all tools, at most 104 by 40 points.
    public let glance: ((ToolContext) -> AnyView)?
    /// The page, a `ToolPage`.
    public let page: (ToolContext) -> AnyView
    /// What the edit has of this tool, usually `ToolItems`.
    public let list: ((ToolContext) -> AnyView)?

    public init(_ id: EditorToolID, owns: Set<String> = [], key: String? = nil, isShown: @escaping (ToolContext) -> Bool = { _ in true },
                badge: @escaping (ToolContext) -> String? = { _ in nil }, says: @escaping (ToolContext) -> String? = { _ in nil },
                glance: ((ToolContext) -> AnyView)? = nil, list: ((ToolContext) -> AnyView)? = nil, page: @escaping (ToolContext) -> AnyView) {
        self.id = id
        self.owns = owns
        self.key = key
        self.isShown = isShown
        self.badge = badge
        self.says = says
        self.glance = glance
        self.list = list
        self.page = page
    }

    public var name: ToolName { ToolNames[id] }
}
