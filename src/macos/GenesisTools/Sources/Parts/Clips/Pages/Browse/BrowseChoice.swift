/// What is chosen on a wall or in a list, the way files are chosen in the Finder: click, ⇧ for a row, ⌘ for one more, ⌘A.
struct BrowseChoice: Equatable {
    private(set) var chosen: Set<String> = []
    /// The tile that the arrows go from and that Space looks at.
    private(set) var focus: String?
    private var anchor: String?

    mutating func click(_ id: String, in order: [String], shift: Bool, command: Bool) {
        if shift, let anchor, let from = order.firstIndex(of: anchor), let to = order.firstIndex(of: id) {
            let row = order[min(from, to)...max(from, to)]
            chosen = command ? chosen.union(row) : Set(row)
        } else if command {
            if chosen.remove(id) == nil { chosen.insert(id) }
            anchor = id
        } else {
            chosen = [id]
            anchor = id
        }
        focus = id
    }

    /// The arrows: the focus goes over the tiles, and the choice goes with it, or grows with ⇧.
    mutating func move(across: Int, down: Int, columns: Int, in order: [String], shift: Bool) {
        guard let next = TileRows([order], columns: columns).step(from: focus, across: across, down: down) else { return }
        click(next, in: order, shift: shift && anchor != nil, command: false)
    }

    mutating func selectAll(_ order: [String]) {
        chosen = Set(order)
        anchor = order.first
        focus = focus ?? order.first
    }

    mutating func drop(_ id: String) { chosen.remove(id) }

    mutating func clear() {
        chosen = []
        anchor = nil
    }

    mutating func reset() { self = BrowseChoice() }
}
