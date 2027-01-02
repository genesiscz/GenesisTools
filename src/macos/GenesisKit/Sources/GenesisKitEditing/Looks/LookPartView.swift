import GenesisKit
import SwiftUI

/// One part of a line.
struct LookPartView: View {
    let part: LookPart
    let line: LookLine
    let hand: LookHand
    @Environment(\.editorSkin) private var skin
    @Environment(\.lookIsNarrow) private var isNarrow

    var body: some View {
        let _ = RenderProbe.hit("kit.lookPartView")
        switch part {
        case .value(let path): value(path)
        case .colors(let path): off(path) { LookColorRow(hand: hand, path: path) }
        case .swatch(let path): off(path) { LookColorKey(hand: hand, path: path).padding(.top, 2) }
        case .paint(let path): off("\(path).color") { paint(path) }
        case .second(let path): off("\(path).to") { second(path) }
        case .orNone(let path, let key, let none, let isWide): off("\(path).\(key)") { orNone(path, key, none, isWide && !isNarrow) }
        case .kinds(let path): off(path) { kinds(path) }
        case .onOff(let path): off(path) {
            LookSwitch(title: line.title, isOn: hand.look[path] != nil) { hand.set(path, to: $0 ? LookStart.value(LookField.key(path)) : nil) }
        }
        case .count(let path, let most, let words): off(path) { count(path, most, words) }
        case .speakers: off("speakers") {
            HStack(spacing: 5) { ForEach(0..<(hand.look["speakers"]?.list?.count ?? 0), id: \.self) { place in off("speakers.\(place)") { LookColorKey(hand: hand, path: "speakers.\(place)").padding(.top, 2) } } }
        }
        }
    }

    private func off(_ path: String, @ViewBuilder _ content: () -> some View) -> some View { LookOff(why: hand.why(path), content: content) }

    @ViewBuilder private func value(_ path: String) -> some View {
        switch LookField[path]?.kind {
        case .number: LookNumberField(hand: hand, path: path)
        case .font: off(path) {
            let isRow = LookField[path]?.isOptional ?? false
            LookFontKey(title: LookField[path]?.says ?? "Font", chosen: hand.value(path)?.text ?? "inter", isOptional: isRow, width: (isRow ? 128 : 116) - (isNarrow ? 28 : 0), door: hand.shelf.fontDoor) { hand.set(path, to: $0.map(LookValue.text)) }
        }
        case .flag: off(path) {
            LookToggleKey(title: LookField[path]?.says ?? path, isOn: hand.value(path)?.flag ?? false, set: { hand.set(path, to: .flag($0)) }) { Text("I").font(.system(size: 14, weight: .bold, design: .serif).italic()) }
        }
        case .choice(let options): off(path) { choice(path, options) }
        case .color: off(path) { LookColorKey(hand: hand, path: path) }
        case nil: EmptyView()
        }
    }

    /// Short choices stand side by side, longer ones are a menu.
    @ViewBuilder private func choice(_ path: String, _ options: [LookField.Option]) -> some View {
        let says = LookField[path]?.says ?? path, now = hand.value(path)?.text
        if path.hasSuffix(".case") {
            tabs(says, [("typed", "Aa"), ("upper", "AA"), ("lower", "aa")], now, id: path) { hand.set(path, to: .text($0)) }
        } else if !isNarrow, options.count <= 3, options.reduce(0, { $0 + $1.title.count }) <= 28 {
            tabs(says, options.map { ($0.id, $0.title) }, now, id: path) { hand.set(path, to: .text($0)) }
        } else {
            LookMenu(title: says, options: options, chosen: now) { hand.set(path, to: .text($0)) }
        }
    }

    private func tabs(_ says: String, _ options: [(id: String, title: String)], _ now: String?, id: String, pick: @escaping (String) -> Void) -> some View {
        GenSegmentedTabs(says, items: options.map { .init($0.id, $0.title) }, selection: Binding(get: { now ?? "" }, set: pick), minSegmentWidth: 30, identifier: "look.\(id)").fixedSize()
    }

    @ViewBuilder private func orNone(_ path: String, _ key: String, _ none: String, _ isWide: Bool) -> some View {
        let at = "\(path).\(key)", says = LookField[at]?.says ?? line.title
        if case .choice(let options)? = LookField[at]?.kind {
            let all = [LookField.Option(id: "", title: none)] + options, now = hand.look[path] == nil ? "" : hand.look[at]?.text ?? "", pick = { (id: String) in
                if id.isEmpty { hand.set(path, to: nil) } else { hand.set(at, to: .text(id)) }
            }
            if isWide { tabs(says, all.map { ($0.id, $0.title) }, now, id: at, pick: pick) } else { LookMenu(title: says, options: all, chosen: now, pick: pick) }
        }
    }

    private func kinds(_ path: String) -> some View {
        let kinds = LookKind.of(path), now = hand.look[path].map(kinds.now) ?? ""
        return LookMenu(title: line.title, options: [.init(id: "", title: "None")] + kinds.list.map { .init(id: $0.id, title: $0.title) }, chosen: now) { id in
            if let kind = kinds.list.first(where: { $0.id == id }) { hand.set(path, values: kind.values) } else { hand.set(path, to: nil) }
        }
    }

    private func count(_ path: String, _ most: Int, _ words: String) -> some View {
        let now = hand.look[path]?.list?.count ?? 0
        let options = (0...most).map { LookField.Option(id: String($0), title: $0 == 0 ? "None" : Plural.count($0, words)) }
        return LookMenu(title: line.title, options: options, chosen: String(now)) { id in
            guard let next = Int(id), next != now else { return }
            let list = hand.look[path]?.list ?? [], start = LookStart.value("\(path).#") ?? .group([:])
            // A new line takes the values of the last one, so that it is seen beside it and not only as a start.
            hand.set(path, to: next == 0 && LookField.key(path) == "rows" ? nil : .list(Array(list.prefix(next)) + Array(repeating: path == "rows" ? .group([:]) : list.last ?? start, count: max(0, next - list.count))))
        }
    }

    private func paint(_ path: String) -> some View {
        let isTwo = hand.look["\(path).to"] != nil
        return VStack(alignment: .trailing, spacing: 5) {
            HStack(spacing: 6) {
                LookColorRow(hand: hand, path: "\(path).color")
                off("\(path).to") {
                    LookMenu(title: "One colour or two", options: [.init(id: "one", title: "Plain"), .init(id: "two", title: "Two")], chosen: isTwo ? "two" : "one") { id in
                        hand.set("\(path).to", to: id == "two" ? .text(hand.second(of: path)) : nil)
                    }
                }
            }
            if isTwo { off("\(path).to") { HStack(spacing: 6) { Text("to").font(.system(size: 12.5)).foregroundStyle(skin.colors.dim); LookColorKey(hand: hand, path: "\(path).to"); LookNumberField(hand: hand, path: "\(path).angle") } } }
        }
    }

    private func second(_ path: String) -> some View {
        let isTwo = hand.look["\(path).to"] != nil
        return HStack(spacing: 6) {
            if isTwo {
                LookColorKey(hand: hand, path: "\(path).to")
                LookNumberField(hand: hand, path: "\(path).angle")
            }
            LookSwitch(title: line.title, isOn: isTwo) { hand.set("\(path).to", to: $0 ? .text(hand.second(of: path)) : nil) }
        }
    }
}
