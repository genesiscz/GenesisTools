import AppKit

/// The tiles of a page in the rows that a person sees: a group starts a new row. ↑ and ↓ keep the column as far as the row goes.
struct TileRows: Equatable {
    let rows: [[String]]

    init(_ groups: [[String]], columns: Int) {
        rows = groups.flatMap { group in stride(from: 0, to: group.count, by: max(1, columns)).map { Array(group[$0..<min(group.count, $0 + max(1, columns))]) } }
    }

    func step(from id: String?, across: Int, down: Int) -> String? {
        guard let first = rows.first?.first else { return nil }
        guard let id, let row = rows.firstIndex(where: { $0.contains(id) }), let column = rows[row].firstIndex(of: id) else { return first }
        if down != 0 {
            let next = rows[min(rows.count - 1, max(0, row + down))]
            return next[min(next.count - 1, column)]
        }
        let all = rows.flatMap { $0 }
        return all.firstIndex(of: id).map { all[min(all.count - 1, max(0, $0 + across))] }
    }
}

/// Every page without the pointer: its tabs, the places of the list, and the tiles of Looks.
extension ShellModel {
    func stepPlace(_ by: Int) {
        let all = Place.fixed + streamers.map { .streamer($0.slug) }
        guard let now = all.firstIndex(of: place) else { return go(.today) }
        go(all[(now + by + all.count) % all.count])
    }

    var hasTabs: Bool { inner == nil && recording == nil && (place == .looks || place == .posting || person != nil && place == .streamer(person?.slug ?? "")) }

    func stepTab(_ by: Int) {
        guard hasTabs else { return }
        func next<Tab: CaseIterable & Equatable>(_ tab: Tab) -> Tab where Tab.AllCases == [Tab] {
            let all = Tab.allCases
            return all[((all.firstIndex(of: tab) ?? 0) + by + all.count) % all.count]
        }
        switch place {
        case .looks:
            looks.tab = next(looks.tab)
            looks.group = nil
            looks.chooseFirst()
        case .posting: posting.face = next(posting.face)
        default: if let person { person.tab = next(person.tab) }
        }
    }

    /// The arrows go over the tiles of Looks. An effect is only looked at, so it is chosen at once. A style and a layout hold
    /// for every new clip, so the arrows point at them and Return takes them.
    func walksTiles(_ keyCode: UInt16) -> Bool {
        guard inner == nil, recording == nil, !showsWork else { return false }
        if place == .today, [36, 76].contains(keyCode), isDecided, !kept.isEmpty {
            planWeek()
            return true
        }
        guard place == .looks || place == .posting else { return false }
        let start = looks.start
        let (across, down) = switch keyCode {
        case 123: (-1, 0)
        case 124: (1, 0)
        case 125: (0, 1)
        case 126: (0, -1)
        default: (0, 0)
        }
        if place == .posting { return walksWeek(keyCode, across, down) }
        guard across != 0 || down != 0 else { return [36, 76].contains(keyCode) && start.takePointed(on: looks.tab) }
        switch looks.tab {
        case .captions:
            guard let next = TileRows(start.shelves.map { $0.styles.map(\.id) }, columns: looks.columns).step(from: start.styles.pointed ?? start.style?.id, across: across, down: down) else { return false }
            start.styles.point(at: next)
        case .layouts:
            start.pointedLayout = TileRows([StartModel.layouts.map(\.id)], columns: StartModel.layouts.count).step(from: start.pointedLayout ?? start.look.value?.layout, across: across + down, down: 0)
        case .effects, .sounds:
            guard let next = TileRows([looks.shown.map(\.id)], columns: looks.columns).step(from: looks.chosen, across: across, down: down) else { return false }
            looks.choose(next)
        }
        looks.walked += 1
        return true
    }
}

extension StartModel {
    struct Shelf: Identifiable { let title: String?; let styles: [ClipsCaptions.Style]; var id: String { title ?? "" } }

    /// The five that read best on the clips of the test stand first, then the groups of the service.
    var shelves: [Shelf] {
        let all = styles.answer?.styles ?? [], first = ["yellow-punch", "green-light", "jumping-box", "comic", "highlighter"]
        let groups = (styles.answer?.groups ?? []).map { group in Shelf(title: group.title, styles: all.filter { $0.group == group.id && !first.contains($0.id) }) }
        return [Shelf(title: nil, styles: first.compactMap { id in all.first { $0.id == id } })] + groups.filter { !$0.styles.isEmpty }
    }

    func takePointed(on tab: LooksModel.Tab) -> Bool {
        switch tab {
        case .captions:
            guard let style = styles.pointed.flatMap(styles.style) else { return false }
            choose(style)
        case .layouts:
            guard let layout = pointedLayout else { return false }
            set("layout", .text(layout))
        case .effects, .sounds: return false
        }
        return true
    }
}
