import ApplicationServices
import Foundation

/// A list with more rows than this is read by its visible rows only.
///
/// A table makes the view of every row that is asked about, also far outside the view. Measured with `see` on a plain
/// AppKit table on an M4 Max: 15 ms for each row, so 30 rows take 0.6 s, 90 take 1.6 s and 400 take 11 s. The lists of
/// Mail and Notes never answered within the 6 s timeout. The app does not see that the reader gave up: it finishes the
/// old request first, and Mail stood still for minutes.
public let longListRows = 40

/// A source that can count and take a part of an array attribute without its whole content.
public protocol RowSource: HierarchySource {
    /// nil when the attribute is unsupported or failed to read. These three throw when the app did not answer:
    /// that is no empty list, and a read of the whole list would make a busy app busier.
    func count(_ element: AXUIElement, _ name: String) throws -> Int?
    /// The first `limit` values of an attribute that holds a list of elements.
    func elements(_ element: AXUIElement, _ name: String, limit: Int) throws -> [AXUIElement]
    /// The value of an attribute that holds one element, which a ranged list read refuses.
    func element(_ element: AXUIElement, _ name: String) throws -> AXUIElement?
}

/// A list of which only a part is read.
public struct LongList {
    public let rows: Int
    public let shown: [AXUIElement]
    /// The columns and the header, which a table has beside its rows.
    let rest: [AXUIElement]

    public var children: [AXUIElement] { shown + rest }
    var omitted: String { "\(rows - shown.count) of \(rows) rows were not read; scroll the list to bring them into view" }

    /// nil for every other element, for a short list, and for a list that cannot tell its visible rows.
    public init?(_ element: AXUIElement, role: String?, source: RowSource) throws {
        let hasRows = role == "AXTable" || role == "AXOutline"
        guard hasRows || role == "AXList" || role == "AXGrid" else { return nil }

        let (all, visible) = hasRows ? ("AXRows", "AXVisibleRows") : (kAXChildrenAttribute as String, "AXVisibleChildren")
        guard let rows = try source.count(element, all), rows > longListRows,
              let count = try source.count(element, visible), count < rows else { return nil }

        self.rows = rows
        // A list that calls none of its rows visible still has rows. The first ones say more than nothing.
        shown = try count > 0 ? source.elements(element, visible, limit: count) : source.elements(element, all, limit: longListRows)
        let header = try hasRows ? source.element(element, "AXHeader") : nil
        rest = try hasRows ? source.elements(element, "AXColumns", limit: longListRows) + [header].compactMap { $0 } : []
    }
}

/// The long lists of a window, and the elements on the way to them.
public struct LongLists {
    var lists: [AXUIElement: LongList] = [:]
    var ancestors: Set<AXUIElement> = []

    public var isEmpty: Bool { lists.isEmpty }

    /// What can hold a list. A web page is left out: a browser has its rows in memory and answers at once.
    private static let containers: Set<String> = [
        "AXWindow", "AXSheet", "AXDialog", "AXDrawer", "AXPopover", "AXGroup", "AXSplitGroup", "AXScrollArea",
        "AXTabGroup", "AXLayoutArea", "AXLayoutItem", "AXBrowser", "AXUnknown",
    ]

    /// Level by level, because a list is near the window. `limit` bounds the round trips in a window of many parts.
    public init(in root: AXUIElement, source: RowSource, limit: Int = 400, expired: () -> Bool = { false }) throws {
        var queue: [(element: AXUIElement, path: [AXUIElement])] = [(root, [])]
        var next = 0
        while next < queue.count, next < limit, !expired() {
            let (element, path) = queue[next]
            next += 1
            let role = source.attribute(element, kAXRoleAttribute as String) as? String
            if let list = try LongList(element, role: role, source: source) {
                lists[element] = list
                ancestors.formUnion(path)
            } else if path.isEmpty || Self.containers.contains(role ?? ""), queue.count < limit {
                // A failed read is no list. The walk that follows reads the element again and says what is wrong.
                let children = (try? source.children(of: element)) ?? []
                queue.append(contentsOf: children.map { ($0, path + [element]) })
            }
        }
    }
}

/// Reads a window with long lists in pieces: the way to each list and the list itself attribute by attribute, and
/// every part beside them and every visible row with one bulk read of its own.
public final class LongListSource: HierarchySource {
    private let lists: LongLists
    private let everyRow: Bool
    private let live: HierarchySource
    private let read: (AXUIElement) throws -> HierarchySource
    private var pieces: [AXUIElement: HierarchySource] = [:]

    /// `everyRow` is for a search: it asks for all rows, one after the other, so the app is free between two of them.
    public init(lists: LongLists, everyRow: Bool = false, live: HierarchySource,
                read: @escaping (AXUIElement) throws -> HierarchySource) {
        self.lists = lists
        self.everyRow = everyRow
        self.live = live
        self.read = read
    }

    public func children(of element: AXUIElement) throws -> [AXUIElement] {
        if let list = lists.lists[element] { return try everyRow ? live.children(of: element) : list.children }
        if lists.ancestors.contains(element) { return try live.children(of: element) }

        do {
            let piece = try pieces[element] ?? read(element)
            return try keep(piece, for: element)
        } catch is BulkHierarchyError {
            // A gap in one piece is answered by the ground truth for that piece only.
            return try keep(live, for: element)
        }
    }

    private func keep(_ piece: HierarchySource, for element: AXUIElement) throws -> [AXUIElement] {
        let children = try piece.children(of: element)
        for part in children + [element] { pieces[part] = piece }
        return children
    }

    public func omitted(_ element: AXUIElement) -> String? { everyRow ? nil : lists.lists[element]?.omitted }

    public func attribute(_ element: AXUIElement, _ name: String) -> Any? {
        (pieces[element] ?? live).attribute(element, name)
    }

    public func actionNames(of element: AXUIElement) -> [String] { live.actionNames(of: element) }
    public func isValueSettable(_ element: AXUIElement) -> Bool? { live.isValueSettable(element) }
}
